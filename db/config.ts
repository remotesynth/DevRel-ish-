import { column, defineDb, defineTable, NOW } from "astro:db";

// ── App Tables ────────────────────────────────────────────────────────────────

const Groups = defineTable({
  columns: {
    id: column.text({ primaryKey: true }),
    name: column.text({ unique: true }),
    slug: column.text({ unique: true }),
    customSlug: column.text({ optional: true, unique: true }),
    city: column.text({ optional: true }),
    region: column.text({ optional: true }),
    country: column.text({ optional: true }),
    timezone: column.text({ default: "UTC" }), // IANA timezone for event wall-clock times
    tagline: column.text({ optional: true }),
    tags: column.text({ optional: true }),
    category: column.text({ optional: true }),
    website: column.text({ optional: true }),
    // Kept for the two-step migration from the original Bluesky-only field.
    // Astro DB will add `handle` in this deployment without dropping existing
    // data; the documented SQL copy can then preserve current values.
    blueskyHandle: column.text({ optional: true, deprecated: true }),
    handle: column.text({ optional: true }),      // the group's own ATProto handle, no @
    handleDid: column.text({ optional: true }),   // DID that handle resolved to, if verified
    linkedinUrl: column.text({ optional: true }),
    description: column.text(),
    contactEmail: column.text(),
    status: column.text({ default: "active" }), // active | closed
    conductAgreedAt: column.date({ optional: true }), // organizer accepted the code of conduct
    managerId: column.text({ optional: true }), // soft ref to AppUser.did
    // Public repository for the group, either a dedicated legacy account or an Atmosphere Group.
    publisherDid: column.text({ optional: true }),
    atmosphereDid: column.text({ optional: true }),
    atmosphereGrantId: column.text({ optional: true }),
    atUri: column.text({ optional: true }),     // group record or Atmosphere Group declaration
    atCid: column.text({ optional: true }),     // CID of the group record
    createdAt: column.date({ default: NOW }),
  },
  indexes: [{ name: "groups_atmosphere_did", on: ["atmosphereDid"], unique: true }],
});

const Meetups = defineTable({
  columns: {
    id: column.text({ primaryKey: true }),
    groupId: column.text(),
    title: column.text(),
    description: column.text(),
    date: column.date(),
    time: column.text(),
    endTime: column.text({ optional: true }),  // "HH:MM", local to the venue
    mode: column.text({ default: "inperson" }), // inperson | virtual | hybrid
    venue: column.text({ optional: true }),     // required for inperson/hybrid, unused for virtual
    joinUrl: column.text({ optional: true }),   // required for virtual/hybrid; revealed only to attendees
    address: column.text({ optional: true }),
    city: column.text({ optional: true }),
    country: column.text({ optional: true }),
    eventContext: column.text({ optional: true }),
    tags: column.text({ optional: true }),
    capacity: column.number({ optional: true }), // null = unlimited
    status: column.text({ default: "active" }), // active | canceled | unavailable
    atEventUri: column.text({ optional: true }), // at:// URI of community.lexicon.calendar.event
    atEventCid: column.text({ optional: true }), // CID of the event record
    atMetaUri: column.text({ optional: true }),  // at:// URI of tech.devrelish.event.meta
    atMetaCid: column.text({ optional: true }),  // CID of the meta record
    adopted: column.boolean({ default: false }), // event record came from another app; we don't own it
    atSourceCheckedAt: column.date({ optional: true }),
    atSourceEndsAt: column.text({ optional: true }),
    atSourceUrl: column.text({ optional: true }),
    lumaUrl: column.text({ optional: true }),
    lumaUid: column.text({ optional: true }),
    lumaStartsAt: column.text({ optional: true }), // UTC instant or all-day date
    lumaEndsAt: column.text({ optional: true }),
    lumaTimeZone: column.text({ optional: true }),
    lumaFeedUrl: column.text({ optional: true }),
    lumaFeedSequence: column.number({ optional: true }),
    lumaSyncIssue: column.text({ optional: true }),
    createdAt: column.date({ default: NOW }),
  },
  indexes: [
    { name: "meetups_at_event_uri", on: ["atEventUri"] },
    { name: "meetups_group_luma_url", on: ["groupId", "lumaUrl"], unique: true },
    { name: "meetups_group_luma_uid", on: ["groupId", "lumaUid"], unique: true },
  ],
});

const LumaCalendarFeeds = defineTable({
  columns: {
    groupId: column.text({ primaryKey: true }),
    url: column.text(),
    nextCheckAt: column.date(),
    lastCheckedAt: column.date({ optional: true }),
    lastError: column.text({ optional: true }),
    refreshId: column.text({ optional: true }),
    leaseUntil: column.date({ optional: true }),
  },
  indexes: [{ name: "luma_feeds_next_check", on: ["nextCheckAt"] }],
});

