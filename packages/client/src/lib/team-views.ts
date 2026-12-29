import { MAX_LINE_DEPTH, reportingLines } from "@dougbot/tokens/reporting";
import type { AgentGroup, AgentLineChange, TeamAgent } from "../api/types";
import { groupOf } from "./agent-groups";

/**
 * Equipe's views (ADR 0148): the list's filters and sort, the org chart's columns and the team map's columns, from
 * what `useTeam` and `useAgentGroups` return. The web and the phone draw the same ones.
 */

export type TeamFilter = "all" | "mine" | "working" | "waiting" | "noOwner";
export type TeamSort = "name" | "role" | "sector" | "owner";

/** The agents a filter and a search (name, handle, role or a channel's name) leave, in the team's order. */
export function filterTeam(
  agents: readonly TeamAgent[],
  opts: {
    filter: TeamFilter;
    q: string;
    meId: string;
    /** Agents with a request waiting for me (`waiting`). */
    waitingIds?: ReadonlySet<string>;
    channelName?: (id: string) => string | undefined;
  },
): TeamAgent[] {
  const q = opts.q.trim().toLowerCase();
  return agents.filter((a) => {
    if (opts.filter === "mine" && a.ownerUserId !== opts.meId) return false;
    if (opts.filter === "working" && !a.busy) return false;
    if (opts.filter === "waiting" && !opts.waitingIds?.has(a.id)) return false;
    if (opts.filter === "noOwner" && a.ownerUserId) return false;
    if (!q) return true;
    const words = [a.name, a.handle, a.role, ...(a.channelIds ?? []).map((id) => opts.channelName?.(id) ?? "")];
    return words.some((w) => w.toLowerCase().includes(q));
  });
}

/** Sorted by a column, ties by name; an empty value goes last either way. */
export function sortTeam(
  agents: readonly TeamAgent[],
  by: TeamSort,
  desc: boolean,
  names: { sector: (agentId: string) => string; owner: (userId: string | null) => string },
): TeamAgent[] {
  const value = (a: TeamAgent) =>
    by === "name" ? a.name : by === "role" ? a.role : by === "sector" ? names.sector(a.id) : names.owner(a.ownerUserId);
  return [...agents].sort((a, b) => {
    const x = value(a);
    const y = value(b);
    if (!x !== !y) return x ? -1 : 1;
    const c = x.localeCompare(y) * (desc ? -1 : 1);
    return c || a.name.localeCompare(b.name);
  });
}

/** The agent `agent` reports to (Responde a), when it is still on the team; else null. */
export function supervisorOf<A extends Pick<TeamAgent, "id" | "reportsToAgentId">>(agent: A, agents: readonly A[]) {
  const id = agent.reportsToAgentId;
  return id && id !== agent.id ? (agents.find((a) => a.id === id) ?? null) : null;
}

/** The agents that report to `agentId` directly, in the team's order. */
export const reportsOf = <A extends Pick<TeamAgent, "id" | "reportsToAgentId">>(
  agentId: string,
  agents: readonly A[],
) => agents.filter((a) => a.reportsToAgentId === agentId && a.id !== agentId);

/** The top of an agent's line: itself when it reports to no agent. */
export function lineTop<A extends Pick<TeamAgent, "id" | "reportsToAgentId">>(agent: A, agents: readonly A[]) {
  return topOf(agent, (a) => supervisorOf(a, agents), new Map());
}

// Memoize whole lines. A cycle has no supervisor at its top, so each cycle member starts its own branch.
function topOf<A extends { id: string }>(agent: A, parent: (a: A) => A | null | undefined, tops: Map<string, A>): A {
  if (tops.has(agent.id)) return tops.get(agent.id) as A;
  const path = new Set<A>();
  let at = agent;
  while (!tops.has(at.id)) {
    if (path.has(at)) {
      let cycle = false;
      for (const row of path) {
        if (row === at) cycle = true;
        if (cycle) tops.set(row.id, row);
      }
      break;
    }
    path.add(at);
    const up = parent(at);
    if (!up) break;
    at = up;
  }
  const top = tops.get(at.id) ?? at;
  for (const row of path) if (!tops.has(row.id)) tops.set(row.id, top);
  return top;
}

