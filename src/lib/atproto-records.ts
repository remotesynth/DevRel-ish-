import { Temporal } from "@js-temporal/polyfill";
import { normalizeTimeZone } from "./timezone";

// Builders for the community lexicon records DevRel(ish) publishes.
//
// These live in one place because the same records are written from several
// routes, and because getting the field names exactly right is what makes the
// records usable by other Atmosphere apps rather than merely well-formed.
//
// Schemas: https://tangled.org/lexicon.community/lexicons

export const EVENT_NSID = "community.lexicon.calendar.event";
export const RSVP_NSID = "community.lexicon.calendar.rsvp";
export const ADDRESS_NSID = "community.lexicon.location.address";
export const GROUP_NSID = "tech.devrelish.group";
export const EVENT_META_NSID = "tech.devrelish.event.meta";
export const MEMBERSHIP_NSID = "tech.devrelish.membership";

export const MembershipRole = {
  member: "tech.devrelish.membership#member",
  organizer: "tech.devrelish.membership#organizer",
} as const;

export const EVENT_URI_NSID = "community.lexicon.calendar.event#uri";

export const EventMode = {
  inperson: "community.lexicon.calendar.event#inperson",
  virtual: "community.lexicon.calendar.event#virtual",
  hybrid: "community.lexicon.calendar.event#hybrid",
} as const;

export type EventModeValue = (typeof EventMode)[keyof typeof EventMode];

/** The three values an organizer picks between, as stored in Meetups.mode. */
export type GatheringMode = "inperson" | "virtual" | "hybrid";

export function eventModeFor(mode: string | null | undefined): EventModeValue {
  return EventMode[(mode ?? "inperson") as GatheringMode] ?? EventMode.inperson;
}

/** The reverse: a mode token from someone else's record, as we store it. */
export function gatheringModeFrom(token: unknown): GatheringMode {
  const match = Object.entries(EventMode).find(([, v]) => v === token);
  return (match?.[0] as GatheringMode) ?? "inperson";
}

export const EventStatus = {
  planned: "community.lexicon.calendar.event#planned",
  scheduled: "community.lexicon.calendar.event#scheduled",
  rescheduled: "community.lexicon.calendar.event#rescheduled",
  cancelled: "community.lexicon.calendar.event#cancelled",
  postponed: "community.lexicon.calendar.event#postponed",
} as const;

export type EventStatusValue = (typeof EventStatus)[keyof typeof EventStatus];

export const RsvpStatus = {
  going: "community.lexicon.calendar.rsvp#going",
  interested: "community.lexicon.calendar.rsvp#interested",
  notgoing: "community.lexicon.calendar.rsvp#notgoing",
} as const;

export type RsvpStatusValue = (typeof RsvpStatus)[keyof typeof RsvpStatus];

export interface AddressInput {
  name?: string | null;
  street?: string | null;
  locality?: string | null; // city
  region?: string | null;   // state / province
  country?: string | null;
  postalCode?: string | null;
}

export interface AddressRecord {
  $type: typeof ADDRESS_NSID;
  country: string;
  name?: string;
  street?: string;
  locality?: string;
  region?: string;
  postalCode?: string;
}

export interface UriLocation {
  $type: typeof EVENT_URI_NSID;
  uri: string;
  name?: string;
}

/**
 * Build a `community.lexicon.calendar.event#uri` location.
 *
 * This is how an online gathering says *where* it is to the rest of the
 * network. Note what we point it at: the DevRel(ish) RSVP page, never the
 * meeting link itself. The link is attendee-only, and a PDS record is public
 * the moment it's written — putting it here would hand it to anyone reading
 * the firehose.
 */
export function buildUriLocation(uri: string, name?: string): UriLocation | null {
  if (!uri) return null;
  return name ? { $type: EVENT_URI_NSID, uri, name } : { $type: EVENT_URI_NSID, uri };
}

/**
 * Build a `community.lexicon.location.address`.
 *
 * `country` is the only REQUIRED field in the lexicon, so an address without
 * one is not a valid address — we return null rather than emit a record other
 * apps will reject. Note the field names: the lexicon says `locality` (not
 * `city`) and `region` (not `state`).
 */
const regionNames = new Intl.DisplayNames("en", { type: "region", fallback: "none" });
let regionsByName: Map<string, string> | undefined;

