import type { Groups } from "astro:db";
import { getPdsSession } from "./atproto-pds";
import { restoreGroupAuthorization } from "./atmosphere-group-oauth";

type Group = typeof Groups.$inferSelect;

export function canConnectAtmosphereGroup(group: Group, user: { did: string; role: string; groupId: string | null }): boolean {
  if (group.status !== "active" || user.groupId !== group.id) return false;
  // A local co-organizer may reconnect only the existing group. The group host
  // still has to grant publication to that co-organizer's personal account.
  if (group.atmosphereDid) return true;
  return !group.publisherDid && (group.managerId === user.did || user.role === "admin");
}

export async function getGroupPublisher(group: Group, did = group.publisherDid) {
  if (!did) throw new Error("The group publisher is not connected");
  if (group.atmosphereDid) {
    if (did !== group.atmosphereDid || !group.atmosphereGrantId) {
      throw new Error("The Atmosphere Group needs to authorize event publishing");
    }
    return restoreGroupAuthorization(did, group.atmosphereGrantId);
  }
  const session = await getPdsSession(did);
  if (!session) throw new Error("The group publisher account needs to reauthorize");
  return session;
}