/**
 * Who an agent reports to among people on the org chart: its line's top agent's owner, else that agent's setor's lead;
 * null for neither (or one who left).
 */
export function reportsTo(
  agent: TeamAgent,
  groups: readonly AgentGroup[],
  members: ReadonlySet<string>,
  agents: readonly TeamAgent[] = [],
) {
  const top = lineTop(agent, agents);
  return personFor(top, members, groupOf(groups, top.id)?.leadUserId);
}

function personFor(top: TeamAgent, members: ReadonlySet<string>, lead: string | null | undefined) {
  if (top.ownerUserId && members.has(top.ownerUserId)) return top.ownerUserId;
  return lead && members.has(lead) ? lead : null;
}

/** An agent on the chart with the agents that report to it under it, all the way down. */
export interface ChartNode {
  agent: TeamAgent;
  reports: ChartNode[];
}

/** How many agents report to a node, all the way down ("4 agentes"). */
export const lineSize = (node: ChartNode): number => node.reports.reduce((n, r) => n + 1 + lineSize(r), 0);

export type ChartLayout = "grid" | "horizontal";

export const CHART_ZOOM_MIN = 0.6;
export const CHART_ZOOM_MAX = 1.3;
export const CHART_ZOOM_STEP = 0.1;
export const CHART_ZOOM_DEFAULT = 1;

/** Steps the org chart's zoom and clamps it inside the readable 60%..130% band. */
export function stepChartZoom(current: number, delta: number): number {
  const next = Math.round((current + delta) * 10) / 10;
  return Math.min(CHART_ZOOM_MAX, Math.max(CHART_ZOOM_MIN, next));
}

export const personBranchId = (personId: string | null) => `person:${personId ?? "none"}`;
export const agentBranchId = (agentId: string) => `agent:${agentId}`;

/**
 * Branch ids folded by "Collapse all" on the org chart: every supervisor line, plus each person branch when more than
 * one person owns agents (in a single-owner workspace, keeping the sole person open leaves top-level agents visible).
 */
export function chartCollapsibleIds(
  columns: readonly { personId: string | null; agents: readonly TeamAgent[]; nodes: readonly ChartNode[] }[],
): string[] {
  const ids: string[] = [];
  const walk = (node: ChartNode) => {
    if (node.reports.length > 0) {
      ids.push(agentBranchId(node.agent.id));
      for (const r of node.reports) walk(r);
    }
  };
  if (columns.length > 1) {
    for (const c of columns) if (c.agents.length > 0) ids.push(personBranchId(c.personId));
  }
  for (const c of columns) for (const n of c.nodes) walk(n);
  return ids;
}

/**
 * The org chart by person: one column per person someone reports to, in the order their first agent was made, and
 * the agents with nobody last (`personId` null). A supervisor sits in its person's column with its reports under it
 * (`nodes`); `agents` is every agent of the column, flat. `skip` leaves agents out (the right hand, drawn on its own).
 */
export function chartByPerson(
  agents: readonly TeamAgent[],
  groups: readonly AgentGroup[],
  members: ReadonlySet<string>,
  skip: (a: TeamAgent) => boolean = () => false,
): { personId: string | null; agents: TeamAgent[]; nodes: ChartNode[] }[] {
  const nodes = new Map<string, ChartNode>();
  for (const agent of agents) if (!skip(agent) && !nodes.has(agent.id)) nodes.set(agent.id, { agent, reports: [] });
  const leads = new Map<string, string | null | undefined>();
  for (const group of groups) for (const id of group.agentIds) if (!leads.has(id)) leads.set(id, group.leadUserId);
  const tops = new Map<string, TeamAgent>();
  const parent = (a: TeamAgent) => (a.reportsToAgentId ? nodes.get(a.reportsToAgentId) : undefined);
  const supervisor = (a: TeamAgent) => parent(a)?.agent;
  const columns = new Map<string | null, { personId: string | null; agents: TeamAgent[]; nodes: ChartNode[] }>();
  for (const node of nodes.values()) {
    const top = topOf(node.agent, supervisor, tops);
    const personId = personFor(top, members, leads.get(top.id));
    let column = columns.get(personId);
    if (!column) {
      column = { personId, agents: [], nodes: [] };
      columns.set(personId, column);
    }
    column.agents.push(node.agent);
    if (top === node.agent) column.nodes.push(node);
    else parent(node.agent)?.reports.push(node);
  }
  const none = columns.get(null);
  columns.delete(null);
  return none ? [...columns.values(), none] : [...columns.values()];
}

