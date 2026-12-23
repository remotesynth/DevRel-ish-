## What's been built

This is the source code that runs the [DevRel(ish)](https://devrelish.tech) community site — a Meetup.com alternative focused on permanent local groups rather than one-off events.

**`devrelish/`** — complete Astro 6 SSR project

---

### Architecture overview

DevRel(ish) is being migrated to use the **AT Protocol (ATProto)** as its data and identity layer. The migration is in progress; this section reflects the current state.

**Auth:** Users sign in with **any** AT Protocol account via ATProto OAuth — Bluesky, a
community-run PDS, or a self-hosted one. No passwords are stored, and DevRel(ish) runs no PDS
of its own. Attendees need no account at all; only organizers sign in.

**Data (in progress):** Groups and events will be stored as ATProto records on users' Personal Data Servers (PDS). An AppView indexer (Netlify Scheduled Function) will consume the Jetstream firehose and materialize records into a local Turso DB for fast querying. Until the AppView is complete, groups and events are still stored locally.

**Interoperability:** Events use `community.lexicon.calendar.event` and RSVPs use
`community.lexicon.calendar.rsvp` — the same schemas as Smoke Signal, atmo.rsvp, and OpenMeet —
so events are discoverable across the Atmosphere.

---

### Lexicons (`lexicons/`)

Custom ATProto lexicons for DevRel-ish-specific record types.

| Lexicon | File | Purpose |
| ------- | ---- | ------- |
| `tech.devrelish.group` | `lexicons/tech/devrelish/group.json` | Permanent group identity with location, category, organizer DID |
| `tech.devrelish.event.meta` | `lexicons/tech/devrelish/event/meta.json` | Extension record linking a group to a community event; adds capacity, speakers, sessions |
| `tech.devrelish.membership` | `lexicons/tech/devrelish/membership.json` | Member's declared affiliation to a group |
| `tech.devrelish.privateGroup` | `lexicons/tech/devrelish/privateGroup.json` | Space type for the private groups preview |
| `tech.devrelish.privateGroupInfo` | `lexicons/tech/devrelish/privateGroupInfo.json` | Group name and description inside the Space |

Community lexicons used (not bundled here — referenced by NSID). Canonical source:
[tangled.org/lexicon.community/lexicons](https://tangled.org/lexicon.community/lexicons).

- `community.lexicon.calendar.event` — base event record, shared with Smoke Signal, atmo.rsvp, and OpenMeet
- `community.lexicon.calendar.rsvp` — RSVP record written to the attendee's PDS
- `community.lexicon.location.address` / `.geo` / `.fsq` / `.hthree` — location types embedded in group and event records
- `community.lexicon.app.profile` — DevRel(ish)'s own app profile, declaring which lexicons it produces and consumes

There is deliberately **no** community lexicon for groups or memberships — the
`community.lexicon.calendar` namespace contains only `event` and `rsvp` — which is
why `tech.devrelish.group` and `tech.devrelish.membership` are custom.

The custom namespace is governed by `devrelish.tech`, not `devrelish.com`.
Before launch, publish the schemas to the app's ATProto account and add DNS TXT
records pointing to that account DID:

| NSID | DNS TXT name |
| --- | --- |
| `tech.devrelish.group`, `tech.devrelish.membership`, `tech.devrelish.privateGroup`, `tech.devrelish.privateGroupInfo` | `_lexicon.devrelish.tech` |
| `tech.devrelish.event.meta` | `_lexicon.event.devrelish.tech` |

Each record value is `did=<your publisher DID>`. Then run:

```sh
LEXICON_PUBLISHER_HANDLE=devrelish.tech \
LEXICON_PUBLISHER_PASSWORD=<app-password> \
node scripts/publish-lexicons.mjs
```

For a release adding only the private group schemas, pass
`tech.devrelish.privateGroup tech.devrelish.privateGroupInfo` as arguments.
Spaces-enabled providers resolve the space type when granting OAuth permissions,
so publish these schemas before enabling the preview on the live site.
For private group closing and reopening, publish the updated
`tech.devrelish.privateGroupInfo` schema before deploying the controls.

Records are built in one place, `src/lib/atproto-records.ts`, and published through
`src/lib/gatherings.ts`. Event records carry `uris` (so other apps can link back here),
`mode`, `status` (so cancellations propagate), `endsAt`, and `rsvpExpected`.

**Indexer cost.** The Jetstream consumer is a Netlify Scheduled Function on
`*/15 * * * *`. Measured, not estimated:

| | |
| --- | --- |
| Steady-state run | **0–9s** — it closes as soon as it reaches live, and 0s when already caught up |
| Cold start | 2–3 runs of ~20s to drain the 2h lookback, then steady |
| Hard ceiling | 20s (`MAX_COLLECT_MS`) — Netlify kills scheduled functions at 30s |
| Compute | ~2,880 runs/mo × ~6s ≈ **5 GB-hours ≈ 50 of the free plan's 300 credits** |
| Storage | only topical events are stored, so growth tracks what's displayed, not what exists |

Two things keep this from running away: off-topic events are never written (an
indexed event averages 3.2 KB, 84% of it description — storing the whole
network's calendar would cost ~326 MB per 100k events for rows nobody sees), and
`MAX_EVENTS_PER_RUN` caps a single window even if the timeout logic misbehaves.
Raising the frequency to `*/5` would put worst-case compute at ~480 credits,
over the free allowance — don't, without checking the maths again.

Nothing here affects gatherings created on DevRel(ish): those are written
locally and appear immediately. The indexer only fetches *other people's* events.

**Relevance filtering.** `community.lexicon.calendar.event` is shared by the whole
Atmosphere, so most indexed events aren't for this site — in a real sample of 201
network events, every one was a wellness or nature event. `src/lib/topical.ts` scores
title and description against a tech vocabulary at index time and stores the verdict on
`AtEvents` (`topical`, `topicalScore`, `topicalTerms`). Listings filter on the flag;
a direct link to an event still resolves. Events claimed by a DevRel(ish) group bypass
the filter entirely. After editing the vocabulary, run
`node scripts/reclassify-events.mjs` (dry run; `--apply` to write) to update rows that
were already indexed.

Reading the other direction: `src/lib/atproto-repo.ts` does unauthenticated
`getRecord`/`listRecords` against any repo, and `src/lib/at-events.ts` holds the display
helpers for records we didn't write. Adoption relies on the fact that every calendar app
writes `community.lexicon.calendar.event` into *the user's own repo* — so listing that one
collection surfaces their events no matter which app created them. Adopted events keep
their original at:// URI and are never overwritten (`Meetups.adopted` guards `syncGathering`).

---

### Database (`db/`)

- `config.ts` — all tables in one place:
  - **App tables:** `Groups`, `Meetups`, `RSVPs`, `GatheringSpeakers`, `GatheringSessions`, `GatheringSessionSpeakers`, `GroupInvites`, `ContactMessages`, `Followers`
  - **Auth tables (ATProto):** `AppUser` (DID-keyed organizer accounts), `AppSession` (session cookie → DID), `OAuthState` (ephemeral OAuth flow state), `OAuthSession` (ATProto token store)
- `seed.ts` — 2 active groups (SF + NYC), 3 gatherings, using placeholder DIDs

---

### Auth (`src/lib/`)

- `atproto-oauth.ts` — `NodeOAuthClient` singleton with Turso-backed state/session stores. Dev mode uses the `http://localhost` special client ID (no keys needed). Production uses `private_key_jwt` with an ES256 key from `ATPROTO_PRIVATE_KEY_JWK`.
- `session.ts` — app session helpers: `createSession`, `getSessionUser`, `deleteSession`, `upsertUser`
- `middleware.ts` — reads `devrelish_session` cookie → looks up `AppSession` → populates `Astro.locals.user`

`Astro.locals.user` shape:
```ts
{
  id: string;          // alias for did
  did: string;         // ATProto DID (e.g. "did:plc:abc123")
  handle: string;      // ATProto handle (e.g. "you.bsky.social", "you.example.com")
  displayName: string | null;
  role: string;        // "admin" | "user"
  groupId: string | null;  // local Groups.id if organizer
}
```

### Pages

| Route | Purpose |
| ----- | ------- |
| `/` | Hero + why section + featured groups |
| `/groups` | All active groups grid |
| `/groups/[slug]` | Group page with upcoming gatherings |
| `/groups/register` | Public group creation form (no approval queue — groups go live immediately) |
| `/gatherings/[id]/rsvp` | Event page: description, speakers, agenda, RSVP form (no login required) |
| `/auth/login` | Sign in with any ATProto handle, DID, or PDS URL (ATProto OAuth) |
| `/oauth/client-metadata.json` | ATProto OAuth client metadata endpoint (required in production) |
| `/api/auth/login` | `POST` — resolves handle → returns ATProto authorization URL |
| `/api/auth/callback` | `GET` — exchanges OAuth code, fetches profile, sets session cookie |
| `/events/[did]/[rkey]` | Read-only page for a calendar event elsewhere in the Atmosphere. Uses the index, falling back to a live read from the owning PDS |
| `/dashboard/gatherings/adopt` | Bring events you already have on Smoke Signal / atmo.rsvp / OpenMeet into your group |
| `/api/import/atproto-events` | `GET` lists calendar events in the organizer's repo; `POST` adopts them |
| `/dashboard/*` | Group organizer views (group edit, gathering management, attendees, speakers & agenda) |
| `/admin/*` | Admin views — list all groups, close/reopen groups that violate the code of conduct |
| `/setup` | First-run admin setup — grants admin role to an ATProto DID |
| `/invite/[token]` | Co-organizer invite acceptance (sign in, then accept) |

---

### Design

Custom Hallmark theme — vibe *"community zine, warm, crafted, unvarnished"*, editorial genre,
macrostructure **Ecosystem Index**, nav **N6 newspaper masthead**, footer **Ft4 dense colophon**.

- **`src/styles/tokens.css` is the single source of truth.** Every colour and every
  `font-family` in the app must reference a token by name. If a value is missing, add it there
  first — inline hex / `oklch()` / `rgb()` values are how the last design drifted.
- Warm palette anchored on terracotta `oklch(52% 0.16 34)`, paper `oklch(95% 0.016 62)`,
  neutrals tinted toward the anchor. Every pair verified for WCAG AA at its intended size.
- Fraunces (display) + Source Serif 4 (body) + JetBrains Mono. The mono is an *outlier
  register* with one job: machine-readable identifiers — handles, DIDs, `at://` URIs, counts.
- Print corners (2–5px), three rule weights, hairlines rather than card borders.
- One orchestrated page-load entrance, with a `prefers-reduced-motion` path.
- The full stamp — genre, macrostructure, theme, axes, nav/footer archetypes — is the comment
  block at the top of `src/styles/global.css`. `.hallmark/log.json` records it for future runs.

---

### External services

| Service | Purpose | Free tier |
| ------- | ------- | --------- |
| [Turso](https://turso.tech) | Hosted libSQL database | 500MB storage, 1B row reads/month |
| [Resend](https://resend.com) | Transactional email (follower notifications, announcements) | 3,000 emails/month |
| [Cloudinary](https://cloudinary.com) | Speaker photo storage | 25 GB storage, 25 GB bandwidth/month |
| Users' own PDS | ATProto identity and record storage — Bluesky, a community server, or self-hosted. DevRel(ish) runs none. | Free |

---

### Local development

```sh
npm install
npm run dev
# Visit http://localhost:4321
```

In development, ATProto OAuth uses the special `http://localhost` client ID — no key generation or metadata endpoint needed. Sign in with any real AT Protocol account.

Speaker photo uploads require Cloudinary credentials. If you don't need that locally, the rest of the site works without them.

The dev seed creates placeholder users with fake DIDs — these can't actually sign in. To test the authenticated dashboard locally, sign in with a real AT Protocol account and manually set `groupId` in the `AppUser` table to one of the seeded group IDs (`group-sf` or `group-nyc`).

#### Run the PR checks locally

```sh
npm ci
npm run verify
npx playwright install chromium
npm run test:smoke
```

The Chromium suite starts its own local server and seeds a disposable libSQL database. It covers email RSVP and cancellation, redirects to sign-in from a protected dashboard page, and organizers creating and cancelling public gatherings. GitHub Actions also runs the Netlify production build against a separate disposable database.

#### Test Luma calendar sync

Run `node scripts/mock-luma-feed.mjs`, then paste the URL it prints into **Gatherings → Import from Luma** on your local site. Preview the calendar, select the test event, and choose **Keep selected events synced from Luma** when publishing.

Switch the snapshot at the same feed URL and click **Refresh calendar** after each command. The reschedule updates the existing listing, the missing snapshot flags it for review, and the canceled snapshot closes registration.

```sh
curl -X PUT http://127.0.0.1:4179/snapshot/rescheduled
curl -X PUT http://127.0.0.1:4179/snapshot/missing
curl -X PUT http://127.0.0.1:4179/snapshot/canceled
```

The mock also serves `private`, `unavailable`, and `baseline`. Refresh after each switch to see its effect. Start each scenario from a fresh import if you want to test it independently. The app accepts this mock URL in local development.

### Automatic Bluesky event posts

The scheduled job checks hourly for public DevRel(ish) listings and community tech events in the next 30 days. It enforces a six-hour minimum between posting attempts across the Bluesky account. It skips listings it already announced, including same-day variants it can match across start times and ticket links. Community events with ambiguous names like Ruby or Django need supporting tech or meetup context to qualify. Each post links to the DevRel(ish) event page.

To enable it, sign in as `@devrelish.tech` and add a password named **DevRel(ish) event posts** in [Bluesky App Passwords](https://bsky.app/settings/app-passwords). Copy the generated password while Bluesky displays it.

In the Netlify project, open **Project configuration → Environment variables**. Make these values available to **Functions** in **Production**:

| Variable | Value |
| --- | --- |
| `BLUESKY_EVENT_POSTS_DID` | `did:plc:6d3psjptpouatzj7t7sk5qrt`, the public DID for `@devrelish.tech` |
| `BLUESKY_EVENT_POSTS_APP_PASSWORD` | The generated Bluesky app password. Mark it as a secret. |
| `PUBLICATION_RECONCILE_SECRET` | The existing scheduler secret. If the project has no production value, generate one with `openssl rand -base64 32` and save it as a secret. |

The scheduler secret is shared by event posting, ATProto publishing, and Luma refresh. Reuse the existing production value when present. The job also uses the site's existing `PUBLIC_URL`. Deploy to production to apply the settings.

To pause future posts, remove `BLUESKY_EVENT_POSTS_APP_PASSWORD` from that environment and redeploy.

---

### Deploy

**One-time setup:**

1. **Create a Turso database**

   ```sh
   turso db create devrelish
   turso db show devrelish --url      # → ASTRO_DB_REMOTE_URL
   turso db tokens create devrelish   # → ASTRO_DB_APP_TOKEN
   ```

2. **Generate an ATProto OAuth key pair** (required for production — identifies your app to users' PDSes):

   ```sh
   node scripts/generate-key.mjs
   ```

   Store the output as `ATPROTO_PRIVATE_KEY_JWK`. Keep it secret — it authenticates your app.

   Generate a separate, stable encryption key for the OAuth state and refresh
   tokens persisted in Turso:

   ```sh
   node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
   ```

   Store it as `OAUTH_STORAGE_KEY`. Do not rotate it casually: rotating it
   invalidates stored OAuth sessions and requires each connected account to
   authorize again.

3. **Publish the app profile** (optional, but it's how app directories and other
   event apps discover which lexicons DevRel(ish) speaks):

   ```sh
   APP_PROFILE_HANDLE=devrelish.tech \
   APP_PROFILE_PASSWORD=<app password> \
   node scripts/publish-app-profile.mjs
   ```

   Re-runnable — the record key is the literal `self`, so it updates in place.

4. **Create a Cloudinary account** and copy your credentials from the [Cloudinary Console](https://console.cloudinary.com) → API Keys.

5. **Set Netlify environment variables** (Site settings → Environment variables):

   | Variable | Value |
   | -------- | ----- |
   | `PUBLIC_URL` | Your site URL, e.g. `https://devrelish.tech` |
   | `ADMIN_DIDS` | Optional comma-separated admin DIDs (never handles) |
   | `ATPROTO_PRIVATE_KEY_JWK` | The JSON string from step 2 |
   | `OAUTH_STORAGE_KEY` | Base64 32-byte key generated in step 2; encrypts persisted OAuth credentials |
   | `PUBLICATION_RECONCILE_SECRET` | `openssl rand -base64 32`; authenticates the scheduled PDS reconciliation worker |
   | `ASTRO_DB_REMOTE_URL` | From Turso |
   | `ASTRO_DB_APP_TOKEN` | From Turso |
   | `CLOUDINARY_CLOUD_NAME` | From Cloudinary |
   | `CLOUDINARY_API_KEY` | From Cloudinary |
   | `CLOUDINARY_API_SECRET` | From Cloudinary |
   | `SETUP_TOKEN` | `openssl rand -base64 24` (temporary — for first admin setup) |

6. **Push the schema to Turso** (run locally once with env vars set):

   ```sh
   npm run db:push
   ```

   If this is an existing database from before the ATProto migration, the
   deprecated `blueskyHandle` columns are retained for one deploy so Astro DB
   can add the new provider-neutral `handle` columns safely. Immediately after
   the push, copy existing values once:

   ```sh
   npm run db:query -- 'UPDATE "Groups" SET "handle" = "blueskyHandle" WHERE "handle" IS NULL AND "blueskyHandle" IS NOT NULL;'
   npm run db:query -- 'UPDATE "AtGroups" SET "handle" = "blueskyHandle" WHERE "handle" IS NULL AND "blueskyHandle" IS NOT NULL;'
   ```

7. **Deploy to Netlify** — the build command keeps the schema in sync on every future deploy.

   The `publication-reconciler` scheduled function retries durable group/event
   publication work every 15 minutes. Normal edits attempt publication
   immediately; the queue protects work when a PDS or OAuth refresh is briefly
   unavailable. If an account has revoked authorization, reconnect that group's
   publisher account from its dashboard after restoring service.

8. **Create your admin account:**
   - Visit `https://your-site.netlify.app/setup`
   - Paste the `SETUP_TOKEN`
   - Enter your ATProto DID (resolve it from any AT Protocol server: `https://<your-pds>/xrpc/com.atproto.identity.resolveHandle?handle=<your-handle>`)
   - Sign in via `/auth/login` with your Bluesky account — you'll now have admin access

9. **Remove `SETUP_TOKEN`** from Netlify environment variables once the admin account is set up.
