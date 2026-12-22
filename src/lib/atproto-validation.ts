import { Lexicons, lexiconDoc } from "@atproto/lexicon";
import { isValidRecordKey, isValidTid } from "@atproto/syntax";
import upstream from "../../lexicons/upstream/records.json";
import group from "../../lexicons/tech/devrelish/group.json";
import eventMeta from "../../lexicons/tech/devrelish/event/meta.json";
import membership from "../../lexicons/tech/devrelish/membership.json";

// Calendar and location schemas come from the community publisher's repo.
// Bluesky post, facet, and strongRef schemas come from bluesky-social/atproto at bf4ac79.
const lexicons = new Lexicons([...upstream, group, eventMeta, membership].map((doc) => lexiconDoc.parse(doc)));

export function validateRepoRecord(collection: string, rkey: string, fields: Record<string, unknown>, legacyCid?: string) {
  const schema = lexicons.getDefOrThrow(collection, ["record"]);
  if (!isValidRecordKey(rkey) || (schema.key === "tid" && !isValidTid(rkey) && !legacyCid)) {
    throw new Error(`Invalid record key for ${collection}`);
  }
  const record = { ...fields, $type: collection };
  lexicons.assertValidRecord(collection, record);
  return record;
}
