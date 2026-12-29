import {
  CLAUDE_CODE_ALIASES,
  forgetModelNames,
  isKnownProvider,
  MODEL_CATALOG,
  MODEL_TIERS,
  type ModelInfo,
  type TokenPrices,
} from "./catalog";

/**
 * The model list as data (docs/adr/doug-0225-model-list-feed.md): what DougBot's site serves of this catalog, and how a
 * server lays a newer one over its own while it runs. The signature and the reading are the engine's (`model-feed.ts`
 * there); nothing here touches the network.
 */

/**
 * This catalog's number, sent with it: a server takes a list only when its number is higher than the one it has. Raise
 * it, and paste the new hash, with every change to `MODEL_CATALOG` or `CLAUDE_CODE_ALIASES`:
 * `packages/providers/test/model-feed.test.ts` fails until both are right.
 */
export const CATALOG_REVISION = { number: 1, hash: "12aa0fdd53fb3dc5" } as const;

/**
 * What this server's code can do with a row. A model that only works with new code (another request shape, another
 * protocol) goes in the catalog with `needs` one above this, and this is raised in the same change: servers with older
 * code leave the row out until they update.
 */
export const MODEL_FEED_LEVEL = 1;

export const MODEL_FEED_FORMAT = 1;

export interface ModelFeed {
  format: number;
  kind: "models";
  revision: number;
  /** In the catalog's order, which "Automático" reads: a tier goes to its first model. */
  models: [string, ModelInfo][];
  claudeCode: Record<string, string>;
}

let baseSnapshot: { models: [string, ModelInfo][]; aliases: Record<string, string> } | null = null;
function getBase() {
  baseSnapshot ??= { models: Object.entries(MODEL_CATALOG), aliases: { ...CLAUDE_CODE_ALIASES } };
  return baseSnapshot;
}
let applied: number = CATALOG_REVISION.number;

/** The number of the list in use: the code's own, or the newest one laid over it. */
export const modelListRevision = () => applied;

/** The list this server's code carries, as it is served: never one it read from somewhere else. */
export const ownModelFeed = (): ModelFeed => {
  const base = getBase();
  return {
    format: MODEL_FEED_FORMAT,
    kind: "models",
    revision: CATALOG_REVISION.number,
    models: base.models,
    claudeCode: base.aliases,
  };
};

const MODEL_ID = /^[a-z0-9][a-z0-9._:/-]{0,99}$/i;
const amount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const object = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

function pricesOf(raw: unknown): TokenPrices | null {
  const p = object(raw);
  if (!p || !amount(p.input) || !amount(p.output) || !amount(p.cacheRead) || !amount(p.cacheWrite)) return null;
  return { input: p.input, output: p.output, cacheRead: p.cacheRead, cacheWrite: p.cacheWrite };
}

/**
 * One row, every field checked; null when it is wrong, or needs what this code can't do. A field this version doesn't
 * know is dropped; a known one that is wrong refuses the row, so no price is ever half read.
 */
