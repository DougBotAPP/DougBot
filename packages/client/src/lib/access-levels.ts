import { addToGroup } from "@dougbot/ui/groups";
import type { ApiClient } from "../api/client";
import { ApiError } from "../api/http";
import type { AccessInput, AccessScope, AccessState, AccessTool, AgentAccess, ScopeGrant, ToolRef } from "../api/types";
import { rowLookup } from "./row-lookup";

/**
 * One access model for everything an agent can use: per connector (and per
 * built-in area such as Drive or Issues), a level — "Sem acesso", "Ler" or
 * "Ler e escrever". Levels are read from and written to the existing grants
 * of `GET/PUT …/agents/{id}/access` (no level is stored on its own):
 * - connector `read`: its read scopes (a catalog connector's `*.read` scopes,
 *   a custom server's `custom:{id}:read`), so read tools added later come too;
 * - connector `write`: the whole connection (`connector:*`), now and later;
 * - built-in area `read`: its `:read` scopes; `write`: every scope of the area.
 * Sensitive tools (merge, deploy, "Pede aprovação sempre") keep asking a
 * person at any level: approvals don't depend on grants.
 * Grants that don't match a level (one tool here, a denial there, from older
 * editors) show as `custom` until someone picks a level.
 */
export type Level = "none" | "read" | "write";
export type LevelState = Level | "custom";

export const LEVELS: Level[] = ["none", "read", "write"];

export interface AccessResource {
  /** `connector:{connectionId}` or `area:{area}`. */
  id: string;
  kind: "connector" | "builtin";
  connectionId: string | null;
  /** Catalog id of a connection ("github"), `custom:{id}` for a server by address; null for built-ins. */
  connector: string | null;
  /** Built-in area ("drive", "issues"…); null for connectors. */
  area: string | null;
  /** The server's label (a connection's name; a built-in area's first scope label as fallback). */
  label: string;
  custom: boolean;
  /** The levels this resource offers, in order (skills only read; running code only write). */
  levels: Level[];
  /** Scopes granted by "Ler". */
  readScopes: string[];
  /** Built-ins: scopes granted by "Ler e escrever" (connectors use `connector:*`). */
  writeScopes: string[];
  /** Every scope the tree shows for it (cleared when a level is set). */
  scopes: string[];
  tools: AccessTool[];
  /** The connection itself is granted (`connector:*`) or inherited ("all tools"). */
  whole: boolean;
  /** A server with no tools decided yet, whose read scope is granted: "Ler" was chosen, for the tools it will have. */
  readGranted?: boolean;
  /** Not covered by "all tools" (running code). */
  notInAll: boolean;
}

const on = (s: AccessState) => s === "granted" || s === "inherited";

/** Built-in areas, in the order the UI shows them. `memory:*` joins the context area. */
export const AREA_ORDER = [
  "context",
  "drive",
  "issues",
  "calendar",
  "wiki",
  "skills",
  "schedule",
  "sandbox",
  "browser",
  "desktop",
];

/** Areas "all tools" doesn't cover: running code, and the agent's browser and desktop (ADR 0040, ADR 0058). */
export const NOT_IN_ALL_AREAS = ["sandbox", "browser", "desktop"];

/** "drive:read" → "drive"; "memory:write" → "context"; "" (always-on "ask the person") → null. */
export function builtinArea(scope: string): string | null {
  if (scope === "") return null;
  const prefix = scope.split(":")[0] ?? "";
  if (prefix === "memory") return "context";
  if (prefix === "artifacts") return "drive";
  return prefix || null;
}

const isReadScope = (scope: string) => /[.:]read$/.test(scope);
/** Gmail's scopes on a Google Workspace connection. */
export const GMAIL_READ = "google-workspace:gmail.read";
export const GMAIL_WRITE = "google-workspace:gmail.write";
/** Google's own permission a mailbox can't do without. */
export const GMAIL_MODIFY_SCOPE = "https://www.googleapis.com/auth/gmail.modify";

