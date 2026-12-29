import type { Agent } from "@dougbot/client";
import { can, makesAgents } from "@dougbot/client/lib/permissions";
import type { ConversationRow } from "../chats/logic";
import { fold as searchFold } from "../search/logic";

const nameCollator = new Intl.Collator();

interface IndexedAgent {
  agent: Agent;
  joined: string;
  fields: string[];
}

interface IndexedPerson<P> {
  person: P;
  folded: string;
}

const agentSearchCache = new WeakMap<
  Agent,
  { name: string; role: string | null | undefined; handle: string; joined: string; fields: string[] }
>();
const agentListCache = new WeakMap<
  readonly Agent[],
  { len: number; first: Agent | undefined; last: Agent | undefined; sorted: IndexedAgent[] }
>();
const personSearchCache = new WeakMap<object, { name: string; folded: string }>();
const personListCache = new WeakMap<
  readonly object[],
  { len: number; first: unknown; last: unknown; sorted: IndexedPerson<{ userId: string; name: string }>[] }
>();

function agentSearchEntry(a: Agent): IndexedAgent {
  const cached = agentSearchCache.get(a);
  if (cached && cached.name === a.name && cached.role === a.role && cached.handle === a.handle) {
    return { agent: a, joined: cached.joined, fields: cached.fields };
  }
  const fields: string[] = [];
  if (a.name) fields.push(searchFold(a.name));
  if (a.role) fields.push(searchFold(a.role));
  if (a.handle) fields.push(searchFold(a.handle));
  const joined = fields.join("\0");
  agentSearchCache.set(a, { name: a.name, role: a.role, handle: a.handle, joined, fields });
  return { agent: a, joined, fields };
}

function sortedTalkableAgents(agents: readonly Agent[]): IndexedAgent[] {
  const len = agents.length;
  const cached = agentListCache.get(agents);
  if (cached && cached.len === len && cached.first === agents[0] && cached.last === agents[len - 1]) {
    return cached.sorted;
  }
  const sorted: IndexedAgent[] = [];
  for (let i = 0; i < len; i++) {
    const a = agents[i] as Agent;
    if (a.canTalk === false) continue;
    sorted.push(agentSearchEntry(a));
  }
  sorted.sort((a, b) => nameCollator.compare(a.agent.name, b.agent.name));
  agentListCache.set(agents, { len, first: agents[0], last: agents[len - 1], sorted });
  return sorted;
}

function personFoldedName(p: { name: string }): string {
  const cached = personSearchCache.get(p);
  if (cached && cached.name === p.name) return cached.folded;
  const folded = p.name ? searchFold(p.name) : "";
  personSearchCache.set(p, { name: p.name, folded });
  return folded;
}

function sortedPeopleArray<P extends { userId: string; name: string }>(people: readonly P[]): IndexedPerson<P>[] {
  const len = people.length;
  const cached = personListCache.get(people);
  if (cached && cached.len === len && cached.first === people[0] && cached.last === people[len - 1]) {
    return cached.sorted as IndexedPerson<P>[];
  }
  const sorted = new Array<IndexedPerson<P>>(len);
  for (let i = 0; i < len; i++) {
    const p = people[i] as P;
    sorted[i] = { person: p, folded: personFoldedName(p) };
  }
  sorted.sort((a, b) => nameCollator.compare(a.person.name, b.person.name));
  personListCache.set(people, { len, first: people[0], last: people[len - 1], sorted });
  return sorted;
}

/**
 * The pure part of "New" (the "+" of the tabs): the agents in its row, who its search finds, what its "Create" list
 * offers, and the name suggested for a new agent.
 */

/**
 * The agents in "New"'s row, the one you talked to last first: agents with a direct conversation, newest first, then
 * the rest by name. Agents that don't talk to you are left out.
 */
export function askTargets(agents: readonly Agent[], rows: readonly ConversationRow[]): Agent[] {
  const lastAt = new Map<string, string>();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i] as ConversationRow;
    if (r.kind !== "dm" || r.with.type !== "agent" || !r.at) continue;
    const prev = lastAt.get(r.with.id);
    if (!prev || r.at > prev) lastAt.set(r.with.id, r.at);
  }
  const indexed = sortedTalkableAgents(agents);
  const talked: { agent: Agent; at: string }[] = [];
  const rest: Agent[] = [];
  for (let i = 0; i < indexed.length; i++) {
    const a = (indexed[i] as IndexedAgent).agent;
    const at = lastAt.get(a.id);
    if (at) talked.push({ agent: a, at });
    else rest.push(a);
  }
  talked.sort((a, b) => (b.at > a.at ? 1 : b.at < a.at ? -1 : 0));
  const out = new Array<Agent>(talked.length + rest.length);
  for (let i = 0; i < talked.length; i++) out[i] = (talked[i] as { agent: Agent }).agent;
  for (let i = 0; i < rest.length; i++) out[talked.length + i] = rest[i] as Agent;
  return out;
}

