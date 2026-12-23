import type { APIRoute } from "astro";
import { finishPrivateGroupAuthorization, pendingPrivateGroupAuthorization } from "../../../lib/private-group-oauth";
import { privateGroupReturnPath, SPACES_BROWSER_COOKIE } from "../../../lib/private-groups";

export const GET: APIRoute = async ({ locals, cookies, url, redirect }) => {
  if (!locals.user) return redirect("/auth/login?redirect=%2Fprivate-groups", 303);
  let returnTo = "/private-groups";
  const browser = cookies.get(SPACES_BROWSER_COOKIE)?.value;
  if (!browser) return redirect(`${returnTo}?consent=failed`, 303);
  try {
    const intent = await pendingPrivateGroupAuthorization(url.searchParams.get("state"), browser, locals.user.did);
    if (intent) {
      returnTo = privateGroupReturnPath(intent.returnTo);
      if (await finishPrivateGroupAuthorization(url.searchParams, intent)) return redirect(returnTo, 303);
    }
  } catch {
    // Never expose a provider's authorization response or credentials.
  }
  return redirect(`${returnTo}?consent=failed`, 303);
};
