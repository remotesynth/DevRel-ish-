import type { APIRoute } from "astro";
import { AtInactiveRepos, db, Meetups, Groups, eq } from "astro:db";
import { generateId } from "../../../lib/utils";
import { EVENT_NSID, gatheringModeFrom } from "../../../lib/atproto-records";
import { adoptedEventValues, readCalendarEvent, sourceEventStatus } from "../../../lib/adopted-event";
import { enqueueAdoptedGatheringClaim, reconcilePublicationOutbox } from "../../../lib/publication-outbox";
import { coerceToAtUri, getRecord, listRecords, parseAtUri } from "../../../lib/atproto-repo";

export const prerender = false;

/**
 * Bringing existing Atmosphere events into DevRel(ish).
 *
 * Smoke Signal, atmo.rsvp, and OpenMeet all write
 * `community.lexicon.calendar.event` into the *user's own repo*, so listing that
 * one collection returns their events no matter which app created them. No
 * per-app scraping, no API keys.
 *
 * Adoption never duplicates the event record. The existing record stays where it
 * is and keeps its at:// URI; we add a local row pointing at it plus a
 * `tech.devrelish.event.meta` linking it to the group. That's what the meta
 * record is for.
 */

export interface DiscoveredEvent {
  uri: string;
  cid: string;
  name: string;
  startsAt: string | null;
  description: string | null;
  mode: string;
  venue: string | null;
  city: string | null;
  country: string | null;
  cancelled: boolean;
  alreadyAdopted: boolean;
}

/** GET — list the calendar events already sitting in the organizer's repo. */
export const GET: APIRoute = async ({ locals }) => {
  if (!locals.user) return json({ error: "Unauthorized." }, 401);

  const records = await listRecords(locals.user.did, EVENT_NSID);
  const adopted = await adoptedUriSet();

  const events = records
    .map((r) => toDiscovered(r.uri, r.cid, r.value, adopted))
    .sort((a, b) => (b.startsAt ?? "").localeCompare(a.startsAt ?? ""));

  return json({ events });
};

/**
 * POST — adopt events into the caller's group.
 *
 * Body is either `{ uris: string[] }` (from the listing) or `{ url: string }`
 * for a pasted at:// URI or recognised app URL.
 */
export const POST: APIRoute = async ({ request, locals }) => {
  if (!locals.user) return json({ error: "Unauthorized." }, 401);

  const [group] = locals.user.groupId
    ? await db.select().from(Groups).where(eq(Groups.id, locals.user.groupId))
    : [];
  if (!group) return json({ error: "No group associated with your account." }, 403);

  let body: { uris?: unknown; url?: unknown };
  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid request body." }, 400);
  }

  let uris: string[] = [];

  if (typeof body.url === "string" && body.url.trim()) {
    const coerced = coerceToAtUri(body.url);
    if (!coerced) {
      return json(
        {
          error:
            "That doesn't look like an event we can read. Paste the event's at:// URI, " +
            "or a Smoke Signal event URL.",
        },
        400
      );
    }
    uris = [coerced];
  } else if (Array.isArray(body.uris)) {
    uris = body.uris.filter((u): u is string => typeof u === "string" && u.startsWith("at://"));
  }

  if (uris.length === 0) return json({ error: "No events selected." }, 400);
  if (uris.length > 50) return json({ error: "Import at most 50 events at a time." }, 400);

  const adopted = await adoptedUriSet();
  const results: Array<{ uri: string; ok: boolean; name?: string; error?: string }> = [];

  for (const uri of uris) {
    if (adopted.has(uri)) {
      results.push({ uri, ok: false, error: "Already on DevRel(ish)." });
      continue;
    }

    const parts = parseAtUri(uri);
    if (!parts || parts.collection !== EVENT_NSID) {
      results.push({ uri, ok: false, error: "Not a calendar event record." });
      continue;
    }

    const record = await getRecord(uri);
    if (!record) {
      results.push({ uri, ok: false, error: "Could not read that record." });
      continue;
    }
    const did = parseAtUri(record.uri)?.did;
    const [inactive] = did ? await db.select().from(AtInactiveRepos).where(eq(AtInactiveRepos.did, did)) : [];
    if (inactive || adopted.has(record.uri)) {
      results.push({ uri, ok: false, error: inactive ? "The source account is unavailable." : "Already on DevRel(ish)." });
      continue;
    }

    const event = readCalendarEvent(record.value);
    const snapshot = event && adoptedEventValues(event);
    if (!snapshot) {
      results.push({ uri, ok: false, error: "Event needs a name and a readable start time." });
      continue;
    }

    const meetupId = generateId();
    await db.insert(Meetups).values({
      id: meetupId,
      groupId: group.id,
      ...snapshot,
      atSourceCheckedAt: new Date(),
      // Point at the EXISTING record rather than writing a new one.
      atEventUri: record.uri,
      atEventCid: record.cid,
      adopted: true,
      createdAt: new Date(),
    });

    // The group publisher owns the claim record, and the durable queue waits
    // until the group itself has a public strong reference.
    const job = await enqueueAdoptedGatheringClaim(group.id, meetupId);
    await reconcilePublicationOutbox({ ids: [job], limit: 1 });

    adopted.add(record.uri);
    results.push({ uri, ok: true, name: snapshot.title });
  }

  return json({ results, imported: results.filter((r) => r.ok).length });
};

async function adoptedUriSet(): Promise<Set<string>> {
  const rows = await db.select({ uri: Meetups.atEventUri }).from(Meetups);
  return new Set(rows.map((r) => r.uri).filter((u): u is string => !!u));
}

function toDiscovered(
  uri: string,
  cid: string,
  value: Record<string, unknown>,
  adopted: Set<string>
): DiscoveredEvent {
  const event = readCalendarEvent(value);
  const snapshot = event && adoptedEventValues(event);

  return {
    uri,
    cid,
    name: event?.title ?? "Untitled event",
    startsAt: event?.start ?? null,
    description: event?.description ?? null,
    mode: gatheringModeFrom(event?.mode),
    venue: snapshot?.venue ?? null,
    city: snapshot?.city ?? null,
    country: snapshot?.country ?? null,
    cancelled: sourceEventStatus(event?.status ?? null) === "canceled",
    alreadyAdopted: adopted.has(uri),
  };
}

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
