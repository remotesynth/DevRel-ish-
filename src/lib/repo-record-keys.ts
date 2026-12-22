import { TID } from "@atproto/common-web";
import { db, eq, RepoRecordKeys } from "astro:db";

/** Allocate before sending the write, so timeouts and concurrent retries use the same URI. */
export async function reserveRepoRecordKey(did: string, collection: string, id: string) {
  const subject = JSON.stringify([did, collection, id]);
  const [inserted] = await db.insert(RepoRecordKeys)
    .values({ subject, rkey: TID.nextStr(), createdAt: new Date() })
    .onConflictDoNothing()
    .returning();
  if (inserted) return inserted;
  const [existing] = await db.select().from(RepoRecordKeys).where(eq(RepoRecordKeys.subject, subject));
  if (!existing) throw new Error("Could not reserve a repository record key");
  return existing;
}
