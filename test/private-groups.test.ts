import assert from "node:assert/strict";
import test from "node:test";
import { hasPrivateGroupScope, privateGroupScope, PRIVATE_GROUP_INFO, PRIVATE_GROUP_TYPE } from "../src/lib/private-group-scopes";
import {
  deletePrivateGroup, privateEventLink, privateGroupPath, privateGroupRef, privateGroupReturnPath,
  readPrivateGroup, updatePrivateGroup,
} from "../src/lib/private-groups";

const owner = "did:plc:abcdefghijklmnopqrstuvwx" as const;
const key = "b4446619-d7c2-443e-97cd-a0b78c94ee57";

test("Spaces access requires the DevRel(ish) space type and distinct organizer permissions", () => {
  const reader = privateGroupScope("read");
  const organizer = privateGroupScope("organize");
  assert.equal(hasPrivateGroupScope("atproto", "read", owner), false);
  assert.equal(hasPrivateGroupScope(reader, "read", owner), true);
  assert.equal(hasPrivateGroupScope(reader, "organize", owner), false);
  assert.equal(hasPrivateGroupScope(organizer.replace("&manage=update", ""), "organize", owner), false);
  assert.equal(hasPrivateGroupScope(organizer.replace("authority=self", "authority=did:plc:other"), "organize", owner), false);
  assert.equal(hasPrivateGroupScope(organizer.replace("authority=self", `authority=${owner}`), "organize", owner), true);
  assert.equal(hasPrivateGroupScope(organizer.replaceAll(PRIVATE_GROUP_TYPE, "tech.example.group"), "read", owner), false);
  const deletion = privateGroupScope("delete");
  assert.equal(hasPrivateGroupScope(organizer, "delete", owner), false);
  assert.equal(hasPrivateGroupScope(deletion, "delete", owner), true);
  assert.equal(hasPrivateGroupScope(deletion.replace("authority=self&action=read_self&manage=delete", "authority=*&action=read_self&manage=delete"), "delete", owner), false);
});

test("private group URLs accept only this app's group paths and valid identifiers", () => {
  const ref = privateGroupRef(owner, key);
  assert.ok(ref);
  const path = privateGroupPath(ref);
  assert.equal(privateGroupReturnPath(path), path);
  assert.equal(privateGroupReturnPath(`${path}/delete`), `${path}/delete`);
  assert.equal(privateGroupReturnPath(`${path}/delete/extra`), "/private-groups");
  assert.equal(privateGroupReturnPath("/private-groups/new"), "/private-groups/new");
  assert.equal(privateGroupReturnPath(`${path}?redirect=//example.test`), "/private-groups");
  assert.equal(privateGroupReturnPath("//example.test/private-groups"), "/private-groups");
  assert.equal(privateGroupReturnPath("/private-groups/%XX/invalid"), "/private-groups");
  assert.equal(privateGroupRef("did:web:example.test", "../x"), null);
  assert.equal(privateGroupRef("example.test", key), null);
});

test("event links rendered from Space records allow ordinary HTTPS URLs only", () => {
  assert.equal(privateEventLink("https://example.test/meet"), "https://example.test/meet");
  assert.equal(privateEventLink("https://user:secret@example.test/meet"), null);
  assert.equal(privateEventLink("javascript:alert(1)"), null);
  assert.equal(privateEventLink("//example.test/meet"), null);
});

test("an organizer reads the profile from the exact Space and refuses a public policy", async () => {
  const ref = privateGroupRef(owner, key);
  assert.ok(ref);
  let publicRead = false;
  let profileReads = 0;
  const agent = {
    did: owner,
    async fetchHandler(path: string) {
      const url = new URL(path, "https://pds.example.test");
      assert.equal(url.searchParams.get("space"), ref.toString());
      if (url.pathname === "/xrpc/com.atproto.space.getSpace") {
        return Response.json({
          space: ref.toString(),
          policy: { $type: "com.atproto.memberspace.policy", publishPolicy: true, publicRead },
        });
      }
      assert.equal(url.pathname, "/xrpc/com.atproto.space.getRecord");
      assert.equal(url.searchParams.get("repo"), owner);
      assert.equal(url.searchParams.get("collection"), PRIVATE_GROUP_INFO);
      profileReads++;
      return Response.json({
        uri: `at://${owner}/${PRIVATE_GROUP_INFO}/self`,
        cid: "bafyreicrd3rgi6uyu2kftxj4fgghkmsf47swtf4lhkaurer5zzmzwjw3tm",
        value: { $type: PRIVATE_GROUP_INFO, name: "Member workshop" },
      });
    },
  };
  assert.equal((await readPrivateGroup(agent, ref)).profile.name, "Member workshop");
  publicRead = true;
  await assert.rejects(() => readPrivateGroup(agent, ref), /private groups policy/);
  assert.equal(profileReads, 1);
});

