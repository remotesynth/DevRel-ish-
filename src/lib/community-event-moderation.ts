import { and, AtEvents, CommunityEventModeration, db, eq, Meetups, notExists } from "astro:db";
import { isValidDid, isValidRecordKey } from "@atproto/syntax";
import { EVENT_NSID } from "./atproto-records";
import { getRecord, parseAtUri } from "./atproto-repo";

export function eventModerationUri(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2_600) return null;
  const parts = parseAtUri(value);
  return parts && isValidDid(parts.did) && parts.collection === EVENT_NSID && isValidRecordKey(parts.rkey) ? value : null;
}

export function eventReportPath(uri: string): string {
  return `/events/report?${new URLSearchParams({ event: uri })}`;
}

export function isListedCommunityEvent(uri: typeof AtEvents.uri | typeof Meetups.atEventUri) {
  return notExists(db.select({ uri: CommunityEventModeration.uri }).from(CommunityEventModeration)
    .where(and(eq(CommunityEventModeration.uri, uri), eq(CommunityEventModeration.hidden, true))));
}

export async function isCommunityEventHidden(uri: string) {
  const [row] = await db.select({ hidden: CommunityEventModeration.hidden }).from(CommunityEventModeration)
    .where(eq(CommunityEventModeration.uri, uri));
  return row?.hidden ?? false;
}

export async function communityEventTitle(uri: string) {
  const [indexed] = await db.select({ title: AtEvents.name }).from(AtEvents).where(eq(AtEvents.uri, uri));
  if (indexed) return indexed.title;
  const [adopted] = await db.select({ title: Meetups.title }).from(Meetups)
    .where(and(eq(Meetups.atEventUri, uri), eq(Meetups.adopted, true)));
  if (adopted) return adopted.title;
  const record = await getRecord(uri);
  const name = record?.value.name;
  return typeof name === "string" && name.trim() ? name.trim().slice(0, 200) : null;
}
