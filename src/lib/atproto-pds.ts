import type { OAuthSession } from "@atproto/oauth-client-node";
import { getOAuthClient } from "./atproto-oauth";
import { parseAtUri } from "./atproto-repo";
import { hasRepoWrite, personalWriteScope, type PersonalCollection } from "./oauth-scopes";

export { pdsPut } from "./atproto-repo";

export type PdsSession = OAuthSession;

// Restore an OAuth session so we can write records to the user's PDS repo.
// Returns null if the session cannot be restored (caller should treat as "no PDS write").
export async function getPdsSession(did: string): Promise<PdsSession | null> {
  try {
    const client = await getOAuthClient();
    return await client.restore(did);
  } catch (err) {
    console.warn("[atproto-pds] Could not restore session for", did, err);
    return null;
  }
}

/** Reuse an existing grant, or return the provider's consent URL for this action. */
export async function getPersonalWriteAccess(did: string, collection: PersonalCollection, returnTo: string):
  Promise<{ session: PdsSession; consent: null } | { session: null; consent: string }> {
  const session = await getPdsSession(did);
  const scope = (await session?.getTokenInfo(false))?.scope;
  if (session && hasRepoWrite(scope, collection)) return { session, consent: null };
  const client = await getOAuthClient();
  const url = await client.authorize(did, {
    scope: personalWriteScope(collection, scope),
    state: JSON.stringify({ flow: "repo-write", userDid: did, collection, returnTo }),
  });
  return { session: null, consent: url.toString() };
}

// Delete a record from the user's repo.
export async function pdsDelete(session: PdsSession, uri: string): Promise<void> {
  const parsed = parseAtUri(uri);
  if (!parsed) throw new Error(`deleteRecord: not an at:// URI: ${uri}`);
  const { collection, rkey } = parsed;
  const res = await session.fetchHandler("/xrpc/com.atproto.repo.deleteRecord", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ repo: session.did, collection, rkey }),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
    // A previous attempt may have reached the PDS just before the database or
    // function timed out. Deletion is therefore idempotent for the outbox.
    if (res.status === 400 && body.error === "RecordNotFound") return;
    throw new Error(`deleteRecord(${uri}) ${res.status}: ${body.message ?? "unknown"}`);
  }
}
