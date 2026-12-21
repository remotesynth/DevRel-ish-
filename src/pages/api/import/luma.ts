import type { APIRoute } from "astro";
import { and, db, eq, Groups, isNotNull, LumaCalendarFeeds, Meetups, or } from "astro:db";
import { normalizeMode } from "../../../lib/gathering-input";
import {
  fetchLumaFeed, inspectLumaCalendar, lumaCalendarUid, lumaEventUrl, lumaFeedUrl,
  LumaFeedError, LumaInputError, parseLumaCalendar, readLimitedText,
} from "../../../lib/luma-import";
import { MAX_CALENDAR_BYTES, MAX_LUMA_EVENTS, type LumaDraft } from "../../../lib/luma-import-types";
import { lumaListingSchedule, resolveLumaSchedule } from "../../../lib/luma-schedule";
import { nextLumaCheck } from "../../../lib/luma-sync";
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

    let payload: { action?: unknown; url?: unknown; events?: unknown; confirmedPublic?: unknown; syncUrl?: unknown };
    try {
      payload = JSON.parse(text);
      if (!payload || typeof payload !== "object") throw new Error("Expected an object");
    } catch {
      return json({ error: "The import request could not be read." }, 400);
    }

    if (payload.action === "preview") {
      const feedUrl = typeof payload.url === "string" ? lumaFeedUrl(payload.url) : null;
      if (!feedUrl) {
        return json({ error: "Paste the iCal subscription link from your public Luma calendar." }, 400);
      }
      return json(await preview(await fetchLumaFeed(feedUrl), group));
    }

    if (payload.action !== "publish" || payload.confirmedPublic !== true) {
      return json({ error: "Confirm that you organize these public events before publishing." }, 400);
    }
    if (!Array.isArray(payload.events) || payload.events.length === 0 || payload.events.length > MAX_LUMA_EVENTS) {
      return json({ error: `Select between 1 and ${MAX_LUMA_EVENTS} events.` }, 400);
    }

    const feedUrl = typeof payload.syncUrl === "string" ? lumaFeedUrl(payload.syncUrl) : null;
    if (payload.syncUrl != null && !feedUrl) throw new LumaInputError("Use a public Luma subscription link to sync events.");
    const feed = feedUrl ? inspectLumaCalendar(await fetchLumaFeed(feedUrl), group.timezone) : null;
    const events = payload.events.map((value) => {
      if (!feed || !feedUrl) return eventRow(value, group);
      const uid = value && typeof value.uid === "string" ? lumaCalendarUid(value.uid) : null;
      const entry = uid ? feed.entries.get(uid) : undefined;
      if (entry?.kind !== "public") {
        throw new LumaInputError("A selected event is no longer available on this public calendar. Preview it again.");
      }
      const { url, startsAt, endsAt, timeZone, mode } = entry.event;
      return {
        ...eventRow({ ...value, uid, url, startsAt, endsAt, timeZone, mode }, group),
        lumaFeedUrl: feedUrl.href, lumaFeedSequence: entry.sequence,
      };
    });
    const { results, jobs } = await db.transaction(async (tx) => {
      const [active] = await tx.select({ id: Groups.id }).from(Groups)
        .where(and(eq(Groups.id, group.id), eq(Groups.status, "active")));
      if (!active) throw new LumaInputError("This group cannot import events.");

      if (feedUrl) {
        await tx.insert(LumaCalendarFeeds).values({
          groupId: group.id, url: feedUrl.href, nextCheckAt: nextLumaCheck(),
        }).onConflictDoNothing();
        const [connected] = await tx.select().from(LumaCalendarFeeds).where(eq(LumaCalendarFeeds.groupId, group.id));
        if (connected?.url !== feedUrl.href) {
          throw new LumaInputError("Disconnect the current calendar before adding a different one.");
        }
      }

      const results: ImportResult[] = [];
      const jobs: string[] = [];
      for (const event of events) {
        const [created] = await tx.insert(Meetups).values(event).onConflictDoNothing().returning({ id: Meetups.id });
        if (created) {
          jobs.push(await enqueueGatheringPublication(group.id, created.id, tx));
          results.push({ id: created.id, title: event.title, status: "published" });
          continue;
        }

        const existing = await tx.select().from(Meetups).where(and(
          eq(Meetups.groupId, group.id),
          or(eq(Meetups.lumaUrl, event.lumaUrl), event.lumaUid ? eq(Meetups.lumaUid, event.lumaUid) : undefined),
        ));
        const [listing] = existing;
        if (!listing) throw new Error("Conflicting Luma listing could not be read");
        if ("lumaFeedUrl" in event) {
          if (existing.length > 1 || (listing.lumaUid && listing.lumaUid !== event.lumaUid)) {
            throw new LumaInputError("Two Luma event records match an existing listing. Review that listing before enabling sync.");
          }
          if (!listing.lumaFeedUrl) {
            await tx.update(Meetups).set({
              lumaUid: event.lumaUid, lumaFeedUrl: event.lumaFeedUrl, lumaFeedSequence: event.lumaFeedSequence,
              date: event.date, time: event.time, endTime: event.endTime,
              lumaStartsAt: event.lumaStartsAt, lumaEndsAt: event.lumaEndsAt, lumaTimeZone: event.lumaTimeZone,
            }).where(eq(Meetups.id, listing.id));
            jobs.push(await enqueueGatheringPublication(group.id, listing.id, tx));
          }
        }
        results.push({ id: listing.id, title: listing.title, status: "existing" });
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
    return json({ results, pending, syncing: !!feedUrl }, results.some((result) => result.status === "published") ? 201 : 200);
  } catch (error) {
    if (error instanceof LumaInputError) return json({ error: error.message }, 400);
    if (error instanceof LumaFeedError) return json({ error: error.message }, 502);
    console.error("[luma-import] Could not import events:", error);
    return json({ error: "The import could not be completed. Try again." }, 500);
  }
};

async function preview(text: string, group: Group) {
  const { events, unsupported } = parseLumaCalendar(text, group.timezone);
  if (events.length === 0) return { events, unsupported, truncated: false };

  const existing = await db.select({ id: Meetups.id, url: Meetups.lumaUrl, uid: Meetups.lumaUid, feed: Meetups.lumaFeedUrl })
    .from(Meetups).where(and(eq(Meetups.groupId, group.id), isNotNull(Meetups.lumaUrl)));
  const listingsByUrl = new Map(existing.map((row) => [row.url, row]));
  const listingsByUid = new Map(existing.map((row) => [row.uid, row]));
  const available: LumaDraft[] = [];
  const imported: LumaDraft[] = [];
  for (const event of events) {
    const listing = listingsByUid.get(event.uid) ?? listingsByUrl.get(event.url);
    if (listing) imported.push({ ...event, existingId: listing.id, synced: !!listing.feed });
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
    ...lumaListingSchedule(schedule),
    mode, venue: mode === "virtual" ? null : venue || null,
    lumaUrl: url, lumaUid: uid,
  } satisfies typeof Meetups.$inferInsert;
}

function json(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}
