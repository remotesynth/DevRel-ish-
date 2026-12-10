import assert from "node:assert/strict";
import { test } from "node:test";
import { canPublishAsGroup, GROUP_OAUTH_SCOPE, GROUP_WRITE_SCOPES, parseGroupDid } from "../src/lib/atmosphere-group";

test("Atmosphere Group lookup accepts a DID and rejects URLs or record paths", () => {
  const did = "did:plc:abcdefghijklmnopqrstuvwx";
  assert.equal(parseGroupDid(` ${did} `), did);
  assert.equal(parseGroupDid(`at://${did}/org.atgrp.declaration/self`), null);
  assert.equal(parseGroupDid(`${did}/org.atgrp.declaration/self`), null);
  assert.equal(parseGroupDid("https://localhost/group"), null);
});

test("group publication requires both delegated repo scopes", () => {
  const [event, metadata] = GROUP_WRITE_SCOPES;
  assert.equal(canPublishAsGroup(GROUP_OAUTH_SCOPE), true);
  assert.equal(canPublishAsGroup(`atproto ${metadata} ${event}`), true);
  assert.equal(canPublishAsGroup(`atproto ${event}`), false);
  assert.equal(canPublishAsGroup(`atproto ${event} ${metadata}?action=create`), false);
  assert.equal(canPublishAsGroup("atproto transition:generic"), false);
});
