import { createHash } from "node:crypto";
import { type ModelRequest, type SystemBlock, stableToolsFirst, type ToolSpec } from "@dougbot/providers";

/**
 * Where an API brain's prompt-cache prefix broke (docs/adr/0050-stable-prompt-prefix.md, "Measure"): every model call
 * hashes the parts of its prefix in the order the provider reads them, and the `model_call` step says which of them
 * changed since the agent's call before it in the same conversation (the run's last turn, else its previous run there).
 * Cheap on purpose: a few hashes per call, no row of its own, no migration.
 *
 * - `model`: a provider's cache is per model; another one reads nothing ("Automático" picking again, a stand-in).
 * - `tools`: the tool definitions as sent (stable ones first, each part by name).
 * - `system`: the system blocks up to the last one marked `cache` (the breakpoint shared by the organization's agents).
 * - `rest`: the system blocks after it (the agent's block, its skills, the team…): read from the cache on the next run
 *   only while they stay the same.
 * - `first`: the first message, where the history starts (a sliding window moves it).
 *
 * Read with, for example:
 * `select data->'prefix'->>'broke' as broke, count(*) from agent_run_steps where kind = 'model_call' group by 1`.
 */
export const PREFIX_SEGMENTS = ["model", "tools", "system", "rest", "first"] as const;
export type PrefixSegment = (typeof PREFIX_SEGMENTS)[number];

/** Each segment's hash (16 hex digits of its SHA-256). */
export type PrefixHashes = Record<PrefixSegment, string>;

/** What the `model_call` step keeps: the hashes, and against the call before, what changed and where the prefix broke. */
export interface PrefixCheck {
  hashes: PrefixHashes;
  /** The segments that differ from the call before, in the order they are sent; absent: no call before to compare. */
  changed?: PrefixSegment[];
  /** The first of them, where the cached prefix ends; null: the same prefix. Absent: nothing to compare with. */
  broke?: PrefixSegment | null;
}

const hash = (value: unknown) =>
  createHash("sha256")
    .update(typeof value === "string" ? value : JSON.stringify(value))
    .digest("hex")
    .slice(0, 16);

const EMPTY_LIST_HASH = hash("[]");

const toolFragmentCache = new WeakMap<
  ToolSpec,
  { name: string; description: string; inputSchema: Record<string, unknown>; json: string }
>();
const schemaJsonCache = new WeakMap<Record<string, unknown>, string>();

function toolFragment(t: ToolSpec): string {
  const hit = toolFragmentCache.get(t);
  if (hit && hit.name === t.name && hit.description === t.description && hit.inputSchema === t.inputSchema) {
    return hit.json;
  }
  let json: string;
  if (
    typeof t.name === "string" &&
    typeof t.description === "string" &&
    t.inputSchema &&
    typeof t.inputSchema === "object"
  ) {
    let schemaJson = schemaJsonCache.get(t.inputSchema);
    if (schemaJson === undefined) {
      schemaJson = JSON.stringify(t.inputSchema);
      schemaJsonCache.set(t.inputSchema, schemaJson);
    }
    json = `[${JSON.stringify(t.name)},${JSON.stringify(t.description)},${schemaJson}]`;
  } else {
    json = JSON.stringify([t.name, t.description, t.inputSchema]);
  }
  toolFragmentCache.set(t, { name: t.name, description: t.description, inputSchema: t.inputSchema, json });
  return json;
}

let lastToolsCache: {
  tools: readonly ToolSpec[];
  snapshot: {
    tool: ToolSpec;
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
    stable: boolean;
  }[];
  hash: string;
} | null = null;

function hashTools(tools: readonly ToolSpec[] | undefined): string {
  if (!tools || tools.length === 0) return EMPTY_LIST_HASH;
  if (lastToolsCache && lastToolsCache.tools === tools && lastToolsCache.snapshot.length === tools.length) {
    const snap = lastToolsCache.snapshot;
    let same = true;
    for (let i = 0; i < tools.length; i++) {
      const t = tools[i]!;
      const s = snap[i]!;
      if (
        t !== s.tool ||
        t.name !== s.name ||
        t.description !== s.description ||
        t.inputSchema !== s.inputSchema ||
        Boolean(t.stable) !== s.stable
      ) {
        same = false;
        break;
      }
    }
    if (same) return lastToolsCache.hash;
  }
  const ordered = stableToolsFirst(tools);
  const hasher = createHash("sha256");
  hasher.update("[");
  for (let i = 0; i < ordered.length; i++) {
    if (i > 0) hasher.update(",");
    hasher.update(toolFragment(ordered[i]!));
  }
  hasher.update("]");
  const digest = hasher.digest("hex").slice(0, 16);
  lastToolsCache = {
    tools,
    snapshot: tools.map((t) => ({
      tool: t,
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
      stable: Boolean(t.stable),
    })),
    hash: digest,
  };
  return digest;
}

