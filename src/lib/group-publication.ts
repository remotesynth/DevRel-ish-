import { db, AppUser, Groups, eq } from "astro:db";
import { pdsPut } from "./atproto-pds";
import { ownedRecordKey } from "./atproto-repo";
import { reserveRepoRecordKey } from "./repo-record-keys";
import { getGroupPublisher } from "./group-publisher";
import { buildAddress, GROUP_NSID } from "./atproto-records";

type GroupRow = typeof Groups.$inferSelect;

export function groupRecordFor(group: GroupRow, coOrganizers: string[] = []) {
  const address = buildAddress({
    locality: group.city,
    region: group.region,
    country: group.country,
  });

  return {
    name: group.name,
    description: group.description,
    ...(group.category ? { category: group.category } : {}),
    ...(group.website ? { website: group.website } : {}),
    ...(group.handle ? { handle: group.handle } : {}),
    ...(group.handleDid ? { did: group.handleDid } : {}),
    ...(group.linkedinUrl ? { linkedinUrl: group.linkedinUrl } : {}),
    ...(coOrganizers.length ? { coOrganizers } : {}),
    ...(address ? { location: address } : {}),
    createdAt: group.createdAt.toISOString(),
  };
}

/**
 * Write the group under a stable rkey. `putRecord` is create-or-replace, which
 * makes a retry safe even if the original PDS response was lost in transit.
 */
export async function reconcileGroupPublication(group: GroupRow): Promise<void> {
  // Its public declaration and profile belong to the host. Only publish the
  // legacy profile record for groups that still use a dedicated account.
  if (group.atmosphereDid) return;
  if (!group.publisherDid) throw new Error("The group publisher account is not connected");
  const session = await getGroupPublisher(group);

  const people = await db.select({ did: AppUser.did }).from(AppUser).where(eq(AppUser.groupId, group.id));
  const coOrganizers = people.map(({ did }) => did).filter((did) => did !== group.managerId);
  const existingKey = ownedRecordKey(group.atUri, session.did, GROUP_NSID);
  const key = existingKey ?? (await reserveRepoRecordKey(session.did, GROUP_NSID, group.id)).rkey;
  const uri = `at://${session.did}/${GROUP_NSID}/${key}`;
  const result = await pdsPut(session, uri, groupRecordFor(group, coOrganizers), existingKey ? group.atCid : null);
  await db.update(Groups).set({ atUri: result.uri, atCid: result.cid }).where(eq(Groups.id, group.id));
}
