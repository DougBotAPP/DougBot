/** The words used to name connector tools on every client and the server. Access decisions live in the engine. */
export const READ_VERBS: ReadonlySet<string> = new Set([
  "get",
  "list",
  "search",
  "read",
  "describe",
  "query",
  "check",
  "estimate",
  "fetch",
  "find",
  "view",
  "show",
  "count",
  "preview",
  "download",
  "lookup",
]);
export const WRITE_VERBS: ReadonlySet<string> = new Set([
  "create",
  "update",
  "add",
  "set",
  "upload",
  "bind",
  "copy",
  "edit",
  "patch",
  "insert",
  "rename",
  "assign",
  "apply",
  "duplicate",
]);
/** Sensitive: they delete, send, spend or publish. Merge, deploy and rollback always ask (ADR 0015). */
export const SENSITIVE_VERBS: ReadonlySet<string> = new Set([
  "delete",
  "remove",
  "send",
  "pay",
  "publish",
  "transfer",
  "refund",
  "unbind",
  "share",
  "merge",
  "deploy",
  "rollback",
  "destroy",
  "drop",
  "purge",
]);
/** Verbs a readable name starts with, whatever their level (the web translates them). */
export const OTHER_VERBS: ReadonlySet<string> = new Set([
  "track",
  "sync",
  "refresh",
  "run",
  "export",
  "import",
  "enable",
  "disable",
  "pause",
  "resume",
  "cancel",
  "close",
  "open",
  "start",
  "stop",
  "archive",
  "restore",
  "revoke",
  "invite",
  "approve",
  "reject",
  "move",
  "execute",
  "write",
  "post",
  "reply",
  "trigger",
]);
const VERBS = new Set([...READ_VERBS, ...WRITE_VERBS, ...SENSITIVE_VERBS, ...OTHER_VERBS]);
export const isVerb = (word: string) => VERBS.has(word);

/** `campaignBudget_get` → ["campaign", "budget", "get"]. */
export function nameWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/**
 * The verb of a tool name: the last word when it is one (`ad_get`), else the
 * first (`list_tickets`), else the first verb in the middle (`github_create_issue`).
 */
export function verbIndex(words: string[], known: (w: string) => boolean = isVerb): number {
  if (words.length === 0) return -1;
  if (known(words[words.length - 1] ?? "")) return words.length - 1;
  if (known(words[0] ?? "")) return 0;
  return words.findIndex(known);
}

/**
 * What the web needs to say a tool's name in the person's language: the verb
 * (`get`, `create`…, or null) and the other words in order. The technical
 * name is shown only on hover or when a search matches it.
 */
export interface ToolNameParts {
  verb: string | null;
  words: string[];
}

export const singular = (w: string) =>
  w.endsWith("ies") && w.length > 4
    ? `${w.slice(0, -3)}y`
    : /(ss|us|is|data|info|news|status|analytics)$/.test(w)
      ? w
      : w.endsWith("s") && w.length > 3
        ? w.slice(0, -1)
        : w;

const DESCRIBED_CACHE_MAX = 512;
const describedCache = new Map<string, ToolNameParts & { subject: string }>();

/** Readable parts and the subject (the resource the tool is about: `campaign`, `ticket`; `other` when none). */
export function describeToolName(
  name: string,
  prefix: string | null = null,
  verbFirst = false,
): ToolNameParts & { subject: string } {
  const key = `${name}\0${prefix ?? ""}\0${verbFirst ? 1 : 0}`;
  const hit = describedCache.get(key);
  if (hit) return hit;
  let words = nameWords(name);
  if (prefix && words[0] === prefix && words.length > 1) words = words.slice(1);
  // Catalog slugs can explicitly prefer the leading verb ("publish_post").
  const v = verbFirst && isVerb(words[0] ?? "") ? 0 : verbIndex(words);
  const verb = v >= 0 ? (words[v] ?? null) : null;
  const rest = v >= 0 ? words.filter((_, i) => i !== v) : words;
  const head = rest[0];
  const result = { verb, words: rest, subject: head ? singular(head) : "other" };
  if (describedCache.size >= DESCRIBED_CACHE_MAX) {
    const oldest = describedCache.keys().next().value;
    if (oldest !== undefined) describedCache.delete(oldest);
  }
  describedCache.set(key, result);
  return result;
}