function countryCode(input: string | null | undefined): string | null {
  const country = input?.trim();
  if (!country) return null;
  const upper = country.toUpperCase();
  if (upper === "UK") return "GB";
  if (upper === "USA" || upper === "UNITED STATES OF AMERICA") return "US";
  if (/^[A-Z]{2}$/.test(upper)) return regionNames.of(upper) ? upper : null;
  if (!regionsByName) {
    regionsByName = new Map();
    for (const a of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") {
      for (const b of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") {
        const code = a + b;
        const name = regionNames.of(code)?.toLowerCase();
        if (name && !regionsByName.has(name)) regionsByName.set(name, code);
      }
    }
  }
  return regionsByName.get(country.toLowerCase()) ?? null;
}

export function buildAddress(input: AddressInput): AddressRecord | null {
  const country = countryCode(input.country);
  if (!country) return null;

  const address: AddressRecord = { $type: ADDRESS_NSID, country };
  if (input.name?.trim()) address.name = input.name.trim();
  if (input.street?.trim()) address.street = input.street.trim();
  if (input.locality?.trim()) address.locality = input.locality.trim();
  if (input.region?.trim()) address.region = input.region.trim();
  if (input.postalCode?.trim()) address.postalCode = input.postalCode.trim();
  return address;
}

/**
 * Combine a stored civil date and wall-clock time in an IANA timezone into an
 * instant. ATProto event records use absolute datetimes, so emitting UTC here
 * preserves an organizer's local start time for every attendee.
 */
export function buildStartsAt(date: Date, timeStr: string, timeZone: string): string {
  const zone = normalizeTimeZone(timeZone);
  if (!zone) throw new Error("A valid IANA timezone is required to publish an event");
  const [hour, minute] = timeStr.split(":").map(Number);
  const day = Temporal.PlainDate.from({
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
  });
  return day
    .toZonedDateTime({ timeZone: zone, plainTime: new Temporal.PlainTime(hour, minute) })
    .toInstant()
    .toString({ smallestUnit: "millisecond" });
}

/**
 * An end time at or before the start time means the event runs past midnight,
 * so it belongs to the following day.
 */
export function buildEndsAt(
  date: Date,
  startTime: string,
  endTime: string | null | undefined,
  timeZone: string
): string | null {
  if (!endTime) return null;
  const day = new Date(date);
  if (endTime <= startTime) day.setUTCDate(day.getUTCDate() + 1);
  return buildStartsAt(day, endTime, timeZone);
}

export interface EventUri {
  uri: string;
  name?: string;
}

export interface CalendarEventInput {
  name: string;
  description: string;
  startsAt: string;             // ISO datetime
  endsAt?: string | null;       // ISO datetime
  createdAt: string;            // ISO datetime
  location?: AddressRecord | null;
  /** Where an online gathering points — the RSVP page, never the meeting link. */
  uriLocation?: UriLocation | null;
  /** Canonical DevRel(ish) page for this event — how other apps link back. */
  canonicalUrl?: string | null;
  registrationUrl?: EventUri | null;
  mode?: string;
  status?: EventStatusValue;
  rsvpExpected?: boolean;
}

/**
 * Build a `community.lexicon.calendar.event`.
 *
 * The optional fields matter more than they look. Without `uris`, an app that
 * surfaces this event has no URL to send people to. Without `status`, there is
 * no way to tell the network the event was cancelled.
 */
export function buildCalendarEvent(input: CalendarEventInput): Record<string, unknown> {
  const record: Record<string, unknown> = {
    name: input.name,
    description: input.description,
    startsAt: input.startsAt,
    createdAt: input.createdAt,
    mode: input.mode ?? EventMode.inperson,
    status: input.status ?? EventStatus.scheduled,
    rsvpExpected: input.rsvpExpected ?? true,
  };

  if (input.endsAt) record.endsAt = input.endsAt;
  const locations = [input.location, input.uriLocation].filter(Boolean);
  if (locations.length > 0) record.locations = locations;
  const uris: EventUri[] = [];
  if (input.registrationUrl) uris.push(input.registrationUrl);
  if (input.canonicalUrl) uris.push({ uri: input.canonicalUrl, name: input.registrationUrl ? "DevRel(ish) listing" : "RSVP on DevRel(ish)" });
  if (uris.length > 0) record.uris = uris;

  return record;
}

/**
 * Absolute URL of a gathering's public page — used for the event record's `uris`.
 *
 * Deliberately built from PUBLIC_URL rather than the incoming request origin:
 * this URL is published to the network, so it has to be the canonical site, not
 * whatever preview deploy happened to serve the write.
 */
export function gatheringUrl(gatheringId: string): string {
  const siteUrl = import.meta.env.PUBLIC_URL ?? process.env.PUBLIC_URL;
  if (!siteUrl && !import.meta.env.DEV) {
    throw new Error("PUBLIC_URL must be configured before publishing gathering records");
  }
  return new URL(`/gatherings/${gatheringId}/rsvp`, siteUrl).toString();
}