/**
 * Whether this resource's level leaves a mailbox out: "Ler e escrever" on Google Workspace gives Calendar and Drive,
 * never Gmail. Every screen that offers its level says so (`connectors.googleGmailAccess.hint`).
 */
export const leavesGmailOut = (r: Pick<AccessResource, "connector">) => r.connector === "google-workspace";

const isPrivateConnectorScope = (scope: string) => scope.startsWith("google-workspace:gmail.");

function connectorResource(c: AgentAccess["connectors"][number]): AccessResource {
  // Private mailbox scopes (`google-workspace:gmail.*`) are never granted wholesale by `connector:*` or level toggles.
  const sharedScopes = c.scopes.filter((s) => !isPrivateConnectorScope(s.scope));
  const tools = sharedScopes.flatMap((s) => s.tools);
  const readScopes = c.custom
    ? [`custom:${c.connectionId}:read`]
    : sharedScopes.filter((s) => isReadScope(s.scope) && !s.tools.some((t) => t.sensitive)).map((s) => s.scope);
  // "Ler" on a connector with no read tool (PostHog's one `exec`) would save nothing and read back as "Sem acesso":
  // it isn't offered. A server not reviewed yet (no tools) keeps every level.
  const readable = tools.length === 0 || tools.some((t) => readScopes.includes(t.scope));
  return {
    id: `connector:${c.connectionId}`,
    kind: "connector",
    connectionId: c.connectionId,
    connector: c.connector,
    area: null,
    label: c.label,
    custom: c.custom,
    levels: readable ? LEVELS : ["none", "write"],
    readScopes,
    writeScopes: [],
    scopes: sharedScopes.map((s) => s.scope),
    tools,
    whole: on(c.state),
    readGranted: sharedScopes.some((s) => readScopes.includes(s.scope) && s.state === "granted"),
    notInAll: false,
  };
}

function builtinResources(builtins: AccessScope[], all: boolean): AccessResource[] {
  const by = new Map<string, AccessScope[]>();
  for (const s of builtins) {
    const area = builtinArea(s.scope);
    // A scope with no tools has no level to show; its grant is still saved back (`inputFromAccess` reads the tree).
    if (!area || !s.tools.length) continue;
    const scopes = by.get(area);
    if (scopes) scopes.push(s);
    else by.set(area, [s]);
  }
  const order = (a: string) => (AREA_ORDER.includes(a) ? AREA_ORDER.indexOf(a) : AREA_ORDER.length);
  return [...by.entries()]
    .sort(([a], [b]) => order(a) - order(b))
    .map(([area, scopes]) => {
      const names = scopes.map((s) => s.scope);
      const readScopes = names.filter(isReadScope);
      const levels: Level[] = ["none"];
      if (readScopes.length > 0) levels.push("read");
      if (readScopes.length < names.length) levels.push("write");
      const notInAll = NOT_IN_ALL_AREAS.includes(area);
      return {
        id: `area:${area}`,
        kind: "builtin",
        connectionId: null,
        connector: null,
        area,
        label: scopes[0]?.label ?? area,
        custom: false,
        levels,
        readScopes,
        writeScopes: names,
        scopes: names,
        tools: scopes.flatMap((s) => s.tools),
        whole: all && !notInAll,
        notInAll,
      };
    });
}

/** What can be given to an agent, from its tree: connectors first, then the built-in areas. */
export function resourcesOf(access: AgentAccess): AccessResource[] {
  return [...access.connectors.map(connectorResource), ...builtinResources(access.builtins, access.all)];
}

/** Resolve a matrix row in column order, keeping the first resource with each id. */
export const accessCell = rowLookup<AccessResource>((r) => r.id, "first");

/** The tools a level gives (sensitive ones included: they still ask). */
export function toolsAt(r: Pick<AccessResource, "tools" | "readScopes">, level: LevelState): AccessTool[] {
  if (level === "write") return r.tools;
  if (level === "read") return r.tools.filter((t) => r.readScopes.includes(t.scope));
  if (level === "custom") return r.tools.filter((t) => on(t.state));
  return [];
}