export function readModelRow(id: unknown, raw: unknown): ModelInfo | null {
  const m = object(raw);
  if (typeof id !== "string" || !MODEL_ID.test(id) || !m) return null;
  if (typeof m.provider !== "string" || !isKnownProvider(m.provider)) return null;
  // Theirs come from OpenRouter's own list and from each workspace's endpoint.
  if (m.provider === "openrouter" || m.provider === "custom") return null;
  if (m.needs !== undefined && !(count(m.needs) && m.needs <= MODEL_FEED_LEVEL)) return null;
  const prices = pricesOf(m.prices);
  if (!prices || typeof m.label !== "string" || !m.label || m.label.length > 80) return null;
  const row: ModelInfo = {
    provider: m.provider,
    label: m.label,
    prices,
    serverSideFallback: m.serverSideFallback === true,
  };

  if (m.intro !== undefined) {
    const intro = object(m.intro);
    const lower = pricesOf(intro?.prices);
    if (!lower || typeof intro?.until !== "string" || Number.isNaN(Date.parse(intro.until))) return null;
    row.intro = { until: intro.until, prices: lower };
  }
  if (m.offPeak !== undefined) {
    const off = object(m.offPeak);
    const lower = pricesOf(off?.prices);
    const hours = off?.peakHoursUtc;
    const hour = (v: unknown): v is number => amount(v) && v <= 24;
    if (!lower || !Array.isArray(hours)) return null;
    if (!hours.every((h) => Array.isArray(h) && h.length === 2 && hour(h[0]) && hour(h[1]))) return null;
    row.offPeak = { prices: lower, peakHoursUtc: hours as [number, number][] };
  }
  if (m.longContext !== undefined) {
    const long = object(m.longContext);
    const higher = pricesOf(long?.prices);
    if (!higher || !count(long?.aboveInputTokens)) return null;
    row.longContext = { aboveInputTokens: long.aboveInputTokens, prices: higher };
  }
  for (const key of ["reasoning", "cheap", "router", "recommended", "pick"] as const) {
    if (m[key] === undefined) continue;
    if (typeof m[key] !== "boolean") return null;
    row[key] = m[key];
  }
  for (const key of ["contextWindow", "maxOutputTokens"] as const) {
    if (m[key] === undefined) continue;
    if (!count(m[key])) return null;
    row[key] = m[key];
  }
  if (m.structuredOutput !== undefined) {
    if (m.structuredOutput !== false) return null;
    row.structuredOutput = false;
  }
  if (m.leastThinking !== undefined) {
    if (m.leastThinking !== "off" && m.leastThinking !== "minimal") return null;
    row.leastThinking = m.leastThinking;
  }
  if (m.tier !== undefined) {
    const tier = MODEL_TIERS.find((t) => t === m.tier);
    if (!tier) return null;
    row.tier = tier;
  }
  if (m.efforts !== undefined) {
    if (!Array.isArray(m.efforts) || !m.efforts.every((e) => typeof e === "string" && /^[a-z]{1,20}$/.test(e)))
      return null;
    row.efforts = m.efforts as string[];
  }
  return row;
}

/** Puts `models` in the catalog, in this order; the same object, which every reader holds. */
function layCatalog(models: Iterable<readonly [string, ModelInfo]>, aliases: Record<string, string>) {
  for (const id of Object.keys(MODEL_CATALOG)) delete MODEL_CATALOG[id];
  for (const [id, row] of models) MODEL_CATALOG[id] = row;
  Object.assign(CLAUDE_CODE_ALIASES, aliases);
  forgetModelNames();
}

export type ModelFeedOutcome = "applied" | "older" | "invalid";

/**
 * Lays a list over the catalog in use. Only a higher number is taken, so an old copy never brings an older list back.
 * A model of this server's that the list lacks stays, after the list's: an agent set to it, or a call still running,
 * never loses its price. An alias moves only to a Claude model that is there.
 */
export function applyModelFeed(raw: unknown): ModelFeedOutcome {
  const feed = object(raw);
  if (feed?.format !== MODEL_FEED_FORMAT || feed.kind !== "models") return "invalid";
  if (!count(feed.revision) || !Array.isArray(feed.models)) return "invalid";
  if (feed.revision <= applied) return "older";

  const next = new Map<string, ModelInfo>();
  for (const entry of feed.models) {
    if (!Array.isArray(entry)) continue;
    const row = readModelRow(entry[0], entry[1]);
    if (row) next.set(entry[0], row);
  }
  // Not one row this code can read: a list for another program, never an empty catalog.
  if (next.size === 0) return "invalid";
  for (const [id, row] of Object.entries(MODEL_CATALOG)) if (!next.has(id)) next.set(id, row);

  const aliases = { ...CLAUDE_CODE_ALIASES };
  const moved = object(feed.claudeCode) ?? {};
  for (const alias of Object.keys(aliases) as (keyof typeof aliases)[]) {
    const id = Object.hasOwn(moved, alias) ? moved[alias] : undefined;
    if (typeof id === "string" && next.get(id)?.provider === "anthropic") aliases[alias] = id;
  }
  getBase();
  layCatalog(next, aliases);
  applied = feed.revision;
  return "applied";
}

/** Back to the list the code carries (tests). */
export function resetModelFeed() {
  const base = getBase();
  layCatalog(base.models, base.aliases);
  applied = CATALOG_REVISION.number;
}