let lastSystemCache: {
  system: ModelRequest["system"];
  snapshot: { text: string; cache: boolean; after: boolean }[] | null;
  systemHash: string;
  restHash: string;
} | null = null;

function hashSystem(system: ModelRequest["system"]): { systemHash: string; restHash: string } {
  if (typeof system === "string") {
    if (lastSystemCache && lastSystemCache.system === system) {
      return { systemHash: lastSystemCache.systemHash, restHash: lastSystemCache.restHash };
    }
    const systemHash = system.length > 0 ? hash([system]) : EMPTY_LIST_HASH;
    const restHash = EMPTY_LIST_HASH;
    lastSystemCache = { system, snapshot: null, systemHash, restHash };
    return { systemHash, restHash };
  }
  if (lastSystemCache && lastSystemCache.system === system && lastSystemCache.snapshot?.length === system.length) {
    const snap = lastSystemCache.snapshot;
    let same = true;
    for (let i = 0; i < system.length; i++) {
      const b = system[i]!;
      const s = snap[i]!;
      if (b.text !== s.text || Boolean(b.cache) !== s.cache || Boolean(b.after) !== s.after) {
        same = false;
        break;
      }
    }
    if (same) return { systemHash: lastSystemCache.systemHash, restHash: lastSystemCache.restHash };
  }
  const kept: SystemBlock[] = [];
  let lastCache = -1;
  for (let i = 0; i < system.length; i++) {
    const b = system[i]!;
    if (b.text.length > 0 && !b.after) {
      if (b.cache) lastCache = kept.length;
      kept.push(b);
    }
  }
  const head: string[] = [];
  const rest: string[] = [];
  for (let i = 0; i < kept.length; i++) {
    if (i <= lastCache) head.push(kept[i]!.text);
    else rest.push(kept[i]!.text);
  }
  const systemHash = head.length > 0 ? hash(head) : EMPTY_LIST_HASH;
  const restHash = rest.length > 0 ? hash(rest) : EMPTY_LIST_HASH;
  lastSystemCache = {
    system,
    snapshot: system.map((b) => ({ text: b.text, cache: Boolean(b.cache), after: Boolean(b.after) })),
    systemHash,
    restHash,
  };
  return { systemHash, restHash };
}

function firstMessage(
  request: Pick<ModelRequest, "system" | "messages" | "notes">,
): ModelRequest["messages"][number] | null {
  const first = request.messages[0];
  if (!first) return null;
  const { notes } = request;
  if (!notes || notes.at !== 0 || first.role !== "user" || typeof request.system === "string") return first;
  const own = typeof first.content === "string" ? [{ type: "text" as const, text: first.content }] : [...first.content];
  return { role: first.role, content: [...own, { type: "text" as const, text: notes.text }] };
}

/** The request's prefix, segment by segment, as the adapters lay it out (`laidOut`: notes after the trigger). */
export function prefixHashes(
  request: Pick<ModelRequest, "model" | "system" | "messages" | "tools" | "notes">,
): PrefixHashes {
  const { systemHash, restHash } = hashSystem(request.system);
  return {
    model: hash(request.model),
    tools: hashTools(request.tools),
    system: systemHash,
    rest: restHash,
    first: hash(firstMessage(request)),
  };
}

/** `next` against the call before (`previous`): the segments that changed and the first of them. */
export function prefixCheck(next: PrefixHashes, previous?: PrefixHashes | null): PrefixCheck {
  if (!previous || !isPrefixHashes(previous)) return { hashes: next };
  const changed = PREFIX_SEGMENTS.filter((s) => next[s] !== previous[s]);
  return { hashes: next, changed, broke: changed[0] ?? null };
}

/** Hashes read back from a stored transcript (older rows have none, or another shape). */
export function isPrefixHashes(value: unknown): value is PrefixHashes {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return PREFIX_SEGMENTS.every((s) => typeof v[s] === "string");
}
