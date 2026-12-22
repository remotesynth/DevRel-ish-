import { isValidDatetime } from "@atproto/syntax";
import { EventStatus, gatheringModeFrom } from "./atproto-records";

function cleanString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function readInstant(value: unknown): string | null {
  const text = cleanString(value);
  if (!text || !isValidDatetime(text)) return null;
  const date = new Date(text);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/** Extract known event fields while tolerating newer fields, tokens and location types. */
export function readCalendarEvent(record: Record<string, unknown>) {
  const title = cleanString(record.name);
  if (!title) return null;
  return {
    title,
    description: cleanString(record.description),
    start: readInstant(record.startsAt),
    end: readInstant(record.endsAt),
    mode: cleanString(record.mode),
    status: cleanString(record.status),
    createdAt: readInstant(record.createdAt),
    locations: Array.isArray(record.locations) ? record.locations.filter(isObject) : [],
    uris: Array.isArray(record.uris) ? record.uris.filter(isObject) : [],
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function sourceEventStatus(status: string | null) {
  if (status === EventStatus.cancelled || status === "cancelled" || status === "canceled") return "canceled";
  if (status === EventStatus.postponed || status === "postponed") return "unavailable";
  return "active";
}

export function adoptedEventValues(event: NonNullable<ReturnType<typeof readCalendarEvent>>) {
  if (!event.start) return null;
  const mode = gatheringModeFrom(event.mode);
  const location = mode === "virtual" ? undefined : event.locations.find((loc) => loc.$type !== "community.lexicon.calendar.event#uri" && (loc.name || loc.locality || loc.city || loc.country));
  const end = event.end && event.end > event.start ? event.end : null;
  const urls = event.uris.map(({ uri }) => cleanString(uri));
  const url = urls.find((uri) => {
    try {
      const parsed = new URL(uri ?? "");
      return ["http:", "https:"].includes(parsed.protocol) && !parsed.username && !parsed.password && parsed.hostname !== "devrelish.tech";
    } catch {
      return false;
    }
  });

  return {
    title: event.title.slice(0, 200),
    description: event.description ?? "",
    date: new Date(event.start),
    time: event.start.slice(11, 16),
    endTime: end?.slice(11, 16) ?? null,
    mode,
    venue: mode === "virtual" ? null : cleanString(location?.name) ?? "See event details",
    address: cleanString(location?.street),
    city: cleanString(location?.locality) ?? cleanString(location?.city),
    country: cleanString(location?.country),
    status: sourceEventStatus(event.status),
    atSourceEndsAt: end,
    atSourceUrl: url ?? null,
  };
}
