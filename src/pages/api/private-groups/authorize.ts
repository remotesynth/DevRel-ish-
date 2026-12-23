import type { APIRoute } from "astro";
import { randomUUID } from "node:crypto";
import { OAUTH_INTENT_COOKIE_OPTIONS } from "../../../lib/oauth-intent";
import { getPrivateGroupOAuthClient } from "../../../lib/private-group-oauth";
import { privateGroupScope } from "../../../lib/private-group-scopes";
import { privateGroupReturnPath, SPACES_BROWSER_COOKIE } from "../../../lib/private-groups";
import { safeExternalHttpsUrl } from "../../../lib/safe-external-url";

export const POST: APIRoute = async ({ request, locals, cookies, redirect }) => {
  if (!locals.user) return redirect("/auth/login?redirect=%2Fprivate-groups", 303);
  const form = await request.formData();
  const returnTo = privateGroupReturnPath(form.get("returnTo"));
  const access = form.get("access") === "organize" ? "organize" : "read";
  try {
    const client = await getPrivateGroupOAuthClient();
    const browser = cookies.get(SPACES_BROWSER_COOKIE)?.value ?? randomUUID();
    const url = await client.authorize(locals.user.did, {
      scope: privateGroupScope(access),
      state: JSON.stringify({ browser, access, returnTo, did: locals.user.did }),
      signal: AbortSignal.timeout(12_000),
    });
    if (!await safeExternalHttpsUrl(url.href)) throw new Error("Authorization requires a public HTTPS provider");
    cookies.set(SPACES_BROWSER_COOKIE, browser, OAUTH_INTENT_COOKIE_OPTIONS);
    return redirect(url.href, 303);
  } catch {
    return redirect(`${returnTo}?consent=failed`, 303);
  }
};
