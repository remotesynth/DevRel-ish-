import { lumaEventUrl } from "./luma-import";

const TRACKING_PARAMS = /^(?:utm_.+|fbclid|gclid|mc_cid|mc_eid)$/i;

export interface AnnouncementIdentity {
  title: string;
  day: string;
  organizer: string;
  place: string;
}

function normalizedText(text: string) {
  return text.normalize("NFKD").toLowerCase().replace(/\p{M}/gu, "").replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

export function announcementIdentity(title: string, date: string, organizer: string, place: string): AnnouncementIdentity | null {
  const day = /^\d{4}-\d{2}-\d{2}/.exec(date)?.[0];
  const normalizedTitle = normalizedText(title);
  return day && normalizedTitle ? { title: normalizedTitle, day, organizer, place: normalizedText(place) } : null;
}

/** Compare what the feed would promote, ignoring the time and ticket link. */
export function sameAnnouncement(a: AnnouncementIdentity | null, b: AnnouncementIdentity | null) {
  if (!a || !b || a.title !== b.title || a.day !== b.day) return false;
  if (a.place && b.place && a.place !== b.place) return false;
  if (a.organizer && a.organizer === b.organizer) return true;
  return a.place === b.place && a.place !== "online" && a.place.length > 6;
}

export function eventAliasKeys(publisherDid: string, event: {
  meetupId: string | null;
  eventUri: string | null;
  lumaUrl: string | null;
  sourceOccurrence?: string | null;
}) {
  return [
    ["meetup", event.meetupId], ["record", event.eventUri],
    ["luma", event.lumaUrl], ["source", event.sourceOccurrence],
  ].filter(([, value]) => !!value).map(([kind, value]) => JSON.stringify([publisherDid, kind, value]));
}

/** Event links may be shared by a series. Keep occurrence query parameters and the local date. */
export function sourceEventOccurrence(links: string[], startsAt: string): string | null {
  const startDate = /^\d{4}-\d{2}-\d{2}/.exec(startsAt)?.[0];
  if (!startDate) return null;

  for (const link of links) {
    const luma = lumaEventUrl(link);
    if (luma) return luma;
  }
  for (const link of links) {
    try {
      const url = new URL(link);
      if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.port) continue;
      const host = url.hostname.replace(/^www\./, "");
      if (host === "devrelish.tech") continue;
      if (host === "meetup.com") {
        const id = /^\/(?:[^/]+\/)?events\/([a-z\d]+)\/?$/i.exec(url.pathname)?.[1];
        if (id) return `https://www.meetup.com/events/${id}`;
        continue;
      }
      const path = url.pathname.replace(/\/+$/, "");
      if (host === "ticketmaster.com") {
        const id = /\/event\/([a-z\d]+)$/i.exec(path)?.[1];
        if (id) return `https://www.ticketmaster.com/event/${id.toUpperCase()}`;
      }
      if (!/\/events?\/[^/]+/i.test(path)) continue;
      for (const name of Array.from(url.searchParams.keys())) {
        if (TRACKING_PARAMS.test(name)) url.searchParams.delete(name);
      }
      url.searchParams.sort();
      return `https://${host}${path}${url.search}|${startDate}`;
    } catch {
      // A record can carry links that are unrelated to its public event page.
    }
  }
  return null;
}

export function selectEventOccurrences<T extends { sourceOccurrence?: string | null; startsAt: string; startsAtMs: number }>(events: T[]): T[] {
  const selected: T[] = [];
  const byOccurrence = new Map<string, T>();
  for (const event of events) {
    const key = event.sourceOccurrence;
    if (!key) {
      selected.push(event);
      continue;
    }
    const current = byOccurrence.get(key);
    // Some calendars expose a date-only placeholder alongside the timed entry.
    if (!current || (isMidnight(current.startsAt) && !isMidnight(event.startsAt))) {
      byOccurrence.set(key, event);
    }
  }
  return [...selected, ...byOccurrence.values()].sort((a, b) => a.startsAtMs - b.startsAtMs);
}

function isMidnight(startsAt: string) {
  return startsAt.length === 10 || /T00:00(?::00(?:\.0+)?)?(?:Z|[+-]|$)/i.test(startsAt);
}
