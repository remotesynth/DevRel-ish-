import assert from "node:assert/strict";
import test from "node:test";
import { blueskyEventPost, communityEventPath, communityEventTimeZone, isUpcomingPublicEvent } from "../src/lib/bluesky-event-post";
import { announcementIdentity, eventAliasKeys, sameAnnouncement, selectEventOccurrences, sourceEventOccurrence } from "../src/lib/bluesky-event-occurrence";
import { classifyEvent, isTechEventForPromotion } from "../src/lib/topical";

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

test("automatic community promotion requires context for ambiguous technology names", () => {
  const comedy = "Good Eggs Presented by Mark Normand, Gary Vider, Matt Ruby";
  const music = "Django Jazz + Red Beans, with Bayou Manouche";
  assert.equal(classifyEvent(comedy, "An independently produced comedy show.").topical, true);
  assert.equal(classifyEvent(music).topical, true);
  assert.equal(isTechEventForPromotion(comedy, "An independently produced comedy show."), false);
  assert.equal(isTechEventForPromotion(music, null), false);
  assert.equal(isTechEventForPromotion("New Year’s Eve on the 33rd Floor :: Vue Orleans Observation Deck :: NOLA", null), false);
  assert.equal(isTechEventForPromotion("Ruby Setnik", "Tickets at https://example.test/programming"), false);
  assert.equal(isTechEventForPromotion("Boston Ruby Meetup", null), true);
  assert.equal(isTechEventForPromotion("An evening with Django", "Build an API with the Django framework."), true);
  assert.equal(isTechEventForPromotion("Coding Class: Web Development & Python", null), true);
});

test("copies of a calendar occurrence share a key and prefer the timed version", () => {
  const source = "https://calendar.colorado.edu/event/science-and-technology-committee-meeting";
  const make = (id: string, startsAt: string, link = source) => ({
    id, startsAt, startsAtMs: Date.parse(startsAt), sourceOccurrence: sourceEventOccurrence([link], startsAt),
  });
  const placeholder = make("midnight record", "2026-12-28T00:00:00-07:00", source + "/?utm_medium=calendar");
  const meeting = make("timed record", "2026-12-28T19:00:00-07:00");
  const nextMeeting = make("next occurrence", "2027-01-04T19:00:00-07:00");
  assert.equal(placeholder.sourceOccurrence, meeting.sourceOccurrence);
  assert.notEqual(meeting.sourceOccurrence, nextMeeting.sourceOccurrence);
  assert.deepEqual(selectEventOccurrences([placeholder, nextMeeting, meeting]), [meeting, nextMeeting]);
});

test("different Meetup occurrences and explicit same-day session links keep separate identities", () => {
  const start = "2026-12-23T01:30:00Z";
  const meetup = "https://www.meetup.com/dmv_builders/events/";
  assert.equal(
    sourceEventOccurrence([meetup + "smhgcvyjcqbdc/?utm_source=feed"], start),
    sourceEventOccurrence(["https://meetup.com/events/smhgcvyjcqbdc"], start),
  );
  assert.notEqual(
    sourceEventOccurrence([meetup + "smhgcvyjcqbdc"], start),
    sourceEventOccurrence([meetup + "smhgcvyjcqbmc"], start),
  );
  assert.equal(
    sourceEventOccurrence(["https://www.ticketmaster.com/ruby-setnik-01-02-2027/event/0C0064F5DFCFB112"], "2027-01-02"),
    sourceEventOccurrence(["https://www.ticketmaster.com/ruby-setnik-01-03-2027/event/0C0064F5DFCFB112"], "2027-01-03"),
  );
  const shared = "https://calendar.example/events/meetup";
  assert.notEqual(
    sourceEventOccurrence([shared + "?occurrence=first"], start),
    sourceEventOccurrence([shared + "?occurrence=second"], start),
  );
  assert.equal(sourceEventOccurrence(["https://example.test/", "https://zoom.us/j/123456789"], start), null);
  assert.equal(sourceEventOccurrence(["https://lu.ma/my-event"], start), sourceEventOccurrence(["https://luma.com/my-event"], start));
});

test("same-day listings from the same publisher match across time, case, punctuation, and ticket links", () => {
  const publisher = "did:plc:abcdefghijklmnopqrstuvwx";
  const early = announcementIdentity("Ruby Setnik", "2027-01-02T19:00:00-06:00", publisher, "");
  const late = announcementIdentity("RUBY SETNIK!", "2027-01-02T21:15:00-06:00", publisher, "Punch Line Irving");
  assert.equal(sameAnnouncement(early, late), true);
  assert.notEqual(
    sourceEventOccurrence(["https://www.ticketmaster.com/ruby-setnik/event/0C0064F5DFCFB112"], early!.day),
    sourceEventOccurrence(["https://www.ticketmaster.com/ruby-setnik/event/0C0064F5DFC6B10C"], late!.day),
  );
  assert.equal(sameAnnouncement(late, announcementIdentity("Ruby Setnik", "2027-01-09", publisher, "Punch Line Irving")), false);
  assert.equal(sameAnnouncement(late, announcementIdentity("Ruby Setnik", "2027-01-02", publisher, "Another Venue")), false);
  assert.equal(sameAnnouncement(early, announcementIdentity("Ruby Setnik", "2027-01-02", "another organizer", "")), false);
});

test("normalized venue and title can identify cross-posts, and stored aliases survive rescheduling", () => {
  const first = announcementIdentity("Coffee & Code", "2027-01-02", "first", "Café Sol, Boston");
  const copy = announcementIdentity("Coffee and Code", "2027-01-02", "second", "Cafe Sol, Boston");
  assert.equal(sameAnnouncement(first, copy), true);
  const original = { meetupId: null, eventUri: "at://example.com/calendar/123", lumaUrl: null, sourceOccurrence: "example.com/event|2027-01-02" };
  const moved = { ...original, sourceOccurrence: "example.com/event|2027-01-03" };
  const saved = new Set(eventAliasKeys("publisher", original));
  assert.ok(eventAliasKeys("publisher", moved).some((key) => saved.has(key)));
  assert.ok(eventAliasKeys("another publisher", moved).every((key) => !saved.has(key)));
});
