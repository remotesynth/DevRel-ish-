import type { APIRoute } from "astro";
import { reconcilePublicationOutbox } from "../../../lib/publication-outbox";
import { hasPublicationWorkerAuthorization } from "../../../lib/publication-worker-auth";
import { refreshDueLumaCalendars } from "../../../lib/luma-sync";

export const prerender = false;

export const POST: APIRoute = async ({ request }) => {
  if (!hasPublicationWorkerAuthorization(request)) {
    return new Response("Not found", { status: 404 });
  }

  const [result, luma] = await Promise.allSettled([reconcilePublicationOutbox(), refreshDueLumaCalendars()]);
  if (result.status === "rejected") throw result.reason;
  if (luma.status === "rejected") console.error("[luma-sync] Could not check for due calendars", luma.reason);
  return Response.json({ ...result.value, luma: luma.status === "fulfilled" ? luma.value : null });
};
