import type { APIRoute } from "astro";
import { and, db, eq, Groups, isNotNull, Meetups, or } from "astro:db";
import { normalizeMode } from "../../../lib/gathering-input";
import {
  lumaCalendarUid, lumaCalendarUrl, lumaEventUrl, LumaInputError, parseLumaCalendar, readLimitedText,
} from "../../../lib/luma-import";
import { MAX_CALENDAR_BYTES, MAX_LUMA_EVENTS, type LumaDraft } from "../../../lib/luma-import-types";
import { resolveLumaSchedule } from "../../../lib/luma-schedule";
import { enqueueGatheringPublication, reconcilePublicationOutbox } from "../../../lib/publication-outbox";
import { generateId } from "../../../lib/utils";

type Group = typeof Groups.$inferSelect;
type ImportResult = { id: string; title: string; status: "published" | "existing" };

export const prerender = false;

export const POST: APIRoute = async ({ locals, request }) => {
  if (!locals.user) return json({ error: "Sign in to import Luma events." }, 401);
  if (!locals.user.groupId) return json({ error: "You need a group to import Luma events." }, 403);
  const [group] = await db.select().from(Groups).where(eq(Groups.id, locals.user.groupId));
  if (!group || group.status !== "active") return json({ error: "This group cannot import events." }, 403);

  try {
    const text = await readLimitedText(request, MAX_CALENDAR_BYTES);
    if (request.headers.get("Content-Type")?.split(";")[0] === "text/calendar") {
      return json(await preview(text, group));
    }

    let payload: { action?: unknown; url?: unknown; events?: unknown; confirmedPublic?: unknown };
    try {
      payload = JSON.parse(text);
      if (!payload || typeof payload !== "object") throw new Error("Expected an object");
    } catch {
      return json({ error: "The import request could not be read." }, 400);
    }

    if (payload.action === "preview") {
      const feedUrl = typeof payload.url === "string" ? lumaCalendarUrl(payload.url) : null;
      if (!feedUrl) {
        return json({ error: "Paste the iCal subscription link from your public Luma calendar." }, 400);
      }
      let response: Response;
      try {
        response = await fetch(feedUrl, { redirect: "error", signal: AbortSignal.timeout(8000) });
      } catch {
        return json({ error: "Luma could not be reached. Try again or upload an .ics file." }, 502);
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return json({ error: "Luma could not return this calendar. Check the link or upload an .ics file." }, 502);
      }
      return json(await preview(await readLimitedText(response, MAX_CALENDAR_BYTES), group));
    }

    if (payload.action !== "publish" || payload.confirmedPublic !== true) {
      return json({ error: "Confirm that you organize these public events before publishing." }, 400);
    }
    if (!Array.isArray(payload.events) || payload.events.length === 0 || payload.events.length > MAX_LUMA_EVENTS) {
      return json({ error: `Select between 1 and ${MAX_LUMA_EVENTS} events.` }, 400);
    }

    const events = payload.events.map((event) => eventRow(event, group));
    const { results, jobs } = await db.transaction(async (tx) => {
      const [active] = await tx.select({ id: Groups.id }).from(Groups)
        .where(and(eq(Groups.id, group.id), eq(Groups.status, "active")));
      if (!active) throw new LumaInputError("This group cannot import events.");

      const results: ImportResult[] = [];
      const jobs: string[] = [];
      for (const event of events) {
        const [created] = await tx.insert(Meetups).values(event).onConflictDoNothing().returning({ id: Meetups.id });
        if (created) {
          jobs.push(await enqueueGatheringPublication(group.id, created.id, tx));
          results.push({ id: created.id, title: event.title, status: "published" });
          continue;
        }

        const [existing] = await tx.select({ id: Meetups.id, title: Meetups.title }).from(Meetups).where(and(
          eq(Meetups.groupId, group.id),
          or(eq(Meetups.lumaUrl, event.lumaUrl), event.lumaUid ? eq(Meetups.lumaUid, event.lumaUid) : undefined),
        ));
        if (!existing) throw new Error("Conflicting Luma listing could not be read");
        results.push({ ...existing, status: "existing" });
      }
      return { results, jobs };
    });

    let pending = jobs.length;
    if (jobs.length === 1 && group.publisherDid) {
      try {
        const reconciled = await reconcilePublicationOutbox({ ids: jobs, limit: 1 });
        pending -= reconciled.completed;
      } catch (error) {
        console.error("[luma-import] Scheduled publication will retry:", error);
      }
    }
    return json({ results, pending }, jobs.length ? 201 : 200);
  } catch (error) {
    if (error instanceof LumaInputError) return json({ error: error.message }, 400);
    console.error("[luma-import] Could not import events:", error);
    return json({ error: "The import could not be completed. Try again." }, 500);
  }
};

