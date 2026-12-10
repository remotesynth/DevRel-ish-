import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  buildAtprotoLoopbackClientMetadata, NodeOAuthClient, requestLocalLock,
  type NodeOAuthClientOptions, type NodeSavedSession, type NodeSavedSessionStore, type RuntimeLock,
} from "@atproto/oauth-client-node";
import { and, db, eq, lt, OAuthSession, OAuthState } from "astro:db";
import { buildKeyset, makeOAuthStateStore, productionPublicUrl } from "./atproto-oauth";
import { canPublishAsGroup, fetchGroup, GROUP_OAUTH_SCOPE } from "./atmosphere-group";
import { assertOAuthStorageKeyConfigured, openOAuthValue, sealOAuthValue } from "./oauth-storage";
import { safeExternalHttpsUrl } from "./safe-external-url";

const CALLBACK_PATH = "/api/auth/group-callback";
const stateStore = makeOAuthStateStore("group-oauth:");
type GroupFetch = NonNullable<NodeOAuthClientOptions["fetch"]>;

export function groupClientMetadata(origin: `https://${string}`) {
  return {
    client_id: `${origin}/oauth/group-client-metadata.json` as const,
    client_name: "DevRel(ish) Groups",
    client_uri: origin,
    redirect_uris: [`${origin}${CALLBACK_PATH}`],
    scope: GROUP_OAUTH_SCOPE,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    application_type: "web",
    token_endpoint_auth_method: "private_key_jwt",
    token_endpoint_auth_signing_alg: "ES256",
    dpop_bound_access_tokens: true,
  } satisfies NodeOAuthClientOptions["clientMetadata"];
}

async function groupClient(
  sessionStore: NodeSavedSessionStore,
  fetch: GroupFetch = fetchGroup,
  requestLock: RuntimeLock = requestLocalLock,
) {
  assertOAuthStorageKeyConfigured();
  const isDev = import.meta.env.DEV;
  const clientMetadata = isDev
    ? buildAtprotoLoopbackClientMetadata({
        redirect_uris: [`http://[::1]:4321${CALLBACK_PATH}`],
        scope: GROUP_OAUTH_SCOPE,
      })
    : groupClientMetadata(productionPublicUrl());
  return new NodeOAuthClient({
    clientMetadata,
    keyset: isDev ? undefined : await buildKeyset(),
    stateStore,
    sessionStore,
    fetch,
    requestLock,
  });
}

export type GroupAuthorization = {
  groupId: string;
  groupDid: string;
  organizerDid: string;
  browserSessionId: string;
};

export async function startGroupAuthorization(authorization: GroupAuthorization) {
  const client = await groupClient({ get: () => undefined, set() {}, del() {} });
  const target = await client.authorize(authorization.groupDid, { state: JSON.stringify(authorization) });
  if (!await safeExternalHttpsUrl(target.href)) throw new Error("The group consent page must use public HTTPS");
  return target;
}

export async function completeGroupAuthorization(
  params: URLSearchParams,
  browserSessionId: string,
  organizerDid: string,
  groupId: string,
) {
  const state = params.get("state");
  const pending = state ? await stateStore.get(state) : undefined;
  const authorization = pending?.appState ? JSON.parse(pending.appState) as GroupAuthorization : null;
  if (!authorization || authorization.browserSessionId !== browserSessionId ||
      authorization.organizerDid !== organizerDid || authorization.groupId !== groupId) {
    throw new Error("The group authorization does not match this organizer session");
  }

  // The SDK validates the OAuth response and issuer, then saves the session by
  // subject DID. Stage it here so a failed check cannot overwrite a live grant.
  const staged: { session?: NodeSavedSession } = {};
  let approver: unknown;
  const client = await groupClient({
    get: () => staged.session,
    set(_did, session) { staged.session = session; },
    del() { delete staged.session; },
  }, async (input, init) => {
    const request = new Request(input, init);
    const isExchange = request.method === "POST" &&
      request.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded") &&
      new URLSearchParams(await request.clone().text()).get("grant_type") === "authorization_code";
    const response = await fetchGroup(request);
    if (isExchange && response.ok) {
      // NodeOAuthClient drops the Group host's member extension from its token set.
      approver = (await response.clone().json()).member;
    }
    return response;
  });

  const { session } = await client.callback(params);
  const tokenSet = staged.session?.tokenSet;
  if (session.did !== authorization.groupDid || approver !== organizerDid ||
      !tokenSet?.refresh_token || !canPublishAsGroup(tokenSet.scope)) {
    await session.signOut().catch(() => {});
    throw new Error("The group host did not grant publication to this organizer for this group");
  }
  return {
    did: session.did,
    value: sealOAuthValue(JSON.stringify(staged.session)),
    revoke: () => session.signOut(),
  };
}

// A refresh token rotates on use. Serialize refresh across function instances
// with a lease in the same database as the encrypted grant.
function grantLock(grantId: string): RuntimeLock {
  return async (_name, run) => {
    const key = `group-refresh:${grantId}`;
    const owner = randomUUID();
    for (let attempt = 0; attempt < 8; attempt++) {
      const now = new Date();
      const lease = { key, value: owner, expiresAt: new Date(now.getTime() + 90_000) };
      const [locked] = await db.insert(OAuthState).values(lease).onConflictDoUpdate({
        target: OAuthState.key,
        set: lease,
        setWhere: lt(OAuthState.expiresAt, now),
      }).returning({ key: OAuthState.key });
      if (locked) {
        try {
          return await run();
        } finally {
          await db.delete(OAuthState).where(and(eq(OAuthState.key, key), eq(OAuthState.value, owner)));
        }
      }
      await delay(250);
    }
    throw new Error("Another request is refreshing this group authorization");
  };
}

export async function restoreGroupAuthorization(did: string, grantId: string) {
  const key = `group:${grantId}`;
  const client = await groupClient({
    async get() {
      const [row] = await db.select().from(OAuthSession).where(eq(OAuthSession.did, key));
      return row ? JSON.parse(openOAuthValue(row.value)) as NodeSavedSession : undefined;
    },
    async set(_did, value) {
      // Refresh must never recreate a grant retired by a reconnect.
      await db.update(OAuthSession).set({ value: sealOAuthValue(JSON.stringify(value)) })
        .where(eq(OAuthSession.did, key));
    },
    async del() {
      await db.delete(OAuthSession).where(eq(OAuthSession.did, key));
    },
  }, fetchGroup, grantLock(grantId));
  const session = await client.restore(did);
  if (!canPublishAsGroup((await session.getTokenInfo(false)).scope)) {
    throw new Error("This Atmosphere Group needs to authorize event publishing again");
  }
  return session;
}