/** The sensitive tools a level gives: they always ask a person. */
export const asksAt = (r: Pick<AccessResource, "tools" | "readScopes">, level: LevelState) =>
  level === "none" ? [] : toolsAt(r, level).filter((t) => t.sensitive);

/** The resource's level, from the effective state of its tools. */
export function levelOf(r: AccessResource): LevelState {
  const tools = r.tools;
  const top: Level = r.levels.includes("write") ? "write" : "read";
  // Nothing to compare (a server not reviewed yet): the whole connection or its read scope says what was chosen.
  if (tools.length === 0) return r.whole ? top : r.readGranted ? "read" : "none";
  const reads = new Set(r.readScopes);
  let granted = 0;
  let matchesRead = r.levels.includes("read");
  for (const tool of tools) {
    const enabled = on(tool.state);
    if (enabled) granted++;
    if (matchesRead && enabled !== reads.has(tool.scope)) matchesRead = false;
  }
  if (!granted) return "none";
  if (matchesRead && (granted < tools.length || !r.whole)) return "read";
  return granted === tools.length ? top : "custom";
}

/** Every resource's level, by id. */
export function levelsOf(access: AgentAccess | undefined): Record<string, LevelState> {
  if (!access) return {};
  return Object.fromEntries(resourcesOf(access).map((r) => [r.id, levelOf(r)]));
}

/** One resource's level (`connector:{connectionId}` or `area:{area}`); none when unknown. */
export function levelIn(access: AgentAccess | undefined, resourceId: string): LevelState {
  if (!access) return "none";
  if (resourceId.startsWith("connector:")) {
    const id = resourceId.slice("connector:".length);
    for (let i = access.connectors.length - 1; i >= 0; i--) {
      const c = access.connectors[i];
      if (c?.connectionId === id) return levelOf(connectorResource(c));
    }
    return "none";
  }
  const area = builtinResources(access.builtins, access.all).find((r) => r.id === resourceId);
  return area ? levelOf(area) : "none";
}

/** Build once per connector list, in directory order. As in levelsOf, the last entry for an id wins. */
export function connectorUsers<T extends { id: string }>(agents: T[], byAgent: ReadonlyMap<string, AgentAccess>) {
  const users = new Map<string, T[]>();
  for (const agent of agents) {
    const tree = byAgent.get(agent.id);
    if (!tree) continue;
    const active = new Set<string>();
    for (const c of tree.connectors) {
      if (levelOf(connectorResource(c)) === "none") active.delete(c.connectionId);
      else active.add(c.connectionId);
    }
    for (const id of active) addToGroup(users, id, agent);
  }
  return users;
}

/** The level everyone has ("Todos os agentes"), or null when they differ (or there is nobody). */
export function sharedLevel(levels: LevelState[]): LevelState | null {
  const [first] = levels;
  return first !== undefined && levels.every((l) => l === first) ? first : null;
}

/** The next level of a matrix cell: Sem acesso → Ler → Ler e escrever → Sem acesso (custom → the first after none). */
export function nextLevel(r: Pick<AccessResource, "levels">, current: LevelState): Level {
  const i = current === "custom" ? 0 : r.levels.indexOf(current);
  return r.levels[(i + 1) % r.levels.length] ?? "none";
}

/** Grant rows that aren't plain scopes (`*`, `connector:*`, `tool:…`, `deny:…`): the tree already says them. */
const special = (scope: string) =>
  scope === "*" || scope === "connector:*" || scope.startsWith("tool:") || scope.startsWith("deny:");

const key = (connectionId: string | null, scope: string) => `${connectionId ?? ""}|${scope}`;

/**
 * The agent's current grants as a PUT body, read back from the tree: explicit
 * scopes, connectors and per-tool allows/denials (what's only inherited is
 * left out, as it comes from a broader grant that is kept). `raw` (the
 * agent's grant rows) keeps scopes the tree doesn't show.
 */
