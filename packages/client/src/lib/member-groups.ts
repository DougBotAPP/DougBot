import type { MemberPresence, OrgRole, Role } from "../api/types";
import { isRightHand } from "./right-hand-id";

interface GroupPerson {
  userId: string;
  name: string;
  role: Role;
  roleIds?: string[];
}

interface GroupAgent {
  id: string;
  name: string;
  builtin?: "right_hand" | null;
}

export type MemberRow<P, A> = { kind: "person"; person: P } | { kind: "agent"; agent: A };

export interface MemberGroup<P, A> {
  /** `owner`, `role:<id>`, `agents`, `online` or `offline`. */
  key: string;
  /** Set on a hoisted role's group: its name and mark. */
  role?: OrgRole;
  rows: MemberRow<P, A>[];
}

/** The color of a person's name in a conversation: the mark of their highest role; an owner's is the owners' mark. */
export function memberRoleColor(person: Pick<GroupPerson, "role" | "roleIds">, roles: OrgRole[]) {
  if (person.role === "owner") return "violet";
  if (!person.roleIds?.length) return undefined;
  let top: OrgRole | undefined;
  for (const role of roles) {
    if (role.kind !== "everyone" && (!top || role.position < top.position) && person.roleIds.includes(role.id))
      top = role;
  }
  return top?.color;
}

/** A person here now: online, away or busy. Offline, hidden and out of office read as offline. */
export const isConnected = (p: MemberPresence | undefined) => p === "online" || p === "away" || p === "busy";
const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);

/**
 * A channel's members as the members column lists them: the owners online, each hoisted role (top first) with the
 * online people whose highest hoisted role it is, the agents (the right hand first, then busy ones), everyone else
 * online, then offline: the people and the agents off for now (`agentOff`) by name. A person shows once; a hidden one
 * reads offline (ADR 0084). Empty groups are left out.
 */
export function memberGroups<P extends GroupPerson, A extends GroupAgent>({
  people,
  agents,
  roles,
  presenceOf,
  busy,
  agentOff = () => false,
}: {
  people: P[];
  agents: A[];
  roles: OrgRole[];
  presenceOf: (userId: string) => MemberPresence | undefined;
  busy: (agentId: string) => boolean;
  /** Out of office, held or with no AI (`isAgentOff`): under Offline. */
  agentOff?: (agentId: string) => boolean;
}): MemberGroup<P, A>[] {
  const hoisted = roles.filter((r) => r.hoist && r.kind !== "everyone").sort((a, b) => a.position - b.position);
  const owner: P[] = [];
  const byRole = new Map<string, P[]>(hoisted.map((r) => [r.id, []]));
  const online: P[] = [];
  const offline: P[] = [];
  for (const p of [...people].sort(byName)) {
    if (!isConnected(presenceOf(p.userId))) offline.push(p);
    else if (p.role === "owner") owner.push(p);
    else {
      const top = hoisted.find((r) => p.roleIds?.includes(r.id));
      (top ? (byRole.get(top.id) as P[]) : online).push(p);
    }
  }
  const away: A[] = [];
  // Right hand first, then busy within each class. Each presence lookup runs once.
  const active: [A[], A[], A[], A[]] = [[], [], [], []];
  for (const a of agents) {
    if (agentOff(a.id)) away.push(a);
    else {
      const bucket = isRightHand(a) ? (busy(a.id) ? 0 : 1) : busy(a.id) ? 2 : 3;
      active[bucket].push(a);
    }
  }
  const sortedAgents = active.flatMap((list) => list.sort(byName));
  const person = (ps: P[]) => ps.map((p): MemberRow<P, A> => ({ kind: "person", person: p }));
  const agent = (list: A[]) => list.map((a): MemberRow<P, A> => ({ kind: "agent", agent: a }));
  const named = (r: MemberRow<P, A>) => (r.kind === "person" ? r.person : r.agent);
  const groups: MemberGroup<P, A>[] = [
    { key: "owner", rows: person(owner) },
    ...hoisted.map((r) => ({ key: `role:${r.id}`, role: r, rows: person(byRole.get(r.id) ?? []) })),
    { key: "agents", rows: agent(sortedAgents) },
    { key: "online", rows: person(online) },
    {
      key: "offline",
      rows: [...person(offline), ...agent(away)].sort((a, b) => byName(named(a), named(b))),
    },
  ];
  return groups.filter((g) => g.rows.length > 0);
}

/**
 * The phone's members sheet: the agents and the people here, then everyone off for now (`off`) by name. Counts are of
 * `all`, rows of `found`: a search filters every group and keeps its count.
 */
export function sheetGroups<W extends { kind: "person" | "agent"; name: string }>(
  all: W[],
  found: W[],
  off: (w: W) => boolean,
) {
  const group = (key: "agents" | "people" | "offline") => ({ key, count: 0, rows: [] as W[] });
  const agents = group("agents"),
    people = group("people"),
    offline = group("offline");
  const home = (w: W) => (off(w) ? offline : w.kind === "agent" ? agents : people);
  for (const w of all) {
    const g = home(w);
    g.count++;
    if (all === found) g.rows.push(w);
  }
  if (all !== found) for (const w of found) home(w).rows.push(w);
  offline.rows.sort(byName);
  return [agents, people, offline];
}
