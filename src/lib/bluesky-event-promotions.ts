import { TID } from "@atproto/common-web";
import { isAtprotoDid, type AtprotoDid } from "@atproto/oauth-client-node";
import { and, AtEvents, BlueskyEventAliases, BlueskyEventPosts, db, desc, eq, Groups, gt, gte, isNull, lte, Meetups, notExists, or, sql } from "astro:db";
import { formatPlace, parseLocations, parseUris, sourceAppName } from "./at-events";
import { resolvePdsEndpoint } from "./atproto-identity";
import { parseAtUri, pdsPut } from "./atproto-repo";
import { buildStartsAt, EventMode } from "./atproto-records";
import {
  BLUESKY_POST_NSID, blueskyEventPost, communityEventPath, communityEventTimeZone,
  isUpcomingPublicEvent, type EventPostCandidate,
} from "./bluesky-event-post";
import { lumaEventUrl } from "./luma-import";
import { announcementIdentity, eventAliasKeys, sameAnnouncement, selectEventOccurrences, sourceEventOccurrence, type AnnouncementIdentity } from "./bluesky-event-occurrence";
import { isAllDayDate, lumaEventInstant } from "./luma-schedule";
import { normalizeTimeZone } from "./timezone";
import { publicGathering } from "./gathering-visibility";
import { isCommunityEventHidden, isListedCommunityEvent } from "./community-event-moderation";
import { isTechEventForPromotion } from "./topical";

const DAY = 86_400_000;
const HORIZON = 30 * DAY;
const MIN_POST_INTERVAL = 6 * 60 * 60_000;
const HISTORY_WINDOW = 60 * DAY;

type PromotionCandidate = EventPostCandidate & { identity: AnnouncementIdentity | null };
type Post = typeof BlueskyEventPosts.$inferSelect;

function localDay(startsAt: string, zone: string) {
  if (isAllDayDate(startsAt)) return startsAt;
  return new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" })
    .format(new Date(startsAt));
}

function venueKey(name: string | null | undefined, city: string | null | undefined, country: string | null | undefined) {
  return name ? [name, city, country].filter(Boolean).join(", ") : "";
}

function communityVenue(locations: string | null, mode: string | null) {
  if (mode === EventMode.virtual || mode === "virtual") return "Online";
  const venue = parseLocations(locations).find(({ name }) => !!name);
  return venueKey(venue?.name, venue?.city, venue?.country);
}

/** Read existing reservations as well as successful posts, since a write can lose its acknowledgement. */
async function publicationHistory(publisherDid: AtprotoDid, now: number) {
  const prior = await db.select({
    post: BlueskyEventPosts,
    startsAt: AtEvents.startsAt, sourceStartsAt: AtEvents.sourceStartsAt, links: AtEvents.urisJson,
    title: AtEvents.name, author: AtEvents.did, locations: AtEvents.locationJson, mode: AtEvents.mode,
    meetupLumaUrl: Meetups.lumaUrl, meetupSourceUrl: Meetups.atSourceUrl, meetupDate: Meetups.date,
    meetupTitle: Meetups.title, meetupMode: Meetups.mode, meetupVenue: Meetups.venue, meetupCity: Meetups.city,
    meetupCountry: Meetups.country, groupPublisher: Groups.publisherDid, groupCity: Groups.city, groupCountry: Groups.country,
  }).from(BlueskyEventPosts)
    .leftJoin(Meetups, eq(Meetups.id, BlueskyEventPosts.meetupId))
    .leftJoin(Groups, eq(Groups.id, Meetups.groupId))
    .leftJoin(AtEvents, eq(AtEvents.uri, sql`coalesce(${BlueskyEventPosts.eventUri}, ${Meetups.atEventUri})`))
    .where(and(eq(BlueskyEventPosts.publisherDid, publisherDid), gte(BlueskyEventPosts.createdAt, new Date(now - HISTORY_WINDOW))))
    .orderBy(desc(BlueskyEventPosts.publishedAt), BlueskyEventPosts.createdAt);

  const history: Array<Post & { identity: AnnouncementIdentity | null; keys: string[] }> = [];
  const assignedSources = new Set(prior.map(({ post }) => post.sourceOccurrence).filter(Boolean));
  for (const row of prior) {
    const { post } = row;
    const date = row.sourceStartsAt ?? row.startsAt ?? row.meetupDate?.toISOString() ?? "";
    const links = [post.lumaUrl, row.meetupLumaUrl, row.meetupSourceUrl, ...parseUris(row.links).map(({ uri }) => uri)]
      .filter((link): link is string => !!link);
    const sourceOccurrence = sourceEventOccurrence(links, date);
    if (!post.sourceOccurrence && sourceOccurrence && !assignedSources.has(sourceOccurrence)) {
      assignedSources.add(sourceOccurrence);
      await db.run(sql`UPDATE OR IGNORE ${BlueskyEventPosts} SET sourceOccurrence = ${sourceOccurrence}
        WHERE rkey = ${post.rkey} AND sourceOccurrence IS NULL`);
    }
    const organizer = row.author ?? row.groupPublisher ?? (post.eventUri && parseAtUri(post.eventUri)?.did) ?? "";
    const place = row.title ? communityVenue(row.locations, row.mode)
      : row.meetupMode === "virtual" ? "Online"
      : venueKey(row.meetupVenue, row.meetupCity ?? row.groupCity, row.meetupCountry ?? row.groupCountry);
    const identity = (post.announcementIdentity as AnnouncementIdentity | null) ??
      announcementIdentity(row.meetupTitle ?? row.title ?? "", date, organizer, place);
    if (post.publishedAt || post.lastAttemptAt || post.nextAttemptAt > post.createdAt) {
      const keys = new Set(eventAliasKeys(publisherDid, post));
      if (sourceOccurrence && sourceOccurrence !== post.sourceOccurrence) {
        for (const key of eventAliasKeys(publisherDid, { ...post, sourceOccurrence })) keys.add(key);
      }
      history.push({ ...post, identity, keys: [...keys] });
    }
  }
  return history;
}

