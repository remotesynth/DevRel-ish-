import { randomUUID } from "node:crypto";
import { and, asc, db, eq, Groups, isNull, LumaCalendarFeeds, lte, Meetups, or } from "astro:db";
import { fetchLumaFeed, inspectLumaCalendar, lumaFeedUrl, LumaFeedError, LumaInputError } from "./luma-import";
import { lumaEventInstant, lumaListingSchedule, resolveLumaSchedule } from "./luma-schedule";
import { enqueueGatheringPublication } from "./publication-outbox";

const REFRESH_INTERVAL = 12 * 60 * 60 * 1000;
const RETRY_INTERVAL = 15 * 60 * 1000;
const REFRESH_LEASE = 60_000;

export function nextLumaCheck(): Date {
  return new Date(Date.now() + REFRESH_INTERVAL);
}

type RefreshOutcome = "refreshed" | "failed" | "busy" | "disconnected";

export async function refreshLumaCalendar(groupId: string, force = false): Promise<RefreshOutcome> {
  const now = new Date();
  const refreshId = randomUUID();
  const [feed] = await db.update(LumaCalendarFeeds).set({
    refreshId, leaseUntil: new Date(now.getTime() + REFRESH_LEASE),
  }).where(and(
    eq(LumaCalendarFeeds.groupId, groupId),
    force ? undefined : lte(LumaCalendarFeeds.nextCheckAt, now),
    or(isNull(LumaCalendarFeeds.leaseUntil), lte(LumaCalendarFeeds.leaseUntil, now)),
  )).returning();
  if (!feed) return "busy";

  const current = and(eq(LumaCalendarFeeds.groupId, groupId), eq(LumaCalendarFeeds.refreshId, refreshId));
  try {
    const [group] = await db.select().from(Groups).where(and(eq(Groups.id, groupId), eq(Groups.status, "active")));
    const url = lumaFeedUrl(feed.url);
    if (!group || !url) throw new LumaInputError("This group needs a valid public Luma calendar link.");
    const { entries } = inspectLumaCalendar(await fetchLumaFeed(url), group.timezone);

    return await db.transaction(async (tx) => {
      // Update the feed first to acquire the write lock and confirm the claim is
      // still ours. A disconnect or renewed lease invalidates an in-flight fetch.
      const [updated] = await tx.update(LumaCalendarFeeds).set({
        refreshId: null, leaseUntil: null, lastError: null, lastCheckedAt: new Date(), nextCheckAt: nextLumaCheck(),
      }).where(current).returning({ groupId: LumaCalendarFeeds.groupId });
      if (!updated) return "disconnected";
      const [active] = await tx.select({ id: Groups.id }).from(Groups)
        .where(and(eq(Groups.id, groupId), eq(Groups.status, "active")));
      if (!active) throw new LumaInputError("This group is closed.");

      const listings = await tx.select().from(Meetups)
        .where(and(eq(Meetups.groupId, groupId), eq(Meetups.lumaFeedUrl, feed.url)));
      for (const listing of listings) {
        const entry = listing.lumaUid ? entries.get(listing.lumaUid) : undefined;
        if (entry && listing.lumaFeedSequence != null && entry.sequence < listing.lumaFeedSequence) continue;

        const entryKind = entry?.kind ?? "missing";
        const savedEnd = listing.lumaEndsAt ?? listing.lumaStartsAt;
        const ended = savedEnd && Date.parse(lumaEventInstant(savedEnd, listing.lumaTimeZone ?? group.timezone)) <= now.getTime();
        const issue = entryKind === "public" || entryKind === "canceled" || ended ? null : entryKind;
        const sequence = entry?.sequence ?? listing.lumaFeedSequence;
        const schedule = entry?.kind === "public" &&
          (entry.event.startsAt !== listing.lumaStartsAt || entry.event.endsAt !== listing.lumaEndsAt ||
            entry.event.timeZone !== listing.lumaTimeZone)
          ? lumaListingSchedule(resolveLumaSchedule(entry.event.startsAt, entry.event.endsAt, entry.event.timeZone))
          : null;
        const cancel = entryKind === "canceled" && listing.status !== "canceled";
        if (!schedule && !cancel && issue === listing.lumaSyncIssue && sequence === listing.lumaFeedSequence) continue;

        await tx.update(Meetups).set({
          ...schedule,
          ...(cancel ? { status: "canceled" } : {}),
          lumaFeedSequence: sequence,
          lumaSyncIssue: issue,
        }).where(and(eq(Meetups.id, listing.id), eq(Meetups.groupId, groupId)));
        if (schedule || cancel) await enqueueGatheringPublication(groupId, listing.id, tx);
      }
      return "refreshed";
    });
  } catch (error) {
    const message = error instanceof LumaFeedError || error instanceof LumaInputError
      ? error.message : "Could not refresh the Luma calendar. DevRel(ish) will retry.";
    await db.update(LumaCalendarFeeds).set({
      refreshId: null, leaseUntil: null, lastError: message, nextCheckAt: new Date(Date.now() + RETRY_INTERVAL),
    }).where(current);
    return "failed";
  }
}

export async function refreshDueLumaCalendars() {
  const now = new Date();
  const due = await db.select({ groupId: LumaCalendarFeeds.groupId }).from(LumaCalendarFeeds)
    .innerJoin(Groups, eq(Groups.id, LumaCalendarFeeds.groupId))
    .where(and(eq(Groups.status, "active"), lte(LumaCalendarFeeds.nextCheckAt, now),
      or(isNull(LumaCalendarFeeds.leaseUntil), lte(LumaCalendarFeeds.leaseUntil, now))))
    .orderBy(asc(LumaCalendarFeeds.nextCheckAt)).limit(5);
  const results = await Promise.allSettled(due.map(({ groupId }) => refreshLumaCalendar(groupId)));
  return {
    refreshed: results.filter((result) => result.status === "fulfilled" && result.value === "refreshed").length,
    failed: results.filter((result) => result.status === "rejected" || result.value === "failed").length,
  };
}

export async function disconnectLumaCalendar(groupId: string) {
  await db.transaction(async (tx) => {
    await tx.delete(LumaCalendarFeeds).where(eq(LumaCalendarFeeds.groupId, groupId));
    await tx.update(Meetups).set({ lumaFeedUrl: null, lumaFeedSequence: null, lumaSyncIssue: null })
      .where(eq(Meetups.groupId, groupId));
  });
}
