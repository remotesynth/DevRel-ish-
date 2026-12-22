import type { APIRoute } from "astro";
import { db, Meetups, Groups } from "astro:db";
import { eq } from "astro:db";
import { eventEnd } from "../../../lib/utils";
import { isAllDayDate } from "../../../lib/luma-schedule";
import { canViewGathering } from "../../../lib/gathering-visibility";

export const prerender = false;

export const GET: APIRoute = async ({ params, url }) => {
  const { gatheringId } = params;
  if (!gatheringId) return new Response("Not found", { status: 404 });

  const [meetup] = await db.select().from(Meetups).where(eq(Meetups.id, gatheringId));
  if (!meetup || !await canViewGathering(meetup)) return new Response("Not found", { status: 404 });

  const [group] = await db.select().from(Groups).where(eq(Groups.id, meetup.groupId));
  if (!group || group.status !== "active") return new Response("Not found", { status: 404 });

  const ics = buildICS(meetup, group, url.origin);

  return new Response(ics, {
    headers: {
      "Content-Type": "text/calendar;charset=utf-8",
      "Content-Disposition": `attachment; filename="devrelish-${meetup.id}.ics"`,
      "Cache-Control": "no-store",
    },
  });
};

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/**
 * Build an ICS local datetime. The event uses the group's IANA TZID so calendar
 * applications can convert it to each attendee's local timezone.
 */
function floatingDT(date: Date, time: string): string {
  const [hh, mm] = time.split(":").map(Number);
  // Use UTC date components because AstroDB stores dates at midnight UTC.
  const y = date.getUTCFullYear();
  const mo = pad(date.getUTCMonth() + 1);
  const d = pad(date.getUTCDate());
  return `${y}${mo}${d}T${pad(hh)}${pad(mm)}00`;
}

function escapeICS(s: string): string {
  // Per RFC 5545: escape backslash, semicolons, commas, then fold long lines
  return s
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\n/g, "\\n");
}

/** Fold lines longer than 75 octets per RFC 5545 §3.1 */
function foldLine(line: string): string {
  if (line.length <= 75) return line;
  const chunks: string[] = [];
  chunks.push(line.slice(0, 75));
  let i = 75;
  while (i < line.length) {
    chunks.push(" " + line.slice(i, i + 74));
    i += 74;
  }
  return chunks.join("\r\n");
}

function buildICS(
  meetup: typeof Meetups.$inferSelect,
  group: { name: string; slug: string; timezone: string },
  origin: string
): string {
  const end = eventEnd(meetup.date, meetup.time, meetup.endTime);

  function dateProperty(key: string, sourceDate: string | null, fallbackDate: Date, fallbackTime: string): string | null {
    if (sourceDate) {
      if (isAllDayDate(sourceDate)) return `${key};VALUE=DATE:${sourceDate.replaceAll("-", "")}`;
      const utc = new Date(sourceDate).toISOString().replace(/[-:]|\.\d{3}/g, "");
      return `${key}:${utc}`;
    }
    if (meetup.lumaUrl || meetup.adopted) return null;
    return `${key};TZID=${group.timezone}:${floatingDT(fallbackDate, fallbackTime)}`;
  }

  // This endpoint is public, so an online gathering's joining link stays out of
  // the file — attendees get it on the gathering page instead.
  const location = [meetup.venue, meetup.address].filter(Boolean).join(", ") || (meetup.lumaUrl ? "See Luma" : "Online");
  const eventUrl = meetup.lumaUrl ?? `${origin}/gatherings/${meetup.id}/rsvp`;
  const description = `${meetup.description}\n\n${meetup.adopted ? "Listed by" : "Hosted by"} ${group.name}\nMore info: ${eventUrl}`;

  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//DevRel(ish)//devrelish.tech//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-TIMEZONE:${meetup.adopted ? "UTC" : meetup.lumaTimeZone ?? group.timezone}`,
    "BEGIN:VEVENT",
    dateProperty("DTSTART", meetup.adopted ? meetup.date.toISOString() : meetup.lumaStartsAt, meetup.date, meetup.time),
    dateProperty("DTEND", meetup.adopted ? meetup.atSourceEndsAt : meetup.lumaEndsAt, end.date, end.time),
    meetup.status === "canceled" ? "STATUS:CANCELLED" : null,
    `SUMMARY:${escapeICS(meetup.title)}`,
    `DESCRIPTION:${escapeICS(description)}`,
    `LOCATION:${escapeICS(location)}`,
    `URL:${eventUrl}`,
    `UID:${meetup.id}@devrelish.tech`,
    "END:VEVENT",
    "END:VCALENDAR",
  ];

  return lines.filter((line): line is string => line !== null).map(foldLine).join("\r\n");
}