const RSVPs = defineTable({
  columns: {
    id: column.text({ primaryKey: true }),
    meetupId: column.text(),
    name: column.text(),
    email: column.text(),
    jobTitle: column.text(),
    company: column.text(),
    cancelToken: column.text({ optional: true, unique: true }),
    createdAt: column.date({ default: NOW }),
  },
});

const GroupInvites = defineTable({
  columns: {
    id: column.text({ primaryKey: true }),
    groupId: column.text(),
    createdAt: column.date(),
    expiresAt: column.date(),
  },
});

const ContactMessages = defineTable({
  columns: {
    id: column.text({ primaryKey: true }),
    groupId: column.text(),
    name: column.text(),
    email: column.text(),
    message: column.text(),
    read: column.boolean({ default: false }),
    createdAt: column.date({ default: NOW }),
  },
});

const GatheringSpeakers = defineTable({
  columns: {
    id: column.text({ primaryKey: true }),
    gatheringId: column.text(),
    speakerName: column.text(),
    speakerJobTitle: column.text({ optional: true }),
    speakerCompany: column.text({ optional: true }),
    speakerImageUrl: column.text({ optional: true }),
    speakerImageAlt: column.text({ optional: true }),
    speakerBio: column.text({ optional: true }),
    sortOrder: column.number({ default: 0 }),
    createdAt: column.date({ default: NOW }),
  },
});

const GatheringSessions = defineTable({
  columns: {
    id: column.text({ primaryKey: true }),
    gatheringId: column.text(),
    title: column.text(),
    abstract: column.text({ optional: true }),
    startTime: column.text({ optional: true }),
    sortOrder: column.number({ default: 0 }),
    createdAt: column.date({ default: NOW }),
  },
});

const GatheringSessionSpeakers = defineTable({
  columns: {
    id: column.text({ primaryKey: true }),
    sessionId: column.text(),
    speakerId: column.text(),
    sortOrder: column.number({ default: 0 }),
  },
});

const Followers = defineTable({
  columns: {
    id: column.text({ primaryKey: true }),
    groupId: column.text(),
    email: column.text(),
    name: column.text({ optional: true }),
    confirmed: column.boolean({ default: false }),
    token: column.text({ unique: true }),
    createdAt: column.date({ default: NOW }),
  },
});

// ── ATProto AppView Index Tables ─────────────────────────────────────────────

// Persists the Jetstream cursor across scheduled function runs
const JetstreamCursor = defineTable({
  columns: {
    id: column.text({ primaryKey: true }),   // always "default"
    cursor: column.text(),                   // microseconds timestamp as string
    updatedAt: column.date({ default: NOW }),
  },
});

// Repos whose calendar back-catalogue we've already read, so the indexer only
// pays for each organizer's history once. Jetstream is forward-only; this is
// what reaches events published before we started listening.
const BackfilledRepos = defineTable({
  columns: {
    did: column.text({ primaryKey: true }),
    records: column.number({ default: 0 }),
    backfilledAt: column.text(),
  },
});

const AtInactiveRepos = defineTable({
  columns: {
    did: column.text({ primaryKey: true }),
  },
});

const CommunityEventModeration = defineTable({
  columns: {
    uri: column.text({ primaryKey: true }),
    title: column.text(),
    reason: column.text({ optional: true }),
    reportedAt: column.date({ optional: true }),
    reviewedAt: column.date({ optional: true }),
    hidden: column.boolean({ default: false }),
  },
});

// Indexed community.lexicon.calendar.event records
const AtEvents = defineTable({
  columns: {
    uri: column.text({ primaryKey: true }), // at://did/collection/rkey
    cid: column.text(),
    did: column.text(),                     // creator DID
    name: column.text(),
    startsAt: column.text(),                // ISO datetime string
    sourceStartsAt: column.text({ optional: true }), // original offset for the source calendar date
    endsAt: column.text({ optional: true }),
    description: column.text({ optional: true }),
    locationJson: column.text({ optional: true }), // JSON-serialized locations array
    urisJson: column.text({ optional: true }),     // JSON-serialized uris array — how we link back to the source app
    mode: column.text({ optional: true }),         // #inperson | #virtual | #hybrid
    // The calendar lexicon is shared by the whole Atmosphere, so most indexed
    // events aren't for this site. Verdict stored rather than recomputed, and
    // the matched terms kept so a wrong call can be diagnosed.
    topical: column.boolean({ default: false }),
    topicalScore: column.number({ default: 0 }),
    topicalTerms: column.text({ optional: true }),
    status: column.text({ optional: true }),       // #scheduled | #cancelled | ...
    createdAt: column.text(),
    indexedAt: column.text(),
  },
});

