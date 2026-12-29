import type { MissingConnector } from "../connectors/listing";
import { cutText } from "../format";
import { oneLine } from "../mail/text";
import { PASS_TOOL } from "../reply-policy";
import type { JsonSchema } from "./json-schema";
import { PAGE_TOTALS } from "./result-table";
import { catalogWords, labelWords, toolWords, waysToSay } from "./tool-words";
import type { ToolContext, ToolDefinition } from "./types";

/**
 * Big connectors as a directory (ADR 0043): a connector with more tools than the
 * model can take in at once (TikTok Ads: 382) is listed as two tools of ours,
 * `<prefix>_find_tools` (a local search over its tools, no model call) and
 * `<prefix>_use_tool` (runs one of them by its real name). Same for every
 * brain: the API's tool loop, Claude Code and Codex through the MCP bridge.
 *
 * `use_tool` is only a way in: the gateway runs the real tool through the
 * same path as a direct call (scope, schema validation, call checks,
 * approval, run steps), so permissions and approval cards never see the
 * directory.
 */

/** A connector with more tools than this is listed as a directory. */
export const DIRECTORY_MAX_TOOLS = 40;
/** …or with more than this in descriptions and schemas. */
export const DIRECTORY_MAX_CHARS = 100_000;
/** Matches `find_tools` returns by default, and at most. */
export const FIND_DEFAULT = 8;
export const FIND_MAX = 20;
/** A match's input schema in the result, at most (characters). */
const SCHEMA_CHARS = 1500;
/** Hard upper bound on `fullCompactSchema` in gateway repair messages so huge connectors can't flood context. */
const FULL_SCHEMA_CHARS = 10_000;
/** Non-loaded matches whose compact input schema `find_tools` includes inline; later matches carry a parameter signature. */
const FIND_SCHEMA_TOP = 3;
/** Listed tools whose input an `EVERY_TOOL` search shows: the best matches only, so an answer stays small. */
const EVERY_INPUTS = 3;

/** The directory a listed tool stands for (only on the two directory tools). */
export interface DirectoryRole {
  kind: "find" | "use";
  /** The connector's real tools (already filtered by the agent's grants). */
  tools: ToolDefinition[];
  prefix: string;
  /** A colliding directory changes its own name, never the prefix of its connection's tools. */
  toolPrefix?: string;
  label: string;
  /** The prefix its names had before they followed the connector's own (`vega` for `vega_crm`): those still work. */
  legacy?: string;
  /** The on-demand directory of a run that lists every tool (`EVERY_TOOL`): it only searches them. */
  every?: boolean;
}

const roles = new WeakMap<ToolDefinition, DirectoryRole>();

/** The directory behind a listed tool, if it is `find_tools` or `use_tool`. */
export const directoryRole = (tool: ToolDefinition | undefined) => (tool ? roles.get(tool) : undefined);

/** A tool the agent may not use, as `find_tools` names it: its name and what it does, never its input. */
export interface BlockedTool {
  tool: ToolDefinition;
  /**
   * Every permission a person turns on for it, each as `request_permission` takes it; null: an admin turned
   * this tool, or one it needs, off by name; empty: its connector is the agent's with less access than it needs,
   * which only an admin changes.
   */
  permissions: { id: string; label: string }[] | null;
}

/**
 * Read when `find_tools` runs. `ask`: the tool that asks a person for a permission, when this run may call it.
 * `connectors`: the connectors the agent could get, named when a search asks for one. `notes`: why an app the search
 * names has no tools, or not all of them, right now.
 */
export type BlockedTools = () => Promise<{
  tools: BlockedTool[];
  ask: string | null;
  connectors?: MissingConnector[];
  notes?: string[];
}>;

const sizeOf = (t: ToolDefinition) => t.name.length + t.description.length + JSON.stringify(t.inputSchema).length;

/** The first word all the tools' names share (`tiktok_ad_create`, `tiktok_report_get` → `tiktok`), or "". */
function sharedFirstWord(tools: ToolDefinition[]) {
  const first = tools[0]?.name.split("_")[0] ?? "";
  return first && tools.every((t) => t.name.startsWith(`${first}_`)) ? first : "";
}

/**
 * What the connector's tool names start with, so its directory is named the same way: its label as the connector
 * source writes it in them (`Vega CRM` → `vega_crm_…`), else the first word they share (a catalog connector's id:
 * `drive_…` for Google Drive), else the label.
 */
function prefixOf(tools: ToolDefinition[], label: string) {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "")
    .slice(0, 24);
  if (slug && tools.every((t) => t.name.startsWith(`${slug}_`))) return slug;
  return sharedFirstWord(tools) || slug || "connector";
}

/** The same five distinct queries for source discovery, recovery and the actual search. */
export function directoryQueries(input: Record<string, unknown>) {
  const found = new Set<string>();
  const add = (q: unknown) => {
    if (typeof q === "string" && q.trim()) found.add(q.trim());
  };
  add(input?.query);
  if (Array.isArray(input?.queries)) {
    for (const q of input.queries) {
      add(q);
      if (found.size === 5) break;
    }
  }
  return [...found];
}

/** What a `use_tool` call names and its arguments: the name under `tool` or `name`, or all of it inside `arguments`. */
export function directoryCall(input: Record<string, unknown>): { named: string; args: unknown } {
  const nameOf = (o: Record<string, unknown>) =>
    [o.tool, o.name, o.tool_name].find((v): v is string => typeof v === "string" && v.trim() !== "") ?? "";
  const inner = input.arguments;
  const named = nameOf(input);
  if (named || !inner || typeof inner !== "object" || Array.isArray(inner)) return { named, args: inner };
  const nested = inner as Record<string, unknown>;
  const within = typeof nested.arguments === "object" && nested.arguments !== null ? nameOf(nested) : "";
  return within ? { named: within, args: nested.arguments } : { named, args: inner };
}

/** Claude Code's MCP prefix and Gemini's default function namespace, never an arbitrary connector prefix. */
export const HARNESS_PREFIX = /^(?:mcp__agentes__|default_api:(?=[\w-]+$))/;
export const bareName = (name: string) => name.trim().replace(HARNESS_PREFIX, "");

/** A name with nothing of how it is written: `get-sentEmail` and `get_sent_email` are one. */
const spelledAs = (name: string) =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_");

/** The one tool whose name is `name` written another way (a hyphen, capitals); undefined when none or several. */
function sameName<T extends { name: string }>(tools: Iterable<T>, name: string): T | undefined {
  const asked = spelledAs(name);
  const same = [...tools].filter((t) => spelledAs(t.name) === asked);
  return same.length === 1 ? same[0] : undefined;
}

/**
 * The tool a name means, to read it (never to run it): exact, written another way, or without its app's prefix when
 * only one tool ends so.
 */
export function closestTool<T extends { name: string }>(tools: readonly T[], name: string): T | undefined {
  const n = bareName(name);
  const found = tools.find((t) => t.name === n) ?? sameName(tools, n);
  if (found || !n) return found;
  const ending = `_${spelledAs(n)}`;
  const ends = tools.filter((t) => spelledAs(t.name).endsWith(ending));
  return ends.length === 1 ? ends[0] : undefined;
}

/** A list with each directory's real tools in its place, once each: what a CLI session's catalog holds. */
export function withoutDirectories<T extends object>(tools: readonly T[]): T[] {
  const out = new Map<string, T>();
  for (const t of tools) {
    const role = roles.get(t as unknown as ToolDefinition);
    for (const real of role ? (role.tools as unknown as T[]) : [t]) out.set((real as { name: string }).name, real);
  }
  return [...out.values()];
}

/** The names a directory's `use_tool` may mean by `name`: as written, after its connector's prefix, after the one before. */
function spellings(role: DirectoryRole, name: string) {
  const n = bareName(name);
  const prefix = role.toolPrefix ?? role.prefix;
  return [n, ...(prefix ? [`${prefix}_${n}`] : []), ...(role.legacy ? [`${role.legacy}_${n}`] : [])];
}

/** The real tool a directory's `use_tool` names, among the directory's own (`spellings`). */
export function resolveDirectoryTool(role: DirectoryRole, name: string) {
  for (const full of spellings(role, name)) {
    const tool = role.tools.find((t) => t.name === full);
    if (tool) return tool;
  }
  return undefined;
}

const directoryName = (prefix: string, kind: DirectoryRole["kind"]) =>
  `${prefix}_${kind === "find" ? "find_tools" : "use_tool"}`;

/** A listed tool by its name, or a directory by the name it had before (`vega_find_tools`: `vega_crm_find_tools`). */
export function listedTool(shown: readonly ToolDefinition[], name: string) {
  const n = bareName(name);
  const exact = shown.find((t) => t.name === n);
  if (exact) return exact;
  const before = shown.filter((t) => {
    const role = roles.get(t);
    return role?.legacy !== undefined && directoryName(role.legacy, role.kind) === n;
  });
  return before.length === 1 ? before[0] : undefined;
}

/**
 * Names one `_` word away from `name`, a word missing or extra (`vega_listar` for `vega_crm_listar`), or the same
 * name with words before it or without them, when there are few enough to name. Never another word in a word's
 * place: `get` for `delete` is another tool.
 */
function nearNames(name: string, names: Iterable<string>) {
  if (!name) return [];
  const words = name.split("_");
  const near = (other: string) => {
    if (other === name) return false;
    if (other.endsWith(`_${name}`) || name.endsWith(`_${other}`)) return true;
    const o = other.split("_");
    if (Math.abs(o.length - words.length) !== 1) return false;
    let head = 0;
    while (head < o.length && head < words.length && o[head] === words[head]) head++;
    let tail = 0;
    while (tail < o.length - head && tail < words.length - head && o.at(-1 - tail) === words.at(-1 - tail)) tail++;
    return Math.max(o.length, words.length) - head - tail === 1;
  };
  const found = [...new Set(names)].filter(near).sort();
  return found.length <= 3 ? found : [];
}

