import { EVENT_NSID } from "./atproto-records";

export const PRIVATE_GROUP_TYPE = "tech.devrelish.privateGroup";
export const PRIVATE_GROUP_INFO = "tech.devrelish.privateGroupInfo";
const resource = `space:${PRIVATE_GROUP_TYPE}`;
const readScope = `${resource}?authority=*&action=read`;
const organizeScope = `${resource}?authority=self&action=read_self&action=create&action=update&manage=create&manage=update&collection=${PRIVATE_GROUP_INFO}&collection=${EVENT_NSID}`;

export type PrivateGroupAccess = "read" | "organize";

export function privateGroupScope(access: PrivateGroupAccess) {
  return access === "organize" ? `atproto ${readScope} ${organizeScope}` : `atproto ${readScope}`;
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

  return reader && grants.some((grant) => {
    const authority = grant.get("authority") ?? "self";
    const actions = grant.getAll("action");
    const management = grant.getAll("manage");
    const collections = grant.getAll("collection");
    return (authority === "self" || authority === did) && (grant.get("skey") ?? "*") === "*" &&
      ["create", "update"].every((action) => actions.includes(action) && management.includes(action)) &&
      [PRIVATE_GROUP_INFO, EVENT_NSID].every((collection) => collections.includes(collection));
  });
}
