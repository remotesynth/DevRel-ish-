import assert from "node:assert/strict";
import test from "node:test";
import { TID } from "@atproto/common-web";
import { adoptedEventValues, readCalendarEvent } from "../src/lib/adopted-event";
import { didDocumentUrl } from "../src/lib/atproto-identity";
import { buildAddress, buildCalendarEvent, EVENT_NSID, EventStatus, MEMBERSHIP_NSID, RSVP_NSID } from "../src/lib/atproto-records";
import { pdsPut } from "../src/lib/atproto-repo";
import { localReturnPath } from "../src/lib/oauth-intent";
import { CLIENT_SCOPE, PUBLISHER_SCOPE, SIGN_IN_SCOPE, canPublishLegacyGroup, hasRepoWrite, personalWriteScope } from "../src/lib/oauth-scopes";

const DID = "did:plc:abcdefghijklmnopqrstuvwx";
const createdAt = "2026-12-15T19:00:00.000Z";
const cid = "bafyreie5cvkhnc4twg4wje4gwnr7xzq6re7yb6n3nowq4ksyaz3x3bqipc";

test("new public writes validate both record keys and calendar fields before calling the PDS", async () => {
  const key = TID.nextStr();
  const uri = `at://${DID}/${EVENT_NSID}/${key}`;
  const writes: unknown[] = [];
  const session = {
    did: DID as `did:plc:${string}`,
    fetchHandler: async (_path: string, init?: RequestInit) => {
      writes.push(JSON.parse(String(init?.body)));
      return Response.json({ uri, cid });
    },
  };
  const location = buildAddress({ country: "United States", locality: "Philadelphia" });
  assert.equal(location?.country, "US");
  const event = buildCalendarEvent({ name: "Tech meetup", description: "", startsAt: createdAt, createdAt, location });
  await assert.rejects(pdsPut(session, uri, { ...event, startsAt: "next Sunday" }));
  await assert.rejects(pdsPut(session, `at://${DID}/${EVENT_NSID}/gathering-old`, event), /Invalid record key/);
  await assert.rejects(pdsPut(session, `at://${DID}/${RSVP_NSID}/${key}`, { status: "going" }));
  assert.equal(writes.length, 0);
  await pdsPut(session, uri, event);
  await pdsPut(session, uri, event);
  assert.deepEqual(writes[0], writes[1]);
});

test("a legacy edit uses the current CID without recreating a missing record", async () => {
  const uri = `at://${DID}/${EVENT_NSID}/gathering-old`;
  const calls: string[] = [];
  const session = {
    did: DID as `did:plc:${string}`,
    fetchHandler: async (path: string, init?: RequestInit) => {
      calls.push(path);
      if (!init) return Response.json({ uri, cid });
      assert.equal(JSON.parse(String(init.body)).swapRecord, cid);
      return Response.json({ uri, cid });
    },
  };
  await pdsPut(session, uri, { name: "Legacy event", createdAt }, "a prior CID");
  assert.equal(calls.length, 2);
  const deleted = { ...session, fetchHandler: async () => new Response(null, { status: 404 }) };
  await assert.rejects(pdsPut(deleted, uri, { name: "Legacy event", createdAt }, cid), /Legacy record is unavailable/);
});

test("adopted events retain their source instant and handle schedule and status edits", () => {
  const record = {
    name: "Tech meetup", startsAt: "2026-12-22T18:00:00-05:00", endsAt: "2026-12-22T22:00:00-05:00",
    locations: [null, { $type: "example.future.location", name: "Indy Hall" }],
    uris: [{ uri: "javascript:ignored" }, { uri: "https://smokesignal.events/example/event" }],
  };
  const event = readCalendarEvent(record);
  assert.ok(event);
  const adopted = adoptedEventValues(event);
  assert.equal(adopted?.date.toISOString(), "2026-12-22T23:00:00.000Z");
  assert.equal(adopted?.atSourceEndsAt, "2026-12-23T03:00:00.000Z");
  assert.equal(adopted?.atSourceUrl, "https://smokesignal.events/example/event");
  assert.equal(adoptedEventValues({ ...event, status: EventStatus.cancelled })?.status, "canceled");
  assert.equal(adoptedEventValues({ ...event, start: null }), null);
  assert.equal(readCalendarEvent({ name: ["wrong shape"] }), null);
});

test("personal consent grows only by the requested collection and return URLs stay local", () => {
  const rsvp = personalWriteScope(RSVP_NSID, SIGN_IN_SCOPE);
  assert.ok(hasRepoWrite(rsvp, RSVP_NSID));
  assert.ok(!hasRepoWrite(rsvp, MEMBERSHIP_NSID));
  assert.ok(!hasRepoWrite(rsvp, RSVP_NSID, ["delete"]));
  const both = personalWriteScope(MEMBERSHIP_NSID, rsvp);
  assert.ok(hasRepoWrite(both, RSVP_NSID));
  assert.ok(hasRepoWrite(both, MEMBERSHIP_NSID));
  assert.ok(!CLIENT_SCOPE.includes("transition:generic"));
  assert.ok(canPublishLegacyGroup(PUBLISHER_SCOPE));
  assert.ok(!canPublishLegacyGroup(both));
  assert.equal(localReturnPath("/gatherings/a/rsvp?from=sign-in"), "/gatherings/a/rsvp?from=sign-in");
  for (const value of ["//example.com", "/\\example.com", "https://example.com", "/\n/example.com"]) {
    assert.equal(localReturnPath(value), null);
  }
});

test("did:web authorities, paths, and encoded ports resolve to the correct document URL", () => {
  assert.equal(didDocumentUrl("did:web:example.com"), "https://example.com/.well-known/did.json");
  assert.equal(didDocumentUrl("did:web:example.com:users:alice"), "https://example.com/users/alice/did.json");
  assert.equal(didDocumentUrl("did:web:example.com%3A8443:users:alice"), "https://example.com:8443/users/alice/did.json");
});
