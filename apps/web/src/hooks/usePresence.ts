import type {
  AgentStatus,
  AgentStatusLine,
  AgentWork,
  AiStatus,
  Availability,
  MemberPresence,
  MemberStatus,
  Person,
} from "@dougbot/client";
import { agentWork } from "@dougbot/client/lib/agent-work";
import { type AgentFace, agentFaceOf, agentStatusText, isAgentOff, liveLine } from "@dougbot/client/lib/presence";
import { agentWorkingIn } from "@dougbot/client/realtime/streams";
import { useQuery } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useMemo } from "react";
import { useOrg } from "@/components/org-context";
import { useStreamsStructural } from "@/realtime/live-context";
import { usePresenceRow } from "./presence-rows";

/*
 * Presence and written status (ADR 0084) for one person or one agent, read from the lists every screen shares
 * (`…/people`, `…/agent-status`, `…/ai-status`). Each face subscribes to its own row, so a change elsewhere
 * redraws only the faces it touches. Only the sidebar polls the agents' list (`useAgentStatuses`): every face doing it
 * would fetch it once per face.
 */

/** The line's emoji when its author picked none. */
export const STATUS_EMOJI = "💬";

/** What you picked, from how you appear to yourself, when the server didn't say (`Person.availability`). */
export const availabilityOf = (presence: MemberPresence | undefined): Availability =>
  presence === "away" || presence === "busy" || presence === "out" || presence === "hidden" ? presence : "auto";

/** A person's line as its emoji and words. */
export const personLine = (status: MemberStatus) => ({ emoji: status.emoji || STATUS_EMOJI, text: status.text });

export interface PersonPresence {
  presence: MemberPresence;
  status: MemberStatus | null;
  person: Person;
}

function useList<T, R>(
  options: { queryKey: readonly unknown[]; queryFn: () => Promise<T>; staleTime: number },
  select: (data: T) => R,
  enabled = true,
) {
  return useQuery({ ...options, enabled, select }).data;
}

/** A person's presence and line; null while the people load or for someone not in the workspace. */
export function usePersonPresence(userId: string | null | undefined): PersonPresence | null {
  const person = usePresenceRow(useOrg().presence.people, userId);
  if (!userId || !person) return null;
  return { presence: person.presence, status: liveLine(person.status), person };
}

// Select arrays so structural sharing keeps the same pairs across unrelated updates.
const presencesOf = (list: Person[]) => list.map((p) => [p.userId, p.presence] as const);

/** Everyone's presence in the workspace by user id (empty while the people load). */
export function usePresences(): Map<string, MemberPresence> {
  const pairs = useList(useOrg().presence.people.options, presencesOf);
  return useMemo(() => new Map(pairs), [pairs]);
}

export interface AgentShown {
  /** Its face (ADR 0084 addendum): free, at work, waiting on you, out of office or offline. */
  presence: AgentFace;
  line: AgentStatusLine | null;
  /** Its most important work for this person, a run this tab hears at work included (`agentWork`). */
  work: AgentWork | null;
  /** Its last run's end (now while one is going); null = it never worked. */
  activeAt: string | null;
  /** No AI to think with: drawn offline (ADR 0084 §3). */
  noAi: boolean;
  /** A run of its waits on a person's approval or answer: its bot asks (IDENTIDADE.md §7), AI or not. */
  waiting: boolean;
}

/** An agent's presence as the apps draw it and its line; null while the list loads. */
export function useAgentPresence(agentId: string | null | undefined): AgentShown | null {
  const workingIn = useStreamsStructural((s) => (agentId ? agentWorkingIn(s, agentId) : null));
  return useAgentPresenceIn(agentId, workingIn);
}

/** For readers already following live work. Presence always considers the whole workspace. */
export function useAgentPresenceIn(agentId: string | null | undefined, workingIn: string | null): AgentShown | null {
  const { org, presence: lists } = useOrg();
  const id = org.id ? agentId : null;
  const status = usePresenceRow(lists.statuses, id);
  const ai = usePresenceRow(lists.ai, id);
  if (!id || status === undefined) return null;
  const { presence, noAi } = agentFaceOf(status ?? undefined, ai, workingIn !== null);
  return {
    presence,
    line: noAi ? null : liveLine(status?.status),
    work: agentWork(status, workingIn ? { channelId: workingIn } : null),
    activeAt: status?.activeAt ?? null,
    noAi,
    waiting:
      status?.status?.wait === "approval" ||
      status?.status?.wait === "answer" ||
      status?.status?.kind === "waiting_approval" ||
      status?.status?.kind === "waiting_answer",
  };
}

const workingIdsOf = (list: AgentStatus[]) =>
  list
    .filter((s) => s.work?.state === "working")
    .map((s) => s.agentId)
    .sort();

/** The agents at work, workspace-wide (their work for this person, ADR 0084 addendum), from the list every face reads. */
export function useAgentsWorking(): ReadonlySet<string> {
  const { org, presence } = useOrg();
  const ids = useList(presence.statuses.options, workingIdsOf, !!org.id);
  return useMemo(() => new Set(ids), [ids]);
}

// Plain objects of only what the face reads: the query keeps the same one while those don't change (structural
// sharing skips Maps), so a poll that moves only `activeAt` doesn't redraw the whole list.
const facesById = (list: AgentStatus[]) =>
  Object.fromEntries(list.map((s) => [s.agentId, { presence: s.presence, working: s.working }]));
const aisById = (status: AiStatus) => Object.fromEntries(status.agents.map((a) => [a.agentId, a.state]));

/**
 * Whether an agent is off now (`isAgentOff`: out of office, held, or no AI) by the rule its face is drawn by
 * (`agentFaceOf`), so a list that groups by it never disagrees with its row. `working`: a run of its this tab hears.
 * Nobody is off while the list loads.
 */
export function useAgentOff(): (agentId: string, working: boolean) => boolean {
  const { org, presence } = useOrg();
  const statuses = useList(presence.statuses.options, facesById, !!org.id);
  const ais = useList(presence.ai.options, aisById, !!org.id);
  return (agentId, working) =>
    statuses !== undefined && isAgentOff(agentFaceOf(statuses[agentId], ais?.[agentId], working).presence);
}

const linesOf = (list: AgentStatus[]) => list.map((s) => [s.agentId, liveLine(s.status)] as const);

/** Every agent's line by id (ADR 0084), from the list every face reads, with no poll of its own. */
export function useAgentLines(): ReadonlyMap<string, AgentStatusLine | null> {
  const { org, presence } = useOrg();
  const pairs = useList(presence.statuses.options, linesOf, !!org.id);
  return useMemo(() => new Map(pairs), [pairs]);
}

/** An agent's line in words with its emoji, or null; `locale` words when an agent out of office is back. */
export const agentLine = (t: TFunction, line: AgentStatusLine | null, locale?: string) =>
  line ? agentStatusText(t, line, locale) : null;
