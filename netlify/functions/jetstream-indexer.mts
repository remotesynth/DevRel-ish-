import { createClient, type Client } from "@libsql/client";
import { randomUUID } from "node:crypto";
import { classifyEvent } from "../../src/lib/topical";
import { adoptedEventValues, readCalendarEvent } from "../../src/lib/adopted-event";
import { resolveHandleFromDid, resolvePdsEndpoint } from "../../src/lib/atproto-identity";
import { parseAtUri, readRepoRecord } from "../../src/lib/atproto-repo";

// Runs via Netlify Scheduled Functions.
//
// Cost budget (Netlify free plan: 300 credits/month, compute at 10 credits per
// GB-hour, scheduled functions capped at 30s execution):
//
//   every  5 min → 8,640 runs/mo × 20s worst case = 48 GB-h = 480 credits  ✗ over
//   every 15 min → 2,880 runs/mo × 20s worst case = 16 GB-h = 160 credits  ✓
//                  steady state is ~9s, so realistically ~40 credits
//
// Fifteen minutes is plenty: this function only fetches OTHER people's events.
// Gatherings created here are written to our own table synchronously and appear
// immediately, with no indexer involvement at all.
export const config = {
  schedule: "*/15 * * * *",
};

const JETSTREAM_URL = "wss://jetstream2.us-east.bsky.network/subscribe";
const CALENDAR = "community.lexicon.calendar.event";
const INDEX_TABLES: Record<string, string> = {
  [CALENDAR]: "AtEvents",
  "community.lexicon.calendar.rsvp": "AtRsvps",
  "tech.devrelish.group": "AtGroups",
  "tech.devrelish.event.meta": "AtEventMeta",
  "tech.devrelish.membership": "AtMemberships",
};
const WANTED_COLLECTIONS = Object.keys(INDEX_TABLES);

// Netlify caps scheduled functions at 30s. At 45s this function was being
// killed mid-run, losing the cursor write and re-replaying the same window
// forever. Leave time for the cursor write and adopted source checks.
const MAX_COLLECT_MS = 12_000;

// Belt and braces: stop reading if the stream floods, so one bad window can't
// blow the time budget even if the timeout logic misbehaves.
const MAX_EVENTS_PER_RUN = 40_000;

// How far back a first run replays. Measured replay rate is ~100x realtime, so
// 2h drains in roughly one run. A longer window sounds better but isn't: in a
// real 24h sample the firehose yielded ONE calendar event. The per-repo
// backfill below is what actually populates the index with history.
const COLD_START_LOOKBACK_MS = 2 * 60 * 60 * 1000;

// Per-run cap on repo back-catalogue fetches, so a busy sweep can't blow the
// function's time budget.
const MAX_BACKFILL_REPOS = 8;

// ── Types ─────────────────────────────────────────────────────────────────────

interface CommitEvent {
  did: string;
  time_us: number;
  kind: "commit";
  commit: {
    operation: "create" | "update" | "delete";
    collection: string;
    rkey: string;
    record?: Record<string, unknown>;
    cid?: string;
  };
}

interface OtherEvent {
  did: string;
  time_us: number;
  kind: "identity" | "account";
  account?: { active: boolean; status?: string };
}

type JetstreamEvent = CommitEvent | OtherEvent;

// ── Helpers ───────────────────────────────────────────────────────────────────

function atUri(did: string, collection: string, rkey: string): string {
  return `at://${did}/${collection}/${rkey}`;
}

function nowIso(): string {
  return new Date().toISOString();
}

// ── Index / delete per collection ─────────────────────────────────────────────

