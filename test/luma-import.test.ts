import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { inspectLumaCalendar, lumaCalendarUrl, lumaEventUrl, lumaFeedUrl, parseLumaCalendar, readLimitedText } from "../src/lib/luma-import";
import { MOCK_LUMA_FEED_URL } from "../src/lib/luma-import-types";
import { lumaEventInstant, resolveLumaSchedule } from "../src/lib/luma-schedule";
import { buildCalendarEvent } from "../src/lib/atproto-records";

function calendar(...events: string[][]): string {
  return ["BEGIN:VCALENDAR", "VERSION:2.0", ...events.flatMap((event) => ["BEGIN:VEVENT", ...event, "END:VEVENT"]), "END:VCALENDAR"].join("\r\n");
}

test("Luma URLs normalize aliases and limit subscriptions to public calendars", () => {
  assert.equal(lumaEventUrl("https://lu.ma/my-event/?utm_source=calendar"), "https://luma.com/my-event");
  assert.equal(lumaEventUrl("https://luma.com.attacker.example/my-event"), null);
  assert.equal(lumaCalendarUrl("webcal://api.lu.ma/ics/get?entity=calendar&id=cal-Public123")?.href,
    "https://api2.luma.com/ics/get?entity=calendar&id=cal-Public123");
  assert.equal(lumaCalendarUrl("https://api2.luma.com/ics/get?entity=user&id=cal-Public123"), null);
  assert.equal(lumaCalendarUrl("https://api2.luma.com/ics/get?entity=calendar&id=cal-Public123&token=private"), null);
  assert.equal(lumaFeedUrl(MOCK_LUMA_FEED_URL), null);
});

test("Luma feed preserves exact times and all-day dates while excluding private details and canceled versions", () => {
  const upcoming = [
    "UID:evt-live@events.lu.ma",
    "DTSTART:20261101T063000Z",
    "DTEND:20261101T073000Z",
    "SUMMARY:Clock Change",
    "DESCRIPTION:Get up-to-date information at: https://lu.ma/clock-change\\n\\nPrivate joining link",
    "LOCATION:https://example.test/attendee-only",
    "STATUS:TENTATIVE",
  ];
  const allDay = [
    "UID:evt-all-day@events.lu.ma",
    "DTSTART;VALUE=DATE:20261106",
    "DTEND;VALUE=DATE:20261108",
    "SUMMARY:Multi-day conference",
    "URL:https://luma.com/all-day",
  ];
  const canceled = ["UID:evt-old@events.lu.ma", "DTSTART:20261102T140000Z", "SUMMARY:Canceled", "URL:https://luma.com/canceled"];
  const hidden = ["UID:evt-hidden@events.lu.ma", "DTSTART:20261102T140000Z", "SUMMARY:Hidden", "URL:https://luma.com/hidden", "CLASS:PRIVATE"];
  const result = parseLumaCalendar(calendar(upcoming, allDay, canceled, [...canceled, "SEQUENCE:1", "STATUS:CANCELLED"], hidden),
    "America/New_York", Date.parse("2026-11-01T00:00:00Z"));

  assert.deepEqual(result.events.map((event) => event.title), ["Clock Change", "Multi-day conference"]);
  assert.deepEqual(result.events[0], {
    uid: "evt-live@events.lu.ma", url: "https://luma.com/clock-change", title: "Clock Change",
    startsAt: "2026-11-01T06:30:00.000Z", endsAt: "2026-11-01T07:30:00.000Z", timeZone: "America/New_York", mode: "virtual",
  });
  assert.equal(result.events[1].startsAt, "2026-11-06");
  assert.equal(result.events[1].endsAt, "2026-11-08");
  assert.equal(lumaEventInstant(result.events[1].endsAt!, "America/New_York"), "2026-11-08T05:00:00Z");
});

test("mock Luma calendar snapshots track an event by the same UID across a reschedule", () => {
  function snapshotText(name: string) {
    const file = new URL(`./fixtures/luma/${name}.ics`, import.meta.url);
    return readFileSync(file, "utf8");
  }
  function readSnapshot(name: string) {
    return parseLumaCalendar(snapshotText(name), "America/New_York", Date.parse("2027-02-01")).events;
  }

  const [original, control] = readSnapshot("baseline");
  const [rescheduled, unchanged] = readSnapshot("rescheduled");
  assert.equal(original.startsAt, "2027-02-10T18:00:00.000Z");
  assert.equal(rescheduled.startsAt, "2027-02-11T19:00:00.000Z");
  assert.equal(rescheduled.uid, original.uid);
  assert.equal(rescheduled.url, original.url);
  assert.deepEqual(unchanged, control);

  for (const state of ["canceled", "private", "missing"]) {
    assert.deepEqual(readSnapshot(state), [control], state);
    const { entries } = inspectLumaCalendar(snapshotText(state), "America/New_York");
    assert.equal(entries.get(original.uid!)?.kind ?? "missing", state);
  }
});

test("manual imports support cross-midnight events and reject an ambiguous DST start", () => {
  const schedule = resolveLumaSchedule("2026-12-18T23:00", "2026-12-20T01:00", "America/Chicago");
  assert.equal(schedule.startsAt, "2026-12-19T05:00:00.000Z");
  assert.equal(schedule.endsAt, "2026-12-20T07:00:00.000Z");
  assert.equal(schedule.date.toISOString(), "2026-12-18T00:00:00.000Z");
  assert.throws(() => resolveLumaSchedule("2026-11-01T01:30", null, "America/New_York"), RangeError);
});

test("calendar records can point to Luma for registration and retain the local listing", () => {
  const record = buildCalendarEvent({
    name: "An event", description: "An event on Luma", startsAt: "2026-12-18T21:00:00Z",
    createdAt: "2026-12-06T00:00:00Z", canonicalUrl: "https://devrelish.tech/event",
    registrationUrl: { uri: "https://luma.com/an-event", name: "Register on Luma" }, rsvpExpected: false,
  });
  assert.equal(record.rsvpExpected, false);
  assert.deepEqual(record.uris, [
    { uri: "https://luma.com/an-event", name: "Register on Luma" },
    { uri: "https://devrelish.tech/event", name: "DevRel(ish) listing" },
  ]);
});

test("calendar inputs enforce a byte limit even without Content-Length", async () => {
  await assert.rejects(() => readLimitedText(new Response("été"), 4), /too large/);
});