/**
 * Who a conversation can start with, for the words typed ("Chat with…", in "New" and in its own sheet): the agents
 * that talk to you (by name, role or handle) and the other people (by name), each by name. No words: everyone.
 */
export function chatMatches<P extends { userId: string; name: string }>(
  q: string,
  agents: readonly Agent[],
  people: Iterable<P>,
  meId: string | null | undefined,
): { agents: Agent[]; people: P[] } {
  const needle = searchFold(q);
  const hasNull = needle.includes("\0");
  const indexedAgents = sortedTalkableAgents(agents);
  const matchedAgents: Agent[] = [];
  for (let i = 0; i < indexedAgents.length; i++) {
    const entry = indexedAgents[i] as IndexedAgent;
    if (needle) {
      if (hasNull) {
        let hit = false;
        for (let j = 0; j < entry.fields.length; j++) {
          if ((entry.fields[j] as string).includes(needle)) {
            hit = true;
            break;
          }
        }
        if (!hit) continue;
      } else if (!entry.joined.includes(needle)) {
        continue;
      }
    }
    matchedAgents.push(entry.agent);
  }

  const matchedPeople: P[] = [];
  if (Array.isArray(people)) {
    const indexedPeople = sortedPeopleArray(people as readonly P[]);
    for (let i = 0; i < indexedPeople.length; i++) {
      const entry = indexedPeople[i] as IndexedPerson<P>;
      if (entry.person.userId === meId) continue;
      if (needle && !entry.folded.includes(needle)) continue;
      matchedPeople.push(entry.person);
    }
  } else {
    for (const p of people) {
      if (p.userId === meId) continue;
      if (needle && !personFoldedName(p).includes(needle)) continue;
      matchedPeople.push(p);
    }
    matchedPeople.sort((a, b) => nameCollator.compare(a.name, b.name));
  }

  return { agents: matchedAgents, people: matchedPeople };
}

/**
 * What "New" offers to start, in its order; `invite` is a list of its own at the end. A conversation is not here:
 * the search on top already starts one.
 */
export type CreateItem =
  | "agent"
  | "channel"
  | "task"
  | "routine"
  | "wiki"
  | "spreadsheet"
  | "slides"
  | "canvas"
  | "invite";

const CREATE_ORDER: readonly CreateItem[] = [
  "agent",
  "channel",
  "task",
  "routine",
  "wiki",
  "spreadsheet",
  "slides",
  "canvas",
  "invite",
];

/**
 * Whether this person may start `item`, as the server checks it (ADR 0085): an agent (`create_agents`, and none while
 * the workspace is being deleted, as on the web), a channel (`create_channels`), a task (`post`), a routine
 * (`createsRoutines`: some agent whose routines they set up and that answers them, ADR 0085 addendum of 2026-11-17), a
 * wiki page (`edit_wiki`), a spreadsheet, a presentation or a canvas in the Drive (`upload_files`, as any file there,
 * ADR 0196) and invitations (`invite_people`).
 */
export function mayCreate(
  org: { permissions?: readonly string[]; deletion?: unknown } | null | undefined,
  item: CreateItem,
  { createsRoutines = false }: { createsRoutines?: boolean } = {},
): boolean {
  const allowed: Record<CreateItem, boolean> = {
    agent: makesAgents(org),
    channel: can(org, "create_channels"),
    task: can(org, "post"),
    routine: createsRoutines,
    wiki: can(org, "edit_wiki"),
    spreadsheet: can(org, "upload_files"),
    slides: can(org, "upload_files"),
    canvas: can(org, "upload_files"),
    invite: can(org, "invite_people"),
  };
  return allowed[item];
}

/** What this person may start from "New". */
export function createItems(
  org: { permissions?: readonly string[]; deletion?: unknown } | null | undefined,
  { createsRoutines }: { createsRoutines: boolean },
): CreateItem[] {
  return CREATE_ORDER.filter((item) => mayCreate(org, item, { createsRoutines }));
}

/** Names offered for a new agent (short, friendly, easy to call). */
export const AGENT_NAMES = ["Lu", "Nina", "Theo", "Iris", "Ada", "Otto", "Clara", "Bento", "Dora", "Rui"] as const;

const fold = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").trim().toLowerCase();

/** The name suggested for a new agent: the first of `pool` nobody uses yet, else the first with a number. */
export function suggestAgentName(taken: readonly string[], pool: readonly string[] = AGENT_NAMES): string {
  const used = new Set(taken.map(fold));
  const free = pool.find((n) => !used.has(fold(n)));
  if (free) return free;
  const base = pool[0] ?? "Agente";
  for (let i = 2; ; i++) if (!used.has(fold(`${base} ${i}`))) return `${base} ${i}`;
}