export function inputFromAccess(access: AgentAccess, raw: ScopeGrant[] = []): AccessInput {
  const input: AccessInput = { all: access.all, connectors: {}, scopes: [], tools: { allow: [], deny: [] } };
  const take = (connectionId: string | null, scopes: AccessScope[]) => {
    for (const s of scopes) {
      const allToolsDenied = s.tools.length > 0 && s.tools.every((t) => t.state === "denied");
      const keepsImpliedRead =
        connectionId === null &&
        s.scope.endsWith(":write") &&
        scopes.some(
          (other) =>
            other.scope === `${s.scope.slice(0, -6)}:read` &&
            other.state === "inherited" &&
            other.tools.some((t) => t.state === "inherited" || t.state === "granted"),
        );
      const scopeGranted = s.scope !== "" && s.state === "granted" && (!allToolsDenied || keepsImpliedRead);
      if (scopeGranted) input.scopes.push({ connectionId, scope: s.scope });
      for (const t of s.tools) {
        const ref: ToolRef = { connectionId, name: t.name };
        if (t.state === "denied") input.tools.deny.push(ref);
        else if (t.state === "granted" && !scopeGranted) input.tools.allow.push(ref);
      }
    }
  };
  take(null, access.builtins);
  for (const c of access.connectors) {
    if (c.state === "granted") input.connectors[c.connectionId] = true;
    take(c.connectionId, c.scopes);
  }
  const known = new Set(access.builtins.map((s) => key(null, s.scope)));
  for (const c of access.connectors) for (const s of c.scopes) known.add(key(c.connectionId, s.scope));
  const shown = new Set(
    access.connectors.flatMap((c) => c.scopes.flatMap((s) => s.tools.map((t) => key(c.connectionId, t.name)))),
  );
  const active = new Set(access.connectors.map((c) => c.connectionId));
  for (const g of raw) {
    // Only active connections: the server refuses grants on anything else.
    if (!g.connectionId || !active.has(g.connectionId)) continue;
    // A denial of a tool the tree leaves out now (its sign-in lacks the permission) stays for when it comes back.
    if (g.scope.startsWith("deny:")) {
      const name = g.scope.slice("deny:".length);
      if (!shown.has(key(g.connectionId, name))) input.tools.deny.push({ connectionId: g.connectionId, name });
      continue;
    }
    if (special(g.scope)) continue;
    if (!known.has(key(g.connectionId, g.scope))) input.scopes.push(g);
  }
  return input;
}

/** Replaces what a resource grants with a level (or, for `custom`, the tools it has on now). */
function apply(input: AccessInput, r: AccessResource, level: LevelState) {
  const owns = (connectionId: string | null, scope: string) =>
    r.kind === "connector"
      ? connectionId === r.connectionId && !isPrivateConnectorScope(scope)
      : connectionId === null && r.scopes.includes(scope);
  const ownedTools = new Set(r.tools.map((t) => t.name));
  const ownsTool = (t: ToolRef) =>
    r.kind === "connector"
      ? t.connectionId === r.connectionId && ownedTools.has(t.name)
      : t.connectionId === null && ownedTools.has(t.name);
  if (level === "custom") {
    // Keep it as it is, tool by tool (when "all tools" goes away).
    for (const t of r.tools) {
      if (
        t.state === "inherited" &&
        !input.tools.allow.some((x) => x.connectionId === t.connectionId && x.name === t.name)
      ) {
        input.tools.allow.push({ connectionId: t.connectionId, name: t.name });
      }
    }
    return;
  }
  if (r.connectionId) delete input.connectors[r.connectionId];
  input.scopes = input.scopes.filter((s) => !owns(s.connectionId, s.scope));
  input.tools.allow = input.tools.allow.filter((t) => !ownsTool(t));
  input.tools.deny = input.tools.deny.filter((t) => !ownsTool(t));
  const scopes =
    level === "read" ? r.readScopes : level === "write" && r.kind === "builtin" ? r.writeScopes : ([] as string[]);
  for (const scope of scopes) input.scopes.push({ connectionId: r.connectionId, scope });
  if (level === "write" && r.connectionId) input.connectors[r.connectionId] = true;
}

