import assert from "node:assert/strict";
import test from "node:test";
import { hasPrivateGroupScope, privateGroupScope, PRIVATE_GROUP_INFO, PRIVATE_GROUP_TYPE } from "../src/lib/private-group-scopes";
import { privateEventLink, privateGroupPath, privateGroupRef, privateGroupReturnPath, readPrivateGroup } from "../src/lib/private-groups";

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
});

test("private group URLs accept only this app's group paths and valid identifiers", () => {
  const ref = privateGroupRef(owner, key);
  assert.ok(ref);
  const path = privateGroupPath(ref);
  assert.equal(privateGroupReturnPath(path), path);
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
