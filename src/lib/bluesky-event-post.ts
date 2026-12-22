import { Buffer } from "node:buffer";
import { isAtprotoDid } from "@atproto/oauth-client-node";
import { atEventPath } from "./at-events";
import { EVENT_NSID } from "./atproto-records";
import { parseAtUri } from "./atproto-repo";
import { isAllDayDate } from "./luma-schedule";

export const BLUESKY_POST_NSID = "app.bsky.feed.post";
const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });

export type EventPostCandidate = {
  meetupId: string | null;
  eventUri: string | null;
  lumaUrl: string | null;
  sourceOccurrence?: string | null;
  title: string;
  startsAt: string;
  startsAtMs: number;
  timeZone: string;
  place: string;
  attribution: string;
  url: string;
};

function shortText(input: string, limit: number) {
  const clean = input.replace(/[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu, " ").replace(/\s+/g, " ").trim();
  let result = "";
  let count = 0;
  for (const { segment } of segmenter.segment(clean)) {
    if (++count >= limit || Buffer.byteLength(result + segment, "utf8") >= limit * 4) {
      return result.trimEnd() + "…";
    }
    result += segment;
  }
  return result;
}

export function communityEventPath(uri: string) {
  const parts = parseAtUri(uri);
  if (!parts || !isAtprotoDid(parts.did) || parts.collection !== EVENT_NSID ||
      !/^[a-zA-Z0-9._~:-]{1,512}$/.test(parts.rkey) || parts.rkey === "." || parts.rkey === ".." ||
      uri !== `at://${parts.did}/${parts.collection}/${parts.rkey}`) return null;
  return atEventPath(uri);
}

export function communityEventTimeZone(startsAt: string): string {
  const offset = /[+-](?:[01]\d|2[0-3]):[0-5]\d$/.exec(startsAt)?.[0];
  return offset ?? "UTC";
}

export function isUpcomingPublicEvent(startsAtMs: number, status: string | null, now: number, horizon: number) {
  const state = status?.split("#").at(-1)?.trim().toLowerCase();
  return startsAtMs > now && startsAtMs <= horizon &&
    state !== "cancelled" && state !== "canceled" && state !== "postponed";
}

export function blueskyEventPost(event: EventPostCandidate, createdAt: Date) {
  const allDay = isAllDayDate(event.startsAt);
  const date = new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: allDay ? "UTC" : event.timeZone,
    ...(allDay ? {} : { hour: "numeric", minute: "2-digit", timeZoneName: "short" }),
  }).format(new Date(allDay ? event.startsAt : event.startsAtMs));
  const when = allDay ? `${date} · All day` : date;
  const details = [when, shortText(event.place, 48)].filter(Boolean).join(" · ");
  const linkLabel = "Event details";
  const prefix = [shortText(event.title, 110), details, shortText(event.attribution, 50)].filter(Boolean).join("\n") + "\n";

  return {
    text: prefix + linkLabel,
    createdAt: createdAt.toISOString(),
    facets: [{
      index: { byteStart: Buffer.byteLength(prefix), byteEnd: Buffer.byteLength(prefix + linkLabel) },
      features: [{ $type: "app.bsky.richtext.facet#link", uri: event.url }],
    }],
  };
}
