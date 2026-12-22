import { and, AtRsvps, db, eq } from "astro:db";
import { isGoing } from "./at-events";
import { RSVP_NSID, RsvpStatus } from "./atproto-records";
import { pdsPut } from "./atproto-repo";
import type { PdsSession } from "./atproto-pds";
import { reserveRepoRecordKey } from "./repo-record-keys";

export async function publishGoingRsvp(session: PdsSession, event: { uri: string; cid: string }): Promise<void> {
  const responses = await db.select({ status: AtRsvps.status }).from(AtRsvps)
    .where(and(eq(AtRsvps.did, session.did), eq(AtRsvps.eventUri, event.uri)));
  if (responses.some(({ status }) => isGoing(status))) return;
  const { rkey, createdAt } = await reserveRepoRecordKey(session.did, RSVP_NSID, event.uri);
  await pdsPut(session, `at://${session.did}/${RSVP_NSID}/${rkey}`, {
    subject: event,
    status: RsvpStatus.going,
    createdAt: createdAt.toISOString(),
  });
}
