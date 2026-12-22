import { TID } from "@atproto/common-web";
import { isAtprotoDid, type AtprotoDid } from "@atproto/oauth-client-node";
import { and, AtEvents, BlueskyEventPosts, db, desc, eq, Groups, gte, isNull, lte, Meetups, or, sql } from "astro:db";
import { formatPlace, parseUris, sourceAppName } from "./at-events";
import { resolvePdsEndpoint } from "./atproto-identity";
import { pdsPut } from "./atproto-repo";
import { buildStartsAt, EventMode } from "./atproto-records";
import {
  BLUESKY_POST_NSID, blueskyEventPost, communityEventPath, communityEventTimeZone,
  isUpcomingPublicEvent, type EventPostCandidate,
} from "./bluesky-event-post";
import { lumaEventUrl } from "./luma-import";
import { selectEventOccurrences, sourceEventOccurrence } from "./bluesky-event-occurrence";
import { lumaEventInstant } from "./luma-schedule";
import { normalizeTimeZone } from "./timezone";
import { publicGathering } from "./gathering-visibility";
import { isCommunityEventHidden, isListedCommunityEvent } from "./community-event-moderation";

const DAY = 86_400_000;
const HORIZON = 30 * DAY;
const MAX_POSTS_PER_RUN = 3;
const RETRY_DELAY = 30 * 60_000;

/** Attach source identities to existing announcements before considering another copy. */
async function backfillSourceOccurrences(publisherDid: AtprotoDid, earliest: Date) {
  const prior = await db.select({
    rkey: BlueskyEventPosts.rkey, lumaUrl: BlueskyEventPosts.lumaUrl,
    startsAt: AtEvents.startsAt, sourceStartsAt: AtEvents.sourceStartsAt, links: AtEvents.urisJson,
    meetupLumaUrl: Meetups.lumaUrl, meetupSourceUrl: Meetups.atSourceUrl, meetupDate: Meetups.date,
  }).from(BlueskyEventPosts)
    .leftJoin(Meetups, eq(Meetups.id, BlueskyEventPosts.meetupId))
    .leftJoin(AtEvents, eq(AtEvents.uri, sql`coalesce(${BlueskyEventPosts.eventUri}, ${Meetups.atEventUri})`))
    .where(and(eq(BlueskyEventPosts.publisherDid, publisherDid), isNull(BlueskyEventPosts.sourceOccurrence),
      or(gte(AtEvents.startsAt, earliest.toISOString().slice(0, 10)), gte(Meetups.date, earliest))))
    .orderBy(desc(BlueskyEventPosts.publishedAt), BlueskyEventPosts.createdAt);

  const seen = new Set<string>();
  for (const post of prior) {
    const links = [post.lumaUrl, post.meetupLumaUrl, post.meetupSourceUrl, ...parseUris(post.links).map(({ uri }) => uri)]
      .filter((link): link is string => !!link);
    const source = sourceEventOccurrence(links, post.sourceStartsAt ?? post.startsAt ?? post.meetupDate?.toISOString() ?? "");
    if (!source || seen.has(source)) continue;
    seen.add(source);
    // Historical duplicates may already exist. A single published row can guard
    // their source occurrence, and the existing post rows stay intact.
    await db.run(sql`UPDATE OR IGNORE ${BlueskyEventPosts} SET sourceOccurrence = ${source}
      WHERE rkey = ${post.rkey} AND sourceOccurrence IS NULL`);
  }
}