/**
 * Whether two names say the same tool of two accounts: they differ only by the number an app's second account takes
 * in its prefix (`instagram_3_get_posts`, `instagram_get_posts`).
 */
function otherAccount(a: string, b: string) {
  const bare = (name: string) => name.replace(/_\d+(?=_)/, "");
  return a !== b && bare(a) === bare(b);
}

/**
 * Nothing runs by that name: what the agent can call instead. `within`: the directory whose `use_tool` named it.
 * A close name is given exactly (and the directory that runs it, when it isn't listed); else where to search. The same
 * tool of another account is never given as the name meant: it would read, or post, as somebody else.
 */
function unknownTool(
  name: string,
  shown: readonly ToolDefinition[],
  all: ReadonlyMap<string, ToolDefinition>,
  within: DirectoryRole | null,
) {
  const head = within ? `No ${within.label} tool named "${name}".` : `Unknown tool ${name}`;
  const names = [...all.keys(), ...shown.filter((t) => roles.has(t)).map((t) => t.name)];
  const local = within?.toolPrefix && `${within.toolPrefix}_${name}`;
  const another = (n: string) => otherAccount(n, name) || (local && otherAccount(n, local));
  const near = nearNames(
    name,
    names.filter((n) => !another(n)),
  );
  const via = (exact: string) => {
    if (shown.some((t) => t.name === exact)) return "";
    const runs = shown.find((t) => roles.get(t)?.kind === "use" && roles.get(t)?.tools.some((r) => r.name === exact));
    return runs ? ` (run it with ${runs.name})` : "";
  };
  const end = within ? "" : ".";
  if (near.length === 1) return `${head}${end} The exact name is ${near[0]}${via(near[0] as string)}.`;
  if (near.length > 1) return `${head}${end} Exact names close to it: ${near.join(", ")}.`;
  const others = names.filter(another).sort();
  if (others.length > 0) {
    return `${head}${end} ${others.join(", ")} ${others.length === 1 ? "is the same tool of another account" : "are the same tool of other accounts"}: never use it in this one's place unless that account is the one asked for.`;
  }
  const alts = rankTools(
    [...all.values()].filter((t) => !another(t.name)),
    "",
    name.replace(/_/g, " "),
  )
    .slice(0, 3)
    .map((t) => `${t.name}${via(t.name)}`);
  const altHint = alts.length > 0 ? ` Closest alternatives: ${alts.join(", ")}.` : "";
  return within
    ? `${head}${altHint} Find the exact name with ${within.prefix ? directoryName(within.prefix, "find") : ON_DEMAND_FIND}.`
    : `${head}${altHint}`;
}

/**
 * What a call runs, from the run's list as the model sees it (`shown`) and every tool of the sources (`all`): a tool
 * by its name; a directory's `find_tools` as itself (`find`); its `use_tool` as the tool it names, through another
 * directory's `use_tool` inside too. That tool may be any of the sources', by its name or without its connector's
 * prefix, a directory's own tools included: the gateway then refuses one the agent may not use, saying why. A name a
 * directory had before (`legacy`) is that directory now, and a harness's prefix (`HARNESS_PREFIX`) is no part of
 * the name. Nothing by that name: an error naming what to call instead (`unknownTool`).
 */
export function resolveCall<C extends { name: string; input: Record<string, unknown> }>(
  shown: readonly ToolDefinition[],
  all: ReadonlyMap<string, ToolDefinition>,
  call: C,
): { call: C; find?: ToolDefinition } | { error: string } {
  // The call itself while nothing about it changes: the gateway tells a call that came through a directory by that.
  const bare = bareName(call.name);
  let current: C = bare === call.name ? call : { ...call, name: bare };
  let within: DirectoryRole | null = null;
  for (let hop = 0; hop <= 3; hop++) {
    if (all.has(current.name)) return { call: current };
    const listed = listedTool(shown, current.name);
    // An exact directory name also beats a spelling variant. Only aliases need a scan of all connections.
    if (listed?.name !== current.name) {
      const rewritten = sameName(all.values(), current.name);
      if (rewritten) return { call: { ...current, name: rewritten.name } };
    }
    const role = directoryRole(listed);
    if (!listed || !role) break;
    if (role.kind === "find") {
      return { call: listed.name === current.name ? current : { ...current, name: listed.name }, find: listed };
    }
    if (hop === 3) break;
    const { named, args } = directoryCall(current.input);
    const raw = bareName(named);
    // A fully qualified name may be passed through any directory. A prefix we add belongs to this connection only.
    const real =
      role.prefix &&
      (resolveDirectoryTool(role, named)?.name ??
        spellings(role, named).find((n) => {
          const t = all.get(n);
          return t && (n === raw || t.connectionId === listed.connectionId);
        }));
    current = {
      ...current,
      name: real || raw,
      input: args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {},
    };
    within = role;
  }
  return { error: unknownTool(current.name, shown, all, within) };
}

/** The most common topics in the connector's tool names (`ad`, `campaign`, `report`…), for the search's description. */
function areasOf(tools: ToolDefinition[], prefix: string) {
  const counts = new Map<string, number>();
  for (const t of tools) {
    const word = t.name.slice(prefix.length + 1).split("_")[0];
    if (word && word.length > 1) counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 24)
    .map(([w]) => w);
}

type IsSensitive = (tool: ToolDefinition) => boolean;

function directoryTools(
  prefix: string,
  label: string,
  tools: ToolDefinition[],
  connectionId: string,
  sensitive: IsSensitive,
  toolPrefix: string,
) {
  const areas = areasOf(tools, toolPrefix);
  const rank = toolRanker(tools, toolPrefix);
  // One connection's tools: a person's own connection makes both its person's alone, as each of its tools.
  const owner = tools[0]?.ownerUserId ? { ownerUserId: tools[0].ownerUserId } : {};
  const find: ToolDefinition = {
    name: `${prefix}_find_tools`,
    description: `Find ${label} tools (${tools.length} in all${areas.length ? `, about: ${areas.join(", ")}` : ""}) by what you need to do. Returns the best matches with their exact names, what each needs (input) and whether it asks a person's approval. Then call one with \`${prefix}_use_tool\`.`,
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "What you need, in a few words (e.g. 'create an ad', 'campaign report').",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: FIND_MAX,
          description: `How many matches (default ${FIND_DEFAULT}).`,
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
    scope: "",
    connectionId,
    connectorLabel: label,
    ...owner,
    execute: async (input) => ({
      content: await findTools(toolPrefix, label, input, sensitive, rank, areas, use.name),
    }),
  };
  const use: ToolDefinition = {
    name: `${prefix}_use_tool`,
    description: `Run one ${label} tool by the exact name \`${prefix}_find_tools\` gave you, with its input in \`arguments\`. Approvals and permissions are the tool's own.`,
    inputSchema: {
      type: "object",
      properties: {
        tool: { type: "string", description: `The tool's name, e.g. ${tools[0]?.name ?? `${prefix}_…`}.` },
        arguments: { type: "object" },
        pageTotals: PAGE_TOTALS,
      },
      required: ["tool", "arguments"],
      additionalProperties: false,
    },
    scope: "",
    connectionId,
    connectorLabel: label,
    ...owner,
    // Never runs itself: the gateway runs the real tool (`directoryRole`).
    execute: async () => ({ content: "Unknown tool", isError: true }),
  };
  // Named after the first word of the tools' names before: a conversation that learned those names keeps them.
  const before = sharedFirstWord(tools);
  // A numbered account's first word is also the first account's name, never an alias for the numbered one.
  const legacy = before && before !== toolPrefix && !/_\d+$/.test(toolPrefix) ? { legacy: before } : {};
  const role = { tools, prefix, toolPrefix, label, ...legacy };
  roles.set(find, { kind: "find", ...role });
  roles.set(use, { kind: "use", ...role });
  return [find, use];
}

/**
 * The tools as the model sees them: every built-in tool and small connector
 * as is, each big connector (`DIRECTORY_MAX_TOOLS` / `DIRECTORY_MAX_CHARS`)
 * as its two directory tools. Order is kept (a big connector's pair sits where
 * its first tool was).
 *
 * Tools on demand (`loaded`, a run's tool groups, ADR 0043): only the core groups
 * and the loaded ones go as they are; the rest sit behind one directory of
 * their own, `find_tools` / `use_tool`, at the end of the list. Without
 * `loaded` every tool goes. `blocked`: what that `find_tools` also names as
 * not allowed yet (the gateway's, when it runs a call).
 */
