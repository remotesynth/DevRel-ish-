import { EVENT_META_NSID, EVENT_NSID, GROUP_NSID, MEMBERSHIP_NSID, RSVP_NSID } from "./atproto-records";

export const SIGN_IN_SCOPE = "atproto";
const personalCollections = [RSVP_NSID, MEMBERSHIP_NSID] as const;
export type PersonalCollection = typeof personalCollections[number];
const publisherCollections = [EVENT_NSID, EVENT_META_NSID, GROUP_NSID];

function personalScope(collection: PersonalCollection) {
  // putRecord may create or update as part of an idempotent retry.
  return `repo:${collection}?action=create&action=update`;
}

export const PUBLISHER_SCOPE = `atproto ${publisherCollections.map((collection) => `repo:${collection}`).join(" ")}`;
export const CLIENT_SCOPE = `${PUBLISHER_SCOPE} ${personalCollections.map(personalScope).join(" ")}`;

export function hasRepoWrite(scope: string | undefined, collection: string, actions: string[] = ["create", "update"]): boolean {
  return (scope ?? "").split(/\s+/).some((entry) => {
    if (entry === "transition:generic") return true; // Grants issued before granular consent was available.
    const [resource, query] = entry.split("?", 2);
    if (resource !== "repo" && !resource.startsWith("repo:")) return false;
    const params = new URLSearchParams(query);
    const allowedCollections = [...params.getAll("collection"), resource.slice("repo:".length)];
    const allowedActions = params.getAll("action");
    return allowedCollections.includes(collection) &&
      (allowedActions.length === 0 || actions.every((action) => allowedActions.includes(action)));
  });
}

export function canPublishLegacyGroup(scope: string | undefined) {
  return publisherCollections.every((collection) => hasRepoWrite(scope, collection, ["create", "update", "delete"]));
}

export function personalWriteScope(collection: PersonalCollection, currentScope: string | undefined) {
  const selected = personalCollections.filter((entry) => entry === collection || hasRepoWrite(currentScope, entry));
  return `atproto ${selected.map(personalScope).join(" ")}`;
}