/** The agents others report to, in the team's order: the Mapa's band. */
export function supervisors(agents: readonly TeamAgent[]) {
  const ids = new Set<string>();
  for (const a of agents) if (a.reportsToAgentId && a.id !== a.reportsToAgentId) ids.add(a.reportsToAgentId);
  return agents.filter((a) => ids.has(a.id));
}

/** The one agent every one of `agents` reports to (a Mapa column's or a setor's face), else null. */
export function sharedSupervisor(agents: readonly TeamAgent[], team: readonly TeamAgent[]) {
  const ids = new Set(agents.map((a) => a.reportsToAgentId ?? null));
  const [only] = ids;
  return ids.size === 1 && only ? (team.find((a) => a.id === only) ?? null) : null;
}

function sectorAgents(group: AgentGroup, team: readonly TeamAgent[]) {
  const byId = new Map(team.map((a) => [a.id, a]));
  return group.agentIds.flatMap((id) => byId.get(id) ?? []);
}

/**
 * A setor's supervisor (its "Supervisor" row): the agent most of its agents report to, and how many of the others
 * (not the supervisor itself) don't, for "1 agente sem supervisor · Aplicar". Null when none of them reports to one.
 */
export function sectorSupervisor(group: AgentGroup, team: readonly TeamAgent[]) {
  const mine = sectorAgents(group, team);
  const count = new Map<string, number>();
  for (const a of mine) if (a.reportsToAgentId) count.set(a.reportsToAgentId, (count.get(a.reportsToAgentId) ?? 0) + 1);
  const [top] = [...count].sort((x, y) => y[1] - x[1]);
  const supervisor = top ? team.find((a) => a.id === top[0]) : undefined;
  if (!supervisor) return null;
  const off = mine.filter((a) => a.id !== supervisor.id && a.reportsToAgentId !== supervisor.id);
  return { supervisor, off };
}

/**
 * The changes that make every agent of a setor report to `supervisorId` (the supervisor itself left as it is), or that
 * clear the ones reporting to `clearOf` (`supervisorId` null).
 */
export function sectorLineChanges(
  group: AgentGroup,
  team: readonly TeamAgent[],
  supervisorId: string | null,
  clearOf?: string,
) {
  const mine = sectorAgents(group, team);
  return supervisorId
    ? mine
        .filter((a) => a.id !== supervisorId && a.reportsToAgentId !== supervisorId)
        .map((a) => ({ agentId: a.id, reportsToAgentId: supervisorId }))
    : mine
        .filter((a) => clearOf !== undefined && a.reportsToAgentId === clearOf)
        .map((a) => ({ agentId: a.id, reportsToAgentId: null }));
}

/**
 * Whether Undo may put `previous` back (what a change of lines answered, the same call undoing it): each agent goes
 * back under nobody or under an agent I manage (`canManage`). The server's `setReportsTo` refuses putting an agent under
 * one I don't manage, since that changes the supervisor too (ADR 0085 addendum of 2026-11-17), so moving an agent away
 * from such a supervisor offers no Undo; the agents moved are mine to move, or the change was refused.
 */
export function mayUndoLines(
  previous: readonly AgentLineChange[],
  agents: readonly Pick<TeamAgent, "id" | "canManage">[],
) {
  const managed = new Set(agents.filter((a) => a.canManage === true).map((a) => a.id));
  return previous.every((p) => p.reportsToAgentId === null || managed.has(p.reportsToAgentId));
}

export { MAX_LINE_DEPTH as MAX_LINE };

/** Reuse the same graph for all targets in a picker or drag. The server checks permissions and the graph again. */
export function reportingTargets(agents: readonly Pick<TeamAgent, "id" | "reportsToAgentId">[], agentId: string) {
  const check = reportingLines(agents).check(agentId);
  return (to: string) => check(to) === null;
}

