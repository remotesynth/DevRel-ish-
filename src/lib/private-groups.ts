import { Client, XrpcResponseError } from "@atproto/lex-client";
import { currentDatetimeString, l, toDatetimeString, type DatetimeString, type DidString } from "@atproto/lex-schema";
import { isAtprotoDid } from "@atproto/oauth-client-node";
import {
  listSpaces, memberspace, MemberspacePolicyManager, SpaceClient, SpaceManager, SpaceRef,
  type AccountAgent,
} from "@atproto/lex-space";
import { isValidHandle, isValidTid } from "@atproto/syntax";
import { Temporal } from "@js-temporal/polyfill";
import { fetchGroup } from "./atmosphere-group";
import { EVENT_NSID, EventStatus } from "./atproto-records";
import { resolveHandleFromDid, resolveHandleToDid } from "./atproto-identity";
import { localReturnPath } from "./oauth-intent";
import { PRIVATE_GROUP_INFO, PRIVATE_GROUP_TYPE } from "./private-group-scopes";
import { normalizeTimeZone } from "./timezone";

const infoRecord = l.record("literal:self", PRIVATE_GROUP_INFO, l.object({
  name: l.string({ maxLength: 320 }),
  description: l.optional(l.string({ maxLength: 4000 })),
  closed: l.optional(l.boolean()),
}));
const eventRecord = l.record("tid", EVENT_NSID, l.object({
  name: l.string({ maxLength: 400 }),
  description: l.optional(l.string({ maxLength: 8000 })),
  startsAt: l.optional(l.string({ format: "datetime" })),
  endsAt: l.optional(l.string({ format: "datetime" })),
  createdAt: l.string({ format: "datetime" }),
  status: l.optional(l.string()),
  locations: l.optional(l.array(l.object({
    $type: l.literal("community.lexicon.calendar.event#uri"),
    uri: l.string({ format: "uri" }),
    name: l.optional(l.string()),
  }))),
}));
const groupSpace = l.space("any", PRIVATE_GROUP_TYPE, [infoRecord, eventRecord]);
const POLICY_COLLECTION = "com.atproto.space.policy";
const REQUEST_TIMEOUT = 10_000;
const keyPattern = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/;
export const SPACES_BROWSER_COOKIE = "devrelish_spaces_browser";

export function privateGroupRef(authority: unknown, key: unknown) {
  if (typeof authority !== "string" || typeof key !== "string" || !keyPattern.test(key)) return null;
  try {
    const did = authority.startsWith("did:") ? authority : decodeURIComponent(authority);
    return did.length <= 256 && isAtprotoDid(did) ? groupSpace.spaceRefFor(did, key) : null;
  } catch {
    return null;
  }
}

export function privateGroupPath(ref: SpaceRef) {
  return `/private-groups/${encodeURIComponent(ref.spaceDid)}/${ref.skey}`;
}

