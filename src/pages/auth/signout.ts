import type { APIRoute } from "astro";
import { getOAuthClient } from "../../lib/atproto-oauth";
import { deleteSession, getSessionUser, SESSION_COOKIE } from "../../lib/session";

export const prerender = false;

export const POST: APIRoute = async ({ cookies }) => {
  const sessionId = cookies.get(SESSION_COOKIE)?.value ?? null;

  if (sessionId) {
    try {
      const user = await getSessionUser(sessionId);
      await deleteSession(sessionId);
      if (user) {
        const client = await getOAuthClient();
        await client.revoke(user.did);
      }
    } catch (err) {
      console.error("[signout]", err);
      await deleteSession(sessionId).catch((error) => console.error("[signout] session deletion:", error));
    }
  }

  const clearCookie = `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${import.meta.env.DEV ? "" : "; Secure"}`;
  return new Response(null, {
    status: 302,
    headers: { location: "/", "set-cookie": clearCookie },
  });
};