export async function indexRecord(
  db: Client,
  uri: string,
  cid: string,
  did: string,
  collection: string,
  record: Record<string, unknown>,
  indexedAt: string
): Promise<boolean> {
  if (!WANTED_COLLECTIONS.includes(collection)) return false;

  if (collection === CALENDAR) {
    const event = readCalendarEvent(record);
    if (!event || !event.start) {
      await deleteRecord(db, uri, collection, indexedAt);
      return false;
    }
    const adopted = await db.execute({
      sql: `SELECT 1 FROM "Meetups" WHERE adopted = 1 AND atEventUri = ? LIMIT 1`,
      args: [uri],
    });
    const verdict = classifyEvent(event.title, event.description, adopted.rows.length > 0);
    if (!verdict.topical) {
      // Direct links still resolve through the source PDS. Only discovery is filtered.
      await db.execute({ sql: 'DELETE FROM "AtEvents" WHERE uri = ?', args: [uri] });
      return false;
    }
    const write = {
      sql: `INSERT INTO "AtEvents" (uri, cid, did, name, startsAt, sourceStartsAt, endsAt, description, locationJson, urisJson, mode, status, topical, topicalScore, topicalTerms, createdAt, indexedAt)
            VALUES (:uri, :cid, :did, :name, :startsAt, :sourceStartsAt, :endsAt, :description, :locationJson, :urisJson, :mode, :status, :topical, :topicalScore, :topicalTerms, :createdAt, :indexedAt)
            ON CONFLICT (uri) DO UPDATE SET
              cid = excluded.cid, name = excluded.name, startsAt = excluded.startsAt,
              sourceStartsAt = excluded.sourceStartsAt,
              endsAt = excluded.endsAt, description = excluded.description,
              locationJson = excluded.locationJson, urisJson = excluded.urisJson,
              mode = excluded.mode, status = excluded.status,
              topical = excluded.topical, topicalScore = excluded.topicalScore,
              topicalTerms = excluded.topicalTerms,
              indexedAt = excluded.indexedAt`,
      args: {
        uri, cid, did,
        name: event.title,
        startsAt: event.start,
        sourceStartsAt: typeof record.startsAt === "string" ? record.startsAt.trim() : null,
        endsAt: event.end,
        description: event.description,
        locationJson: event.locations.length ? JSON.stringify(event.locations) : null,
        urisJson: event.uris.length ? JSON.stringify(event.uris) : null,
        mode: event.mode,
        status: event.status,
        topical: verdict.topical ? 1 : 0,
        topicalScore: verdict.score,
        topicalTerms: verdict.terms.length ? verdict.terms.join(", ") : null,
        createdAt: event.createdAt ?? indexedAt,
        indexedAt,
      },
    };
    const snapshot = adopted.rows.length ? adoptedEventValues(event) : null;
    if (snapshot) {
      const { date, ...fields } = snapshot;
      const claim = {
        sql: `INSERT INTO "PublicationOutbox" (id, kind, groupId, meetupId, revision, attempts, nextAttemptAt, createdAt, updatedAt)
              SELECT 'claim-adopted:' || m.id, 'claim-adopted', m.groupId, m.id, ?, 0, ?, ?, ?
              FROM "Meetups" m JOIN "Groups" g ON g.id = m.groupId
              WHERE m.adopted = 1 AND m.atEventUri = ? AND (m.atEventCid IS NOT ? OR m.status = 'unavailable')
              AND g.publisherDid IS NOT NULL AND ? <> 'unavailable'
              ON CONFLICT (id) DO UPDATE SET revision = excluded.revision, attempts = 0, lastError = NULL,
                nextAttemptAt = excluded.nextAttemptAt, updatedAt = excluded.updatedAt`,
        args: [randomUUID(), indexedAt, indexedAt, indexedAt, uri, cid, snapshot.status],
      };
      await db.batch([write, claim, {
        sql: `UPDATE "Meetups" SET title = :title, description = :description, date = :date,
              time = :time, endTime = :endTime, mode = :mode, venue = :venue, address = :address,
              city = :city, country = :country, status = :status, atEventCid = :cid,
              atSourceEndsAt = :atSourceEndsAt, atSourceUrl = :atSourceUrl, atSourceCheckedAt = :indexedAt
              WHERE adopted = 1 AND atEventUri = :uri`,
        args: { ...fields, date: date.toISOString(), cid, indexedAt, uri },
      }], "write");
    } else {
      await db.execute(write);
    }
    return true;
  }

  if (collection === "community.lexicon.calendar.rsvp") {
    // community lexicon uses "subject"; tolerate legacy "event" field from earlier DevRel(ish) writes
    const eventRef = (record.subject ?? record.event) as { uri?: string } | undefined;
    await db.execute({
      sql: `INSERT INTO "AtRsvps" (uri, cid, did, eventUri, status, createdAt, indexedAt)
            VALUES (:uri, :cid, :did, :eventUri, :status, :createdAt, :indexedAt)
            ON CONFLICT (uri) DO UPDATE SET
              cid = excluded.cid, eventUri = excluded.eventUri,
              status = excluded.status, indexedAt = excluded.indexedAt`,
      args: {
        uri, cid, did,
        eventUri: String(eventRef?.uri ?? ""),
        status: String(record.status ?? ""),
        createdAt: String(record.createdAt ?? indexedAt),
        indexedAt,
      },
    });
    return true;
  }

  if (collection === "tech.devrelish.group") {
    await db.execute({
      sql: `INSERT INTO "AtGroups" (uri, cid, did, name, description, locationJson, category, tags, website, handle, handleDid, linkedinUrl, coOrganizers, createdAt, indexedAt)
            VALUES (:uri, :cid, :did, :name, :description, :locationJson, :category, :tags, :website, :handle, :handleDid, :linkedinUrl, :coOrganizers, :createdAt, :indexedAt)
            ON CONFLICT (uri) DO UPDATE SET
              cid = excluded.cid, name = excluded.name, description = excluded.description,
              locationJson = excluded.locationJson, category = excluded.category,
              tags = excluded.tags, website = excluded.website, handle = excluded.handle, handleDid = excluded.handleDid,
              linkedinUrl = excluded.linkedinUrl, coOrganizers = excluded.coOrganizers,
              indexedAt = excluded.indexedAt`,
      args: {
        uri, cid, did,
        name: String(record.name ?? ""),
        description: String(record.description ?? ""),
        locationJson: record.location != null ? JSON.stringify(record.location) : null,
        category: record.category != null ? String(record.category) : null,
        tags: record.tags != null ? JSON.stringify(record.tags) : null,
        website: record.website != null ? String(record.website) : null,
        handle: record.handle != null ? String(record.handle) : null,
        handleDid: record.did != null ? String(record.did) : null,
        linkedinUrl: record.linkedinUrl != null ? String(record.linkedinUrl) : null,
        coOrganizers: record.coOrganizers != null ? JSON.stringify(record.coOrganizers) : null,
        createdAt: String(record.createdAt ?? indexedAt),
        indexedAt,
      },
    });
    return true;
  }

  if (collection === "tech.devrelish.event.meta") {
    const eventRef = record.event as { uri?: string } | undefined;
    const groupRef = record.group as { uri?: string } | undefined;
    await db.execute({
      sql: `INSERT INTO "AtEventMeta" (uri, cid, did, eventUri, groupUri, capacity, eventContext, speakersJson, sessionsJson, createdAt, indexedAt)
            VALUES (:uri, :cid, :did, :eventUri, :groupUri, :capacity, :eventContext, :speakersJson, :sessionsJson, :createdAt, :indexedAt)
            ON CONFLICT (uri) DO UPDATE SET
              cid = excluded.cid, eventUri = excluded.eventUri, groupUri = excluded.groupUri,
              capacity = excluded.capacity, eventContext = excluded.eventContext,
              speakersJson = excluded.speakersJson, sessionsJson = excluded.sessionsJson,
              indexedAt = excluded.indexedAt`,
      args: {
        uri, cid, did,
        eventUri: String(eventRef?.uri ?? ""),
        groupUri: String(groupRef?.uri ?? ""),
        capacity: record.capacity != null ? Number(record.capacity) : null,
        eventContext: record.eventContext != null ? String(record.eventContext) : null,
        speakersJson: record.speakers != null ? JSON.stringify(record.speakers) : null,
        sessionsJson: record.sessions != null ? JSON.stringify(record.sessions) : null,
        createdAt: String(record.createdAt ?? indexedAt),
        indexedAt,
      },
    });
    return true;
  }

  if (collection === "tech.devrelish.membership") {
    const groupRef = record.group as { uri?: string } | undefined;
    await db.execute({
      sql: `INSERT INTO "AtMemberships" (uri, cid, did, groupUri, role, createdAt, indexedAt)
            VALUES (:uri, :cid, :did, :groupUri, :role, :createdAt, :indexedAt)
            ON CONFLICT (uri) DO UPDATE SET
              cid = excluded.cid, groupUri = excluded.groupUri,
              role = excluded.role, indexedAt = excluded.indexedAt`,
      args: {
        uri, cid, did,
        groupUri: String(groupRef?.uri ?? ""),
        role: record.role != null ? String(record.role) : null,
        createdAt: String(record.createdAt ?? indexedAt),
        indexedAt,
      },
    });
    return true;
  }

  return false;
}

