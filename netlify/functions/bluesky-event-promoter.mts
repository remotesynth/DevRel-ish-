import { BLUESKY_EVENT_POSTS_PATH, PUBLICATION_WORKER_HEADER } from "../../src/lib/publication-worker-auth";

// Check after the community index. The worker enforces the account-wide posting interval.
export const config = { schedule: "17 * * * *" };

export default async function handler(): Promise<Response> {
  if (!process.env.BLUESKY_EVENT_POSTS_DID || !process.env.BLUESKY_EVENT_POSTS_APP_PASSWORD) {
    return new Response("Automatic Bluesky event posts are disabled.");
  }
  const siteUrl = process.env.PUBLIC_URL;
  const secret = process.env.PUBLICATION_RECONCILE_SECRET;
  if (!siteUrl || !secret) {
    console.error("[bluesky-event-promoter] Missing PUBLIC_URL or PUBLICATION_RECONCILE_SECRET");
    return new Response("Missing event promotion configuration.", { status: 500 });
  }

  const response = await fetch(new URL(BLUESKY_EVENT_POSTS_PATH, siteUrl), {
    method: "POST",
    headers: { "Content-Type": "application/json", [PUBLICATION_WORKER_HEADER]: secret },
    body: "{}",
    signal: AbortSignal.timeout(25_000),
  });
  if (!response.ok) {
    console.error("[bluesky-event-promoter] Scheduled run failed with HTTP", response.status);
    return new Response("Event promotion failed.", { status: 502 });
  }
  const result = await response.json();
  console.log("[bluesky-event-promoter]", result);
  return Response.json(result);
}