export function presentTools(
  tools: ToolDefinition[],
  sensitive: IsSensitive = (t) => t.sensitive === true,
  loaded?: readonly string[] | null,
  blocked?: BlockedTools,
  /** A cold connector may be the only tool group. Its search must work even when it fails to load. */
  keepDiscovery = false,
  /** Exclude connected apps (`connectionId`) from `find_tools.description` Catalog hint (API prompt-cache stability). */
  omitConnectorsFromCatalog = false,
): ToolDefinition[] {
  if (loaded?.includes(EVERY_TOOL)) {
    if (tools.length === 0 && !keepDiscovery) return [];
    const shown = presentTools(
      [...tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
      sensitive,
    );
    const taken = new Set(shown.map((t) => t.name));
    if (taken.has(ON_DEMAND_FIND) || taken.has(ON_DEMAND_USE)) return shown;
    // A big connector's own tools stay behind its directory, and are found by `find_tools` too.
    const behind = tools.filter((t) => !taken.has(t.name));
    const groups = deferrableGroups(shown.flatMap((t) => directoryRole(t)?.tools ?? [t])).map((g) => g.label);
    return [...shown, ...onDemandTools(behind, sensitive, shown, blocked, groups)];
  }
  if (loaded) {
    const keep = new Set(loaded);
    const greeting = keep.has(GREETING_TOOLS);
    const supplied = keep.has(SUPPLIED_TEXT_TOOLS);
    const report = keep.has(FAILURE_REPORT_TOOLS);
    const focused = report || keep.has(FOCUSED_WORK_TOOLS);
    const answering = supplied || greeting || focused || keep.has(ANSWER_TOOLS);
    const now = new Set(
      tools.filter((t) => {
        if (keep.has(toolGroupKey(t))) return true;
        if (supplied && !t.connectionId && LATER_FOR_TEXT.has(t.name)) return false;
        if (!isCore(t) || (report && !t.connectionId && deferForReport(t.name))) return false;
        return (
          !answering ||
          !canDeferForAnswer(t) ||
          (greeting && GREETING_DIRECT.has(t.name)) ||
          (focused && FOCUSED_WORK_DIRECT.has(t.name))
        );
      }),
    );
    const later = tools.filter((t) => !now.has(t));
    // The core tool definitions form the provider's cached prefix across questions and actions.
    const shown = withDirectories([...now], sensitive, tools);
    if (later.length === 0 && !keepDiscovery) return shown;
    const taken = new Set(shown.map((t) => t.name));
    if (taken.has(ON_DEMAND_FIND) || taken.has(ON_DEMAND_USE)) return [...shown, ...later];
    return [...shown, ...onDemandTools(later, sensitive, shown, blocked, undefined, omitConnectorsFromCatalog)];
  }
  return withDirectories(tools, sensitive, tools);
}

function withDirectories(tools: ToolDefinition[], sensitive: IsSensitive, reserved: ToolDefinition[]) {
  const byConnection = new Map<string, ToolDefinition[]>();
  for (const t of tools) {
    if (!t.connectionId) continue;
    const group = byConnection.get(t.connectionId) ?? [];
    group.push(t);
    byConnection.set(t.connectionId, group);
  }
  const big = new Map<string, ToolDefinition[]>();
  let taken: Set<string> | undefined;
  let prefixes: Set<string | undefined> | undefined;
  for (const [id, group] of byConnection) {
    if (group.length <= DIRECTORY_MAX_TOOLS && group.reduce((n, t) => n + sizeOf(t), 0) <= DIRECTORY_MAX_CHARS)
      continue;
    const label = group[0]?.connectorLabel ?? "Connector";
    const base = group[0]?.toolPrefix ?? prefixOf(group, label);
    // Reserve both names together, including deferred tools and directories already assigned.
    taken ??= new Set(reserved.map((t) => t.name));
    prefixes ??= new Set(reserved.map((t) => t.toolPrefix));
    const maxPrefix = 64 - "_find_tools".length;
    let prefix = base.slice(0, maxPrefix);
    for (let i = 1; ; i++) {
      const owned = prefix !== base && prefixes.has(prefix);
      if (!owned && !taken.has(directoryName(prefix, "find")) && !taken.has(directoryName(prefix, "use"))) break;
      const suffix = i === 1 ? "_dir" : `_dir_${i}`;
      prefix = base.slice(0, maxPrefix - suffix.length) + suffix;
    }
    const pair = directoryTools(prefix, label, group, id, sensitive, base);
    for (const t of pair) taken.add(t.name);
    big.set(id, pair);
  }
  if (big.size === 0) return tools;
  const out: ToolDefinition[] = [];
  const placed = new Set<string>();
  for (const t of tools) {
    const pair = t.connectionId ? big.get(t.connectionId) : undefined;
    if (!pair) out.push(t);
    else if (t.connectionId && !placed.has(t.connectionId)) {
      placed.add(t.connectionId);
      out.push(...pair);
    }
  }
  return out;
}

// ── Tools on demand (ADR 0043) ───────────────────────────────────────────────

/** A tool's group: its scope's prefix (`drive:write` → `drive`), each custom connector on its own; "" = conversation. */
export function toolGroupKey(tool: Pick<ToolDefinition, "scope" | "connectionId"> & { name?: string }) {
  if (tool.name && RARE_TOOLS.has(tool.name)) return RARE_GROUP;
  if (tool.name && PORTAL_TOOLS.has(tool.name) && !tool.connectionId) return PORTAL_GROUP;
  if (tool.name && MEETINGS_TOOLS.has(tool.name) && !tool.connectionId) return MEETINGS_GROUP;
  if (tool.name && MEDIA_GEN_TOOLS.has(tool.name) && !tool.connectionId) return MEDIA_GROUP;
  if (tool.name && REVIEW_TOOLS.has(tool.name) && !tool.connectionId) return REVIEW_GROUP;
  if (tool.name && PLACES_PEOPLE_TOOLS.has(tool.name) && !tool.connectionId) return PLACES_PEOPLE_GROUP;
  if (tool.name && DASHBOARD_TOOLS.has(tool.name) && !tool.connectionId) return DASHBOARD_GROUP;
  if (tool.name && HOME_WIDGET_TOOLS.has(tool.name) && !tool.connectionId) return HOME_WIDGET_GROUP;
  if (tool.name && KANBAN_TOOLS.has(tool.name) && !tool.connectionId) return KANBAN_GROUP;
  if (tool.name && MARKETPLACE_TOOLS.has(tool.name) && !tool.connectionId) return MARKETPLACE_GROUP;
  if (tool.name && CRM_TOOLS.has(tool.name) && !tool.connectionId) return CRM_GROUP;
  if (tool.name && LIVE_FILE_TOOLS.has(tool.name) && !tool.connectionId) return LIVE_FILES_GROUP;
  if (tool.name && STRATEGY_TOOLS.has(tool.name) && !tool.connectionId) return STRATEGY_GROUP;
  if (tool.name && LOCAL_APPS_TOOLS.has(tool.name) && !tool.connectionId) return LOCAL_APPS_GROUP;
  if (tool.name && CALENDAR_TOOLS_BY_NAME.has(tool.name) && !tool.connectionId) return "calendar";
  if (tool.name && SETUP_TOOLS_BY_NAME.has(tool.name) && !tool.connectionId) return "setup";
  if (tool.name && DRIVE_TOOLS_BY_NAME.has(tool.name) && !tool.connectionId) return "drive";
  const byWord = tool.name && !tool.connectionId ? WORD_GROUP_OF.get(tool.name) : undefined;
  if (byWord) return byWord;
  const prefix = tool.scope.split(":")[0] ?? "";
  return prefix.startsWith("custom") ? `custom:${tool.connectionId ?? prefix}` : prefix;
}

/**
 * Groups every run gets as they are: the conversation, memory and skills
 * (the prompt points at them), and reading the wiki (its index is in the
 * prompt). Everything else is loaded when the run needs it.
 */
export const CORE_GROUPS: ReadonlySet<string> = new Set(["", "context", "memory", "skills"]);
/**
 * `vault_list` too (ADR 0144): an agent looks in the Vault before it asks a person for a password, a key or an address.
 * And the Doug's `web_task` (docs/adr/doug-0062-doug-server-browser.md), listed to it alone: a website's task is what
 * it is asked most, so it is in hand from the first turn, never behind a search for tools.
 */
const CORE_TOOLS: ReadonlySet<string> = new Set([
  "read_wiki_page",
  "search_wiki",
  "web_task",
  // Core local computer & deliverable execution tools (only listed when granted): keeps everyday coding, file and
  // proposal work in 1 hop instead of spending 2-4 discovery round-trips per task.
  "run_code",
  "read_file",
  "write_file",
  "list_files",
  "create_artifact",
  // The Doug's door to every screen of the app (ADR 0137 amendment of 2026-11-07), listed to it alone: what a person
  // tells it in its DM to change is in hand from the first turn. Behind a search it depended on the tool-groups judge,
  // which on a server without Jev (a small model, `TOOL_GROUPS_TIMEOUT_MS`) often answers too late, and a self-hosted
  // Doug told to put an agent on a WhatsApp number said it had no such tool.
  "workspace_action",
  // The person's own browser (docs/adr/doug-0079-person-browser.md): offered only while their DougBot panel is open
  // beside the page, so in hand from the first turn when it is.
  "person_browser_task",
  "person_browser_read",
  "person_browser_devtools",
  "person_browser_listen",
  "person_browser_do",
  "person_browser_hand_over",
  // Interactive web apps: create_app is offered up front when LOCAL_APPS is enabled; editing/data tools load on demand.
  "create_app",
  // Live call stage tools: offered only while the agent is in an active voice call, so ready on turn 1 when it is.
  "share_call_screen",
  "show_call_file",
]);

/**
 * Tools of the core groups that few runs use (token-trim B3): a group of their own, loaded on demand like any other.
 * Never what the agent reaches for on its own (react, ask_user, say_now, request_permission, remember, save_how_to,
 * update_memory, forget, update_skill, create_skill, search_context, the web, ask_agent, tell_agent, follow_up,
 * work_in_background, post_message, send_dm, post_update, show_block, the skill and wiki readers).
 */
export const RARE_TOOLS: ReadonlySet<string> = new Set([
  "propose_instruction_change",
  // Its schema is the whole settings card: up front in every run it outweighs what it saves (ADR 0137, 2026-11-12).
  "request_settings_change",
  "send_sticker",
  "read_skill_file",
  "find_agent",
  // Only needed when cancelling delegated work (docs/adr/doug-0090-agent-handoff-contract.md).
  "interrupt_agent",
  "get_my_usage",
  "team_usage",
  "set_status",
  "set_reply_style",
  "commit_co_author",
  "add_agent_to_channel",
  "update_thread",
  "cancel_follow_up",
  "offer_install_skill",
  "update_skill_from_source",
  "read_conversation",
  "history_search",
  "history_read",
  "send_feedback",
  "offer_feedback",
  "contact_support",
  // Situational empty-scope tools: discoverable via find_tools or direct use_tool.
  "ignore_usage_limit",
  "release_waiting_agent",
  "product_help",
  "forget",
  "get_summary",
  "retry_thread",
  "show_sector_card",
  "phone_call",
  "save_brand",
  "web_map",
  "web_crawl",
]);
export const RARE_GROUP = "more";

/** Approval portal & Gestão de projetos tools (`approval-portal.ts`, `approval-portal-plan.ts`): loaded on demand. */
export const PORTAL_TOOLS: ReadonlySet<string> = new Set([
  "portal_board",
  "portal_card",
  "send_for_approval",
  "send_new_version",
  "edit_portal_post",
  "delete_portal_post",
  "portal_client_file",
  "portal_archive",
  "portal_work",
  "portal_clients",
  "portal_plan",
]);
export const PORTAL_GROUP = "portal";

/** Live meeting tools (`meetings.ts`): loaded on demand or while inside a live meeting. */
export const MEETINGS_TOOLS: ReadonlySet<string> = new Set([
  "meeting_join",
  "meeting_speak",
  "meeting_share_screen",
  "meeting_stop_screen",
  "meeting_read_live",
  "meeting_leave",
  "meeting_status",
]);
export const MEETINGS_GROUP = "meetings";

/** House audio and sound-effects bank tool (`video-audio-bank.ts`): loaded on demand. */
export const MEDIA_GEN_TOOLS: ReadonlySet<string> = new Set(["search_audio_bank"]);
export const MEDIA_GROUP = "media";

/** Video and design review tools (docs/adr/doug-0010-design-review.md, video-reviews.ts): ~28 KB of schemas loaded on demand. */
export const REVIEW_TOOLS: ReadonlySet<string> = new Set([
  "send_for_review",
  "set_review_timeline",
  "send_design_for_review",
  "edit_design",
  "present_video_templates",
  "set_review_brief",
  "find_reviews",
  "archive_review",
  "read_review",
  "analyze_reference_video",
  "check_video_edit",
]);
export const REVIEW_GROUP = "review";

/** Local places and company/people directory lookups: loaded on demand when the request asks for places or leads. */
export const PLACES_PEOPLE_TOOLS: ReadonlySet<string> = new Set(["people_search", "place_search"]);
export const PLACES_PEOPLE_GROUP = "places_people";

/** Meeting history lookup belongs with calendar tools, not the everyday conversation core. */
export const CALENDAR_TOOLS_BY_NAME: ReadonlySet<string> = new Set(["meeting_search_history"]);

/** App catalog lookup belongs with workspace setup tools, not the everyday conversation core. */
export const SETUP_TOOLS_BY_NAME: ReadonlySet<string> = new Set(["apps_catalog"]);

/**
 * Boards and widgets (ADR 0135 §10): built-in for every agent (no scope), loaded when a run needs them, like a scope's
 * group. `update_widget` stays with the conversation's tools: it is listed only on a widget's own run.
 */
export const DASHBOARD_TOOLS: ReadonlySet<string> = new Set([
  "list_dashboards",
  "create_dashboard",
  "create_widget",
  "share_dashboard",
]);
const DASHBOARD_GROUP = "dashboards";
/** Douggy Widgets (docs/adr/doug-0191-douggy-widgets.md): built-in, listed only when `HOME_WIDGETS` is on. */
export const HOME_WIDGET_TOOLS: ReadonlySet<string> = new Set([
  "list_home_widgets",
  "create_home_widget",
  "change_home_widget",
  "update_home_widget",
]);
const HOME_WIDGET_GROUP = "home_widgets";
/** Boards (docs/adr/doug-0050-boards.md, `kanban-tools.ts`): built in for every agent, a group of their own. */
export const KANBAN_TOOLS: ReadonlySet<string> = new Set([
  "list_boards",
  "read_board",
  "get_board_card",
  "search_board_cards",
  "create_board",
  "update_board",
  "add_board_list",
  "update_board_list",
  "save_board_card",
  "archive_board_card",
  "comment_board_card",
]);
const KANBAN_GROUP = "kanban";

/** Marketplace chat publishing (`marketplace/tools.ts`): built in for every agent, loaded when someone asks to publish. */
export const MARKETPLACE_TOOLS: ReadonlySet<string> = new Set([
  "publish_bot_to_marketplace",
  "publish_skill_to_marketplace",
]);
const MARKETPLACE_GROUP = "marketplace";

/** Internal CRM contacts, companies, and WhatsApp links (`docs/adr/doug-0088-flexible-crm-boards.md`). */
export const CRM_TOOLS: ReadonlySet<string> = new Set([
  "crm_search_contacts",
  "crm_save_contact",
  "crm_search_companies",
  "crm_save_company",
  "crm_link_whatsapp",
]);
const CRM_GROUP = "crm";

/**
 * Live files (ADR 0196 §6, ADR 0197): spreadsheets, presentations and canvases, and images onto a canvas. Under the
 * Drive's scopes, in a group of their own, so a run about a spreadsheet loads these and not every Drive tool (and the
 * other way round).
 */
export const LIVE_FILE_TOOLS: ReadonlySet<string> = new Set([
  "create_spreadsheet",
  "read_spreadsheet",
  "edit_spreadsheet",
  "create_presentation",
  "read_presentation",
  "edit_presentation",
  "create_canvas",
  "read_canvas",
  "edit_canvas",
  "read_document",
  "edit_document",
  "generate_image",
  // Pictures from the web to put in a live file (ADR 0196 §8): no scope, like the web's other tools.
  "image_search",
]);
export const LIVE_FILES_GROUP = "files";

/** Interactive web apps (`local-apps/tools.ts`): built in when `LOCAL_APPS` is on; editing/data tools load on demand. */
export const LOCAL_APPS_TOOLS: ReadonlySet<string> = new Set([
  "create_app",
  "write_app",
  "edit_app",
  "read_app",
  "query_app_data",
  "write_app_data",
]);
export const LOCAL_APPS_GROUP = "apps";

/**
 * A client's strategy (docs/adr/doug-0173-strategy-in-force.md): named in every run (`persistenceLine`) and loaded when
 * the message is about one (`aboutStrategy`), so a greeting doesn't carry their schemas.
 */
export const STRATEGY_TOOLS: ReadonlySet<string> = new Set(["set_strategy", "show_strategy"]);
export const STRATEGY_GROUP = "strategy";

/**
 * What the person's own words call for (`wordGroups` in tool-loading.ts): a yes or no to waiting cards, a purchase, a
 * vote. Named in every run (`DECIDED_IN_WORDS`, `PURCHASE_CHECK_LINE`, the group list) and loaded when the message is about
 * one; `use_tool` runs them at any time. Their schemas in every run were 3,400 characters that few runs used.
 */
export const WORD_GROUPS = { approvals: "decide_approvals", purchases: "purchase_check", polls: "start_poll" } as const;
const WORD_GROUP_OF: ReadonlyMap<string, string> = new Map(
  Object.entries(WORD_GROUPS).map(([key, name]) => [name, key]),
);

/**
 * Built-in tools with no scope that go with the Drive's group, loaded when a run works on files: `request_signature`
 * (docs/adr/doug-0171-draw-to-sign.md), whose definition up front in every run would outweigh the DM's size ceiling.
 * What it is for stays named in every run (`turnMeans`, `signLine` in capabilities.ts), and `use_tool` runs it.
 */
export const DRIVE_TOOLS_BY_NAME: ReadonlySet<string> = new Set(["request_signature", "suggest_file"]);

export const isCore = (tool: Pick<ToolDefinition, "name" | "scope" | "connectionId" | "upFront">) =>
  tool.upFront === true ||
  (!RARE_TOOLS.has(tool.name) && (CORE_GROUPS.has(toolGroupKey(tool)) || CORE_TOOLS.has(tool.name)));

/**
 * A core tool whose definition is the same in every run of the agent (`ToolSpec.stable`, the cached start of the
 * tool list): not the on-demand pair (it names what isn't loaded) nor `pass` (only a run nobody called gets it).
 */
export const isStableTool = (tool: Pick<ToolDefinition, "name" | "scope" | "connectionId" | "upFront">) =>
  isCore(tool) &&
  !canDeferForAnswer(tool) &&
  tool.name !== ON_DEMAND_FIND &&
  tool.name !== ON_DEMAND_USE &&
  tool.name !== PASS_TOOL &&
  tool.name !== "share_call_screen" &&
  tool.name !== "show_call_file";

/** Persist this choice with the loaded groups, so search, execution and a resumed turn agree on the list. */
export const ANSWER_TOOLS = ":answer";
export const GREETING_TOOLS = ":greeting";
export const SUPPLIED_TEXT_TOOLS = ":supplied_text";
// The source is in the request itself. Keep skills, search and discovery.
const LATER_FOR_TEXT = new Set([
  "create_artifact",
  "list_files",
  "read_file",
  "read_artifact",
  "write_file",
  "run_code",
  "say_now",
  "web_fetch",
  "web_search",
]);
/** For a short passage on a CLI, discovery still sees every granted schema. */
export const textReplyMenu = (tools: ToolDefinition[]) =>
  tools.filter((t) => t.connectionId || !LATER_FOR_TEXT.has(t.name));
export const FOCUSED_WORK_TOOLS = ":focused_work";
export const FAILURE_REPORT_TOOLS = ":failure_report";
// A single named command and its result. Leave permission and approval
// tools in place. Discovery still has the full schemas for other work.
const LATER_FOR_REPORT = new Set([
  "request_secret",
  "expand",
  "web_search",
  "web_fetch",
  "create_artifact",
  "import_file",
  "read_artifact",
  "upload_file",
  "list_files",
  "read_file",
  "write_file",
  "search_context",
  "read_wiki_page",
  "search_wiki",
  "run_skill_script",
  "read_skill_file",
]);
export const deferForReport = (name: string) => LATER_FOR_REPORT.has(name);
const FOCUSED_WORK_DIRECT = new Set([
  "ask_user",
  "say_now",
  "set_goal",
  "request_permission",
  "expand",
  "read_wiki_page",
  "search_wiki",
]);
const GREETING_DIRECT = new Set(["react", "ask_user", "remember"]);
/** How a group is named for the model and the judge ("Browser", "GitHub", a connector's label). */
const GROUP_LABELS: Record<string, string> = {
  [ANSWER_TOOLS]: "Conversation, team, memory, skills, media and review",
  [RARE_GROUP]:
    "More of the conversation (reading a channel or message by link, stickers, your status, reply style, threads, adding agents to channels, the agents' directory, stopping or releasing delegated work, your usage, instruction changes, your own settings, commit credit, third-party approvals, app connections, run goals, product help, feedback on this app, phone calls, saving workspace brand, mapping or crawling websites)",
  [PORTAL_GROUP]:
    "Approval portal & Gestão de projetos (client boards, cards, schedules, sending posts and new versions for approval, editing or deleting posts, client files, archives, team work, plans)",
  [MEETINGS_GROUP]:
    "Live meetings (joining calls, speaking, sharing or stopping screen, reading live captions, leaving or checking meeting status)",
  [MEDIA_GROUP]:
    "Media and audio generation (generating images and videos, searching the house audio and sound effects bank)",
  [REVIEW_GROUP]:
    "Video and design review (sending cuts and designs for review, timelines, video templates, briefs, finding or archiving reviews)",
  [PLACES_PEOPLE_GROUP]: "Places, companies and people (local places and maps, company owners and leads)",
  drive: "Files (Drive)",
  [DASHBOARD_GROUP]: "Dashboards and widgets (numbers and charts kept up to date, boards to share)",
  [HOME_WIDGET_GROUP]: "Douggy Widgets (private home screen widgets: list, create from a template, change and refresh)",
  [LIVE_FILES_GROUP]: "Live spreadsheets, slides, canvases and documents, and pictures in them",
  [LOCAL_APPS_GROUP]: "Interactive web apps (create, edit, inspect and query app collections)",
  issues: "Issues",
  [STRATEGY_GROUP]: "Client strategies",
  approvals: "Approvals in words",
  purchases: "Purchases",
  polls: "Polls",
  [KANBAN_GROUP]: "Boards (quadros: strategic schedules, CRM pipelines and action boards as lists of cards)",
  [MARKETPLACE_GROUP]: "Marketplace (publish bot or skill)",
  [CRM_GROUP]: "CRM (contacts, companies, and linking WhatsApp chats to contacts)",
  calendar: "Calendar",
  schedule: "Schedule, reminders, one-off tasks (a message at a set time) and routines",
  wiki: "Organization wiki (writing)",
  sandbox: "Computer and code",
  browser: "Browser",
  setup:
    "Workspace setup (connect an AI, an app or an MCP server, invite people, create channels, propose agents, archive or delete agents; the right hand: approvals, people, which agent answers a WhatsApp number, any screen)",
  vault: "Vault (saving contact details, changing a saved username or description)",
  github: "GitHub",
  sentry: "Sentry",
  linear: "Linear",
};

export interface ToolGroup {
  key: string;
  label: string;
  tools: ToolDefinition[];
}

/** The groups a run could load (core groups left out), in the order of their first tool. */
export function deferrableGroups(tools: ToolDefinition[], includeDeferredCore = false): ToolGroup[] {
  const groups = new Map<string, ToolGroup>();
  for (const t of tools) {
    const core = isCore(t);
    if (core && !includeDeferredCore) continue;
    const key = core ? ANSWER_TOOLS : toolGroupKey(t);
    const group = groups.get(key) ?? {
      key,
      label:
        (Object.hasOwn(GROUP_LABELS, key) ? GROUP_LABELS[key] : undefined) ??
        t.connectorLabel ??
        key.charAt(0).toUpperCase() + key.slice(1),
      tools: [],
    };
    group.tools.push(t);
    groups.set(key, group);
  }
  return [...groups.values()];
}

export const ON_DEMAND_FIND = "find_tools";
export const ON_DEMAND_USE = "use_tool";

/**
 * A run's tool groups that list every granted tool, sorted by name, with `find_tools` / `use_tool` after them
 * (`presentTools`): a computer brain's harness defers our tools itself, so one list per agent keeps its cached prefix
 * the same from run to run and session to session.
 */
export const EVERY_TOOL = "*";

// Only known built-ins. A new source or an app tool stays in hand by default.
const DEFER_FOR_ANSWER = new Set([
  "ask_agent",
  "ask_choices",
  "ask_user",
  "create_app",
  "create_skill",
  "decide_approvals",
  "expand",
  "follow_up",
  "post_message",
  "post_update",
  "purchase_check",
  "react",
  "read_wiki_page",
  "remember",
  "request_approval",
  "request_connection",
  "request_permission",
  "save_how_to",
  "say_now",
  "search_wiki",
  "send_dm",
  "send_gif",
  "set_goal",
  "show_block",
  "start_poll",
  "tell_agent",
  "update_memory",
  "update_skill",
  "vault_list",
  "work_in_background",
]);
const canDeferForAnswer = (t: Pick<ToolDefinition, "name" | "connectionId">) =>
  !t.connectionId && DEFER_FOR_ANSWER.has(t.name);

/** Whether the run lists every tool (`EVERY_TOOL`): tools that don't apply to it are listed anyway, and refuse. */
export const listsEveryTool = (ctx: { loadedGroups?: readonly string[] | null }) =>
  ctx.loadedGroups?.includes(EVERY_TOOL) === true;

/**
 * The directory of a run's tools not loaded yet: `find_tools` searches them
 * (BM25, no model call) and `use_tool` runs one by its name, through the
 * gateway like any direct call. describeCapabilities lists the groups and
 * counts once in the system prompt. The search ranks the run's `loaded` tools
 * too: a model that searches for a tool it already has is told to call it,
 * never ahead of a better match. And the `blocked` ones: a missing permission
 * then reads as one, not as a missing capability.
 */
function onDemandTools(
  tools: ToolDefinition[],
  sensitive: IsSensitive,
  loaded: ToolDefinition[],
  blocked: BlockedTools | undefined,
  /** Every tool is listed already (`EVERY_TOOL`): the groups they are in, by name. */
  every?: string[],
  omitConnectorsFromCatalog = false,
): ToolDefinition[] {
  const groups = every ? undefined : deferrableGroups(tools, true);
  const label = "other";
  const catalogParts: string[] = [];
  let catalogChars = 0;
  for (const { key, tools: members } of groups ?? []) {
    // On API prompt-cached runs, exclude connected apps (`connectionId`) from the inline catalog hint so cold/slow
    // connector listings never mutate `find_tools.description` before `system[]` / `messages[]` and bust the cache.
    const visible = omitConnectorsFromCatalog ? members.filter((t) => !t.connectionId) : members;
    if (visible.length === 0) continue;
    // Limit the preview, never the tools available for search. Count only names actually omitted.
    const names = visible.map((t) => t.name);
    let piece = `${key}{${names.join(",")}}`;
    for (let n = Math.min(4, names.length - 1); piece.length > 160 && n > 0; n--) {
      piece = `${key}{${names.slice(0, n).join(",")},+${names.length - n}}`;
    }
    if (piece.length > 160 || catalogChars + piece.length + 2 > 420) continue;
    catalogParts.push(piece);
    catalogChars += piece.length + 2;
  }
  const catalogHint = catalogParts.length > 0 ? ` Catalog: ${catalogParts.join("; ")}.` : "";
  // Its search lists a person's own connection's tools (only ever in that person's runs): its call is theirs to read.
  const personal = [...tools, ...loaded].find((t) => t.ownerUserId)?.ownerUserId;
  const find: ToolDefinition = {
    name: ON_DEMAND_FIND,
    description: every
      ? `Search all your tools${every.length ? ` (the conversation's and ${every.join(", ")})` : ""} by what you need to do; returns the best matches with their exact names, what each needs (input) and whether it asks a person's approval. Call one directly, or with \`${ON_DEMAND_USE}\`. It also tells which tools you aren't allowed to use yet and how to ask for them. Search before saying you can't do something.`
      : `Search on-demand and loaded tools by task (pass \`query\` or batch \`queries[]\`) before saying you can't do something. Returns names, inputs, guidance, approval rules and how to request missing access. Run any match (or any catalog tool directly) with \`${ON_DEMAND_USE}\`.${catalogHint}`,
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "What you need, in a few words (e.g. 'open a web page', 'create an issue', 'sentry errors').",
        },
        queries: {
          type: "array",
          items: { type: "string" },
          maxItems: 5,
          description: "Optional batch of up to 5 short search queries to resolve in one call.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: FIND_MAX,
          description: `How many matches per query (default ${FIND_DEFAULT}).`,
        },
      },
      additionalProperties: false,
    },
    scope: "",
    ...(personal ? { ownerUserId: personal } : {}),
    execute: async (input, ctx) => {
      const queries = directoryQueries(input);
      if (queries.length === 0) {
        return {
          content: `Provide a non-empty \`query\` or \`queries\` array to search tools.`,
          isError: true,
        };
      }
      const blockedNow = await blocked?.();
      const names = new Set([...tools, ...loaded].map((t) => t.name));
      // Only a weak match needs the team. Share that read within this call, never across callers.
      let means: Promise<string[]> | undefined;
      const general = () => (means ??= directoryMeans(ctx, names));
      const guidanceOf = await import("../capabilities").then((m) => m.guidanceForTools).catch(() => undefined);
      const noComputer = !names.has("run_code");
      const seenRules = new Set<string>();
      const shown = queries.length > 1 ? new Map<ToolDefinition, boolean>() : undefined;
      const catalog = [...loaded, ...tools];
      // A loaded connector lists only its directory pair. Its children still need a schema in search results.
      // EVERY_TOOL already includes them in tools. Each pair shares one collection of granted children.
      if (!every) {
        for (const t of loaded) {
          const role = directoryRole(t);
          if (role?.kind === "find") for (const child of role.tools) catalog.push(child);
        }
      }
      const rank = toolRanker([...catalog, ...new Set(blockedNow?.tools.map((b) => b.tool))], "");
      const labels = every ?? (groups ?? deferrableGroups(tools, true)).map((g) => g.label);
      const sections: string[] = [];
      for (const q of queries) {
        sections.push(
          await findTools(
            "",
            label,
            { ...input, query: q },
            sensitive,
            rank,
            labels,
            ON_DEMAND_USE,
            loaded,
            blockedNow,
            general,
            every ? EVERY_INPUTS : 0,
            guidanceOf
              ? (matched) => {
                  const fresh: string[] = [];
                  for (const rule of guidanceOf(matched, noComputer)) {
                    if (!seenRules.has(rule)) {
                      seenRules.add(rule);
                      fresh.push(rule);
                    }
                  }
                  return fresh;
                }
              : undefined,
            shown,
          ),
        );
      }
      return { content: sections.join("\n\n---\n\n") };
    },
  };
  const use: ToolDefinition = {
    name: ON_DEMAND_USE,
    description: `Call any tool by exact name from \`${ON_DEMAND_FIND}\` or Catalog. Its permissions and approvals apply.`,
    inputSchema: {
      type: "object",
      properties: {
        tool: { type: "string" },
        arguments: { type: "object" },
        pageTotals: PAGE_TOTALS,
      },
      required: ["tool", "arguments"],
      additionalProperties: false,
    },
    scope: "",
    // Never runs itself: the gateway runs the real tool (`directoryRole`).
    execute: async () => ({ content: "Unknown tool", isError: true }),
  };
  const all = every ? { every: true } : {};
  roles.set(find, { kind: "find", tools, prefix: "", label, ...all });
  roles.set(use, { kind: "use", tools, prefix: "", label, ...all });
  return [find, use];
}

