import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { get } from "node:http";
import { setTimeout } from "node:timers/promises";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { l } from "@atproto/lex-schema";
import { TID } from "@atproto/common-web";
import { SpaceReader, delegationTokenProviderFor } from "@atproto/lex-space";
import {
  NodeOAuthClient, buildAtprotoLoopbackClientMetadata, createDidResolver, requestLocalLock,
} from "@atproto/oauth-client-node";
import { buildCalendarEvent, EVENT_NSID, RSVP_NSID, RsvpStatus } from "../src/lib/atproto-records.ts";
import { pdsPut } from "../src/lib/atproto-repo.ts";
import { personalWriteScope, SIGN_IN_SCOPE } from "../src/lib/oauth-scopes.ts";

const HOST = "http://localhost:2600";
const HOST_DID = "did:web:localhost%3A2600";
const MEMBERSHIP = "org.atgrp.membership";
const CONFIRMATION = "org.atgrp.confirmation";
const EVENT_SCOPE = `repo:${EVENT_NSID}`;
const MEMBER_SCOPE = `space:org.atgrp.members?collection=${MEMBERSHIP}`;
const MEMBERS_READ = "space:org.atgrp.members?action=read";
const WRITE_SCOPE = `atproto ${EVENT_SCOPE} ${MEMBER_SCOPE} ${MEMBERS_READ}`;
const PARTICIPATE_SCOPE = `atproto space:org.atgrp.members?authority=*&collection=${CONFIRMATION}&action=create`;
const children = [];

function localOrigin(value) {
  const url = new URL(value);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname), `Expected a loopback URL: ${url.origin}`);
  return url.origin;
}

async function body(response, action) {
  const text = await response.text();
  assert.ok(response.ok, `${action} returned ${response.status}: ${text}`);
  return text ? JSON.parse(text) : undefined;
}

function post(input, authorization) {
  return {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(authorization && { Authorization: authorization }) },
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(8_000),
  };
}

async function startWorld() {
  const pds = spawn(process.execPath, ["harness/pds.mjs", "--accounts", "alice,bob"], { stdio: ["pipe", "pipe", "inherit"] });
  children.push(pds);
  const output = createInterface({ input: pds.stdout });
  let world;
  for await (const line of output) {
    if (!line.startsWith('{"pds"')) continue;
    world = JSON.parse(line);
    break;
  }
  pds.stdout.resume();
  assert.ok(world, "The reference PDS did not start");
  localOrigin(world.pds);
  localOrigin(world.plc);
  const host = spawn("group-host", [], {
    env: {
      ...process.env,
      PORT: "2600", PUBLIC_URL: HOST, SERVICE_DID: HOST_DID, DID_WEB_SCHEME: "http",
      DATA_DIR: mkdtempSync(join(tmpdir(), "devrelish-group-host-")), PLC_URL: world.plc,
      HANDLE_DOMAIN: ".groups.test", HANDLE_RESOLVERS: world.pds,
      DNS_SERVERS: "127.0.0.1:1", INVITE_REQUIRED: "false", RATE_LIMITS: "off",
    },
    stdio: ["ignore", "ignore", "inherit"],
  });
  children.push(host);
  for (let attempt = 0; attempt < 80; attempt++) {
    const ready = await fetch(`${HOST}/xrpc/com.atproto.server.describeServer`).catch(() => null);
    if (ready?.ok) return world;
    if (host.exitCode !== null) throw new Error(`Group host exited (${host.exitCode})`);
    await setTimeout(100);
  }
  throw new Error("The reference group host did not start");
}

async function personalCall(world, person, method, input) {
  const personal = await body(await fetch(`${world.pds}/xrpc/com.atproto.server.createSession`, post({ identifier: person.handle, password: person.password })), "Sign in to fixture PDS");
  const params = new URLSearchParams({ aud: HOST_DID, lxm: method });
  const proof = await body(await fetch(`${world.pds}/xrpc/com.atproto.server.getServiceAuth?${params}`, {
    headers: { Authorization: `Bearer ${personal.accessJwt}` },
  }), "Get fixture service auth");
  return body(await fetch(`${HOST}/xrpc/${method}`, post(input, `Bearer ${proof.token}`)), method);
}

