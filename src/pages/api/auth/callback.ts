import type { APIRoute } from "astro";
import { OAuthCallbackError } from "@atproto/oauth-client-node";
import { getOAuthClient } from "../../../lib/atproto-oauth";
import { createSession, getSessionUser, upsertUser, SESSION_COOKIE } from "../../../lib/session";
import { resolveHandleFromDid } from "../../../lib/atproto-identity";
import { and, db, Groups, eq, isNull } from "astro:db";
import { enqueueGroupPublication, reconcilePublicationOutbox } from "../../../lib/publication-outbox";
import { OAUTH_BROWSER_COOKIE, localReturnPath, readOAuthIntent } from "../../../lib/oauth-intent";
import { canPublishLegacyGroup, hasRepoWrite } from "../../../lib/oauth-scopes";
import { readPublicProfile } from "../../../lib/atproto-profile";

export const prerender = false;

export const GET: APIRoute = async ({ url, cookies, redirect }) => {
  const params = url.searchParams;

  try {
    const client = await getOAuthClient();
    const { session, state } = await client.callback(params);
    const intent = readOAuthIntent(state);
    if (!intent || (intent.flow !== "repo-write" && (!intent.browser || intent.browser !== cookies.get(OAUTH_BROWSER_COOKIE)?.value))) {
      return redirect("/auth/login?error=" + encodeURIComponent("Start sign-in again in this browser."));
    }

    const did = session.did;
    const returnTo = localReturnPath(intent.returnTo);
    const operatorSessionId = cookies.get(SESSION_COOKIE)?.value;
    const operator = operatorSessionId ? await getSessionUser(operatorSessionId) : null;

    if (intent.flow === "repo-write") {
      if (did !== intent.userDid || did !== operator?.did || !intent.collection ||
          !hasRepoWrite((await session.getTokenInfo(false)).scope, intent.collection)) {
        return grantError(returnTo, url);
      }
      return redirect(returnTo ?? "/dashboard");
    }

    if (intent.flow === "publisher" && intent.groupId) {
      const [group] = await db.select().from(Groups).where(eq(Groups.id, intent.groupId));

      if (!operator || operator.did !== intent.userDid || !group || (group.managerId !== operator.did && operator.role !== "admin") ||
          !canPublishLegacyGroup((await session.getTokenInfo(false)).scope)) {
        return redirect("/dashboard?error=publisher-authorization");
      }
      if (did === operator.did) {
        return redirect("/dashboard?error=publisher-must-be-separate");
      }

      const [updated] = await db.update(Groups).set({ publisherDid: did })
        .where(and(eq(Groups.id, group.id), isNull(Groups.atmosphereDid))).returning({ id: Groups.id });
      if (!updated) return redirect("/dashboard/group");
      const job = await enqueueGroupPublication(group.id);
      await reconcilePublicationOutbox({ ids: [job], limit: 1 });
      return redirect("/dashboard?publisher=connected");
    }
    if (intent.flow !== "sign-in") return redirect("/dashboard?error=publisher-authorization");

    const [handle, profile] = await Promise.all([
      resolveHandleFromDid(did).catch(() => did),
      readPublicProfile(did).catch(() => ({})),
    ]);
    await upsertUser({ did, handle: handle === did ? "" : handle, ...profile });
    const sessionId = await createSession(did);

    const isDev = import.meta.env.DEV;
    const cookieOpts = [
      `${SESSION_COOKIE}=${sessionId}`,
      "Path=/",
      "HttpOnly",
      "SameSite=Lax",
      `Max-Age=${7 * 24 * 60 * 60}`,
      ...(!isDev ? ["Secure"] : []),
    ].join("; ");

    return new Response(null, {
      status: 302,
      headers: {
        location: returnTo ?? "/dashboard",
        "set-cookie": cookieOpts,
      },
    });
  } catch (err) {
    if (err instanceof OAuthCallbackError) {
      const intent = readOAuthIntent(err.state);
      if (intent?.flow === "repo-write") return grantError(localReturnPath(intent.returnTo), url);
      if (intent?.flow === "publisher") return redirect("/dashboard?error=publisher-authorization");
    }
    console.error("[auth/callback] callback failed:", err);
    return redirect("/auth/login?error=" + encodeURIComponent("Sign-in failed. Please try again."));
  }
};

function grantError(returnTo: string | null, origin: URL) {
  const target = new URL(returnTo ?? "/dashboard", origin);
  target.searchParams.set("consent", "failed");
  return Response.redirect(target, 303);
}
