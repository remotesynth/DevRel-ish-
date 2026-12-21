import ICAL from "ical.js";
import { Temporal } from "@js-temporal/polyfill";
import { MAX_CALENDAR_BYTES, MOCK_LUMA_FEED_URL, type LumaDraft } from "./luma-import-types";
import { resolveLumaSchedule } from "./luma-schedule";
import { normalizeTimeZone } from "./timezone";

const EVENT_HOSTS = new Set(["luma.com", "www.luma.com", "lu.ma", "www.lu.ma"]);
const FEED_HOSTS = new Set(["api.lu.ma", "api.luma.com", "api2.luma.com"]);
const RESERVED_EVENT_PATHS = new Set(["calendar", "calendars", "discover", "home", "login", "signin", "terms"]);


function parseUrl(raw: string): URL | null {
  try {
    const url = new URL(raw.trim());
    return url.username || url.password || url.port ? null : url;
  } catch {
    return null;
  }
}

export function lumaEventUrl(raw: string): string | null {
  const url = parseUrl(raw);
  if (!url || url.protocol !== "https:" || !EVENT_HOSTS.has(url.hostname)) return null;
  const slug = /^\/([a-z\d][a-z\d_-]{0,99})\/?$/i.exec(url.pathname)?.[1];
  if (!slug || RESERVED_EVENT_PATHS.has(slug.toLowerCase())) return null;
  return `https://luma.com/${slug}`;
}

export function lumaCalendarUrl(raw: string): URL | null {
  const url = parseUrl(raw);
  if (!url || !["https:", "webcal:"].includes(url.protocol) || !FEED_HOSTS.has(url.hostname)) return null;
  if (url.pathname !== "/ics/get" || url.searchParams.get("entity") !== "calendar") return null;
  const id = url.searchParams.get("id");
  if (!id || !/^cal-[a-z\d]{1,64}$/i.test(id)) return null;
  if (url.searchParams.size !== 2) return null;
  return new URL(`https://api2.luma.com/ics/get?entity=calendar&id=${id}`);
}

export function lumaFeedUrl(raw: string): URL | null {
  if (import.meta.env?.DEV && raw.trim() === MOCK_LUMA_FEED_URL) return new URL(MOCK_LUMA_FEED_URL);
  return lumaCalendarUrl(raw);
}

export async function fetchLumaFeed(url: URL): Promise<string> {
  let response: Response;
  try {
    response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(8000), cache: "no-store" });
  } catch {
    throw new LumaFeedError("Could not reach the Luma calendar. Try again in a moment.");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new LumaFeedError("Luma could not return this calendar. Check the subscription link.");
  }
  return readLimitedText(response, MAX_CALENDAR_BYTES);
}

export function lumaCalendarUid(raw: string): string | null {
  return /^[a-z\d-]{1,100}@events\.lu(?:\.ma|ma\.com)$/i.test(raw) ? raw : null;
}

export class LumaInputError extends Error {}
export class LumaFeedError extends Error {}

export async function readLimitedText(response: Request | Response, limit: number): Promise<string> {
  if (Number(response.headers.get("Content-Length")) > limit) {
    throw new LumaInputError("This import is too large. Use a calendar file under 1 MB.");
  }
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > limit) {
        await reader.cancel().catch(() => {});
        throw new LumaInputError("This import is too large. Use a calendar file under 1 MB.");
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}

function textValue(event: InstanceType<typeof ICAL.Component>, property: string): string {
  const value = event.getFirstPropertyValue(property);
  return typeof value === "string" ? value.trim() : "";
}

function eventLink(event: InstanceType<typeof ICAL.Component>): string | null {
  const description = textValue(event, "description");
  const lumaFooter = /^Get up-to-date information at:\s*(https:\/\/\S+)/im.exec(description)?.[1];
  return lumaEventUrl(textValue(event, "url")) ?? (lumaFooter ? lumaEventUrl(lumaFooter) : null);
}

function calendarInstant(value: InstanceType<typeof ICAL.Time>, tzid: unknown, groupZone: string): string {
  if (value.isDate) return value.toString();
  if (value.zone !== ICAL.Timezone.localTimezone) return value.toJSDate().toISOString();
  const zone = typeof tzid === "string" ? normalizeTimeZone(tzid) : groupZone;
  if (!zone) throw new Error("Unsupported calendar timezone");
  return Temporal.PlainDateTime.from(value.toString()).toZonedDateTime(zone).toInstant().toString();
}