function store() {
  const values = new Map();
  return {
    get: async (key) => values.get(key),
    set: async (key, value) => { values.set(key, value); },
    del: async (key) => { values.delete(key); },
  };
}

function oauthClient(world, scope, sessionStore = store()) {
  let approver;
  const callback = "http://127.0.0.1:4321/pilot-callback";
  const oauth = new NodeOAuthClient({
    clientMetadata: buildAtprotoLoopbackClientMetadata({ scope, redirect_uris: [callback] }),
    allowHttp: true,
    plcDirectoryUrl: world.plc,
    handleResolver: world.pds,
    requestLock: requestLocalLock,
    stateStore: store(),
    sessionStore,
    async fetch(input, init) {
      const response = await fetch(input, init);
      if (response.ok && new URL(response.url).pathname === "/oauth/token") {
        const token = await response.clone().json();
        approver = token.member;
      }
      return response;
    },
  });
  return { oauth, sessionStore, getApprover: () => approver };
}

async function approveGroup(world, client, group, person) {
  const consent = await client.oauth.authorize(group, { scope: WRITE_SCOPE });
  assert.equal(localOrigin(consent.href), HOST);
  const requestUri = consent.searchParams.get("request_uri");
  assert.ok(requestUri);
  const { redirectUrl } = await personalCall(world, person, "org.atgrp.internal.approveAuthorization", { requestUri, group });
  const { session } = await client.oauth.callback(new URL(redirectUrl).searchParams);
  assert.equal(session.did, group);
  assert.equal(client.getApprover(), person.did);
  return session;
}

