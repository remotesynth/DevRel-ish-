export const OAUTH_INTENT_COOKIE = "devrelish_oauth_intent";
export const OAUTH_BROWSER_COOKIE = "devrelish_oauth_browser";

const PUBLISHER_PREFIX = "publisher:";

export function publisherIntent(groupId: string): string {
  return `${PUBLISHER_PREFIX}${groupId}`;
}

export function publisherIntentGroupId(value: string | undefined): string | null {
  if (!value?.startsWith(PUBLISHER_PREFIX)) return null;
  const groupId = value.slice(PUBLISHER_PREFIX.length);
  return groupId && /^[a-z0-9-]+$/i.test(groupId) ? groupId : null;
}

export const OAUTH_INTENT_COOKIE_OPTIONS = {
  path: "/",
  httpOnly: true,
  sameSite: "lax" as const,
  secure: !import.meta.env?.DEV,
  maxAge: 10 * 60,
};

export function localReturnPath(input: unknown): string | null {
  if (typeof input !== "string" || !input.startsWith("/") || input.startsWith("//") ||
      /[\\\u0000-\u0020]/.test(input) || input.length > 1_000) return null;
  const origin = "https://devrelish.tech";
  const url = new URL(input, origin);
  return url.origin === origin ? url.pathname + url.search + url.hash : null;
}

export type OAuthIntent = {
  flow: "sign-in" | "publisher" | "repo-write";
  returnTo?: string | null;
  userDid?: string;
  groupId?: string;
  collection?: string;
  browser?: string;
};

export function readOAuthIntent(state: string | null | undefined): OAuthIntent | null {
  try {
    const intent = JSON.parse(state ?? "null") as OAuthIntent | null;
    if (intent && ["sign-in", "publisher", "repo-write"].includes(intent.flow)) return intent;
  } catch {
    // Older or expired flows may not have an application state.
  }
  return null;
}