export async function deleteRecord(db: Client, uri: string, collection: string, indexedAt: string): Promise<void> {
  const table = INDEX_TABLES[collection];
  if (!table) return;
  const removal = {
    sql: `DELETE FROM "${table}" WHERE uri = ?`,
    args: [uri],
  };
  if (collection === CALENDAR) {
    await db.batch([removal, {
      sql: `UPDATE "Meetups" SET status = 'unavailable', atSourceCheckedAt = ? WHERE adopted = 1 AND atEventUri = ?`,
      args: [indexedAt, uri],
    }], "write");
  } else {
    await db.execute(removal);
  }
}

// ── Repo back-catalogue ───────────────────────────────────────────────────────
//
// Jetstream is forward-only: it tells us about records as they're written, so an
// event created last month is invisible no matter how long we listen. When we
// first see a DID publishing calendar events we therefore read its whole
// collection straight from its PDS. Unauthenticated, public reads.
//
// This compounds: every new organizer the firehose reveals brings their back
// catalogue with them.

async function backfillRepo(db: Client, did: string, collection: string, indexedAt: string): Promise<number | null> {
  const pds = await resolvePdsEndpoint(did);
  if (!pds) return null;

  let cursor: string | undefined;
  let n = 0;

  try {
    // Two pages is plenty for a meetup organizer's history and keeps the
    // per-run cost predictable.
    for (let page = 0; page < 2; page++) {
      const qs = new URLSearchParams({ repo: did, collection, limit: "100" });
      if (cursor) qs.set("cursor", cursor);

      const res = await fetch(`${pds}/xrpc/com.atproto.repo.listRecords?${qs}`, {
        signal: AbortSignal.timeout(2_500), redirect: "error",
      });
      if (!res.ok) return null;

      const body = (await res.json()) as {
        records?: Array<{ uri: string; cid: string; value: Record<string, unknown> }>;
        cursor?: string;
      };
      const batch = body.records ?? [];
      for (const rec of batch) {
        try {
          // Counts records STORED, not records seen — most of a repo's calendar
          // is filtered out, and a log claiming otherwise is a lie.
          if (await indexRecord(db, rec.uri, rec.cid, did, collection, rec.value, indexedAt)) n++;
        } catch (err) {
          console.warn("[jetstream-indexer] backfill index failed", rec.uri, err);
          return null;
        }
      }
      if (!body.cursor || batch.length === 0) break;
      cursor = body.cursor;
    }
  } catch (err) {
    console.warn("[jetstream-indexer] backfill failed for", did, err);
    return null;
  }

  return n;
}