// Drive the disposable PDS's sign-in and consent endpoints as a browser would.
// The pilot uses fresh synthetic accounts and a loopback client throughout.
async function signInToFixturePds(world, client, person, scope = PARTICIPATE_SCOPE) {
  const consent = await client.oauth.authorize(person.did, { scope });
  const origin = localOrigin(consent.href);
  assert.equal(origin, localOrigin(world.pds));
  const cookies = new Map();
  function remember(setCookies) {
    for (const raw of setCookies) {
      const pair = raw.split(";", 1)[0];
      const pivot = pair.indexOf("=");
      cookies.set(pair.slice(0, pivot), pair.slice(pivot + 1));
    }
  }
  const page = await new Promise((resolve, reject) => {
    get(consent, {
      headers: { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document", "Sec-Fetch-Site": "none" },
      signal: AbortSignal.timeout(8_000),
    }, resolve).on("error", reject);
  });
  page.resume();
  assert.equal(page.statusCode, 200, "The fixture PDS must return its authorization page");
  remember(page.headers["set-cookie"] ?? []);
  async function consentRequest(endpoint, input) {
    const csrf = cookies.get("csrf-token");
    assert.ok(csrf, "PDS issued no CSRF cookie");
    const init = post(input);
    const response = await fetch(`${origin}/@atproto/oauth-provider/~api/${endpoint}`, {
      ...init,
      mode: "same-origin",
      headers: {
        ...init.headers,
        Cookie: [...cookies].map(([key, value]) => `${key}=${value}`).join("; "),
        Origin: origin,
        Referer: consent.href,
        "Sec-Fetch-Mode": "same-origin",
        "Sec-Fetch-Site": "same-origin",
        "X-CSRF-Token": csrf,
      },
    });
    remember(response.headers.getSetCookie());
    return body(response, `Fixture PDS ${endpoint}`);
  }
  const { account } = await consentRequest("sign-in", {
    locale: "en", identifier: person.handle, password: person.password, remember: true,
  });
  assert.equal(account.did, person.did);
  const { url } = await consentRequest("consent", { did: person.did });
  const { session } = await client.oauth.callback(new URL(url).searchParams);
  assert.equal(session.did, person.did);
  return session;
}

async function repoRecord(group, collection, rkey) {
  const params = new URLSearchParams({ repo: group, collection, rkey });
  const response = await fetch(`${HOST}/xrpc/com.atproto.repo.getRecord?${params}`);
  return body(response, `Read public ${collection}`);
}

function groupWrite(session, method, input) {
  return session.fetchHandler(`/xrpc/${method}`, post(input));
}

async function run() {
  const world = await startWorld();
  const [alice, bob] = world.accounts;
  const groupClient = oauthClient(world, WRITE_SCOPE);
  const didResolver = createDidResolver({ plcDirectoryUrl: world.plc, allowHttp: true });
  const { did: group, meta, members } = await personalCall(world, alice, "org.atgrp.internal.createGroup", {
    handle: "devrelish-pilot.groups.test", displayName: "DevRelish Pilot", joinPolicy: "open", metaPublicRead: true,
  });
  const { didDoc } = await groupClient.oauth.identityResolver.resolve(group);
  assert.equal(didDoc.id, group);
  const declaration = await repoRecord(group, "org.atgrp.declaration", "self");
  assert.equal(declaration.value.$type, "org.atgrp.declaration");
  const metaSchema = l.space("literal:self", "org.atgrp.meta", []);
  const publicMeta = SpaceReader.openSpace(metaSchema, meta, { didResolver });
  const about = await publicMeta.getRecord("org.atgrp.about", "self", { repo: group });
  assert.equal(about.body.value.displayName, "DevRelish Pilot");
  const config = await publicMeta.getRecord("org.atgrp.config", "self", { repo: group });
  assert.equal(config.body.value.joinPolicy, "open");
  console.log("PASS: resolve group DID and read its declaration, profile and join policy");
  const membersSchema = l.space("literal:self", "org.atgrp.members", []);
  const publicMembers = SpaceReader.openSpace(membersSchema, members, { didResolver });
  await assert.rejects(() => publicMembers.getRecord(MEMBERSHIP, alice.did, { repo: group }));
  const joined = await personalCall(world, bob, "org.atgrp.requestJoin", { group });
  assert.equal(joined.status, "admitted");
  assert.equal(joined.membership.uri, `${members}/${group}/${MEMBERSHIP}/${bob.did}`);
  const memberClient = oauthClient(world, PARTICIPATE_SCOPE);
  const personalSession = await signInToFixturePds(world, memberClient, bob);
  const createdAt = new Date().toISOString();
  const confirmation = await body(await groupWrite(personalSession, "com.atproto.space.putRecord", {
    repo: bob.did, space: members, collection: CONFIRMATION, rkey: "self", record: { $type: CONFIRMATION, createdAt },
  }), "Confirm membership from Bob's PDS");
  assert.equal(confirmation.uri, `${members}/${bob.did}/${CONFIRMATION}/self`);
  console.log("PASS: second account joins and confirms membership from its own PDS");
  const rkey = TID.nextStr();
  const event = buildCalendarEvent({
    name: "DevRelish group host pilot", description: "An event in the disposable local network.",
    createdAt, startsAt: new Date(Date.now() + 86_400_000).toISOString(),
    canonicalUrl: "https://example.invalid/gatherings/pilot/rsvp",
  });
  const eventBody = { repo: group, collection: EVENT_NSID, rkey, record: { $type: EVENT_NSID, ...event } };
  const writerMethod = "com.atproto.repo.putRecord";
  const eventUri = `at://${group}/${EVENT_NSID}/${rkey}`;
  const ordinary = await approveGroup(world, groupClient, group, bob);
  const denied = await groupWrite(ordinary, writerMethod, eventBody);
  assert.ok([400, 403].includes(denied.status), "A regular member must be denied publication as the group");
  const refused = await denied.json();
  assert.ok(["ScopeMissing", "Forbidden", "InsufficientScope"].includes(refused.error), JSON.stringify(refused));
  const aliceGrant = await approveGroup(world, groupClient, group, alice);
  const signedMembers = SpaceReader.openSpace(membersSchema, members, {
    didResolver, delegationTokenProvider: delegationTokenProviderFor(aliceGrant),
  });
  const memberConfirmation = await signedMembers.getRecord(CONFIRMATION, "self", { repo: bob.did });
  assert.equal(memberConfirmation.body.value.createdAt, createdAt);
  const created = await pdsPut(aliceGrant, eventUri, event);
  assert.equal(created.uri, eventUri);
  const publicCopy = await repoRecord(group, EVENT_NSID, rkey);
  assert.equal(publicCopy.cid, created.cid);
  assert.equal(publicCopy.value.name, event.name);
  console.log("PASS: delegated OAuth lets an admin publish a publicly readable event under the group DID");
  await body(await groupWrite(aliceGrant, "com.atproto.space.putRecord", {
    repo: group, space: members, collection: MEMBERSHIP, rkey: bob.did,
    record: { $type: MEMBERSHIP, roles: ["admin", "member"], createdAt },
  }), "Promote Bob to admin");
  // Keep the prior grant in its own store so it can be exercised after the
  // handoff, independently of the new grant held by the publishing worker.
  const oldClient = oauthClient(world, WRITE_SCOPE);
  await approveGroup(world, oldClient, group, alice);
  const staleGrant = await oldClient.oauth.restore(group);
  await body(await groupWrite(staleGrant, writerMethod, eventBody), "Verify Alice's restored grant before removal");
  const bobGrant = await approveGroup(world, groupClient, group, bob);
  await body(await groupWrite(bobGrant, "com.atproto.space.deleteRecord", {
    repo: group, space: members, collection: MEMBERSHIP, rkey: alice.did,
  }), "Bob removes Alice from the group");
  const staleAttempt = await groupWrite(staleGrant, writerMethod, eventBody).catch((error) => error);
  if (staleAttempt instanceof Response) {
    assert.ok([400, 401, 403].includes(staleAttempt.status), "Alice's previous grant must be rejected by the host");
    await staleAttempt.body?.cancel();
  } else {
    assert.match(String(staleAttempt), /invalid_grant|revoked|invalid token/i);
  }
  const workerClient = oauthClient(world, WRITE_SCOPE, groupClient.sessionStore);
  const restored = await workerClient.oauth.restore(group, true);
  const updated = await pdsPut(restored, eventUri, { ...event, description: "Updated by the incoming organizer." });
  assert.equal(updated.uri, created.uri);
  assert.notEqual(updated.cid, created.cid);
  const updatedCopy = await repoRecord(group, EVENT_NSID, rkey);
  assert.equal(updatedCopy.value.description, "Updated by the incoming organizer.");
  console.log("PASS: a removed organizer loses publication access and the incoming organizer updates the same event URI");

  const scope = personalWriteScope(RSVP_NSID);
  const attendeeClient = oauthClient(world, scope);
  const identitySession = await signInToFixturePds(world, attendeeClient, alice, SIGN_IN_SCOPE);
  assert.equal((await identitySession.getTokenInfo(false)).scope, SIGN_IN_SCOPE);
  const rsvpUri = `at://${alice.did}/${RSVP_NSID}/${TID.nextStr()}`;
  const rsvp = { subject: { uri: updated.uri, cid: updated.cid }, status: RsvpStatus.going, createdAt };
  await assert.rejects(() => pdsPut(identitySession, rsvpUri, rsvp));
  const rsvpSession = await signInToFixturePds(world, attendeeClient, alice, scope);
  const published = await pdsPut(rsvpSession, rsvpUri, rsvp);
  assert.equal(published.uri, rsvpUri);
  await attendeeClient.oauth.revoke(alice.did);
  await assert.rejects(() => attendeeClient.oauth.restore(alice.did));
  console.log("PASS: identity-only sign-in, consent for a real RSVP write, and session revocation");
}
try {
  await run();
}
finally {
  for (const child of children.reverse())
    child.kill("SIGTERM");
}
