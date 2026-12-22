import type { APIRoute } from "astro";
import { randomUUID } from "node:crypto";
import { isValidHandle } from "@atproto/syntax";
import { getOAuthClient } from "../../../lib/atproto-oauth";
import { OAUTH_BROWSER_COOKIE, OAUTH_INTENT_COOKIE, OAUTH_INTENT_COOKIE_OPTIONS, localReturnPath, publisherIntentGroupId } from "../../../lib/oauth-intent";
import { PUBLISHER_SCOPE, SIGN_IN_SCOPE } from "../../../lib/oauth-scopes";

export const prerender = false;

export const POST: APIRoute = async ({ request, cookies, locals }) => {
  let handle: string;
  let returnTo: string | null;
  let publisher: boolean;
  try {
    const body = await request.json();
    handle = typeof body?.handle === "string" ? body.handle.trim().replace(/^@/, "").toLowerCase() : "";
    if (!isValidHandle(handle)) throw new Error("invalid handle");
    returnTo = localReturnPath(body?.returnTo);
    publisher = body?.intent === "publisher";
  } catch {
    return new Response(JSON.stringify({ error: "Enter an AT Protocol handle, such as you.bsky.social." }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  }

  const groupId = publisher ? publisherIntentGroupId(cookies.get(OAUTH_INTENT_COOKIE)?.value) : null;
  if (publisher && (!groupId || !locals.user)) {
    return Response.json({ error: "Start the publisher connection from your group dashboard." }, { status: 403 });
  }

  try {
    const client = await getOAuthClient();
    const browser = cookies.get(OAUTH_BROWSER_COOKIE)?.value ?? randomUUID();
    const url = await client.authorize(handle, {
      scope: publisher ? PUBLISHER_SCOPE : SIGN_IN_SCOPE,
      state: JSON.stringify(publisher
        ? { flow: "publisher", userDid: locals.user?.did, groupId, browser }
        : { flow: "sign-in", returnTo, browser }),
    });
    cookies.set(OAUTH_BROWSER_COOKIE, browser, OAUTH_INTENT_COOKIE_OPTIONS);
    if (publisher) cookies.delete(OAUTH_INTENT_COOKIE, { path: "/" });
    return new Response(JSON.stringify({ url: url.toString() }), {
      headers: { "content-type": "application/json" },
    });
  } catch (err) {
    console.error("[auth/login] authorize failed:", err);
    // Distinguish "we couldn't find this identity" from "we found it but its
    // server didn't answer" — the fix is different for each.
    const raw = err instanceof Error ? err.message.toLowerCase() : "";
    let message: string;
    if (raw.includes("resolve") || raw.includes("not found") || raw.includes("invalid handle")) {
      message =
        "We couldn't find that handle. Check the spelling and try again.";
    } else if (raw.includes("fetch") || raw.includes("timeout") || raw.includes("network") || raw.includes("econn")) {
      message =
        "We found that account but couldn't reach its server. It may be down — try again in a moment.";
    } else {
      message = "Sign-in failed. Please try again.";
    }
    return new Response(JSON.stringify({ error: message }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  }
};
