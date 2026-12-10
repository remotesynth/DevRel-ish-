import { l } from "@atproto/lex-schema";
import { SpaceReader } from "@atproto/lex-space";
import { isAtprotoDid } from "@atproto/oauth-client-node";
import { resolvePdsEndpoint } from "./atproto-identity";
import { EVENT_META_NSID, EVENT_NSID } from "./atproto-records";
import { safeExternalHttpsUrl } from "./safe-external-url";

export const GROUP_WRITE_SCOPES = [`repo:${EVENT_NSID}`, `repo:${EVENT_META_NSID}`] as const;
export const GROUP_OAUTH_SCOPE = `atproto ${GROUP_WRITE_SCOPES[0]} ${GROUP_WRITE_SCOPES[1]}` as const;
const DECLARATION = "org.atgrp.declaration";
const metaSpace = l.space("literal:self", "org.atgrp.meta", []);

export function parseGroupDid(input: unknown) {
  const did = typeof input === "string" ? input.trim() : "";
  return did.length <= 256 && isAtprotoDid(did) ? did : null;
}

export function canPublishAsGroup(scope: string): boolean {
  const granted = new Set(scope.split(/\s+/));
  return granted.has("atproto") && GROUP_WRITE_SCOPES.every((permission) => granted.has(permission));
}

export const fetchGroup: typeof fetch = async (input, init) => {
  const request = new Request(input, init);
  if (!await safeExternalHttpsUrl(request.url)) throw new Error("The group host must use public HTTPS endpoints");
  return fetch(request, {
    redirect: "error",
    signal: AbortSignal.any([request.signal, AbortSignal.timeout(7_000)]),
  });
};

export async function readGroupDeclaration(input: string) {
  const did = parseGroupDid(input);
  if (!did) return null;
  const pds = await resolvePdsEndpoint(did);
  if (!pds) return null;

  const uri = `at://${did}/${DECLARATION}/self`;
  const params = new URLSearchParams({ repo: did, collection: DECLARATION, rkey: "self" });
  const response = await fetchGroup(`${pds}/xrpc/com.atproto.repo.getRecord?${params}`);
  if (!response.ok) return null;
  const record = await response.json();
  if (record?.uri !== uri || typeof record.cid !== "string" || record.value?.$type !== DECLARATION) return null;
  return { did, uri, cid: record.cid as string };
}

export async function readAtmosphereGroup(input: string) {
  const declaration = await readGroupDeclaration(input);
  if (!declaration) return null;

  const { did } = declaration;
  const reader = SpaceReader.openSpace(metaSpace, metaSpace.spaceRefFor(did, "self"), { fetch: fetchGroup });
  // Even for a public profile, the Spaces reader obtains an anonymous
  // credential and verifies the response against the host's MAC.
  const readMeta = (collection: "org.atgrp.about" | "org.atgrp.config") => reader
    .getRecord(collection, "self", { repo: did, signal: AbortSignal.timeout(7_000) })
    .then(({ body }) => body.value.$type === collection ? body.value : null)
    .catch(() => null);
  const [about, config] = await Promise.all([readMeta("org.atgrp.about"), readMeta("org.atgrp.config")]);
  const name = about?.displayName;
  const policy = config?.joinPolicy;
  const joinPolicy = policy === "open" ? "Open"
    : policy === "approval" ? "Approval required"
    : policy === "invite" ? "Invitation required"
    : null;
  return {
    ...declaration,
    name: typeof name === "string" ? name.slice(0, 640) : null,
    joinPolicy,
  };
}
