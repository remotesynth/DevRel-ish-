import { randomUUID } from "node:crypto";
import type { APIRoute } from "astro";
import { and, AppUser, db, eq, Groups, isNull, OAuthSession, PublicationOutbox } from "astro:db";
import { readGroupDeclaration } from "../../../lib/atmosphere-group";
import { completeGroupAuthorization } from "../../../lib/atmosphere-group-oauth";
import { canConnectAtmosphereGroup } from "../../../lib/group-publisher";
import { enqueueGroupPublication } from "../../../lib/publication-outbox";
import { SESSION_COOKIE } from "../../../lib/session";

export const prerender = false;

export const GET: APIRoute = async ({ url, locals, cookies, redirect }) => {
  const user = locals.user;
  const browserSessionId = cookies.get(SESSION_COOKIE)?.value;
  if (!user?.groupId || !browserSessionId) return redirect("/auth/login");
  const connectPath = "/dashboard/group/atmosphere";
  const groupId = user.groupId;
  let grant: Awaited<ReturnType<typeof completeGroupAuthorization>> | undefined;

  try {
    grant = await completeGroupAuthorization(url.searchParams, browserSessionId, user.did, groupId);
    const connection = grant;
    const declaration = await readGroupDeclaration(connection.did);
    if (!declaration) throw new Error("The approved group no longer has a public declaration");

    await db.transaction(async (tx) => {
      const [organizer] = await tx.select().from(AppUser).where(eq(AppUser.did, user.did));
      const [group] = await tx.select().from(Groups).where(eq(Groups.id, groupId));
      if (!organizer || !group || !canConnectAtmosphereGroup(group, organizer) ||
          (group.atmosphereDid && group.atmosphereDid !== connection.did)) {
        throw new Error("The organizer or group connection changed during approval");
      }

      const grantId = randomUUID();
      const [connected] = await tx.update(Groups).set({
        atmosphereDid: connection.did,
        atmosphereGrantId: grantId,
        publisherDid: connection.did,
        atUri: declaration.uri,
        atCid: declaration.cid,
      }).where(and(
        eq(Groups.id, group.id),
        group.atmosphereGrantId
          ? eq(Groups.atmosphereGrantId, group.atmosphereGrantId)
          : isNull(Groups.atmosphereGrantId),
      )).returning({ id: Groups.id });
      if (!connected) throw new Error("The group connection was updated by another request");

      await tx.insert(OAuthSession).values({ did: `group:${grantId}`, value: connection.value });
      if (group.atmosphereGrantId) {
        await tx.delete(OAuthSession).where(eq(OAuthSession.did, `group:${group.atmosphereGrantId}`));
      }

      // Make work backed off under the old grant due immediately. A group job
      // also picks up events that were created before a publisher was connected.
      const now = new Date();
      await tx.update(PublicationOutbox).set({
        attempts: 0, lastError: null, nextAttemptAt: now, revision: randomUUID(), updatedAt: now,
      }).where(eq(PublicationOutbox.groupId, group.id));
      if (!group.atmosphereDid) await enqueueGroupPublication(group.id, tx);
    });

    return redirect("/dashboard/group?atmosphere=connected");
  } catch (error) {
    await grant?.revoke().catch(() => {});
    console.warn("[auth/group-callback] Group authorization could not be connected", error instanceof Error ? error.name : "");
    return redirect(`${connectPath}?error=authorization`);
  }
};
