import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { MOCK_LUMA_FEED_URL } from "../src/lib/luma-import-types.ts";

const endpoint = new URL(MOCK_LUMA_FEED_URL);
const feedPath = endpoint.pathname + endpoint.search;
const days = 86_400_000;
// Move all snapshots by the same amount so their dates stay comparable and upcoming.
const offset = Math.floor(Date.now() / days) + 7 - Date.parse("2027-02-10") / days;
const snapshots = new Map(
  ["baseline", "rescheduled", "canceled", "private", "missing"].map((name) => {
    const fixture = readFileSync(new URL(`../test/fixtures/luma/${name}.ics`, import.meta.url), "utf8")
      .replace(/\r?\n/g, "\r\n");
    const upcoming = fixture.replace(/^(DTSTART|DTEND)(;VALUE=DATE)?:(\d{4})(\d{2})(\d{2})/gm,
      (_, field, kind, year, month, day) => {
        const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)) + offset * days);
        return `${field}${kind ?? ""}:${date.toISOString().slice(0, 10).replaceAll("-", "")}`;
      });
    return [name, upcoming];
  }),
);
let snapshot = "baseline";

createServer((request, response) => {
  response.setHeader("Cache-Control", "no-store");
  if (request.method === "GET" && request.url === feedPath) {
    if (snapshot === "unavailable") {
      response.writeHead(503).end("Mock feed unavailable\n");
      return;
    }
    response.writeHead(200, { "Content-Type": "text/calendar; charset=utf-8" }).end(snapshots.get(snapshot));
    return;
  }
  const next = /^\/snapshot\/([a-z]+)$/.exec(request.url ?? "")?.[1];
  if (request.method === "PUT" && !request.headers.origin && next && (snapshots.has(next) || next === "unavailable")) {
    snapshot = next;
    response.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" }).end(`Serving ${snapshot}\n`);
    return;
  }
  response.writeHead(404).end();
}).listen(Number(endpoint.port), endpoint.hostname, () => {
  console.log(`Mock Luma feed: ${MOCK_LUMA_FEED_URL}`);
  console.log(`Switch snapshots with PUT ${endpoint.origin}/snapshot/<name>`);
});