export function privateGroupReturnPath(input: unknown) {
  const path = localReturnPath(input);
  if (path === "/private-groups" || path === "/private-groups/new") return path;
  const match = path?.match(/^\/private-groups\/([^/?#]+)\/([^/?#]+)(\/delete)?$/);
  if (match) {
    const ref = privateGroupRef(match[1], match[2]);
    if (ref) return privateGroupPath(ref) + (match[3] ?? "");
  }
  return "/private-groups";
}

export class PrivateGroupInputError extends Error {}

function textField(form: FormData, name: string, maxBytes: number, required = false) {
  const field = form.get(name);
  const value = typeof field === "string" ? field.trim() : "";
  if ((required && !value) || Buffer.byteLength(value) > maxBytes) {
    throw new PrivateGroupInputError(`Enter a valid ${name.replaceAll("-", " ")}.`);
  }
  return value;
}

function groupProfile(form: FormData) {
  return infoRecord.build({
    name: textField(form, "name", 320, true),
    description: textField(form, "description", 4000),
  });
}

function groupEvent(form: FormData, createdAt = currentDatetimeString()) {
  const name = textField(form, "name", 400, true);
  const description = textField(form, "description", 8000);
  const starts = textField(form, "starts", 32, true);
  const ends = textField(form, "ends", 32);
  const zone = normalizeTimeZone(textField(form, "time-zone", 100, true));
  if (!zone) throw new PrivateGroupInputError("Enter a valid time zone, such as America/New_York or UTC.");
  const toInstant = (value: string) => {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) throw new Error("Invalid date");
    const dateTime = Temporal.PlainDateTime.from(value).toZonedDateTime(zone, { disambiguation: "reject" });
    return toDatetimeString(new Date(dateTime.epochMilliseconds));
  };
  let startsAt: DatetimeString;
  let endsAt: DatetimeString | undefined;
  try {
    startsAt = toInstant(starts);
    endsAt = ends ? toInstant(ends) : undefined;
  } catch {
    throw new PrivateGroupInputError("Choose a valid date and an unambiguous time in the selected time zone.");
  }
  if (endsAt && Date.parse(endsAt) <= Date.parse(startsAt)) {
    throw new PrivateGroupInputError("Choose an end time after the start time.");
  }
  const rawLink = textField(form, "event-link", 2048);
  const link = privateEventLink(rawLink);
  if (rawLink && !link) throw new PrivateGroupInputError("Enter an HTTPS event link.");
  return eventRecord.build({
    name, description, startsAt, endsAt, createdAt,
    status: EventStatus.scheduled,
    locations: link ? [{ $type: "community.lexicon.calendar.event#uri", uri: link }] : undefined,
  });
}

export function privateEventLink(link: string | undefined) {
  if (!link) return null;
  try {
    const url = new URL(link);
    return url.protocol === "https:" && !url.username && !url.password ? url.href as `https://${string}` : null;
  } catch {
    return null;
  }
}

function isPrivateMemberspace(policy: unknown) {
  const parsed = memberspace.policy.$safeParse(policy);
  return parsed.success && parsed.value.publishPolicy === true &&
    !parsed.value.publicRead && !parsed.value.publicWrite && !parsed.value.publishMembers ? parsed.value : null;
}

function openGroup(agent: AccountAgent, ref: SpaceRef, fetch: typeof globalThis.fetch) {
  // Keep credentials scoped to this request. A later request must obtain a new
  // credential so the host can apply any intervening membership changes.
  return SpaceClient.openSpace(groupSpace, ref.toString(), { agent, fetch });
}

function callOptions() {
  return { signal: AbortSignal.timeout(REQUEST_TIMEOUT) };
}

function isXrpcError(error: unknown, code: string) {
  return error instanceof XrpcResponseError && error.error === code;
}

export async function createPrivateGroup(agent: AccountAgent, ref: SpaceRef, form: FormData) {
  if (agent.did !== ref.spaceDid) throw new PrivateGroupInputError("Only the organizer can create this group.");
  const profile = groupProfile(form);
  let group: ReturnType<typeof openGroup>;
  try {
    group = await SpaceClient.createSpace(agent, groupSpace, {
      skey: ref.skey,
      policy: memberspace.policy.$build({ publicRead: false, publicWrite: false, publishPolicy: true }),
    }, { fetch: fetchGroup, ...callOptions() });
    if (group.ref.toString() !== ref.toString()) throw new Error("The host returned the wrong space");
  } catch (error) {
    // Recover if the provider created the space on a previous attempt but
    // the request failed before the profile was saved.
    if (!isXrpcError(error, "SpaceAlreadyExists")) throw error;
    group = openGroup(agent, ref, fetchGroup);
  }
  await privateGroupManager(agent, ref);
  try {
    await group.create(profile, callOptions());
  } catch (error) {
    if (!isXrpcError(error, "RecordAlreadyExists") && !isXrpcError(error, "RecordExists")) throw error;
    await group.get(PRIVATE_GROUP_INFO, callOptions());
  }
}

export async function privateGroupManager(agent: AccountAgent, ref: SpaceRef) {
  if (agent.did !== ref.spaceDid) throw new PrivateGroupInputError("Only the organizer can manage this group.");
  const manager = new SpaceManager(agent, ref);
  const { policy } = await manager.getSpace(callOptions());
  const memberPolicy = isPrivateMemberspace(policy);
  if (!memberPolicy) throw new Error("This space does not use the private groups policy");
  return new MemberspacePolicyManager(agent, ref, memberPolicy);
}

export async function readPrivateGroup(agent: AccountAgent, ref: SpaceRef, fetch = fetchGroup) {
  const space = openGroup(agent, ref, fetch);
  let manager: MemberspacePolicyManager | null = null;
  if (agent.did === ref.spaceDid) {
    manager = await privateGroupManager(agent, ref);
  } else {
    const { body } = await space.getRecord(POLICY_COLLECTION, "self", { repo: ref.spaceDid, ...callOptions() });
    if (body.value.$type !== POLICY_COLLECTION || !isPrivateMemberspace(body.value.policy)) {
      throw new Error("This space does not use the private groups policy");
    }
  }
  const profile = await space.get(PRIVATE_GROUP_INFO, { repo: ref.spaceDid, ...callOptions() });
  return { profile: profile.value, space, manager };
}

export async function listOwnedPrivateGroups(agent: AccountAgent, cursor?: string) {
  const { spaces, cursor: next } = await listSpaces(new Client(agent), {
    spaceDid: agent.did, spaceType: PRIVATE_GROUP_TYPE, limit: 12, cursor,
  }, callOptions());
  const groups = await Promise.all(spaces.map(async ({ space }) => {
    try {
      const { spaceDid: authority, skey } = SpaceRef.parse(space);
      const ref = privateGroupRef(authority, skey);
      if (!ref || authority !== agent.did) return null;
      const { profile } = await readPrivateGroup(agent, ref);
      return { name: profile.name, closed: profile.closed === true, url: privateGroupPath(ref) };
    } catch {
      return null;
    }
  }));
  return { groups: groups.filter((group) => group !== null), cursor: next };
}

function memberDid(value: string): DidString | null {
  return value.length <= 256 && isAtprotoDid(value) ? value : null;
}

export async function updatePrivateGroup(session: AccountAgent, ref: SpaceRef, form: FormData) {
  const manager = await privateGroupManager(session, ref);
  const space = openGroup(session, ref, fetchGroup);
  const action = form.get("action");
  const { value: profile } = await space.get(PRIVATE_GROUP_INFO, callOptions());
  if (profile.closed && ["add-member", "create-event", "edit-event", "cancel-event"].includes(String(action))) {
    throw new PrivateGroupInputError("Reopen this group to add members or change events.");
  }
  switch (action) {
    case "save-group":
      await space.put({ ...profile, ...groupProfile(form) }, callOptions());
      return;
    case "close-group":
    case "reopen-group": {
      const closed = action === "close-group";
      if (closed !== (profile.closed === true)) await space.put({ ...profile, closed }, callOptions());
      return;
    }
    case "add-member": {
      const input = textField(form, "account", 256, true);
      const account = input.replace(/^@/, "").toLowerCase();
      let did = memberDid(input);
      if (!did && isValidHandle(account)) {
        const resolved = await resolveHandleToDid(account, session);
        if (resolved && await resolveHandleFromDid(resolved) === account) did = memberDid(resolved);
      }
      if (!did || did === session.did) throw new PrivateGroupInputError("Enter another person's verified handle or DID.");
      await manager.putMembers([{ did, read: true, write: false }], callOptions());
      return;
    }
    case "remove-member": {
      const did = memberDid(textField(form, "account", 256, true));
      if (!did || did === session.did) throw new PrivateGroupInputError("Choose a member to remove.");
      await manager.removeMembers([did], callOptions());
      return;
    }
    case "create-event": {
      const rkey = textField(form, "event", 13, true);
      if (!isValidTid(rkey)) throw new PrivateGroupInputError("Open this group again to add an event.");
      try {
        await space.create(groupEvent(form), { rkey, ...callOptions() });
      } catch (error) {
        if (!isXrpcError(error, "RecordAlreadyExists")) throw error;
      }
      return;
    }
    case "edit-event":
    case "cancel-event": {
      const rkey = textField(form, "event", 13, true);
      if (!isValidTid(rkey)) throw new PrivateGroupInputError("Choose an event from this group.");
      const { value } = await space.get(EVENT_NSID, { rkey, ...callOptions() });
      const record = action === "cancel-event" ? { ...value, status: EventStatus.cancelled }
        : { ...value, ...groupEvent(form, value.createdAt), status: value.status ?? EventStatus.scheduled };
      await space.put(record, { rkey, ...callOptions() });
      return;
    }
    default:
      throw new PrivateGroupInputError("Choose a group action.");
  }
}

export async function deletePrivateGroup(agent: AccountAgent, ref: SpaceRef) {
  try {
    await privateGroupManager(agent, ref);
    await new SpaceManager(agent, ref).deleteSpace(callOptions());
  } catch (error) {
    if (!isXrpcError(error, "SpaceNotFound") && !isXrpcError(error, "SpaceDeleted")) throw error;
  }
}