/**
 * The PUT body that sets some resources to a level and keeps everything
 * else (other connectors, built-ins). "All tools" is
 * spelled out per resource first, so lowering one doesn't leave it granted.
 */
export function inputWithLevels(access: AgentAccess, raw: ScopeGrant[], changes: Record<string, Level>): AccessInput {
  const input = inputFromAccess(access, raw);
  const resources = resourcesOf(access);
  const changed = resources.filter((r) => changes[r.id] !== undefined);
  if (changed.length === 0) return input;
  if (input.all) {
    input.all = false;
    for (const r of resources) {
      if (r.notInAll || changes[r.id] !== undefined) continue;
      apply(input, r, levelOf(r));
    }
  }
  for (const r of changed) apply(input, r, changes[r.id] as Level);
  return input;
}

/** How many times a save is made again on top of someone else's before the person is told. */
const SAVE_TRIES = 4;

/**
 * Reads the agent's grants fresh, applies one change to them and saves (one PUT that replaces them whole). Someone
 * who saved in between is never undone: the server refuses (`version_conflict`) and the same change is made again on
 * what the agent holds now.
 */
export async function saveAccessChange(
  api: Pick<ApiClient, "access" | "scopes">,
  orgId: string,
  agentId: string,
  change: (access: AgentAccess, raw: ScopeGrant[]) => AccessInput,
): Promise<AgentAccess> {
  for (let tries = 1; ; tries++) {
    // One after the other: the rows are never older than the version that stands for them.
    const access = await api.access.get(orgId, agentId);
    const raw = await api.scopes.get(orgId, agentId);
    const input = change(access, raw);
    try {
      return await api.access.set(orgId, agentId, access.version ? { ...input, version: access.version } : input);
    } catch (err) {
      const moved = err instanceof ApiError && err.code === "version_conflict";
      if (!moved || tries >= SAVE_TRIES) throw err;
    }
  }
}

/** Sets levels on some of the agent's resources, keeping everything else (`saveAccessChange`). */
export async function saveLevels(
  api: Pick<ApiClient, "access" | "scopes">,
  orgId: string,
  agentId: string,
  changes: Record<string, Level>,
): Promise<AgentAccess> {
  return saveAccessChange(api, orgId, agentId, (access, raw) => inputWithLevels(access, raw, changes));
}

/**
 * Sets a Google Workspace connection's Gmail level, which its own level never touches: the mailbox stays private
 * until who connected it gives it.
 */
export async function saveGmailLevel(
  api: Pick<ApiClient, "access" | "scopes">,
  orgId: string,
  agentId: string,
  connectionId: string,
  level: Level,
): Promise<AgentAccess> {
  return saveAccessChange(api, orgId, agentId, (access, raw) => {
    const input = inputFromAccess(access, raw);
    const isGmail = (t: ToolRef) => t.connectionId === connectionId && /^google_(?:\d+_)?gmail_/.test(t.name);
    const offered = access.connectors.find((c) => c.connectionId === connectionId)?.scopes.map((s) => s.scope) ?? [];
    input.scopes = input.scopes.filter((s) => s.connectionId !== connectionId || !isPrivateConnectorScope(s.scope));
    input.tools.allow = input.tools.allow.filter((t) => !isGmail(t));
    input.tools.deny = input.tools.deny.filter((t) => !isGmail(t));
    const wanted = level === "write" ? [GMAIL_READ, GMAIL_WRITE] : level === "read" ? [GMAIL_READ] : [];
    for (const scope of wanted) if (offered.includes(scope)) input.scopes.push({ connectionId, scope });
    return input;
  });
}

/** How a catalog connector's tool is used: sensitive ones always ask; `*.read` scopes only read. */
export function catalogToolClass(tool: { scope: string; sensitive: boolean }): "read" | "write" | "approval" {
  if (tool.sensitive) return "approval";
  return tool.scope.endsWith(".read") ? "read" : "write";
}
