import type { APIRoute } from "astro";
import { and, AtMemberships, db, Groups, eq } from "astro:db";
import { getPersonalWriteAccess, pdsPut } from "../../../../lib/atproto-pds";
import { MEMBERSHIP_NSID, MembershipRole } from "../../../../lib/atproto-records";
import { reserveRepoRecordKey } from "../../../../lib/repo-record-keys";

export const prerender = false;

export const POST: APIRoute = async ({ params, locals, redirect }) => {
  if (!locals.user) {
    return redirect("/auth/login?redirect=%2Fgroups", 303);
  }

  const { id } = params;
  if (!id) return json({ error: "Missing group ID." }, 400);

  const [group] = await db.select().from(Groups).where(eq(Groups.id, id));
  if (!group || group.status !== "active") {
    return json({ error: "Group not found." }, 404);
  }

  if (group.atmosphereDid) {
    return json({ error: "This Atmosphere Group manages membership through its group host." }, 409);
  }

  if (!group.atUri || !group.atCid) {
    return json({ error: "This group is not yet published to the ATProto network." }, 400);
  }

  const groupPath = group.customSlug ? `/${group.customSlug}` : `/groups/${group.slug}`;
  try {
    const { session, consent } = await getPersonalWriteAccess(locals.user.did, MEMBERSHIP_NSID, groupPath);
    if (consent !== null) return redirect(consent, 303);
    const [membership] = await db.select({ uri: AtMemberships.uri }).from(AtMemberships)
      .where(and(eq(AtMemberships.did, session.did), eq(AtMemberships.groupUri, group.atUri)));
    if (!membership) {
      const { rkey, createdAt } = await reserveRepoRecordKey(session.did, MEMBERSHIP_NSID, group.id);
      await pdsPut(session, `at://${session.did}/${MEMBERSHIP_NSID}/${rkey}`, {
        group: { uri: group.atUri, cid: group.atCid },
        role: MembershipRole.member,
        createdAt: createdAt.toISOString(),
      });
    }
  } catch (err) {
    console.error("[groups/join] PDS write failed:", err);
    return json({ error: "Could not post membership to ATProto. Please try again." }, 500);
  }

  // Redirect back to the group page
  return new Response(null, {
    status: 302,
    headers: { Location: `${groupPath}?joined=atproto` },
  });
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