export async function updateAccountAvailability(db: Client, did: string, active: boolean, indexedAt: string) {
  if (active) {
    const prefix = `at://${did}/`;
    await db.batch([
      { sql: 'DELETE FROM "AtInactiveRepos" WHERE did = ?', args: [did] },
      {
        sql: `UPDATE "Meetups" SET atSourceCheckedAt = NULL
              WHERE adopted = 1 AND status = 'unavailable' AND substr(atEventUri, 1, ?) = ?`,
        args: [prefix.length, prefix],
      },
    ], "write");
    return;
  }
  const prefix = `at://${did}/`;
  await db.batch([
    { sql: 'INSERT OR IGNORE INTO "AtInactiveRepos" (did) VALUES (?)', args: [did] },
    ...Object.values(INDEX_TABLES).map((table) => ({
      sql: `DELETE FROM "${table}" WHERE did = ?`, args: [did],
    })),
    { sql: 'DELETE FROM "BackfilledRepos" WHERE did = ?', args: [did] },
    {
      sql: `UPDATE "Meetups" SET status = 'unavailable', atSourceCheckedAt = ?
            WHERE adopted = 1 AND substr(atEventUri, 1, ?) = ?`,
      args: [indexedAt, prefix.length, prefix],
    },
  ], "write");
}

async function refreshAdoptedEvents(db: Client, inactive: Set<string>, indexedAt: string) {
  const stale = new Date(Date.parse(indexedAt) - 6 * 60 * 60 * 1_000).toISOString();
  const recent = new Date(Date.parse(indexedAt) - 7 * 24 * 60 * 60 * 1_000).toISOString();
  const result = await db.execute({
    sql: `SELECT atEventUri AS uri FROM "Meetups" WHERE adopted = 1 AND atEventUri IS NOT NULL
          AND (atSourceCheckedAt IS NULL OR (atSourceCheckedAt < ? AND date >= ?))
          ORDER BY atSourceCheckedAt LIMIT 8`,
    args: [stale, recent],
  });
  await Promise.all(result.rows.map(async ({ uri }) => {
    if (typeof uri !== "string") return;
    const parts = parseAtUri(uri);
    if (!parts || parts.collection !== CALENDAR || inactive.has(parts.did)) {
      await deleteRecord(db, uri, CALENDAR, indexedAt);
      return;
    }
    const source = await readRepoRecord(uri);
    if (source.state === "found") {
      await indexRecord(db, uri, source.record.cid, parts.did, CALENDAR, source.record.value, indexedAt);
    } else if (source.state === "missing") {
      await deleteRecord(db, uri, CALENDAR, indexedAt);
    }
  }));
}