async function candidatesFor(publisherDid: AtprotoDid, origin: string, now: number) {
  const earliest = new Date(now - DAY);
  const latest = new Date(now + HORIZON + DAY);
  const [local, community] = await Promise.all([
    db.select({
      id: Meetups.id, eventUri: Meetups.atEventUri, title: Meetups.title,
      adopted: Meetups.adopted, status: Meetups.status, promotedAt: BlueskyEventPosts.publishedAt,
      date: Meetups.date, time: Meetups.time, mode: Meetups.mode, city: Meetups.city, country: Meetups.country,
      lumaUrl: Meetups.lumaUrl, lumaStartsAt: Meetups.lumaStartsAt, lumaTimeZone: Meetups.lumaTimeZone,
      groupCity: Groups.city, groupCountry: Groups.country, timezone: Groups.timezone,
      groupName: Groups.name,
      groupPublisher: Groups.publisherDid, venue: Meetups.venue,
      sourceUrl: Meetups.atSourceUrl, sourceStartsAt: AtEvents.sourceStartsAt, indexedStart: AtEvents.startsAt, sourceAuthor: AtEvents.did,
    }).from(Meetups)
      .innerJoin(Groups, eq(Groups.id, Meetups.groupId))
      .leftJoin(AtEvents, eq(AtEvents.uri, Meetups.atEventUri))
      .leftJoin(BlueskyEventPosts, and(eq(BlueskyEventPosts.publisherDid, publisherDid),
        or(eq(BlueskyEventPosts.meetupId, Meetups.id), eq(BlueskyEventPosts.eventUri, Meetups.atEventUri),
          eq(BlueskyEventPosts.lumaUrl, Meetups.lumaUrl))))
      .where(and(publicGathering, eq(Groups.status, "active"),
        gte(Meetups.date, earliest), lte(Meetups.date, latest))),
    db.select({
      uri: AtEvents.uri, title: AtEvents.name, description: AtEvents.description, start: AtEvents.startsAt, sourceStart: AtEvents.sourceStartsAt,
      mode: AtEvents.mode, author: AtEvents.did,
      status: AtEvents.status, locations: AtEvents.locationJson, uris: AtEvents.urisJson,
    }).from(AtEvents)
      .leftJoin(Meetups, eq(Meetups.atEventUri, AtEvents.uri))
      .leftJoin(BlueskyEventPosts, and(eq(BlueskyEventPosts.publisherDid, publisherDid), eq(BlueskyEventPosts.eventUri, AtEvents.uri)))
      .where(and(eq(AtEvents.topical, true), isListedCommunityEvent(AtEvents.uri), isNull(Meetups.id), isNull(BlueskyEventPosts.publishedAt),
        gte(AtEvents.startsAt, earliest.toISOString().slice(0, 10)), lte(AtEvents.startsAt, latest.toISOString()))),
  ]);

  const candidates: PromotionCandidate[] = [];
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
      const identityDate = event.sourceStartsAt ?? event.indexedStart ?? localDay(startsAt, timeZone);
      const publisher = event.sourceAuthor ?? (event.eventUri && parseAtUri(event.eventUri)?.did) ?? event.groupPublisher ?? "";
      const venue = event.mode === "virtual" ? "Online" : venueKey(event.venue, event.city ?? event.groupCity, event.country ?? event.groupCountry);
      candidates.push({
        meetupId: event.id, eventUri: event.eventUri, lumaUrl,
        sourceOccurrence: sourceEventOccurrence([lumaUrl ?? event.sourceUrl ?? ""], event.sourceStartsAt ?? event.indexedStart ?? startsAt),
        identity: announcementIdentity(event.title, identityDate, publisher, venue),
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
    if (!isTechEventForPromotion(event.title, event.description)) continue;
    const uris = parseUris(event.uris);
    const lumaUrl = uris.map(({ uri }) => lumaEventUrl(uri)).find(Boolean) ?? null;
    if (lumaUrl && localLumaUrls.has(lumaUrl)) continue;
    const source = sourceAppName(uris);
    const sourceStart = event.sourceStart ?? event.start;
    candidates.push({
      meetupId: null, eventUri: event.uri, lumaUrl, title: event.title, startsAt: sourceStart, startsAtMs,
      sourceOccurrence: sourceEventOccurrence(uris.map(({ uri }) => uri), sourceStart),
      identity: announcementIdentity(event.title, sourceStart, event.author, communityVenue(event.locations, event.mode)),
      timeZone: communityEventTimeZone(sourceStart),
      place: event.mode === EventMode.virtual || event.mode === "virtual" ? "Online" : formatPlace(event.locations),
      attribution: source ? `Community event via ${source}` : "Community event",
      url: new URL(path, origin).href,
    });
  }
  return selectEventOccurrences(candidates);
}

function recentPromotion(publisherDid: AtprotoDid, now: Date) {
  const cutoff = new Date(now.getTime() - MIN_POST_INTERVAL);
  return db.select({ rkey: BlueskyEventPosts.rkey }).from(BlueskyEventPosts)
    .where(and(eq(BlueskyEventPosts.publisherDid, publisherDid),
      or(gt(BlueskyEventPosts.lastAttemptAt, cutoff), gt(BlueskyEventPosts.publishedAt, cutoff))))
    .limit(1);
}

async function claim(publisherDid: AtprotoDid, event: PromotionCandidate) {
  const now = new Date();
  // Unique source IDs coalesce an adoption, a network copy of a local listing,
  // or another record pointing to the same public Luma event.
  await db.insert(BlueskyEventPosts).values({
    rkey: TID.nextStr(), publisherDid, meetupId: event.meetupId, eventUri: event.eventUri,
    lumaUrl: event.lumaUrl, nextAttemptAt: now, createdAt: now,
    sourceOccurrence: event.sourceOccurrence,
    announcementIdentity: event.identity,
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
  // Checking the entire account in the same statement prevents overlapping
  // worker runs from each starting their own post.
  const [reserved] = await db.update(BlueskyEventPosts)
    .set({
      nextAttemptAt: new Date(now.getTime() + MIN_POST_INTERVAL),
      lastAttemptAt: now,
      announcementIdentity: rows[0].announcementIdentity ?? event.identity,
    })
    .where(and(eq(BlueskyEventPosts.rkey, rows[0].rkey), isNull(BlueskyEventPosts.publishedAt),
      lte(BlueskyEventPosts.nextAttemptAt, now), notExists(recentPromotion(publisherDid, now))))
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

  const now = new Date();
  const idle = { enabled: true, posted: 0, failed: 0 };
  if ((await recentPromotion(did, now)).length > 0) return idle;

  const history = await publicationHistory(did, now.getTime());
  const [events, savedAliases] = await Promise.all([
    candidatesFor(did, origin.origin, now.getTime()),
    db.select({ id: BlueskyEventAliases.id }).from(BlueskyEventAliases).where(eq(BlueskyEventAliases.publisherDid, did)),
  ]);
  const knownAliases = new Set(savedAliases.map(({ id }) => id));
  const learnedAliases = new Set<string>();
  const eligible: PromotionCandidate[] = [];
  for (const event of events) {
    const keys = eventAliasKeys(did, event);
    if (keys.some((key) => knownAliases.has(key))) continue;
    const posted = history.some((prior) => prior.publishedAt &&
      (keys.some((key) => prior.keys.includes(key)) || sameAnnouncement(event.identity, prior.identity)));
    if (posted) {
      for (const key of keys) learnedAliases.add(key);
      continue;
    }
    // An interrupted write may already have reached Bluesky. Retry the matching
    // reservation, while holding back any lookalike that would get a new key.
    const awaitingRetry = history.find((prior) => !prior.publishedAt && sameAnnouncement(event.identity, prior.identity));
    if (!awaitingRetry || keys.some((key) => awaitingRetry.keys.includes(key))) eligible.push(event);
  }
  const freshAliases = Array.from(learnedAliases, (id) => ({ id, publisherDid: did }));
  for (let start = 0; start < freshAliases.length; start += 100) {
    await db.insert(BlueskyEventAliases).values(freshAliases.slice(start, start + 100)).onConflictDoNothing();
  }

  for (const event of eligible) {
    if (eventAliasKeys(did, event).some((key) => learnedAliases.has(key))) continue;
    if (event.eventUri && await isCommunityEventHidden(event.eventUri)) continue;
    const post = await claim(did, event);
    if (!post) continue;
    try {
      const session = await loginBrand(did, password);
      // Reuse the same AT URI if the PDS accepted the post but the worker lost
      // its response before recording success.
      await pdsPut(session, `at://${did}/${BLUESKY_POST_NSID}/${post.rkey}`, blueskyEventPost(event, post.createdAt));
      await db.update(BlueskyEventPosts).set({ publishedAt: new Date() }).where(eq(BlueskyEventPosts.rkey, post.rkey));
      return { enabled: true, posted: 1, failed: 0 };
    } catch {
      console.warn("[bluesky-event-posts] Publication will retry for", post.rkey);
      return { enabled: true, posted: 0, failed: 1 };
    }
  }
  return idle;
}
