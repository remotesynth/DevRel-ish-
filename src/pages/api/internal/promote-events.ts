import type { APIRoute } from "astro";
import { publishUpcomingEventsToBluesky } from "../../../lib/bluesky-event-promotions";
import { hasPublicationWorkerAuthorization } from "../../../lib/publication-worker-auth";

export const prerender = false;

export const POST: APIRoute = async ({ request }) => {
  if (!hasPublicationWorkerAuthorization(request)) {
    return new Response("Not found", { status: 404 });
  }
  try {
    return Response.json(await publishUpcomingEventsToBluesky());
  } catch {
    console.error("[bluesky-event-posts] The scheduled run failed. Check the posting account and publication settings.");
    return Response.json({ error: "Event promotion is temporarily unavailable." }, { status: 502 });
  }
};
