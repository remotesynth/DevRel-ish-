import { defineMiddleware } from "astro:middleware";
import { hasTrustedRequestOrigin } from "./lib/request-security";
import { BLUESKY_EVENT_POSTS_PATH, hasPublicationWorkerAuthorization } from "./lib/publication-worker-auth";
import { getSessionUser, SESSION_COOKIE } from "./lib/session";

export const onRequest = defineMiddleware(async (context, next) => {
  const isPublicationWorker = (context.url.pathname === "/api/internal/reconcile-publications"
    || context.url.pathname === BLUESKY_EVENT_POSTS_PATH)
    && hasPublicationWorkerAuthorization(context.request);
  if (!isPublicationWorker && !hasTrustedRequestOrigin(context.request, context.url.origin)) {
    return new Response("Forbidden", { status: 403 });
  }

  const sessionId = context.cookies.get(SESSION_COOKIE)?.value ?? null;

  if (sessionId) {
    try {
      const row = await getSessionUser(sessionId);
      if (row) {
        context.locals.user = {
          id: row.did,
          did: row.did,
          handle: row.handle,
          displayName: row.displayName ?? null,
          avatarUrl: row.avatarUrl ?? null,
          role: row.role,
          groupId: row.groupId ?? null,
        };
      } else {
        context.locals.user = null;
      }
    } catch (err) {
      console.error("[middleware] session lookup failed:", err);
      context.locals.user = null;
    }
  } else {
    context.locals.user = null;
  }

  const response = await next();
  const path = context.url.pathname;
  if (path === "/private-groups" || path.startsWith("/private-groups/") || path.startsWith("/api/private-groups/")) {
    // A redirect response may have immutable headers.
    const headers = new Headers(response.headers);
    headers.set("Cache-Control", "private, no-store");
    headers.set("X-Robots-Tag", "noindex, nofollow");
    headers.set("Referrer-Policy", "strict-origin");
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }
  return response;
});