async function candidatesFor(publisherDid: AtprotoDid, origin: string, now: number) {
  const earliest = new Date(now - DAY);
  const latest = new Date(now + HORIZON + DAY);
  await backfillSourceOccurrences(publisherDid, earliest);
  const [local, community] = await Promise.all([
    db.select({
      id: Meetups.id, eventUri: Meetups.atEventUri, title: Meetups.title,
      adopted: Meetups.adopted, status: Meetups.status, promotedAt: BlueskyEventPosts.publishedAt,
      date: Meetups.date, time: Meetups.time, mode: Meetups.mode, city: Meetups.city, country: Meetups.country,
      lumaUrl: Meetups.lumaUrl, lumaStartsAt: Meetups.lumaStartsAt, lumaTimeZone: Meetups.lumaTimeZone,
      groupCity: Groups.city, groupCountry: Groups.country, timezone: Groups.timezone,
      groupName: Groups.name,
      sourceUrl: Meetups.atSourceUrl, sourceStartsAt: AtEvents.sourceStartsAt, indexedStart: AtEvents.startsAt,
    }).from(Meetups)
      .innerJoin(Groups, eq(Groups.id, Meetups.groupId))
      .leftJoin(AtEvents, eq(AtEvents.uri, Meetups.atEventUri))
      .leftJoin(BlueskyEventPosts, and(eq(BlueskyEventPosts.publisherDid, publisherDid),
        or(eq(BlueskyEventPosts.meetupId, Meetups.id), eq(BlueskyEventPosts.eventUri, Meetups.atEventUri),
          eq(BlueskyEventPosts.lumaUrl, Meetups.lumaUrl))))
      .where(and(publicGathering, eq(Groups.status, "active"),
        gte(Meetups.date, earliest), lte(Meetups.date, latest))),
    db.select({
      uri: AtEvents.uri, title: AtEvents.name, start: AtEvents.startsAt, sourceStart: AtEvents.sourceStartsAt, mode: AtEvents.mode,
      status: AtEvents.status, locations: AtEvents.locationJson, uris: AtEvents.urisJson,
    }).from(AtEvents)
      .leftJoin(Meetups, eq(Meetups.atEventUri, AtEvents.uri))
      .leftJoin(BlueskyEventPosts, and(eq(BlueskyEventPosts.publisherDid, publisherDid), eq(BlueskyEventPosts.eventUri, AtEvents.uri)))
      .where(and(eq(AtEvents.topical, true), isListedCommunityEvent(AtEvents.uri), isNull(Meetups.id), isNull(BlueskyEventPosts.publishedAt),
        gte(AtEvents.startsAt, earliest.toISOString().slice(0, 10)), lte(AtEvents.startsAt, latest.toISOString()))),
  ]);

  const candidates: EventPostCandidate[] = [];
  const localLumaUrls = new Set<string>();
  for (const event of local) {
    const lumaUrl = event.lumaUrl ? lumaEventUrl(event.lumaUrl) : null;
    if (lumaUrl) localLumaUrls.add(lumaUrl);
    if (event.status !== "active" || event.promotedAt) continue;
    const timeZone = normalizeTimeZone(event.adopted ? "UTC" : event.lumaTimeZone ?? event.timezone);
    if (!timeZone || !event.title.trim()) continue;
    try {
      const startsAt = event.adopted ? event.date.toISOString() : event.lumaStartsAt ?? buildStartsAt(event.date, event.time, timeZone);
      const startsAtMs = Date.parse(lumaEventInstant(startsAt, timeZone));
      if (!isUpcomingPublicEvent(startsAtMs, null, now, now + HORIZON)) continue;
      candidates.push({
        meetupId: event.id, eventUri: event.eventUri, lumaUrl,
        sourceOccurrence: sourceEventOccurrence([lumaUrl ?? event.sourceUrl ?? ""], event.sourceStartsAt ?? event.indexedStart ?? startsAt),
        title: event.title, startsAt, startsAtMs, timeZone,
        place: event.mode === "virtual" ? "Online" : [event.city ?? event.groupCity, event.country ?? event.groupCountry].filter(Boolean).join(", "),
        attribution: `${event.adopted ? "Listed by" : "Hosted by"} ${event.groupName}`,
        url: new URL(`/gatherings/${encodeURIComponent(event.id)}/rsvp`, origin).href,
      });
    } catch {
      // A legacy listing can have an invalid date or time. Other events can still post.
    }
  }

  for (const event of community) {
    const path = communityEventPath(event.uri);
    const startsAtMs = Date.parse(event.start);
    if (!path || !event.title.trim() || !isUpcomingPublicEvent(startsAtMs, event.status, now, now + HORIZON)) continue;
    const uris = parseUris(event.uris);
    const lumaUrl = uris.map(({ uri }) => lumaEventUrl(uri)).find(Boolean) ?? null;
    if (lumaUrl && localLumaUrls.has(lumaUrl)) continue;
    const source = sourceAppName(uris);
    const sourceStart = event.sourceStart ?? event.start;
    candidates.push({
      meetupId: null, eventUri: event.uri, lumaUrl, title: event.title, startsAt: sourceStart, startsAtMs,
      sourceOccurrence: sourceEventOccurrence(uris.map(({ uri }) => uri), sourceStart),
      timeZone: communityEventTimeZone(sourceStart),
      place: event.mode === EventMode.virtual || event.mode === "virtual" ? "Online" : formatPlace(event.locations),
      attribution: source ? `Community event via ${source}` : "Community event",
      url: new URL(path, origin).href,
    });
  }
  return selectEventOccurrences(candidates);
}

