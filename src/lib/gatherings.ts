// Publishing gatherings to the dedicated group publisher's PDS.
//
// This lives here because four call sites need it: the two API routes and the
// two dashboard pages. Until this module existed only the API routes wrote to
// the PDS — and nothing in the UI called them — so gatherings created through
// the dashboard never reached the network at all.

import { db, Meetups, Groups, eq } from "astro:db";
import { isValidTid } from "@atproto/syntax";
import { pdsPut } from "./atproto-pds";
import { ownedRecordKey } from "./atproto-repo";
import { reserveRepoRecordKey } from "./repo-record-keys";
import { getGroupPublisher } from "./group-publisher";
import { lumaEventInstant } from "./luma-schedule";
import {
  EVENT_NSID,
  EVENT_META_NSID,
  EventStatus,
  buildAddress,
  buildCalendarEvent,
  buildEndsAt,
  buildStartsAt,
  buildUriLocation,
  eventModeFor,
  gatheringUrl,
} from "./atproto-records";

export { normalizeMode, normalizeJoinUrl, resolveLocation, resolveCapacity, GATHERING_MODES } from "./gathering-input";
export type { Mode } from "./gathering-input";

type GatheringRow = typeof Meetups.$inferSelect;
type GroupRow = typeof Groups.$inferSelect;

/**
 * The `community.lexicon.calendar.event` body for a gathering.
 *
 * A gathering can carry its own city/country (a group's meetup at a conference,
 * say), so those win over the group's home location when present.
 */
function eventRecordFor(meetup: GatheringRow, group: GroupRow) {
  const url = gatheringUrl(meetup.id);
  const online = meetup.mode === "virtual" || meetup.mode === "hybrid";
  const lumaZone = meetup.lumaTimeZone ?? group.timezone;

  return buildCalendarEvent({
    name: meetup.title,
    description: meetup.description,
    startsAt: meetup.lumaStartsAt ? lumaEventInstant(meetup.lumaStartsAt, lumaZone) : buildStartsAt(meetup.date, meetup.time, group.timezone),
    endsAt: meetup.lumaStartsAt
      ? meetup.lumaEndsAt && lumaEventInstant(meetup.lumaEndsAt, lumaZone)
      : buildEndsAt(meetup.date, meetup.time, meetup.endTime, group.timezone),
    createdAt: meetup.createdAt.toISOString(),
    // A virtual gathering has no address to publish; a hybrid one has both.
    location: meetup.venue
      ? buildAddress({
          name: meetup.venue,
          street: meetup.address,
          locality: meetup.city ?? group.city,
          region: group.region,
          country: meetup.country ?? group.country,
        })
      : null,
    // Deliberately the RSVP page, not meetup.joinUrl — see buildUriLocation.
    uriLocation: online ? buildUriLocation(meetup.lumaUrl ?? url, meetup.lumaUrl ? "Event details on Luma" : "Online — RSVP for the joining link") : null,
    mode: eventModeFor(meetup.mode),
    canonicalUrl: url,
    registrationUrl: meetup.lumaUrl ? { uri: meetup.lumaUrl, name: "Register on Luma" } : null,
    status: meetup.status === "canceled" ? EventStatus.cancelled : EventStatus.scheduled,
    rsvpExpected: !meetup.lumaUrl && meetup.status !== "canceled",
  });
}

/** The DevRel(ish) extension record: which group this event belongs to, plus capacity. */
function metaRecordFor(
  meetup: GatheringRow,
  group: GroupRow,
  event: { uri: string; cid: string }
) {
  return {
    event: { uri: event.uri, cid: event.cid },
    group: { uri: group.atUri!, cid: group.atCid! },
    // The lexicon says to omit capacity for unlimited, so a null must not be
    // written through as a null.
    ...(meetup.capacity != null ? { capacity: meetup.capacity } : {}),
    ...(meetup.eventContext ? { eventContext: meetup.eventContext } : {}),
    createdAt: meetup.createdAt.toISOString(),
  };
}

export async function reconcileGatheringPublication(meetup: GatheringRow, group: GroupRow): Promise<void> {
  if (meetup.adopted) return;
  if (!group.publisherDid) throw new Error("The group publisher account is not connected");

  const session = await getGroupPublisher(group);
  const existingEventKey = ownedRecordKey(meetup.atEventUri, session.did, EVENT_NSID);
  const key = existingEventKey ?? (await reserveRepoRecordKey(session.did, EVENT_NSID, meetup.id)).rkey;
  const eventUri = `at://${session.did}/${EVENT_NSID}/${key}`;
  const event = await pdsPut(session, eventUri, eventRecordFor(meetup, group), existingEventKey ? meetup.atEventCid : null);
  await db.update(Meetups).set({ atEventUri: event.uri, atEventCid: event.cid }).where(eq(Meetups.id, meetup.id));

  if (group.atUri && group.atCid) {
    const existingMetaKey = ownedRecordKey(meetup.atMetaUri, session.did, EVENT_META_NSID);
    const metaKey = existingMetaKey ?? (isValidTid(key)
      ? key
      : (await reserveRepoRecordKey(session.did, EVENT_META_NSID, meetup.id)).rkey);
    const metaUri = `at://${session.did}/${EVENT_META_NSID}/${metaKey}`;
    const meta = await pdsPut(session, metaUri, metaRecordFor(meetup, group, event), existingMetaKey ? meetup.atMetaCid : null);
    await db.update(Meetups).set({ atMetaUri: meta.uri, atMetaCid: meta.cid }).where(eq(Meetups.id, meetup.id));
  }
}
