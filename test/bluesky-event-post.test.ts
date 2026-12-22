import assert from "node:assert/strict";
import test from "node:test";
import { blueskyEventPost, communityEventPath, communityEventTimeZone, isUpcomingPublicEvent } from "../src/lib/bluesky-event-post";

test("event posts contain a byte-accurate link and fit the Bluesky text limit", () => {
  const date = "2027-01-20T16:00:00+05:30";
  const url = "https://devrelish.tech/events/did:plc:abcdefghijklmnopqrstuvwx/event";
  const post = blueskyEventPost({
    meetupId: null, eventUri: null, lumaUrl: null, title: "👩🏽‍💻".repeat(130),
    startsAt: date, startsAtMs: Date.parse(date), timeZone: communityEventTimeZone(date),
    place: "Online", attribution: "Community event", url,
  }, new Date("2027-01-02T00:00:00Z"));
  const [link] = post.facets;
  assert.equal(Buffer.from(post.text).subarray(link.index.byteStart, link.index.byteEnd).toString(), "Event details");
  assert.equal(link.features[0].uri, url);
  assert.match(post.text, /4:00 PM GMT\+5:30/);
  assert.ok([...new Intl.Segmenter().segment(post.text)].length <= 300);
  assert.ok(Buffer.byteLength(post.text) <= 3000);
});

test("community announcement links stay on the canonical event path", () => {
  const did = "did:plc:abcdefghijklmnopqrstuvwx";
  const uri = `at://${did}/community.lexicon.calendar.event/event`;
  assert.equal(communityEventPath(uri), `/events/${did}/event`);
  assert.equal(communityEventPath(uri + "/extra"), null);
  assert.equal(communityEventPath(uri.replace("/event", "/..")), null);
  assert.equal(communityEventPath(uri.replace("community.lexicon.calendar.event", "app.bsky.feed.post")), null);
});

test("announcements skip canceled, postponed, past, and distant events", () => {
  assert.equal(isUpcomingPublicEvent(150, null, 100, 200), true);
  assert.equal(isUpcomingPublicEvent(150, "community.lexicon.calendar.event#rescheduled", 100, 200), true);
  for (const status of ["canceled", "community.lexicon.calendar.event#cancelled", "postponed"]) {
    assert.equal(isUpcomingPublicEvent(150, status, 100, 200), false);
  }
  assert.equal(isUpcomingPublicEvent(99, null, 100, 200), false);
  assert.equal(isUpcomingPublicEvent(201, null, 100, 200), false);
});
