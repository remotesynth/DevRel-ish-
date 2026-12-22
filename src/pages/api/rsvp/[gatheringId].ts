import type { APIRoute } from "astro";
import { db, Meetups, Groups, eq } from "astro:db";
import { generateId } from "../../../lib/utils";
import { networkGoingCount } from "../../../lib/rsvp-capacity";
import { reserveLocalRsvp } from "../../../lib/rsvp-reservation";
import { canViewGathering } from "../../../lib/gathering-visibility";

export const prerender = false;

export const POST: APIRoute = async ({ params, request }) => {
  const { gatheringId } = params;

  if (!gatheringId) return json({ error: "Missing gathering ID." }, 400);

  const [meetup] = await db.select().from(Meetups).where(eq(Meetups.id, gatheringId));
  if (!meetup || !await canViewGathering(meetup)) return json({ error: "Gathering not found." }, 404);

  if (meetup.status === "canceled") {
    return json({ error: "This gathering has been cancelled." }, 400);
  }

  const [group] = await db.select().from(Groups).where(eq(Groups.id, meetup.groupId));
  if (!group || group.status !== "active") {
    return json({ error: "Gathering not available." }, 404);
  }

  if (meetup.lumaUrl) return json({ error: "Registration is on Luma.", url: meetup.lumaUrl }, 409);

  if (Date.parse(meetup.atSourceEndsAt ?? meetup.date.toISOString()) <= Date.now()) {
    return json({ error: "This gathering has already passed." }, 400);
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid request body." }, 400);
  }

  const { name, email, jobTitle, company } = body as Record<string, string>;

  if (!name?.trim() || !email?.trim() || !jobTitle?.trim() || !company?.trim()) {
    return json({ error: "All fields are required." }, 400);
  }

  const emailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRe.test(email)) {
    return json({ error: "Please enter a valid email address." }, 400);
  }

  const networkGoing = await networkGoingCount(meetup.atEventUri);
  const reservation = await reserveLocalRsvp({
    id: generateId(),
    meetupId: gatheringId,
    name: name.trim(),
    email: email.trim().toLowerCase(),
    jobTitle: jobTitle.trim(),
    company: company.trim(),
    availableLocalSeats: meetup.capacity == null ? null : meetup.capacity - networkGoing,
  });
  if (reservation === "duplicate") return json({ error: "Already registered.", code: "duplicate" }, 409);
  if (reservation === "full") return json({ error: "This gathering is full.", code: "full" }, 409);

  return json({ ok: true }, 201);
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
