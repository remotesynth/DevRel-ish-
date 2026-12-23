import { NodeOAuthClient, type NodeSavedSessionStore, type NodeSavedStateStore } from "@atproto/oauth-client-node";
import { db, OAuthState, OAuthSession, eq } from "astro:db";
import { assertOAuthStorageKeyConfigured, openOAuthValue, sealOAuthValue } from "./oauth-storage";
import { loadOAuthSigningKey } from "./oauth-key";
import { CLIENT_SCOPE } from "./oauth-scopes";

const isDev = import.meta.env.DEV;

export function productionPublicUrl(): `https://${string}` {
  const raw = import.meta.env.PUBLIC_URL ?? process.env.PUBLIC_URL;
  if (!raw) throw new Error("PUBLIC_URL must be configured in production");

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("PUBLIC_URL must be an absolute URL");
  }

  if (url.protocol !== "https:") {
    throw new Error("PUBLIC_URL must use HTTPS in production");
  }

  return url.origin as `https://${string}`;
}

function getRedirectUri(): string {
  return isDev
    ? "http://[::1]:4321/api/auth/callback"
    : `${productionPublicUrl()}/api/auth/callback`;
}

// In dev, ATProto allows a special http://localhost client_id that encodes
// redirect_uri and scope in the query string — no keys or metadata doc needed.
function devClientId(): string {
  const params = new URLSearchParams({
    redirect_uri: getRedirectUri(),
    scope: CLIENT_SCOPE,
  });
  return `http://localhost?${params}`;
}

export async function buildKeyset() {
  const raw = import.meta.env.ATPROTO_PRIVATE_KEY_JWK ?? process.env.ATPROTO_PRIVATE_KEY_JWK;
  if (!raw) throw new Error("ATPROTO_PRIVATE_KEY_JWK must be configured in production");
  try {
    const key = await loadOAuthSigningKey(raw);
    return [key];
  } catch (e) {
    console.error("[atproto-oauth] Failed to load ATPROTO_PRIVATE_KEY_JWK:", e);
    throw new Error("ATPROTO_PRIVATE_KEY_JWK is invalid");
  }
}

export function makeOAuthStateStore(prefix = ""): NodeSavedStateStore {
  return {
    async set(state, value) {
      const key = prefix + state;
      const serialized = sealOAuthValue(JSON.stringify(value));
      const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
      await db
        .insert(OAuthState)
        .values({ key, value: serialized, expiresAt })
        .onConflictDoUpdate({
          target: OAuthState.key,
          set: { value: serialized, expiresAt },
        });
    },
    async get(state) {
      const key = prefix + state;
      const [row] = await db
        .select()
        .from(OAuthState)
        .where(eq(OAuthState.key, key));
      if (!row) return undefined;
      if (new Date(row.expiresAt) < new Date()) {
        await db.delete(OAuthState).where(eq(OAuthState.key, key));
        return undefined;
      }
      return JSON.parse(openOAuthValue(row.value));
    },
    async del(state) {
      await db.delete(OAuthState).where(eq(OAuthState.key, prefix + state));
    },
  };
}

export function makeOAuthSessionStore(prefix = ""): NodeSavedSessionStore {
  return {
    async set(did, value) {
      const serialized = sealOAuthValue(JSON.stringify(value));
      await db
        .insert(OAuthSession)
        .values({ did: prefix + did, value: serialized })
        .onConflictDoUpdate({
          target: OAuthSession.did,
          set: { value: serialized },
        });
    },
    async get(did: string) {
      const [row] = await db
        .select()
        .from(OAuthSession)
        .where(eq(OAuthSession.did, prefix + did));
      if (!row) return undefined;
      return JSON.parse(openOAuthValue(row.value));
    },
    async del(did: string) {
      await db.delete(OAuthSession).where(eq(OAuthSession.did, prefix + did));
    },
  };
}

let _client: NodeOAuthClient | null = null;

export async function getOAuthClient(): Promise<NodeOAuthClient> {
  if (_client) return _client;

  // OAuth state and refresh tokens are persisted in Turso. Never let a
  // production deployment initialize a client that would write them plainly.
  assertOAuthStorageKeyConfigured();

  const keyset = isDev ? undefined : await buildKeyset();
  const redirectUri = getRedirectUri();
  const publicUrl = isDev ? "http://localhost:4321" : productionPublicUrl();

  _client = new NodeOAuthClient({
    clientMetadata: isDev
      ? {
          client_id: devClientId(),
          client_name: "DevRel(ish) (dev)",
          redirect_uris: [redirectUri],
          scope: CLIENT_SCOPE,
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          application_type: "web",
          token_endpoint_auth_method: "none",
          dpop_bound_access_tokens: true,
        } as any
      : {
          client_id: `${publicUrl}/oauth/client-metadata.json`,
          client_name: "DevRel(ish)",
          client_uri: publicUrl,
          redirect_uris: [redirectUri],
          scope: CLIENT_SCOPE,
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          application_type: "web",
          token_endpoint_auth_method: "private_key_jwt",
          token_endpoint_auth_signing_alg: "ES256",
          dpop_bound_access_tokens: true,
        },
    keyset,
    stateStore: makeOAuthStateStore(),
    sessionStore: makeOAuthSessionStore(),
  });

  return _client;
}