// Indexed community.lexicon.calendar.rsvp records
const AtRsvps = defineTable({
  columns: {
    uri: column.text({ primaryKey: true }),
    cid: column.text(),
    did: column.text(),                     // responder DID
    eventUri: column.text(),                // at:// URI of the event
    status: column.text(),                  // yes | no | maybe
    createdAt: column.text(),
    indexedAt: column.text(),
  },
});

// Indexed tech.devrelish.group records
const AtGroups = defineTable({
  columns: {
    uri: column.text({ primaryKey: true }),
    cid: column.text(),
    did: column.text(),                     // organizer DID
    name: column.text(),
    description: column.text(),
    locationJson: column.text({ optional: true }),
    category: column.text({ optional: true }),
    tags: column.text({ optional: true }),  // JSON array
    website: column.text({ optional: true }),
    // Same legacy field retained during the non-destructive provider-neutral
    // handle migration; see Groups.blueskyHandle above.
    blueskyHandle: column.text({ optional: true, deprecated: true }),
    handle: column.text({ optional: true }),      // the group's own ATProto handle, no @
    handleDid: column.text({ optional: true }),   // DID that handle resolved to, if verified
    linkedinUrl: column.text({ optional: true }),
    coOrganizers: column.text({ optional: true }), // JSON array of DIDs
    createdAt: column.text(),
    indexedAt: column.text(),
  },
});

// Indexed tech.devrelish.event.meta records
const AtEventMeta = defineTable({
  columns: {
    uri: column.text({ primaryKey: true }),
    cid: column.text(),
    did: column.text(),
    eventUri: column.text(),                // at:// URI of the calendar event
    groupUri: column.text(),                // at:// URI of the group
    capacity: column.number({ optional: true }),
    eventContext: column.text({ optional: true }),
    speakersJson: column.text({ optional: true }), // JSON array
    sessionsJson: column.text({ optional: true }), // JSON array
    createdAt: column.text(),
    indexedAt: column.text(),
  },
});

// Indexed tech.devrelish.membership records
const AtMemberships = defineTable({
  columns: {
    uri: column.text({ primaryKey: true }),
    cid: column.text(),
    did: column.text(),                     // member DID
    groupUri: column.text(),                // at:// URI of the group
    role: column.text({ optional: true }),
    createdAt: column.text(),
    indexedAt: column.text(),
  },
});

// ── Deprecated better-auth Tables (dropped in ATProto migration) ─────────────
// Keep these deprecated stubs so AstroDB doesn't mistake the User→AppUser
// column overlap for a table rename. Safe to remove after first successful deploy.

const User = defineTable({
  deprecated: true,
  columns: {
    id: column.text({ primaryKey: true }),
    name: column.text(),
    email: column.text({ unique: true }),
    emailVerified: column.boolean({ default: false }),
    image: column.text({ optional: true }),
    createdAt: column.date(),
    updatedAt: column.date(),
    role: column.text({ optional: true }),
    banned: column.boolean({ optional: true }),
    banReason: column.text({ optional: true }),
    banExpires: column.date({ optional: true }),
    groupId: column.text({ optional: true }),
  },
});

const Session = defineTable({
  deprecated: true,
  columns: {
    id: column.text({ primaryKey: true }),
    expiresAt: column.date(),
    token: column.text({ unique: true }),
    createdAt: column.date(),
    updatedAt: column.date(),
    ipAddress: column.text({ optional: true }),
    userAgent: column.text({ optional: true }),
    userId: column.text(),
    impersonatedBy: column.text({ optional: true }),
  },
});

const Account = defineTable({
  deprecated: true,
  columns: {
    id: column.text({ primaryKey: true }),
    accountId: column.text(),
    providerId: column.text(),
    userId: column.text(),
    accessToken: column.text({ optional: true }),
    refreshToken: column.text({ optional: true }),
    idToken: column.text({ optional: true }),
    accessTokenExpiresAt: column.date({ optional: true }),
    refreshTokenExpiresAt: column.date({ optional: true }),
    scope: column.text({ optional: true }),
    password: column.text({ optional: true }),
    createdAt: column.date(),
    updatedAt: column.date(),
  },
});

const Verification = defineTable({
  deprecated: true,
  columns: {
    id: column.text({ primaryKey: true }),
    identifier: column.text(),
    value: column.text(),
    expiresAt: column.date(),
    createdAt: column.date({ optional: true }),
    updatedAt: column.date({ optional: true }),
  },
});

