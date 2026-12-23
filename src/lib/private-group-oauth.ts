import {
  buildAtprotoLoopbackClientMetadata, NodeOAuthClient, type NodeOAuthClientOptions, type NodeSavedSession,
  type NodeSavedSessionStore,
} from "@atproto/oauth-client-node";
import { buildKeyset, makeOAuthSessionStore, makeOAuthStateStore, productionPublicUrl } from "./atproto-oauth";
import { assertOAuthStorageKeyConfigured } from "./oauth-storage";
import { fetchGroup } from "./atmosphere-group";
import { hasPrivateGroupScope, privateGroupScope, type PrivateGroupAccess } from "./private-group-scopes";
import { oauthRefreshLock } from "./oauth-refresh-lock";

const namespace = "private-group:";
const callbackPath = "/api/private-groups/callback";
const metadataPath = "/oauth/private-group-client-metadata.json";
const stateStore = makeOAuthStateStore(namespace);
const sessionStore = makeOAuthSessionStore(namespace);

export function privateGroupClientMetadata(origin: `https://${string}`) {
  return {
    client_id: `${origin}${metadataPath}`,
    client_name: "DevRel(ish) Private Groups",
    client_uri: origin,
    redirect_uris: [`${origin}${callbackPath}`],
    scope: privateGroupScope("organize"),
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    application_type: "web",
    token_endpoint_auth_method: "private_key_jwt",
    token_endpoint_auth_signing_alg: "ES256",
    dpop_bound_access_tokens: true,
  } satisfies NodeOAuthClientOptions["clientMetadata"];
}

let client: Promise<NodeOAuthClient> | undefined;

export function getPrivateGroupOAuthClient() {
  client ??= createClient().catch((error) => {
    client = undefined;
    throw error;
  });
  return client;
}

async function createClient(store = sessionStore) {
  assertOAuthStorageKeyConfigured();
  const local = import.meta.env.DEV;
  const clientMetadata = local
    ? buildAtprotoLoopbackClientMetadata({
      redirect_uris: [`http://[::1]:4321${callbackPath}`], scope: privateGroupScope("organize"),
    })
    : privateGroupClientMetadata(productionPublicUrl());
  const keyset = local ? undefined : await buildKeyset();
  return new NodeOAuthClient({
    clientMetadata,
    keyset,
    stateStore,
    sessionStore: store,
    requestLock: oauthRefreshLock("private-group-refresh:"),
    fetch: fetchGroup,
  });
}

type Authorization = {
  browser: string;
  did: string;
  access: PrivateGroupAccess;
  returnTo: string;
};

export async function pendingPrivateGroupAuthorization(state: string | null, browser: string, did: string) {
  if (!state) return null;
  const pending = await stateStore.get(state);
  const intent = JSON.parse(pending?.appState ?? "null") as Authorization | null;
  return intent?.browser === browser && intent.did === did ? intent : null;
}

export async function finishPrivateGroupAuthorization(params: URLSearchParams, intent: Authorization) {
  const staged: { value?: NodeSavedSession } = {};
  const store: NodeSavedSessionStore = {
    get: () => staged.value,
    set: (_did, value) => { staged.value = value; },
    del: () => { delete staged.value; },
  };
  const client = await createClient(store);
  const { session } = await client.callback(params);
  const value = staged.value;
  if (session.did !== intent.did || !value?.tokenSet.refresh_token ||
      !hasPrivateGroupScope(value.tokenSet.scope, intent.access, intent.did)) {
    await session.signOut().catch(() => {});
    return false;
  }
  await sessionStore.set(session.did, value);
  return true;
}

export async function restorePrivateGroupSession(did: string, access: PrivateGroupAccess) {
  try {
    const client = await getPrivateGroupOAuthClient();
    const session = await client.restore(did);
    const { scope } = await session.getTokenInfo(false);
    return session.did === did && hasPrivateGroupScope(scope, access, did) ? session : null;
  } catch {
    return null;
  }
}
