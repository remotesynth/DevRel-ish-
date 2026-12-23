import { EVENT_NSID } from "./atproto-records";

export const PRIVATE_GROUP_TYPE = "tech.devrelish.privateGroup";
export const PRIVATE_GROUP_INFO = "tech.devrelish.privateGroupInfo";
const resource = `space:${PRIVATE_GROUP_TYPE}`;
const readScope = `${resource}?authority=*&action=read`;
const organizeScope = `${resource}?authority=self&action=read_self&action=create&action=update&manage=create&manage=update&collection=${PRIVATE_GROUP_INFO}&collection=${EVENT_NSID}`;
const deleteScope = `${resource}?authority=self&action=read_self&manage=delete`;

export type PrivateGroupAccess = "read" | "organize" | "delete";

export function privateGroupScope(access: PrivateGroupAccess) {
  const base = `atproto ${readScope}`;
  if (access === "read") return base;
  const organizer = `${base} ${organizeScope}`;
  return access === "delete" ? `${organizer} ${deleteScope}` : organizer;
}

export function hasPrivateGroupScope(scope: string, access: PrivateGroupAccess, did: string) {
  const permissions = scope.split(/\s+/);
  if (!permissions.includes("atproto")) return false;

  const grants = permissions.flatMap((permission) => {
    const [name, query] = permission.split("?", 2);
    return name === resource ? [new URLSearchParams(query)] : [];
  });
  const reader = grants.some((grant) => grant.get("authority") === "*" &&
    (grant.get("skey") ?? "*") === "*" && grant.getAll("action").includes("read"));
  if (access === "read") return reader;

  const ownGroups = grants.filter((grant) => {
    const authority = grant.get("authority") ?? "self";
    return (authority === "self" || authority === did) && (grant.get("skey") ?? "*") === "*";
  });
  const organizer = reader && ownGroups.some((grant) => {
    const actions = grant.getAll("action");
    const management = grant.getAll("manage");
    const collections = grant.getAll("collection");
    return ["create", "update"].every((action) => actions.includes(action) && management.includes(action)) &&
      [PRIVATE_GROUP_INFO, EVENT_NSID].every((collection) => collections.includes(collection));
  });
  return access === "organize" ? organizer
    : organizer && ownGroups.some((grant) => grant.getAll("manage").includes("delete"));
}
