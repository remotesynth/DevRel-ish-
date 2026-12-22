import { readRepoRecord } from "./atproto-repo";

/** Use the public profile at the account's own PDS, when it has one. */
export async function readPublicProfile(did: string) {
  const profile = await readRepoRecord(`at://${did}/app.bsky.actor.profile/self`);
  if (profile.state !== "found") return {};
  const value = profile.record.value;
  const avatar = value.avatar as { ref?: { $link?: unknown } } | undefined;
  const cid = avatar?.ref?.$link;
  const avatarUrl = typeof cid === "string" && /^b[a-z2-7]{30,100}$/.test(cid)
    ? `${profile.pds}/xrpc/com.atproto.sync.getBlob?${new URLSearchParams({ did, cid })}`
    : null;
  return {
    displayName: typeof value.displayName === "string" ? value.displayName.trim().slice(0, 100) || null : null,
    avatarUrl,
  };
}

export function accountLabel(user: { handle: string; displayName?: string | null }) {
  return user.handle && !user.handle.startsWith("did:") ? `@${user.handle}` : user.displayName || "Atmosphere account";
}