type Searchable = Pick<ToolDefinition, "name" | "description" | "inputSchema">;

/** A qualified identifier is a lookup. Don't let a shorter, higher-scoring tool (even another app's) displace it. */
export function namedTool<T extends { name: string }>(tools: readonly T[], query: string, prefix = "") {
  const name = bareName(query);
  if (!name || (!prefix && !/[_./-]/.test(name))) return;
  return tools.find((t) => t.name === name) ?? (prefix ? tools.find((t) => t.name === `${prefix}_${name}`) : undefined);
}

/** Search hints only. Prefer the whole name as words, then an unambiguous local name. Neither resolves a call. */
export function toolNameHints<T extends Pick<ToolDefinition, "name" | "description" | "connectorLabel" | "toolPrefix">>(
  tools: readonly T[],
  prefix = "",
) {
  const full = new Map<string, T | null>();
  const local = new Map<string, T | null>();
  const add = (map: typeof full, key: string, t: T) => map.set(key, map.has(key) ? null : t);
  for (const t of tools) {
    const name = spelledAs(t.name);
    add(full, name, t);
    const separator = t.name.search(/[./]/);
    const cut = separator < 0 ? t.name.indexOf("_") : separator;
    if (cut > 0) add(local, spelledAs(t.name.slice(cut + 1)), t);
  }
  return (query: string, words: number) => {
    const name = bareName(query);
    if (/^[a-z0-9][a-z0-9_.\s-]*$/i.test(name)) {
      const key = spelledAs(name);
      if (full.has(key)) return full.get(key);
      const short = prefix ? full.get(`${spelledAs(prefix)}_${key}`) : local.get(key);
      if (short) return short;
    }
    // "List videos on TikTok" states the whole qualified name in action-first order.
    // Reorder only a complete match. Never guess a shorter prefix or a different account.
    const [action, app, extra] = name
      .replace(/\s+/g, " ")
      .replace(/^(?:please|can you|could you|por favor|pode) /i, "")
      .replace(/[?!.]$/, "")
      .split(/ (?:in|on|from|no|na|do|da) /i, 3);
    if (action && app && !extra) {
      const verb = spelledAs(action);
      const label = app.toLowerCase();
      const key = `${spelledAs(label)}_${verb}`;
      if (full.has(key)) return full.get(key);
      // The label may be longer than the prefix ("Google Workspace" vs "google").
      // Accept that label only when it identifies a single account offering this exact action.
      const matches = tools.filter(
        (t) =>
          t.connectorLabel?.toLowerCase() === label &&
          t.toolPrefix &&
          t.name.startsWith(`${t.toolPrefix}_`) &&
          spelledAs(t.name.slice(t.toolPrefix.length + 1)) === verb,
      );
      if (matches.length === 1) return matches[0];
      // A plural collection ("minhas postagens no X") can match create, delete and
      // get equally well after stemming. Prefer a unique read of that collection.
      const collection = /^(?:(?:list|listar) )?(?:(?:my|meus|minhas) )?(\p{L}+s)$/iu.exec(action)?.[1];
      if (collection) {
        const [noun] = toolWords(collection);
        const reads = new Map<string, T | null>();
        const start = `${spelledAs(label)}_`;
        for (const [name, t] of full) {
          if (!t || !name.startsWith(start)) continue;
          const plural = /^(?:list|read|get|get_my)_([a-z]+s)$/.exec(name.slice(start.length))?.[1];
          const word = plural && toolWords(plural)[0];
          if (word) add(reads, word, t);
        }
        if (noun && reads.size) {
          const ways = waysToSay(noun, new Set(reads.keys())).filter(({ w }) => reads.has(w));
          const [best, next] = ways.sort((a, b) => b.share - a.share);
          if (best && best.share !== next?.share) return reads.get(best.w);
        }
      }
    }
    // A clipped catalog description still identifies its tool if only one begins that way.
    if (words < 2) return;
    const quote = query.trim();
    const quoted = tools.filter((t) => t.description.startsWith(quote));
    if (quoted.length === 1) return quoted[0];
  };
}

