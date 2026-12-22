import { AtEvents, AtInactiveRepos, db, eq } from "astro:db";
import { readCalendarEvent } from "./adopted-event";
import { getRecord, parseAtUri } from "./atproto-repo";
import { isCommunityEventHidden } from "./community-event-moderation";

export async function readPublicCommunityEvent(uri: string) {
  const parts = parseAtUri(uri);
  if (!parts) return null;
  const [[inactive], hidden] = await Promise.all([
    db.select().from(AtInactiveRepos).where(eq(AtInactiveRepos.did, parts.did)),
    isCommunityEventHidden(uri),
  ]);
  if (inactive || hidden) return null;

  const [indexed] = await db.select().from(AtEvents).where(eq(AtEvents.uri, uri));
  if (indexed) return { ...indexed, liveFetched: false };
  const record = await getRecord(uri);
  const event = record && readCalendarEvent(record.value);
  return event && {
    name: event.title,
    description: event.description,
    startsAt: event.start,
    endsAt: event.end,
    locationJson: event.locations.length ? JSON.stringify(event.locations) : null,
    urisJson: event.uris.length ? JSON.stringify(event.uris) : null,
    mode: event.mode,
    status: event.status,
    liveFetched: true,
  };
}
