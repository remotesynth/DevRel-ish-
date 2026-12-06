import ICAL from "ical.js";
import { Temporal } from "@js-temporal/polyfill";
import type { LumaDraft } from "./luma-import-types";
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

export function lumaCalendarUid(raw: string): string | null {
  return /^[a-z\d-]{1,100}@events\.lu(?:\.ma|ma\.com)$/i.test(raw) ? raw : null;
}

export class LumaInputError extends Error {}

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

export function parseLumaCalendar(text: string, groupZone: string, now = Date.now()) {
  let calendar: InstanceType<typeof ICAL.Component>;
  try {
    calendar = new ICAL.Component(ICAL.parse(text));
    if (calendar.name !== "vcalendar") throw new Error("Expected one VCALENDAR");
  } catch {
    throw new LumaInputError("This file is not a readable iCalendar calendar.");
  }

  const upcoming: Array<LumaDraft & { startMs: number; sequence: number }> = [];
  const withheld = new Map<string, number>();
  let unsupported = 0;
  for (const event of calendar.getAllSubcomponents("vevent")) {
    try {
      const status = textValue(event, "status").toUpperCase();
      const visibility = textValue(event, "class").toUpperCase();
      const uid = lumaCalendarUid(textValue(event, "uid"));
      const sequence = Number(event.getFirstPropertyValue("sequence")) || 0;
      if (status === "CANCELLED" || (visibility && visibility !== "PUBLIC")) {
        if (uid) withheld.set(uid, Math.max(sequence, withheld.get(uid) ?? 0));
        continue;
      }

      const startProperty = event.getFirstProperty("dtstart");
      const start = startProperty?.getFirstValue();
      if (!(start instanceof ICAL.Time)) throw new Error("Missing start");
      const tzid = startProperty?.getParameter("tzid");
      const startsAt = calendarInstant(start, tzid, groupZone);
      const timeZone = (typeof tzid === "string" && normalizeTimeZone(tzid)) || groupZone;
      const startSchedule = resolveLumaSchedule(startsAt, null, timeZone);
      if (startSchedule.endMs <= now) continue;

      const url = eventLink(event);
      const title = [...textValue(event, "summary")].slice(0, 100).join("");
      if (!uid || !url || !title || ["rrule", "rdate", "recurrence-id"].some((key) => event.hasProperty(key))) {
        throw new Error("Unsupported Luma entry");
      }

      const endProperty = event.getFirstProperty("dtend");
      const end = endProperty?.getFirstValue() ?? (event.hasProperty("duration") ? new ICAL.Event(event).endDate : null);
      if (end !== null && !(end instanceof ICAL.Time)) throw new Error("Invalid end");
      const endsAt = end ? calendarInstant(end, endProperty?.getParameter("tzid") ?? tzid, groupZone) : null;
      const schedule = resolveLumaSchedule(startsAt, endsAt, timeZone);
      const location = textValue(event, "location");
      upcoming.push({
        url, uid, title,
        startsAt: schedule.startsAt,
        endsAt: schedule.endsAt,
        timeZone: schedule.timeZone,
        mode: /^(?:https:\/\/|online\b)/i.test(location) ? "virtual" : "inperson",
        startMs: schedule.startMs,
        sequence,
      });
    } catch {
      unsupported++;
    }
  }

  const seenUids = new Set<string>();
  const seenUrls = new Set<string>();
  const events = upcoming.sort((a, b) => b.sequence - a.sequence)
    .filter(({ uid, url, sequence }) => {
      if (!uid || (withheld.get(uid) ?? -1) >= sequence || seenUids.has(uid) || seenUrls.has(url)) return false;
      seenUids.add(uid);
      seenUrls.add(url);
      return true;
    })
    .sort((a, b) => a.startMs - b.startMs)
    .map(({ startMs, sequence, ...event }) => event);

  return { events, unsupported };
}