async function preview(text: string, group: Group) {
  const { events, unsupported } = parseLumaCalendar(text, group.timezone);
  if (events.length === 0) return { events, unsupported, truncated: false };

  const existing = await db.select({ id: Meetups.id, url: Meetups.lumaUrl, uid: Meetups.lumaUid })
    .from(Meetups).where(and(eq(Meetups.groupId, group.id), isNotNull(Meetups.lumaUrl)));
  const idsByUrl = new Map(existing.map((row) => [row.url, row.id]));
  const idsByUid = new Map(existing.map((row) => [row.uid, row.id]));
  const available: LumaDraft[] = [];
  const imported: LumaDraft[] = [];
  for (const event of events) {
    const existingId = idsByUid.get(event.uid) ?? idsByUrl.get(event.url);
    if (existingId) imported.push({ ...event, existingId });
    else available.push(event);
  }
  return {
    events: available.concat(imported).slice(0, MAX_LUMA_EVENTS),
    truncated: available.length > MAX_LUMA_EVENTS,
    unsupported,
  };
}

function eventRow(value: unknown, group: Group) {
  if (!value || typeof value !== "object") throw new LumaInputError("One event could not be read.");
  const event = value as Partial<Record<keyof LumaDraft, unknown>>;
  const url = typeof event.url === "string" ? lumaEventUrl(event.url) : null;
  const uid = typeof event.uid === "string" ? lumaCalendarUid(event.uid) : null;
  const title = typeof event.title === "string" ? event.title.trim() : "";
  const description = typeof event.description === "string" ? event.description.trim() : "";
  const venue = typeof event.venue === "string" ? event.venue.trim() : "";
  if (!url) throw new LumaInputError("Enter a public Luma event link.");
  if (!title || [...title].length > 100) throw new LumaInputError("Enter an event title of up to 100 characters.");
  if (description.length > 1900 || venue.length > 160) throw new LumaInputError(`Shorten the description or venue for ${title}.`);
  if (typeof event.startsAt !== "string" || event.startsAt.length > 40) throw new LumaInputError(`Enter a valid start for ${title}.`);

  const timeZone = typeof event.timeZone === "string" && event.timeZone ? event.timeZone : group.timezone;
  let schedule: ReturnType<typeof resolveLumaSchedule>;
  try {
    schedule = resolveLumaSchedule(event.startsAt, typeof event.endsAt === "string" ? event.endsAt : null, timeZone);
  } catch {
    throw new LumaInputError(`Check the dates and timezone for ${title}. The end must follow the start.`);
  }
  if (schedule.endMs <= Date.now()) throw new LumaInputError(`${title} has already passed.`);

  const mode = normalizeMode(event.mode);
  return {
    id: generateId(), groupId: group.id, title,
    description: description || "See Luma for the event details and registration.",
    date: schedule.date, time: schedule.time, endTime: schedule.endTime,
    mode, venue: mode === "virtual" ? null : venue || null,
    lumaUrl: url, lumaUid: uid, lumaStartsAt: schedule.startsAt, lumaEndsAt: schedule.endsAt,
    lumaTimeZone: schedule.timeZone,
  } satisfies typeof Meetups.$inferInsert;
}

function json(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}
