import type { APIRoute } from "astro";
import { and, db, eq, Groups, inArray, Meetups } from "astro:db";
import { formatPlace, isCancelled, sourceAppName, parseUris } from "../../lib/at-events";
import { EventMode } from "../../lib/atproto-records";
import { eventModerationUri } from "../../lib/community-event-moderation";
import { renderEventPreview } from "../../lib/event-preview-image";
import { canViewGathering } from "../../lib/gathering-visibility";
import { isAllDayDate } from "../../lib/luma-schedule";
import { readPublicCommunityEvent } from "../../lib/public-community-event";
import { formatDate, formatTime } from "../../lib/utils";

export const prerender = false;

export const GET: APIRoute = async ({ url }) => {
  const id = url.searchParams.get("gathering");
  if (id) {
    const [row] = await db.select({ event: Meetups, group: Groups.name, zone: Groups.timezone }).from(Meetups)
      .innerJoin(Groups, eq(Groups.id, Meetups.groupId))
      .where(and(eq(Meetups.id, id), inArray(Groups.status, ["active", "closed"])));
    if (!row || !await canViewGathering(row.event)) return new Response("Event unavailable", { status: 404 });
    const { event, group, zone } = row;
    const time = isAllDayDate(event.lumaStartsAt) ? "All day"
      : `${formatTime(event.time)} ${event.adopted ? "UTC" : event.lumaTimeZone ?? zone}`;
    const place = event.mode === "virtual" ? "Online" : [event.venue, event.city, event.country].filter(Boolean).join(", ");
    return renderEventPreview({
      title: event.title, when: `${event.status === "canceled" ? "Cancelled · " : ""}${formatDate(event.date)} · ${time}`, place,
      attribution: event.adopted ? `Listed by ${group}` : group,
    });
  }
  const uri = eventModerationUri(url.searchParams.get("event"));
  const event = uri && await readPublicCommunityEvent(uri);
  if (!event) return new Response("Event unavailable", { status: 404 });
  const date = event.startsAt ? new Date(event.startsAt) : null;
  const when = date && Number.isFinite(date.getTime())
    ? `${formatDate(date)} · ${formatTime(date.toISOString().slice(11, 16))} UTC`
    : "See the event for scheduling details";
  return renderEventPreview({
    title: event.name, when: isCancelled(event.status) ? `Cancelled · ${when}` : when,
    place: event.mode === EventMode.virtual ? "Online" : formatPlace(event.locationJson),
    attribution: sourceAppName(parseUris(event.urisJson)) ?? "Community event",
  });
};