// ── ATProto Auth Tables ───────────────────────────────────────────────────────

// Organizer/admin accounts — keyed by ATProto DID
const AppUser = defineTable({
  columns: {
    did: column.text({ primaryKey: true }),
    handle: column.text(),
    displayName: column.text({ optional: true }),
    avatarUrl: column.text({ optional: true }),
    role: column.text({ default: "user" }),   // "admin" | "user"
    groupId: column.text({ optional: true }), // soft ref to Groups.id
    createdAt: column.date({ default: NOW }),
  },
});

// Browser sessions — cookie value maps to a DID
const AppSession = defineTable({
  columns: {
    id: column.text({ primaryKey: true }),    // random value stored in cookie
    did: column.text(),                       // soft ref to AppUser.did
    expiresAt: column.date(),
    createdAt: column.date({ default: NOW }),
  },
});

// ATProto OAuth state — ephemeral, 10-min TTL, keyed by state nonce
const OAuthState = defineTable({
  columns: {
    key: column.text({ primaryKey: true }),
    value: column.text(),                     // JSON-serialized NodeSavedState
    expiresAt: column.date(),
  },
});

// ATProto OAuth session — keyed by personal DID or by a delegated group grant ID
const OAuthSession = defineTable({
  columns: {
    did: column.text({ primaryKey: true }),
    value: column.text(),                     // JSON-serialized NodeSavedSession
  },
});

// Durable work for public PDS publication. Rows survive function restarts and
// are retried by the scheduled reconciler after transient PDS/OAuth failures.
const PublicationOutbox = defineTable({
  columns: {
    id: column.text({ primaryKey: true }),
    kind: column.text(),                    // group | gathering | claim-adopted | delete-gathering
    groupId: column.text(),
    meetupId: column.text({ optional: true }),
    payload: column.text({ optional: true }), // deletion target after local row is gone
    revision: column.text({ optional: true }), // distinguishes work requeued during an attempt
    attempts: column.number({ default: 0 }),
    nextAttemptAt: column.date({ optional: true }),
    lastError: column.text({ optional: true }),
    createdAt: column.date({ default: NOW }),
    updatedAt: column.date({ default: NOW }),
  },
});

const RepoRecordKeys = defineTable({
  columns: {
    subject: column.text({ primaryKey: true }),
    rkey: column.text(),
    createdAt: column.date(),
  },
});

const BlueskyEventPosts = defineTable({
  columns: {
    rkey: column.text({ primaryKey: true }),
    publisherDid: column.text(),
    meetupId: column.text({ optional: true }),
    eventUri: column.text({ optional: true }),
    lumaUrl: column.text({ optional: true }),
    sourceOccurrence: column.text({ optional: true }),
    announcementIdentity: column.json({ optional: true }),
    lastAttemptAt: column.date({ optional: true }),
    nextAttemptAt: column.date(),
    createdAt: column.date({ default: NOW }),
    publishedAt: column.date({ optional: true }),
  },
  indexes: [
    { name: "bluesky_posts_meetup", on: ["publisherDid", "meetupId"], unique: true },
    { name: "bluesky_posts_event", on: ["publisherDid", "eventUri"], unique: true },
    { name: "bluesky_posts_luma", on: ["publisherDid", "lumaUrl"], unique: true },
    { name: "bluesky_posts_source_occurrence", on: ["publisherDid", "sourceOccurrence"], unique: true },
    { name: "bluesky_posts_last_attempt", on: ["publisherDid", "lastAttemptAt"] },
    { name: "bluesky_posts_published", on: ["publisherDid", "publishedAt"] },
  ],
});

const BlueskyEventAliases = defineTable({
  columns: {
    id: column.text({ primaryKey: true }),
    publisherDid: column.text(),
  },
  indexes: [{ name: "bluesky_event_aliases_publisher", on: ["publisherDid"] }],
});

export default defineDb({
  tables: {
    Groups,
    Meetups,
    LumaCalendarFeeds,
    RSVPs,
    GatheringSpeakers,
    GatheringSessions,
    GatheringSessionSpeakers,
    GroupInvites,
    ContactMessages,
    Followers,
    // Deprecated better-auth tables — remove after first successful deploy
    User,
    Session,
    Account,
    Verification,
    // ATProto tables
    AppUser,
    AppSession,
    OAuthState,
    OAuthSession,
    PublicationOutbox,
    RepoRecordKeys,
    BlueskyEventPosts,
    BlueskyEventAliases,
    JetstreamCursor,
    BackfilledRepos,
    AtInactiveRepos,
    CommunityEventModeration,
    AtEvents,
    AtRsvps,
    AtGroups,
    AtEventMeta,
    AtMemberships,
  },
});
