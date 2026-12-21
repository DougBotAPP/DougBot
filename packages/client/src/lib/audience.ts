import type { TFunction } from "i18next";
import type { Agent, AgentEditors, OrgSummary } from "../api/types";
import { joinNames } from "./format";
import { agentGrammar } from "./grammar";
import { can } from "./permissions";

/** Whether I can talk to it (the server's `canTalk`; absent = yes). */
export const canTalk = (agent: Pick<Agent, "canTalk"> | undefined) => agent?.canTalk !== false;

/** Whether a button may send me to its DM: I talk to agents at all, and this one answers me. */
export const mayAsk = (org: OrgSummary | null | undefined, agent: Pick<Agent, "canTalk"> | undefined) =>
  can(org, "talk_to_agents") && canTalk(agent);

/**
 * Whether I see how it works (instructions, tools and access, memory, files, usage, activity, settings): the
 * server's `seesDetails`, the same rule its routes enforce. Without it, only its public card.
 */
export const seesDetails = (agent: { seesDetails?: boolean } | undefined) => agent?.seesDetails !== false;

/** Whether its picture leads to its details: not an agent no longer in the team, nor for who sees only its public card. */
export const opensDetails = (agent: { seesDetails?: boolean; former?: unknown } | undefined) =>
  Boolean(agent) && !agent?.former && seesDetails(agent);

/**
 * Whether its DM opens for me (the server's `openDm`): it answers me, or I manage it (its composer then says why it
 * won't answer). A private agent's stays closed to who merely holds "Edit agents" and to who
 * its "Who can edit" names (ADR 0085 addendum of 2026-11-17): every row, item or button that leads to its DM asks this,
 * never `listsAgent`.
 */
export const opensDm = (agent: Pick<Agent, "canTalk" | "canManage"> | undefined) =>
  canTalk(agent) || managesAgent(agent);

/**
 * Whether my lists and pickers show the agent (the server's `listsAgentTo`, short of `listsAllAgents`): the ones whose
 * DM opens for me (`opensDm`: that answer me, or that I manage, the lock saying who they answer) and the ones whose
 * workings I edit (`canEdit`, its "Who can edit", ADR 0085 addendum of 2026-11-17). From the server's flags, so a later
 * limit per person reaches every list unchanged. A list whose rows open the DM asks `opensDm` instead: an agent I only
 * edit opens on its page, from Team.
 */
export const listsAgent = (
  _org: OrgSummary | null | undefined,
  agent: Pick<Agent, "canTalk" | "canManage" | "canEdit"> | undefined,
) => opensDm(agent) || editsAgent(agent);

/**
 * Whether Equipe, its sectors and the counts name every agent for me (the server's `listsAllAgents`), but someone
 * else's private one (`listed: false`, which the directory and `useAgents` leave out); without it the server sends them
 * only the agents whose workings I see (`listsAgentTo`): that answer me, or that I edit.
 */
export const listsAllAgents = (org: OrgSummary | null | undefined) =>
  can(org, "view_all_agents") || can(org, "manage_agents");

/**
 * The agents whose DMs my lists leave out (`hiddenDm`): the ones whose DM wouldn't open for me (`opensDm`), as the
 * sidebar's agents and the phone's conversations, whose rows open it, leave them out. An agent I only edit is no
 * exception: its workings are on its page, never in a DM it won't answer (ADR 0085 addendum of 2026-11-17).
 */
export const hiddenAgentIds = (
  _org: OrgSummary | null | undefined,
  agents: readonly Pick<Agent, "id" | "canTalk" | "canManage">[],
) => new Set(agents.filter((a) => !opensDm(a)).map((a) => a.id));

/** A DM with one of `hiddenAgents` (`hiddenAgentIds`): off the lists and their counts. */
export const hiddenDm = (d: { with: { type: string; id: string } }, hiddenAgents: ReadonlySet<string> | undefined) =>
  d.with.type === "agent" && hiddenAgents?.has(d.with.id) === true;

/**
 * Whether I manage the agent: the server's `canManage` ("Editar qualquer agente" where it reaches, ADR 0085 addendum
 * of 2026-11-17). Everything about it, its apps and their levels, budget, how much it asks, brakes and owner included.
 */
export const managesAgent = (agent: { canManage?: boolean } | null | undefined) => agent?.canManage === true;

/** Whether I edit how the agent works (the server's `canEdit`): its instructions, role, skills and routines. */
export const editsAgent = (agent: { canEdit?: boolean } | null | undefined) => agent?.canEdit === true;

/** Whether I set up and change the agent's routines (the server's `canManageRoutines`). */
export const managesRoutinesOf = (agent: { canManageRoutines?: boolean } | null | undefined) =>
  agent?.canManageRoutines === true;

/**
 * Whether I may make (or copy) a routine for the agent: I set up its routines and it answers me, since a routine asks
 * the agent on its creator's behalf (the server's `createRoutine`, ADR 0053; ADR 0085 addendum of 2026-11-17).
 */
export const createsRoutinesFor = (agent: { canManageRoutines?: boolean; canTalk?: boolean } | null | undefined) =>
  managesRoutinesOf(agent) && agent?.canTalk !== false;