// A listing may reuse definitions. Only reuse words while the searchable fields, including nested inputs, agree.
// Keep the vocabulary and scores local to each listing so omitted tools can never affect another search.
const documents = new WeakMap<Searchable, { name: string; description: string; input: string; words: string[] }>();

/** What the search reads in a tool: three copies of its name, its description and its input's names and descriptions. */
function docOf(t: Searchable, prefix: string) {
  const name = t.name.startsWith(`${prefix}_`) ? t.name.slice(prefix.length + 1) : t.name;
  const props = (t.inputSchema.properties ?? {}) as Record<string, { description?: string }>;
  const input = Object.entries(props)
    .map(([k, v]) => `${k} ${v?.description ?? ""}`)
    .join(" ");
  const cached = documents.get(t);
  const description = t.description;
  if (cached && cached.name === name && cached.description === description && cached.input === input)
    return cached.words;
  const said = toolWords(name);
  const words = [...said, ...said, ...said, ...toolWords(description), ...toolWords(input)];
  documents.set(t, { name, description, input, words });
  return words;
}

/** BM25 over one listing. Build postings once for a batch, never share a run's tools across permission checks. */
function indexTools<T extends Searchable>(tools: readonly T[], prefix: string) {
  const postings = new Map<string, Map<number, number>>();
  const lengths = tools.map((t, i) => {
    const doc = docOf(t, prefix);
    for (const word of doc) {
      let counts = postings.get(word);
      if (!counts) {
        counts = new Map();
        postings.set(word, counts);
      }
      counts.set(i, (counts.get(i) ?? 0) + 1);
    }
    return doc.length;
  });
  const ways = catalogWords(new Set(postings.keys()));
  const avg = lengths.reduce((n, d) => n + d, 0) / Math.max(tools.length, 1);
  const k1 = 1.2;
  const b = 0.75;
  const norm = lengths.map((n) => k1 * (1 - b + (b * n) / (avg || 1)));
  const weights: number[] = [];
  const rarity = (n: number) => (weights[n] ??= Math.log(1 + (tools.length - n + 0.5) / (n + 0.5)));
  return (terms: Set<string>) => {
    const scores = new Map<number, number>();
    for (const term of terms) {
      const own = postings.get(term);
      const ceiling = own ? rarity(own.size) : Number.POSITIVE_INFINITY;
      // One contribution per term and tool. A rare synonym never outweighs the literal word.
      const best = new Map<number, number>();
      for (const { w, share } of ways(term)) {
        const counts = postings.get(w);
        if (!counts) continue;
        const worth = share * Math.min(rarity(counts.size), ceiling);
        for (const [i, tf] of counts) {
          const score = (worth * (tf * (k1 + 1))) / (tf + (norm[i] as number));
          if (score > (best.get(i) ?? 0)) best.set(i, score);
        }
      }
      for (const [i, score] of best) scores.set(i, (scores.get(i) ?? 0) + score);
    }
    return [...scores]
      .map(([i, score]) => ({ tool: tools[i] as T, score }))
      .sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name))
      .map((s) => s.tool);
  };
}

