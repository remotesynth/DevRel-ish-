/**
 * Deciding whether an event from the network belongs on DevRel(ish).
 *
 * `community.lexicon.calendar.event` is shared by the whole Atmosphere, not
 * just by tech. Indexing it unfiltered means the network rail fills with
 * ecstatic dance, moon circles, and breathwork retreats — real events, real
 * people, entirely the wrong site.
 *
 * The approach is deliberately dumb and inspectable: score the title and
 * description against a vocabulary, keep what clears the bar, and store which
 * terms matched so a wrong call can be diagnosed rather than guessed at.
 * A smarter classifier would be less predictable and much harder to correct.
 *
 * Keep the decision tied to the event's subject:
 *  - Whole-word matching only. Substring matching turns "Go" into "Going" and
 *    "AI" into "said" — the two failure modes that make keyword filters useless.
 *  - URLs are stripped before matching. A Facebook CDN link ending "emoji.php"
 *    scored a poetry event as a PHP meetup; a description that merely names the
 *    video-conferencing tool it uses matched "open source" and "tech".
 *  - General words like workshop, build, and community help explain a score,
 *    but cannot establish a technology subject together.
 */

/** Technology vocabulary, including terms that need context. */
const STRONG = [
  // practice
  "developer relations", "devrel", "developer advocacy", "developer advocate",
  "developer experience", "devex", "technical writing", "documentation",
  "api design", "open source", "oss", "software", "programming", "coding",
  "developer", "developers", "engineer", "engineering", "engineers",
  // platform
  "cloud native", "kubernetes", "k8s", "docker", "containers", "serverless",
  "devops", "platform engineering", "observability", "sre", "infrastructure",
  "microservices", "terraform", "ci/cd",
  // data + ai
  "machine learning", "deep learning", "data science", "data engineering",
  "llm", "llms", "genai", "mlops", "artificial intelligence", "neural network",
  // web + mobile
  "web development", "frontend", "front-end", "backend", "back-end",
  "full stack", "fullstack", "javascript", "typescript", "react", "vue",
  "svelte", "angular", "node.js", "nodejs", "deno", "bun", "webassembly",
  "wasm", "css", "html", "ios", "android", "swift", "kotlin", "flutter",
  "react native",
  // languages + runtimes
  "python", "rust", "golang", "java", "c++", "c#", ".net", "php", "ruby",
  "rails", "elixir", "haskell", "scala", "clojure", "zig",
  // data stores
  "postgres", "postgresql", "mysql", "sqlite", "mongodb", "redis", "kafka",
  "database", "databases", "graphql", "sql",
  // security
  "cybersecurity", "appsec", "infosec", "security", "pentest", "cryptography",
  // adjacent practice
  "game development", "gamedev", "design systems", "product management",
  "indie hacking", "hackathon", "hack night", "code jam", "tech talk",
  "lightning talks", "user group", "meetup for developers",
  // ecosystem this site lives in
  "atproto", "at protocol", "bluesky", "fediverse", "activitypub",
  "decentralized", "self-hosted", "homelab", "linux", "git", "github",
  // named communities and conferences — a great many tech meetups say only
  // their community's name in the title ("PyData Berlin monthly"), which
  // otherwise scores nothing at all
  "pydata", "pycon", "jsconf", "cityjs", "droidcon", "rubyconf", "railsconf",
  "fosdem", "devfest", "devopsdays", "kcd", "cncf", "wordcamp", "drupalcamp",
  "google developer group", "gdg", "aws user group", "aws", "azure", "gcp",
  "hashicorp", "laravel", "django", "flask", "spring boot", "dotnet",
  "unity engine", "unreal engine", "figma", "webflow", "shopify",
  "indie hackers", "indie hacker", "coderdojo", "code club", "freecodecamp",
  "computer science", "computer vision", "digital scholarship", "lexicon community",
  "ruby on rails", "ableton", "gainforest", "bioacoustic monitoring", "acoustic recorders",
] as const;

/**
 * General vocabulary retained in the recorded score for diagnosis.
 */
const WEAK = [
  "tech", "technology", "technical", "startup", "startups", "founders",
  "product", "design", "ux", "ui", "data", "api", "apis", "cloud", "digital",
  "computer", "computing", "code", "hacker", "hackers", "build", "builders",
  "community", "workshop", "conference", "protocol", "platform", "ai", "ml",
] as const;

/**
 * Terms that mean an event is NOT for this site even when it trips a keyword.
 * "Sound healing" mentions "sound"; a "digital detox retreat" mentions
 * "digital". These are drawn from what actually turned up in the index.
 */
const EXCLUDE = [
  "ecstatic dance", "sound bath", "sound healing", "breathwork", "chakra",
  "reiki", "yoga", "kundalini", "shamanic", "tantra", "astrology", "tarot",
  "moon circle", "womb", "somatic", "psychedelic", "ayahuasca", "cacao",
  "sadhana", "meditation retreat", "silent retreat", "grief", "brainspotting",
  "massage", "acupuncture", "crystal", "manifesting", "energy healing",
  "wellness retreat", "detox", "forage", "foraging", "permaculture",
] as const;