export function mayReportTo(
  agents: readonly Pick<TeamAgent, "id" | "reportsToAgentId">[],
  agentId: string,
  to: string,
) {
  return reportingTargets(agents, agentId)(to);
}

/**
 * The team map's columns: one per channel with agents in it, in `channelOrder` (the sidebar's), an agent in every
 * channel it is in; then the agents in none (`channelId` null). Channels the viewer doesn't know are left out.
 */
export function mapColumns(
  agents: readonly TeamAgent[],
  channelOrder: readonly string[],
  skip: (a: TeamAgent) => boolean = () => false,
): { channelId: string | null; agents: TeamAgent[] }[] {
  const known = new Map(channelOrder.map((id) => [id, [] as TeamAgent[]]));
  const nowhere: TeamAgent[] = [];
  for (const a of agents) {
    if (skip(a)) continue;
    let placed = false;
    for (const id of new Set(a.channelIds)) {
      const column = known.get(id);
      if (!column) continue;
      column.push(a);
      placed = true;
    }
    if (!placed) nowhere.push(a);
  }
  const columns = channelOrder.flatMap((channelId) => {
    const list = known.get(channelId);
    return list?.length ? [{ channelId, agents: list }] : [];
  });
  return nowhere.length ? [...columns, { channelId: null, agents: nowhere }] : columns;
}

const foldSearch = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();

/** Sentinel value for filtering agents that do not belong to any setor on the team map. */
export const NO_SECTOR_FILTER = "none";

/**
 * Filters agents for the team map by optional setor (`sectorId`: null = all, `"none"` = agents outside any setor,
 * or a group's id) and a case/diacritic-insensitive search across name, handle, role and channel names.
 */
export function filterMapAgents(
  agents: readonly TeamAgent[],
  opts: {
    q: string;
    sectorId: string | null;
    groups: readonly AgentGroup[];
    channelName?: (id: string) => string | undefined;
  },
): TeamAgent[] {
  const q = foldSearch(opts.q.trim());
  const sectorAgents =
    opts.sectorId && opts.sectorId !== NO_SECTOR_FILTER
      ? new Set(opts.groups.find((g) => g.id === opts.sectorId)?.agentIds ?? [])
      : null;
  const groupedAgents = opts.sectorId === NO_SECTOR_FILTER ? new Set(opts.groups.flatMap((g) => g.agentIds)) : null;
  return agents.filter((a) => {
    if (sectorAgents && !sectorAgents.has(a.id)) return false;
    if (groupedAgents?.has(a.id)) return false;
    if (!q) return true;
    const words = [a.name, a.handle, a.role, ...(a.channelIds ?? []).map((id) => opts.channelName?.(id) ?? "")];
    return words.some((w) => foldSearch(w).includes(q));
  });
}

/**
 * A setor's people and channels: its lead, its substitute and its agents' owners (each once, in that order), and the
 * channels its agents are in (in the team's order of first appearance).
 */
export function sectorReach(group: AgentGroup, agents: readonly TeamAgent[]) {
  const mine = sectorAgents(group, agents);
  const people = [
    ...new Set(
      [group.leadUserId, group.backupUserId, ...mine.map((a) => a.ownerUserId)].filter((id): id is string => !!id),
    ),
  ];
  const channelIds = [...new Set(mine.flatMap((a) => a.channelIds ?? []))];
  return { agents: mine, people, channelIds };
}

/** What an empty Setores says: what they give to who can create one, who does to who can't. */
export const noSectorsCopy = (arranges: boolean) =>
  arranges
    ? ({ title: "team.sectors.emptyTitle", text: "team.sectors.empty" } as const)
    : ({ title: "team.sectors.emptyViewerTitle", text: "team.sectors.emptyViewer" } as const);

/** What a setor is missing, as a word the apps translate: no lead first, then no substitute; null when covered. */
export const sectorGap = (group: AgentGroup): "noLead" | "noBackup" | null =>
  !group.leadUserId ? "noLead" : !group.backupUserId ? "noBackup" : null;