async function claim(publisherDid: AtprotoDid, event: EventPostCandidate) {
  const now = new Date();
  // Unique source IDs coalesce an adoption, a network copy of a local listing,
  // or another record pointing to the same public Luma event.
  await db.insert(BlueskyEventPosts).values({
    rkey: TID.nextStr(), publisherDid, meetupId: event.meetupId, eventUri: event.eventUri,
    lumaUrl: event.lumaUrl, nextAttemptAt: now, createdAt: now,
    sourceOccurrence: event.sourceOccurrence,
  }).onConflictDoNothing();

  const matches = and(eq(BlueskyEventPosts.publisherDid, publisherDid), or(
    event.meetupId ? eq(BlueskyEventPosts.meetupId, event.meetupId) : undefined,
    event.eventUri ? eq(BlueskyEventPosts.eventUri, event.eventUri) : undefined,
    event.lumaUrl ? eq(BlueskyEventPosts.lumaUrl, event.lumaUrl) : undefined,
    event.sourceOccurrence ? eq(BlueskyEventPosts.sourceOccurrence, event.sourceOccurrence) : undefined,
  ));
  const rows = await db.select().from(BlueskyEventPosts).where(matches);
  // If known aliases point to two records, treat the event as already handled.
  if (rows.length !== 1 || rows[0].publishedAt) return null;
  const [reserved] = await db.update(BlueskyEventPosts)
    .set({ nextAttemptAt: new Date(now.getTime() + RETRY_DELAY) })
    .where(and(eq(BlueskyEventPosts.rkey, rows[0].rkey), isNull(BlueskyEventPosts.publishedAt),
      lte(BlueskyEventPosts.nextAttemptAt, now)))
    .returning();
  return reserved ?? null;
}

async function loginBrand(did: AtprotoDid, password: string) {
  const pds = await resolvePdsEndpoint(did);
  if (!pds) throw new Error("The posting account's server could not be resolved.");
  const response = await fetch(`${pds}/xrpc/com.atproto.server.createSession`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ identifier: did, password }),
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error("The posting account could not sign in.");
  const session = await response.json() as { did?: string; accessJwt?: string };
  if (session.did !== did || typeof session.accessJwt !== "string" || !session.accessJwt) {
    throw new Error("Sign-in returned a different posting account.");
  }
  return {
    did,
    async fetchHandler(path: string, init?: RequestInit) {
      const headers = new Headers(init?.headers);
      headers.set("Authorization", `Bearer ${session.accessJwt}`);
      return fetch(new URL(path, pds), { ...init, headers, redirect: "error", signal: AbortSignal.timeout(5000) });
    },
  };
}

export async function publishUpcomingEventsToBluesky() {
  const did = process.env.BLUESKY_EVENT_POSTS_DID?.trim();
  const password = process.env.BLUESKY_EVENT_POSTS_APP_PASSWORD?.trim();
  if (!did || !password) return { enabled: false, posted: 0, failed: 0 };
  if (!isAtprotoDid(did) || !process.env.PUBLIC_URL) throw new Error("The posting account DID or public site URL is missing or invalid.");
  const origin = new URL(process.env.PUBLIC_URL);
  if (origin.protocol !== "https:") throw new Error("Event posts require a public HTTPS site URL.");

  const events = await candidatesFor(did, origin.origin, Date.now());
  let session: Awaited<ReturnType<typeof loginBrand>> | undefined;
  let posted = 0;
  let failed = 0;
  for (const event of events) {
    if (posted + failed >= MAX_POSTS_PER_RUN) break;
    if (event.eventUri && await isCommunityEventHidden(event.eventUri)) continue;
    const post = await claim(did, event);
    if (!post) continue;
    session ??= await loginBrand(did, password);
    try {
      // Reuse the same AT URI if the PDS accepted the post but the worker lost
      // its response before recording success.
      await pdsPut(session, `at://${did}/${BLUESKY_POST_NSID}/${post.rkey}`, blueskyEventPost(event, post.createdAt));
      await db.update(BlueskyEventPosts).set({ publishedAt: new Date() }).where(eq(BlueskyEventPosts.rkey, post.rkey));
      posted++;
    } catch {
      console.warn("[bluesky-event-posts] Publication will retry for", post.rkey);
      failed++;
    }
  }
  return { enabled: true, posted, failed };
}