// A language or framework name needs context because it can refer to a person,
// a place, or an ordinary word.
const AMBIGUOUS_NAMES = [
  "bun", "django", "elixir", "flask", "java", "python", "rails", "react", "ruby", "rust", "swift", "vue", "zig",
] as const;
const GENERAL_SUBJECTS = [
  "documentation", "infrastructure", "security", "user group", "lightning talks",
] as const;
const contextual = new Set<string>([...AMBIGUOUS_NAMES, ...GENERAL_SUBJECTS]);
const EXPLICIT_TOPICS = ["tech", "technology", "computer", "computing", "ai", "ml", "ux", "ui"] as const;
const CONTEXTUAL_TOPICS = ["technical", "code", "data", "digital", "api", "apis", "cloud"] as const;
const EVENT_FORMATS = ["meetup", "user group", "workshop", "conference", "bootcamp", "hack night"] as const;

export interface TopicalVerdict {
  topical: boolean;
  score: number;
  /** The terms that decided it — stored so a wrong call is diagnosable. */
  terms: string[];
}

/**
 * Strip anything that isn't prose. URLs and markdown link targets carry tokens
 * that have nothing to do with the event's subject.
 */
function proseOnly(text: string): string {
  return text
    .replace(/\]\([^)]*\)/g, "]")          // markdown link targets
    .replace(/https?:\/\/\S+/gi, " ")        // bare URLs
    .replace(/(^|\s)\/(?:[^\s/]+\/)+[^\s/]+/g, " ") // file paths in imported diagnostics
    .replace(/\S+\.(com|org|net|io|dev|app|co|uk|de)\b\S*/gi, " "); // bare domains
}

/** Whole-word (or whole-phrase) match, so "Go" doesn't match "Going". */
function mentions(haystack: string, term: string): boolean {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // \b fails on terms ending in punctuation (".net", "c++"), so bound on
  // non-word characters or string edges instead.
  return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, "i").test(haystack);
}

/**
 * Decide whether a network event belongs on DevRel(ish).
 *
 * @param name        the event title — weighted double
 * @param description the event body, if any
 * @param claimed     true when a DevRel(ish) organizer has adopted this event
 */
export function classifyEvent(
  name: string | null | undefined,
  description?: string | null,
  claimed = false
): TopicalVerdict {
  if (claimed) return { topical: true, score: 99, terms: ["claimed-by-group"] };

  const title = proseOnly(name ?? "").replace(/\((?:atproto|at protocol) event test\)/gi, " ");
  const body = proseOnly(description ?? "");
  const all = `${title} ${body}`;

  const excluded = EXCLUDE.filter((t) => mentions(all, t));
  if (excluded.length > 0) {
    return { topical: false, score: -1, terms: excluded.map((t) => `-${t}`) };
  }

  const terms: string[] = [];
  const titleTerms = new Set<string>();
  const bodyTerms = new Set<string>();
  let score = 0;

  for (const t of STRONG) {
    if (mentions(title, t)) {
      score += 4;
      terms.push(t);
      titleTerms.add(t);
    } else if (mentions(body, t)) {
      score += 2;
      terms.push(t);
      bodyTerms.add(t);
    }
  }
  for (const t of WEAK) {
    if (mentions(title, t)) {
      score += 2;
      terms.push(t);
      titleTerms.add(t);
    } else if (mentions(body, t)) {
      score += 1;
      terms.push(t);
      bodyTerms.add(t);
    }
  }

  const bodySubjectCount = STRONG.filter((term) => !contextual.has(term) && bodyTerms.has(term)).length;
  const techTag = /(^|[^\p{L}\p{N}])#tech(?![\p{L}\p{N}_])/iu.test(body);
  const technologyInTitle = STRONG.some((term) => !contextual.has(term) && titleTerms.has(term)) ||
    EXPLICIT_TOPICS.some((term) => titleTerms.has(term));
  const titleNames = AMBIGUOUS_NAMES.filter((term) => titleTerms.has(term));
  const namedTechGathering = titleNames.some((term) =>
    EVENT_FORMATS.some((format) => mentions(title, `${term} ${format}`)) ||
    bodySubjectCount > 0 ||
    EXPLICIT_TOPICS.some((topic) => bodyTerms.has(topic)) ||
    mentions(body, `${term} framework`));
  const supportedTitle = CONTEXTUAL_TOPICS.some((term) => titleTerms.has(term)) &&
    (bodySubjectCount > 0 || techTag);
  const taggedUserGroup = techTag && titleTerms.has("user group");
  const describedTechGathering = bodySubjectCount >= 2 && EVENT_FORMATS.some((term) => mentions(title, term));
  const topical = score >= 4 &&
    (technologyInTitle || namedTechGathering || supportedTitle || taggedUserGroup || describedTechGathering);
  return { topical, score, terms: terms.slice(0, 8) };
}