test("closing a group preserves group data and pauses new activity until the organizer reopens it", async () => {
  const ref = privateGroupRef(owner, key);
  assert.ok(ref);
  let profile: { $type: string; name: string; description: string; closed?: boolean } = {
    $type: PRIVATE_GROUP_INFO, name: "Member workshop", description: "Private notes",
  };
  let membershipWrites = 0;
  const session = {
    did: owner,
    async fetchHandler(path: string, init?: RequestInit) {
      const url = new URL(path, "https://pds.example.test");
      if (url.pathname.endsWith(".getSpace")) {
        return Response.json({
          space: ref.toString(), policy: { $type: "com.atproto.memberspace.policy", publishPolicy: true },
        });
      }
      const identity = {
        uri: `at://${owner}/${PRIVATE_GROUP_INFO}/self`,
        cid: "bafyreicrd3rgi6uyu2kftxj4fgghkmsf47swtf4lhkaurer5zzmzwjw3tm",
      };
      if (url.pathname.endsWith(".getRecord")) return Response.json({ ...identity, value: profile });
      assert.ok(init?.body);
      const body = JSON.parse(String(init.body));
      assert.equal(body.space, ref.toString());
      if (url.pathname.endsWith(".putRecord")) {
        profile = body.record;
        return Response.json(identity);
      }
      assert.ok(url.pathname.endsWith(".putMembers"));
      membershipWrites++;
      return new Response(null, { status: 200 });
    },
  };
  const change = (action: string, fields: Record<string, string> = {}) => {
    const form = new FormData();
    for (const [name, value] of Object.entries({ action, ...fields })) form.set(name, value);
    return updatePrivateGroup(session, ref, form);
  };
  const account = "did:plc:zyxwvutsrqponmlkjihgfedc";
  await change("close-group");
  assert.deepEqual(profile, { $type: PRIVATE_GROUP_INFO, name: "Member workshop", description: "Private notes", closed: true });
  await assert.rejects(() => change("add-member", { account }), /Reopen this group/);
  await assert.rejects(() => change("create-event"), /Reopen this group/);
  assert.equal(membershipWrites, 0);
  await change("reopen-group");
  assert.equal(profile.closed, false);
  await change("add-member", { account });
  assert.equal(membershipWrites, 1);
});

test("only the Space authority can delete the selected private Space and retries tolerate its absence", async () => {
  const ref = privateGroupRef(owner, key);
  assert.ok(ref);
  let deleted = false;
  const agent = {
    did: owner,
    async fetchHandler(path: string, init: RequestInit) {
      const url = new URL(path, "https://pds.example.test");
      if (url.pathname.endsWith(".getSpace")) {
        if (deleted) return Response.json({ error: "SpaceNotFound" }, { status: 400 });
        return Response.json({
          space: ref.toString(), policy: { $type: "com.atproto.memberspace.policy", publishPolicy: true },
        });
      }
      assert.equal(url.pathname, "/xrpc/com.atproto.space.deleteSpace");
      assert.equal(init.method, "POST");
      assert.deepEqual(JSON.parse(String(init.body)), { space: ref.toString() });
      deleted = true;
      return new Response(null, { status: 200 });
    },
  };
  await assert.rejects(() => deletePrivateGroup({ ...agent, did: "did:plc:zyxwvutsrqponmlkjihgfedc" }, ref), /Only the organizer/);
  assert.equal(deleted, false);
  await deletePrivateGroup(agent, ref);
  assert.equal(deleted, true);
  await deletePrivateGroup(agent, ref);
});