export type LumaFeedEntry =
  | { kind: "public"; sequence: number; event: LumaDraft; startsAtMs: number; previewUntilMs: number }
  | { kind: "private" | "canceled" | "unsupported"; sequence: number };

// Prefer a cancellation or private entry over a public copy of the same version.
const entryOrder = { unsupported: 0, public: 1, canceled: 2, private: 3 };

export function inspectLumaCalendar(text: string, groupZone: string) {
  let calendar: InstanceType<typeof ICAL.Component>;
  try {
    calendar = new ICAL.Component(ICAL.parse(text));
    if (calendar.name !== "vcalendar") throw new Error("Expected one VCALENDAR");
  } catch {
    throw new LumaInputError("This file is not a readable iCalendar calendar.");
  }

  const entries = new Map<string, LumaFeedEntry>();
  let unsupported = 0;
  for (const event of calendar.getAllSubcomponents("vevent")) {
    const uid = lumaCalendarUid(textValue(event, "uid"));
    const rawSequence = Number(event.getFirstPropertyValue("sequence"));
    const sequence = Number.isSafeInteger(rawSequence) && rawSequence >= 0 ? rawSequence : 0;
    try {
      if (!uid) throw new Error("Missing Luma UID");
      saveEntry(uid, readFeedEntry(event, uid, sequence, groupZone));
    } catch {
      unsupported++;
      if (uid) saveEntry(uid, { kind: "unsupported", sequence });
    }
  }
  return { entries, unsupported };

  function saveEntry(uid: string, entry: LumaFeedEntry) {
    const existing = entries.get(uid);
    if (!existing || entry.sequence > existing.sequence ||
      (entry.sequence === existing.sequence && entryOrder[entry.kind] > entryOrder[existing.kind])) {
      entries.set(uid, entry);
    }
  }
}

function readFeedEntry(
  event: InstanceType<typeof ICAL.Component>, uid: string, sequence: number, groupZone: string,
): LumaFeedEntry {
  const visibility = textValue(event, "class").toUpperCase();
  if (["rrule", "rdate", "recurrence-id"].some((key) => event.hasProperty(key))) {
    throw new Error("Unsupported recurrence");
  }
  if (visibility && visibility !== "PUBLIC") return { kind: "private", sequence };
  if (textValue(event, "status").toUpperCase() === "CANCELLED") return { kind: "canceled", sequence };

  const url = eventLink(event);
  const title = [...textValue(event, "summary")].slice(0, 100).join("");
  if (!url || !title) throw new Error("Missing Luma listing details");
  const startProperty = event.getFirstProperty("dtstart");
  const start = startProperty?.getFirstValue();
  if (!(start instanceof ICAL.Time)) throw new Error("Missing start");
  const tzid = startProperty?.getParameter("tzid");
  const startsAt = calendarInstant(start, tzid, groupZone);
  const timeZone = (typeof tzid === "string" && normalizeTimeZone(tzid)) || groupZone;
  const endProperty = event.getFirstProperty("dtend");
  const end = endProperty?.getFirstValue() ?? (event.hasProperty("duration") ? new ICAL.Event(event).endDate : null);
  if (end !== null && !(end instanceof ICAL.Time)) throw new Error("Invalid end");
  const endsAt = end ? calendarInstant(end, endProperty?.getParameter("tzid") ?? tzid, groupZone) : null;
  const schedule = resolveLumaSchedule(startsAt, endsAt, timeZone);
  return {
    kind: "public", sequence, startsAtMs: schedule.startMs,
    previewUntilMs: start.isDate ? resolveLumaSchedule(startsAt, null, timeZone).endMs : schedule.startMs,
    event: {
      url, uid, title, startsAt: schedule.startsAt, endsAt: schedule.endsAt, timeZone: schedule.timeZone,
      mode: /^(?:https:\/\/|online\b)/i.test(textValue(event, "location")) ? "virtual" : "inperson",
    },
  };
}

export function parseLumaCalendar(text: string, groupZone: string, now = Date.now()) {
  const { entries, unsupported } = inspectLumaCalendar(text, groupZone);
  const seenUrls = new Set<string>();
  const events = [...entries.values()]
    .filter((entry) => entry.kind === "public")
    .filter((entry) => entry.previewUntilMs > now)
    .sort((a, b) => b.sequence - a.sequence)
    .filter(({ event }) => {
      if (seenUrls.has(event.url)) return false;
      seenUrls.add(event.url);
      return true;
    })
    .sort((a, b) => a.startsAtMs - b.startsAtMs)
    .map(({ event }) => event);

  return { events, unsupported };
}
