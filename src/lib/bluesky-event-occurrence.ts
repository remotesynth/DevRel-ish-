import { lumaEventUrl } from "./luma-import";

const TRACKING_PARAMS = /^(?:utm_.+|fbclid|gclid|mc_cid|mc_eid)$/i;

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