export function toolRanker<T extends Searchable>(tools: readonly T[], prefix: string) {
  let hint: ReturnType<typeof toolNameHints<T>> | undefined;
  let search: ((terms: Set<string>) => T[]) | undefined;
  return (query: string): T[] => {
    const named = namedTool(tools, query, prefix);
    if (named) return [named];
    const terms = new Set(toolWords(query));
    hint ??= toolNameHints(tools, prefix);
    const phrase = hint(query, terms.size);
    if (!terms.size) return phrase ? [phrase] : [];
    search ??= indexTools(tools, prefix);
    const matches = search(terms);
    return phrase && matches[0] !== phrase ? [phrase, ...matches.filter((t) => t !== phrase)] : matches;
  };
}

export function rankTools<T extends Searchable>(tools: readonly T[], prefix: string, query: string) {
  return toolRanker(tools, prefix)(query);
}

/** Short group title without long parenthetical glosses for the prompt's `- On demand:` line (keeps short qualifiers like `(Drive)` / `(writing)`). */
export function promptGroupLabel(label: string): string {
  return label
    .replace(/\s*\([^)]{16,}\)/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/** Concise group title for compact answering prompts. */
export function shortGroupLabel(label: string): string {
  const base = label.indexOf(" (") > 0 ? label.slice(0, label.indexOf(" (")) : label;
  if (base === "More of the conversation") return "More";
  if (base.startsWith("Live spreadsheets,")) return "Live files";
  if (base.startsWith("Schedule, reminders,")) return "Schedule & routines";
  if (base.startsWith("Conversation, team, memory")) return "Conversation & memory";
  return base;
}

/** Max length from which `maxLength` carries no useful signal to the model (Gateway still enforces the real schema). */
const WIRE_MAX_LENGTH_FROM = 4000;

/**
 * Lean JSON Schema sent to API models in `ModelRequest.tools`: strips `additionalProperties: false`,
 * `minLength <= 1` and `maxLength >= 4000` while the Tool Gateway still validates every call against the tool's
 * full `inputSchema`. Never used on `outputSchema` (structured output).
 */
export function apiToolSchema(schema: JsonSchema): JsonSchema {
  return trimSchemaNode(schema) as JsonSchema;
}

/** Only discovery and repair messages limit descriptions and stop trimming at depth five. */
function trimSchemaNode(node: unknown, descMax?: number, depth = 0): unknown {
  if (!node || typeof node !== "object" || (descMax !== undefined && depth > 5)) return node;
  if (Array.isArray(node)) return node.map((v) => trimSchemaNode(v, descMax, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (k === "additionalProperties" && v === false) continue;
    if (k === "minLength" && typeof v === "number" && v <= 1) continue;
    if (k === "maxLength" && typeof v === "number" && v >= WIRE_MAX_LENGTH_FROM) continue;
    if (descMax !== undefined && k === "description" && typeof v === "string") {
      out[k] = v.length > descMax ? cutText(v, descMax) : v;
      continue;
    }
    out[k] =
      k === "properties" && v && typeof v === "object"
        ? Object.fromEntries(
            Object.entries(v as Record<string, unknown>).map(([pk, pv]) => [
              pk,
              trimSchemaNode(pv, descMax, depth + 1),
            ]),
          )
        : k === "enum" || k === "required" || k === "const" || k === "default" || k === "examples" || k === "example"
          ? v
          : trimSchemaNode(v, descMax, depth + 1);
  }
  return out;
}

/** Compact one-line typed parameter signature (`req*: string, opt?: "a"|"b"`) for `find_tools` matches. */
function paramSignature(schema: JsonSchema): string {
  const props = (schema.properties ?? {}) as Record<string, { type?: string; enum?: unknown[] }>;
  const req = new Set(Array.isArray(schema.required) ? schema.required : []);
  const keys = Object.keys(props);
  if (keys.length === 0) return "()";
  const typeOf = (p: { type?: string; enum?: unknown[] } | undefined) => {
    if (Array.isArray(p?.enum) && p.enum.length > 0 && p.enum.length <= 5) {
      return p.enum.map((v) => JSON.stringify(v)).join("|");
    }
    return p?.type ?? "any";
  };
  const parts = keys.slice(0, 12).map((k) => `${k}${req.has(k) ? "*" : "?"}: ${typeOf(props[k])}`);
  if (keys.length > 12) parts.push(`+${keys.length - 12}`);
  return `(${parts.join(", ")})`;
}

/** Put required inputs first so they survive truncation, even for large connectors. */
function schemaText(schema: JsonSchema, description: number, limit: number) {
  const trimmed = trimSchemaNode(schema, description) as JsonSchema;
  const text = JSON.stringify({ ...(trimmed.required ? { required: trimmed.required } : {}), ...trimmed });
  return text.length > limit ? `${cutText(text, limit)}…` : text;
}

export const fullCompactSchema = (schema: JsonSchema) => schemaText(schema, 260, FULL_SCHEMA_CHARS);
export const compactSchema = (schema: JsonSchema) => schemaText(schema, 140, SCHEMA_CHARS);

/** How a person gets a connector the agent lacks, in the app's words (and the Portuguese the app shows). */
export const HOW_TO_GET: Record<MissingConnector["state"], (label: string) => string> = {
  not_connected: (label) =>
    `Not connected in this workspace: an admin connects it in Settings › Connected apps › Connect an app › ${label} (in Portuguese, Configurações › Apps conectados › Conectar um app › ${label}).`,
  not_given: () =>
    "Connected in this workspace but not given to you: an admin gives you access on your page, in Tools and access (in Portuguese, Ferramentas e acesso).",
  own_numbers: () =>
    "Connected: the workspace has its own WhatsApp numbers on its WhatsApp page, never through a connector, but none is yours nor of the person this work is for. Say that clearly: someone who manages the number makes you its agent or adds that person to its people there. Don't send it another way (a browser, another WhatsApp service, someone's computer) nor pass it to another agent.",
  unavailable: () =>
    "Not available on this installation: whoever runs the server has to turn it on (apps through Composio: its own COMPOSIO_API_KEY, or DougBot's connector relay, COMPOSIO_RELAY_URL, on unless turned off). apps_catalog says exactly why.",
  soon: () =>
    "Not open to DougBot yet: it only lets apps it approved connect in one click. If it gives an API key, an admin connects it with that by its address, in Settings › Connected apps › Add MCP (in Portuguese, Configurações › Apps conectados › Adicionar MCP).",
  needs_reconnect: () =>
    "Connected in this workspace but needs reconnecting: an admin clicks Reconnect on its row in Settings › Connected apps (in Portuguese, Configurações › Apps conectados › Reconectar).",
};

/** Whether a query names an app: every word of one of its names is there. */
export function queryNames(query: string): (name: string) => boolean {
  const terms = new Set(labelWords(query));
  return (name) => {
    const named = labelWords(name);
    return named.length > 0 && named.every((w) => terms.has(w));
  };
}

/** The connectors the agent lacks that the query names (every word of a label or of an id), with how to get each. */
function connectorsToGet(query: string, connectors: MissingConnector[] = []) {
  const isNamed = queryNames(query);
  const lines = connectors
    .filter((c) => c.names.some(isNamed))
    .map((c) => `- ${c.label}: ${c.description} ${HOW_TO_GET[c.state](c.label)}`);
  if (lines.length === 0) return "";
  return `Connectors you don't have yet. When the task needs one that isn't connected, call request_connection (a Connect card; you go on by yourself once it's connected); one connected but not given to you, request_permission. If the person only wants one connected, offer it with offer_connect_app (a card that opens the app's own connect dialog) or say how to get it, never that it doesn't exist.\n${lines.join("\n")}`;
}

async function directoryMeans(ctx: ToolContext, names: ReadonlySet<string>) {
  if (!reachesTeammates(names)) return turnMeans(names);
  const [teammates, personal] = await Promise.all([
    import("../team").then((m) => m.teammateMeans(ctx)).catch(() => []),
    import("../workspace-mode").then((m) => m.isPersonalWorkspace(ctx.db, ctx.orgId)).catch(() => false),
  ]);
  return turnMeans(names, teammates, personal);
}

/**
 * A search's answer. `loaded`: tools already in the model's list, ranked with the directory's in one pass.
 * Those that outrank every other match open the answer, to call directly; any other keeps its rank, marked.
 * `blocked`: tools the agent may not use, in the same pass; those among the best `limit` close the answer in
 * sections of their own, never in a usable match's place. Last, the connectors the query names that the agent
 * lacks (`connectorsToGet`). `listedInputs`: how many of the best matches show their input even when listed: a
 * computer brain's harness may hold a listed tool's schema back, leaving the model only its name (`EVERY_TOOL`).
 */
async function findTools(
  prefix: string,
  label: string,
  input: Record<string, unknown>,
  sensitive: IsSensitive,
  rank: (query: string) => ToolDefinition[],
  areas: string[],
  useName = `${prefix}_use_tool`,
  loaded: ToolDefinition[] = [],
  blocked: Awaited<ReturnType<BlockedTools>> = { tools: [], ask: null },
  getMeans?: () => Promise<string[]>,
  listedInputs = 0,
  guidanceFor?: (matchedNames: ReadonlySet<string>) => string[],
  shown?: Map<ToolDefinition, boolean>,
) {
  const query = typeof input.query === "string" ? input.query : "";
  const limit = Math.min(Math.max(Number(input.limit) || FIND_DEFAULT, 1), FIND_MAX);
  const blockedOf = new Map(blocked.tools.map((b) => [b.tool, b]));
  const ranked = rank(query);
  const matches = ranked.filter((t) => !blockedOf.has(t)).slice(0, limit);
  const notAllowed = ranked.slice(0, limit).flatMap((t) => blockedOf.get(t) ?? []);
  const toGet = connectorsToGet(query, blocked.connectors);
  const notes = blocked.notes ?? [];
  // No dedicated tool, or only weak matches (the best one has under half the query's words): the general means.
  const weak = !matches[0] || (!namedTool(matches, query, prefix) && coverage(matches[0], prefix, query) < 0.5);
  const means = weak && getMeans ? await getMeans() : [];
  const general =
    means.length > 0
      ? `General means you have for "${query}", whatever the words:\n${means.map((m) => `- ${m}`).join("\n")}`
      : "";
  if (matches.length === 0 && notAllowed.length === 0) {
    return `No ${label} tool matches "${query}". Try other words (${areas.slice(0, 12).join(", ")}).${[
      ...notes,
      general,
      toGet,
    ]
      .filter(Boolean)
      .map((part) => `\n\n${part}`)
      .join("")}`;
  }
  const listed = new Set(loaded);
  const lead = matches.findIndex((t) => !listed.has(t));
  const ready = lead < 0 ? matches : matches.slice(0, lead);
  const more = matches.slice(ready.length);
  const parts: string[] = [];
  const withInput = new Set(matches.slice(0, listedInputs));
  // Keep the rank and exact name in every section. Share a definition only within this answer,
  // upgrading a short signature if the same tool earns an inline schema on a later query.
  const line = (t: ToolDefinition, tag: string, inline: boolean, chars: number) => {
    const previous = shown?.get(t);
    const head = `- ${t.name}${tag}`;
    if (previous || (previous === false && !inline)) return `${head} (above)`;
    shown?.set(t, inline);
    const sig = inline || listed.has(t) ? "()" : paramSignature(t.inputSchema);
    const input = inline ? `\n  input: ${compactSchema(t.inputSchema)}` : sig === "()" ? "" : ` ${sig}`;
    return `${head}: ${cutText(t.description, chars)}${input}`;
  };
  if (ready.length > 0) {
    const names = ready.map((t) => line(t, "", withInput.has(t), 160));
    // A computer brain's harness may still list what it had when it started: `use_tool` runs these too.
    const them = ready.length > 1 ? "them" : "it";
    parts.push(
      `Already in your tool list for "${query}": call ${them} directly (if your list doesn't show ${them} yet, ${useName} runs ${them} too).\n${names.join("\n")}`,
    );
  }
  if (more.length > 0) {
    let deferredSchemas = 0;
    const lines = more.map((t) => {
      if (listed.has(t)) return line(t, " (already in your tool list: call it directly)", withInput.has(t), 140);
      const approval = sensitive(t) ? " (asks a person's approval; its input includes why)" : "";
      const inline = deferredSchemas++ < FIND_SCHEMA_TOP;
      return line(t, approval, inline, inline ? 140 : 100);
    });
    parts.push(`${label} tools for "${query}" (call one with ${useName}):\n${lines.join("\n")}`);
    if (guidanceFor) {
      const matchedNames = new Set(more.filter((t) => !listed.has(t)).map((t) => t.name));
      const rules = matchedNames.size > 0 ? guidanceFor(matchedNames) : [];
      if (rules.length > 0) parts.push(`Guidance for these tools:\n${rules.join("\n")}`);
    }
  }
  parts.push(...notAllowedParts(notAllowed, blocked.ask), ...notes);
  if (general) parts.push(general);
  if (toGet) parts.push(toGet);
  return parts.join("\n\n");
}

/** What a search says of the tools it found that the agent may not use yet, and who changes that. */
function notAllowedParts(notAllowed: BlockedTool[], ask: string | null): string[] {
  const parts: string[] = [];
  // What it does in one sentence, never its input: nothing here is a way to call it.
  const named = (t: ToolDefinition) => `- ${t.name}: ${oneLine(t.description.split(/(?<=[.!?])\s/)[0] ?? "", 200)}`;
  const byPermission = new Map<string, string[]>();
  for (const { tool, permissions } of notAllowed) {
    if (!permissions?.length) continue;
    const head = `- ${permissions.map((p) => `permission "${p.id}" (${p.label})`).join(" and ")}, for:`;
    byPermission.set(head, [...(byPermission.get(head) ?? []), `  ${named(tool)}`]);
  }
  if (byPermission.size > 0) {
    const how = ask
      ? `ask a person with ${ask} (the permission as written here, and why), if the request needs it.`
      : "a person can turn these on for you; you can't ask for them from here.";
    const lines = [...byPermission].flatMap(([head, entries]) => [head, ...entries]);
    parts.push(`Not allowed for you yet: ${how}\n${lines.join("\n")}`);
  }
  const turnedOff = notAllowed.flatMap(({ tool, permissions }) => (permissions ? [] : [named(tool)]));
  if (turnedOff.length > 0) {
    parts.push(`Turned off for you by an admin; only an admin can turn them back on:\n${turnedOff.join("\n")}`);
  }
  const beyond = notAllowed.flatMap(({ tool, permissions }) => (permissions?.length === 0 ? [named(tool)] : []));
  if (beyond.length > 0) {
    parts.push(
      `Beyond your access to their connector; only an admin can change it, on your page in Tools and access (in Portuguese, Ferramentas e acesso):\n${beyond.join("\n")}`,
    );
  }
  return parts;
}

/**
 * What the agent lacks for a query, as `find_tools` says it: the tools it may not use among the `limit` best
 * matches, and the apps it names that the agent has nothing of.
 */
export function searchGaps(
  query: string | string[],
  usable: ToolDefinition[],
  blocked: Awaited<ReturnType<BlockedTools>>,
  limit = FIND_DEFAULT,
): string[] {
  const blockedOf = new Map(blocked.tools.map((b) => [b.tool, b]));
  const rank = toolRanker([...usable, ...blockedOf.keys()], "");
  return (typeof query === "string" ? [query] : query).flatMap((q) => {
    const ranked = blockedOf.size ? rank(q).slice(0, limit) : [];
    const toGet = connectorsToGet(q, blocked.connectors);
    return [
      ...notAllowedParts(
        ranked.flatMap((t) => blockedOf.get(t) ?? []),
        blocked.ask,
      ),
      ...(toGet ? [toGet] : []),
    ];
  });
}

/** How many of the query's words a tool's text has, as a share (0 to 1). */
function coverage(tool: ToolDefinition, prefix: string, query: string) {
  const terms = [...new Set(toolWords(query))];
  if (terms.length === 0) return 0;
  const doc = new Set(docOf(tool, prefix));
  return terms.filter((t) => waysToSay(t, doc).some(({ w }) => doc.has(w))).length / terms.length;
}

/**
 * The general means a run has beyond any task's own tools (ADR 0109), by the tool names it can reach (loaded or on
 * demand): what the prompt's "Your means", `find_tools` with no good match and the turn-end judge all name, so none
 * points the agent at something it lacks. `teammates`: their handles with what they do, when known.
 */
/** Whether a run reaches other agents (`ask_agent`, `tell_agent`): only then does `turnMeans` name its teammates. */
export const reachesTeammates = (names: ReadonlySet<string>) => names.has("ask_agent") || names.has("tell_agent");

/** The requests that hand a person a step only they can do (ADR 0097 addendum): a step that needs them is no blocker. */
export const HAND_OVER_TOOLS = [
  "browser_ask_person",
  "desktop_ask_person",
  "request_secret",
  "request_approval",
  "request_permission",
  "request_connection",
  "request_signature",
] as const;

/**
 * What a run reads when a step needs a person: it is handed over with the request made for it, never a reason to stop
 * (ADR 0097 addendum). The controller's nudges and the mission prompts say it the same way.
 */
export const HAND_OVER_STEP =
  "A step only a person can do (sign in, scan a QR code, type a code sent to them, a captcha, approve, grant a permission, a key, a file or a fact only they have, something done by hand) is never a blocker or a reason to say you can't: do everything up to it, hand it over with its request (on a page or app: `browser_ask_person` or `desktop_ask_person` once at that step; a key: `request_secret`; an approval only someone else can give: `request_approval`; a permission: `request_permission`; an app or service the workspace hasn't connected: `request_connection`; their signature on a file: `request_signature`; else `ask_user`), then go on.";

/** The run's general means; `personal`: a personal workspace's words (ADR 0159), its other agents not "teammates". */
export function turnMeans(names: ReadonlySet<string>, teammates: string[] = [], personal = false): string[] {
  const out: string[] = [];
  const firecrawl = names.has("web_map") || names.has("web_crawl");
  const ways: string[] = [];
  if (names.has("web_search")) ways.push("`web_search` to search it");
  if (names.has("web_fetch"))
    ways.push(
      `\`web_fetch\` to read any public page${firecrawl ? " as clean Markdown (JavaScript pages and PDFs too)" : ""}`,
    );
  if (names.has("web_map")) ways.push("`web_map` to list a site's addresses");
  if (names.has("web_crawl")) ways.push("`web_crawl` to read several pages of a site or its docs at once");
  if (ways.length)
    out.push(
      `the web${firecrawl ? ", with Firecrawl built in (nothing to install or connect)" : ""}: ${ways.join(", ")}`,
    );
  if (names.has("place_search")) out.push("places (`place_search`): local businesses, ratings, map");
  if (names.has("people_search")) out.push("companies/people (`people_search`): leads and contacts");
  if (names.has("browser_open") || names.has("browser_do"))
    out.push("your browser (`browser_*`): websites and web apps (a service with no connector but a web version)");
  if (names.has("person_browser_do"))
    out.push("the person's Chrome (`person_browser_*`): their open tab and signed-in sites");
  if (names.has("run_code")) out.push("terminal (`run_code`): commands, scripts, files");
  if (names.has("vault_list")) out.push("Vault (`vault_list`): saved logins, keys and contacts");
  if (names.has("find_tools")) out.push("tool directory (`find_tools`): apps and services");
  if (names.has("search_context")) out.push("workspace (`search_context`): memory, past messages and logins");
  const handOver = HAND_OVER_TOOLS.filter((t) => names.has(t));
  if (handOver.length > 0)
    out.push(
      `hand a person a step only they can do (sign in, scan a QR code, a code, a captcha, approve, a key) with ${handOver.map((t) => `\`${t}\``).join(", ")}, then go on`,
    );
  if (names.has("request_connection"))
    out.push("unconnected app (`request_connection`): Connect card, then resume automatically");
  if (names.has("request_signature")) out.push("signature (`request_signature`): Sign card to collect a signed PDF");
  const delegation = ["ask_agent", "tell_agent"].filter((name) => names.has(name));
  if (delegation.length > 0)
    out.push(
      `${personal ? "your fellow agents" : "teammates"} (\`${delegation.join("`, `")}\`)${teammates.length > 0 ? `: ${teammates.join("; ")}` : ": the ones whose role covers it"}`,
    );
  return out;
}