// ── Handler ───────────────────────────────────────────────────────────────────

export default async function handler(): Promise<void> {
  const dbUrl = process.env.ASTRO_DB_REMOTE_URL;
  const dbToken = process.env.ASTRO_DB_APP_TOKEN;

  if (!dbUrl || !dbToken) {
    console.error("[jetstream-indexer] Missing ASTRO_DB_REMOTE_URL or ASTRO_DB_APP_TOKEN");
    return;
  }

  const db = createClient({ url: dbUrl, authToken: dbToken });

  // Load last cursor.
  //
  // On a cold start there isn't one, and connecting with no cursor makes
  // Jetstream stream from *now* — so a freshly deployed site sees an empty
  // network until somebody, somewhere, happens to publish. Jetstream accepts a
  // past cursor and replays from it, so the first run reaches back through its
  // retention window instead. That's the difference between the network rail
  // being populated at launch and being empty for a day.
  const cursorResult = await db.execute(
    `SELECT cursor FROM "JetstreamCursor" WHERE id = 'default'`
  );
  const stored = cursorResult.rows[0]?.[0] as string | undefined;
  const coldStart = !stored;
  const cursor =
    stored ?? String((Date.now() - COLD_START_LOOKBACK_MS) * 1_000);

  // Build subscription URL
  const params = new URLSearchParams();
  for (const col of WANTED_COLLECTIONS) {
    // No brackets. `wantedCollections[]` is silently ignored by Jetstream, which
    // then streams the ENTIRE firehose — measured at ~2,000 events per 6s, of
    // which essentially none are calendar records. The bracketed spelling meant
    // this function was pulling the whole network every 5 minutes and throwing
    // 99.9% of it away.
    params.append("wantedCollections", col);
  }
  if (cursor) {
    params.set("cursor", cursor);
  }

  const wsUrl = `${JETSTREAM_URL}?${params}`;
  console.log(
    `[jetstream-indexer] Connecting, cursor=${cursor}${coldStart ? " (cold start — replaying backlog)" : ""}`
  );

  // Phase 1: collect events until caught up or timeout
  const events: JetstreamEvent[] = [];
  let latestCursor = cursor ?? null;

  await new Promise<void>((resolve) => {
    const ws = new WebSocket(wsUrl);

    const deadline = setTimeout(() => {
      console.log("[jetstream-indexer] Collection timeout reached, closing");
      ws.close();
    }, MAX_COLLECT_MS);

    ws.addEventListener("message", (event) => {
      let msg: JetstreamEvent;
      try {
        msg = JSON.parse(event.data as string);
      } catch {
        return;
      }
      if (!msg || typeof msg.did !== "string" || typeof msg.kind !== "string") return;
      events.push(msg);
      if (typeof msg.time_us === "number" && Number.isSafeInteger(msg.time_us)) latestCursor = String(msg.time_us);
      if (events.length >= MAX_EVENTS_PER_RUN) {
        console.warn(`[jetstream-indexer] Hit ${MAX_EVENTS_PER_RUN}-event cap, closing early`);
        clearTimeout(deadline);
        ws.close();
        return;
      }
      if (typeof msg.time_us === "number") {
        // Caught up: latest event is within 10 s of now
        if (msg.time_us / 1_000 > Date.now() - 10_000) {
          clearTimeout(deadline);
          ws.close();
        }
      }
    });

    ws.addEventListener("close", () => {
      clearTimeout(deadline);
      resolve();
    });

    ws.addEventListener("error", (err) => {
      console.error("[jetstream-indexer] WS error:", err);
      clearTimeout(deadline);
      resolve();
    });
  });

  console.log(`[jetstream-indexer] Collected ${events.length} events`);

  // Phase 2: process events sequentially
  const indexedAt = nowIso();
  let indexed = 0;
  let deleted = 0;
  let skipped = 0;
  let offTopic = 0;

  // DIDs seen publishing calendar events this sweep — candidates for a
  // back-catalogue read once the live pass is done.
  const eventAuthors = new Set<string>();
  const [inactiveRows, trackedRows, adoptedRows, users] = await Promise.all([
    db.execute('SELECT did FROM "AtInactiveRepos"'),
    db.execute(Object.values(INDEX_TABLES).map((table) => `SELECT did FROM "${table}"`).join(" UNION ")),
    db.execute('SELECT atEventUri FROM "Meetups" WHERE adopted = 1'),
    db.execute('SELECT did FROM "AppUser"'),
  ]);
  const inactive = new Set(inactiveRows.rows.map(({ did }) => String(did)));
  const tracked = new Set([...inactive, ...trackedRows.rows.map(({ did }) => String(did))]);
  const knownUsers = new Set(users.rows.map(({ did }) => String(did)));
  const identityChanges = new Set<string>();
  for (const { atEventUri } of adoptedRows.rows) {
    const did = typeof atEventUri === "string" && parseAtUri(atEventUri)?.did;
    if (did) tracked.add(did);
  }
  for (const msg of events) {
    if (msg.kind === "identity" && knownUsers.has(msg.did)) identityChanges.add(msg.did);
    if (msg.kind === "commit") tracked.add(msg.did);
  }

  for (const msg of events) {
    if (msg.kind === "account" && tracked.has(msg.did) && typeof msg.account?.active === "boolean") {
      await updateAccountAvailability(db, msg.did, msg.account.active, indexedAt);
      if (msg.account.active) {
        inactive.delete(msg.did);
        eventAuthors.add(msg.did);
      } else {
        inactive.add(msg.did);
        eventAuthors.delete(msg.did);
      }
      continue;
    }
    if (msg.kind !== "commit" || inactive.has(msg.did) || !msg.commit) continue;
    const { did, commit } = msg as CommitEvent;
    const { operation, collection, rkey, record, cid } = commit;
    const uri = atUri(did, collection, rkey);

    if (collection === "community.lexicon.calendar.event" && operation !== "delete") {
      eventAuthors.add(did);
    }

    try {
      if ((operation === "create" || operation === "update") && record && cid) {
        if (await indexRecord(db, uri, cid, did, collection, record, indexedAt)) indexed++;
        else if (collection === "community.lexicon.calendar.event") offTopic++;
        else skipped++;
      } else if (operation === "delete") {
        await deleteRecord(db, uri, collection, indexedAt);
        deleted++;
      }
    } catch (err) {
      console.error(`[jetstream-indexer] Failed on ${uri}:`, err);
      throw err; // Retry from the prior cursor instead of silently losing a change.
    }
  }

  if (latestCursor) {
    await db.execute({
      sql: `INSERT INTO "JetstreamCursor" (id, cursor, updatedAt) VALUES (?, ?, ?)
            ON CONFLICT (id) DO UPDATE SET cursor = excluded.cursor, updatedAt = excluded.updatedAt`,
      args: ["default", latestCursor, nowIso()],
    });
  }

  await Promise.all([
    refreshAdoptedEvents(db, inactive, indexedAt),
    ...Array.from(identityChanges).slice(0, 8).map(async (did) => {
      const handle = await resolveHandleFromDid(did);
      if (handle !== did) await db.execute({ sql: 'UPDATE "AppUser" SET handle = ? WHERE did = ?', args: [handle, did] });
    }),
  ]);

  // Back-catalogue. Read the calendar collection of authors we
  // haven't seen before, so their existing events show up rather than only
  // whatever they post from now on.
  let backfilled = 0;
  const fresh: string[] = [];
  for (const did of eventAuthors) {
    const seen = await db.execute({
      sql: `SELECT 1 FROM "BackfilledRepos" WHERE did = ? LIMIT 1`,
      args: [did],
    });
    if (seen.rows.length === 0) fresh.push(did);
    if (fresh.length >= MAX_BACKFILL_REPOS) break;
  }

  await Promise.all(fresh.map(async (did) => {
    const n = await backfillRepo(db, did, CALENDAR, indexedAt);
    if (n === null) return;
    backfilled += n;
    await db.execute({
      sql: `INSERT INTO "BackfilledRepos" (did, records, backfilledAt) VALUES (?, ?, ?)
            ON CONFLICT (did) DO UPDATE SET records = excluded.records, backfilledAt = excluded.backfilledAt`,
      args: [did, n, indexedAt],
    });
  }));
  if (fresh.length) {
    console.log(`[jetstream-indexer] Backfilled ${backfilled} records from ${fresh.length} new repo(s)`);
  }

  console.log(
    `[jetstream-indexer] Done — indexed=${indexed} backfilled=${backfilled} ` +
      `off-topic=${offTopic} deleted=${deleted} skipped=${skipped} cursor=${latestCursor}`
  );
}