/** Only the agent's owner and who manages it change who edits it (same rule as the backend). */
export const setsEditors = (agent: Pick<Agent, "ownerUserId" | "canManage">, myUserId: string) =>
  managesAgent(agent) || (agent.ownerUserId != null && agent.ownerUserId === myUserId);

/** An agent whose AI is mine to look after without being asked: my own, and one nobody answers for that I manage. */
export const looksAfter = (
  agent: { ownerUserId?: string | null; canManage?: boolean } | null | undefined,
  myUserId: string | null | undefined,
) => (agent?.ownerUserId ? agent.ownerUserId === myUserId : managesAgent(agent));

type NameOf = (id: string) => string | undefined;

/** `agent.unavailable` (my own topic): a message of mine named an agent that won't answer me, never stored. */
export interface AgentUnavailableEvent {
  type: "agent.unavailable";
  agentId: string;
  channelId: string;
  threadId: string | null;
  messageId: string;
  /** The server's English, for agents and old clients: the app words it from `code` and `params`. */
  text: string;
  /** `channel.agents_denied` (my roles, or this channel's exceptions, ADR 0134). */
  code?: string;
  params?: Record<string, unknown>;
}

export const isAgentUnavailable = (e: { type: string }): e is AgentUnavailableEvent =>
  e.type === "agent.unavailable" &&
  typeof (e as AgentUnavailableEvent).agentId === "string" &&
  typeof (e as AgentUnavailableEvent).channelId === "string";

/**
 * Why the agent I named won't answer me, in my language: my roles, or this channel's exceptions, call no agent. Who
 * the agent is never matters (docs/adr/doug-0201-agents-answer-the-whole-team.md).
 */
export const unavailableNotice = (t: TFunction): string => t("channel.perms.agentsDenied");

/*
 * "Quem pode editar" (ADR 0085, addendum of 2026-11-17): who changes how an agent works (its instructions, role, skills
 * and routines) besides who looks after it (its owner, and who manages it). Its owner or who manages it changes the
 * list (`setsEditors`).
 */

/** Its two choices: only who looks after the agent, or some people and roles too. */
export type EditorsMode = "owner" | "people";

/** "Quem pode editar" being edited: the choice, and the people and roles picked (kept while "owner" is chosen). */
export interface EditorsValue {
  mode: EditorsMode;
  userIds: string[];
  roleIds: string[];
}

/**
 * The people and roles its "Quem pode editar" names (the server's `editors`; absent, an older server: nobody). Its
 * owner always edits, so it is never one of them: a named editor who later became its owner stays in the server's
 * list, and counting them would pick "Also some people or roles" with nobody shown (ADR 0085 addendum of 2026-11-17).
 */
export const editorsOf = (agent: Pick<Agent, "editors" | "ownerUserId">): AgentEditors => ({
  userIds: (agent.editors?.userIds ?? []).filter((id) => id !== agent.ownerUserId),
  roleIds: agent.editors?.roleIds ?? [],
});

/** "people" once it names someone, else "owner". */
export const editorsMode = (e: { userIds: readonly string[]; roleIds: readonly string[] }): EditorsMode =>
  e.userIds.length > 0 || e.roleIds.length > 0 ? "people" : "owner";

/** Its "Quem pode editar" as the choice shows it. */
export function editorsValueOf(agent: Pick<Agent, "editors" | "ownerUserId">): EditorsValue {
  const e = editorsOf(agent);
  return { mode: editorsMode(e), userIds: e.userIds, roleIds: e.roleIds };
}

/** What a save sends: the people and roles under "people"; "owner" names nobody. */
export const editorsPatch = (v: EditorsValue): AgentEditors =>
  v.mode === "people" ? { userIds: v.userIds, roleIds: v.roleIds } : { userIds: [], roleIds: [] };

/**
 * "Quem pode editar" in one line: its owner, then the people and the roles it names, joined as the audience's summary
 * ("Walter, Ana e Suporte", "… e mais 2 pessoas"); naming nobody, "Só quem cuida dela". Only the names we know.
 */
export function editorsSummary(
  t: TFunction,
  agent: Pick<Agent, "name" | "ownerUserId" | "editors">,
  nameOf: NameOf,
  roleName: NameOf = () => undefined,
) {
  // Its owner always edits: named first, never twice (`editorsOf` leaves them out of the people).
  const e = editorsOf(agent);
  const known = (n: string | undefined): n is string => Boolean(n);
  const people = e.userIds.map(nameOf).filter(known);
  const roles = e.roleIds.map(roleName).filter(known);
  if (people.length === 0 && roles.length === 0) return t("editors.summary.owner", agentGrammar(agent.name));
  const owner = agent.ownerUserId ? nameOf(agent.ownerUserId) : undefined;
  const names = [...(owner ? [owner] : []), ...people, ...roles];
  if (names.length <= 3) return t("audience.summary.people", { names: joinNames(names, t) });
  const shown = names.slice(0, 2).join(", ");
  const count = names.length - 2;
  // The roles come last: only people are left over when it names none ("e mais 2 pessoas").
  if (roles.length === 0) return t("audience.summary.manyPeople", { names: shown, count });
  return t("audience.summary.many", { names: shown, count });
}
