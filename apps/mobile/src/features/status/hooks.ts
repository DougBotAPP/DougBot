import {
  type AgentStatus,
  type AgentWork,
  type Channel,
  type MemberPresence,
  type MemberStatus,
  type Person,
  useAgentStatuses,
  useAiStatus,
  useChannels,
  usePeople,
} from "@dougbot/client";
import { WORK_TICK_MS, type WorkLine, workDetail, workLine } from "@dougbot/client/lib/agent-work";
import { lowerFirst } from "@dougbot/client/lib/format";
import { aiStateOf } from "@dougbot/client/lib/no-ai";
import {
  type AgentFace,
  agentFaceOf,
  agentFaceWord,
  agentPresenceShown,
  agentStatusText,
  agentWhyKey,
  clearsText,
  isOutOfOffice,
  type LIMIT_ICON,
} from "@dougbot/client/lib/presence";
import type { TFunction } from "i18next";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { AppState } from "react-native";
import { createClockHub, useDirectory, useMeId, useOrgId } from "../shared/hooks";
import { lineText, personLine } from "./logic";

/**
 * Who is how (ADR 0084): people's presence and line (`GET …/people`) and agents' (`GET …/agent-status`, an agent
 * with no AI drawn offline). The lists refetch on `member.status` / `agent.status` (`applyWorkspaceEvent`); the
 * agents' also every 30 seconds while something shows them.
 */
export interface PresenceOf {
  /** A person's presence and line; null while the people load or for someone not in them. */
  person: (userId: string) => { presence: MemberPresence; status: MemberStatus | null } | null;
  /** An agent's presence as drawn, its line in words and its row; null while the statuses load. */
  agent: (agentId: string) => AgentShown | null;
}

export interface AgentShown {
  /** Its face (ADR 0084 addendum): free, at work, waiting on you, out of office or offline. */
  presence: AgentFace;
  /** Its most important work for this person, with where it shows when they read it. */
  work: AgentWork | null;
  /** What it says it does, worded ("🛠️ Deploy da v2"); null: no line. */
  line: { emoji: string | null; icon?: typeof LIMIT_ICON; text: string } | null;
  status: AgentStatus | undefined;
  noAi: boolean;
}

type PresenceInputs = [
  orgId: string,
  people: ReturnType<typeof usePeople>["data"],
  agents: ReturnType<typeof useAgentStatuses>["data"],
  ai: ReturnType<typeof useAiStatus>["data"],
  t: TFunction,
  language: string,
];

const presences = new Map<string, { inputs: PresenceInputs; presence: PresenceOf }>();

const personMapCache = new WeakMap<readonly Person[], Map<string, Person>>();
function personMapOf(people: readonly Person[] | undefined): Map<string, Person> | null {
  if (!people) return null;
  let map = personMapCache.get(people);
  if (!map) {
    map = new Map(people.map((p) => [p.userId, p]));
    personMapCache.set(people, map);
  }
  return map;
}

const channelNameMapCache = new WeakMap<readonly Channel[], Map<string, string>>();
function channelNameMapOf(channels: readonly Channel[] | undefined): Map<string, string> | null {
  if (!channels) return null;
  let map = channelNameMapCache.get(channels);
  if (!map) {
    map = new Map(channels.map((c) => [c.id, c.name]));
    channelNameMapCache.set(channels, map);
  }
  return map;
}

const workClock = createClockHub({
  now: () => Date.now(),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (timer) => clearInterval(timer as ReturnType<typeof setInterval>),
  active: () => AppState.currentState === "active",
  watchActive: (listener) => {
    AppState.addEventListener("change", (state) => listener(state === "active"));
  },
});

const noop = () => {};
const idleNow = () => 0;

function buildPresence([, peopleData, agentsData, aiData, t, language]: PresenceInputs): PresenceOf {
  const byUser = personMapOf(peopleData);
  const byAgent = new Map((agentsData ?? []).map((a) => [a.agentId, a]));
  return {
    person: (userId) => {
      const p = byUser?.get(userId);
      return p ? { presence: p.presence, status: p.status } : null;
    },
    agent: (agentId) => {
      if (!agentsData) return null;
      const status = byAgent.get(agentId);
      const { presence, noAi } = agentFaceOf(status, aiStateOf(aiData, agentId));
      // Without an AI it does nothing: no line either.
      const line = !noAi && status?.status ? agentStatusText(t, status.status, language) : null;
      return { presence, work: status?.work ?? null, line, status, noAi };
    },
  };
}

/**
 * One `PresenceOf` per workspace and data: mirrors `directoryOf` so every row and face in a scrolling list shares
 * the same lookup maps without rebuilding `Map`s on every mount or recycle.
 */
export function presenceOf(...inputs: PresenceInputs): PresenceOf {
  const kept = presences.get(inputs[0]);
  if (kept?.inputs.every((value, i) => value === inputs[i])) return kept.presence;
  const presence = buildPresence(inputs);
  presences.set(inputs[0], { inputs, presence });
  return presence;
}

export function usePresenceOf(): PresenceOf {
  const orgId = useOrgId();
  const { t, i18n } = useTranslation();
  const people = usePeople(orgId);
  const agents = useAgentStatuses(orgId);
  const ai = useAiStatus(orgId);
  return useMemo(
    () => presenceOf(orgId, people.data, agents.data, ai.data, t, i18n.language),
    [orgId, people.data, agents.data, ai.data, t, i18n.language],
  );
}

/**
 * An agent's work for this person in a list's words (ADR 0084 addendum of 2026-11-13): "ajudando a Ada · 22 min",
 * "#vendas", "aqui" (in `here`), "esperando você", ticking once a minute; null with none. The web's lists say the same.
 */
export function useAgentWorkLine(agentId: string | null | undefined, here?: string | null): WorkLine | null {
  const { t, i18n } = useTranslation();
  const orgId = useOrgId();
  const dir = useDirectory();
  const channels = useChannels(orgId).data;
  const work = usePresenceOf().agent(agentId ?? "")?.work ?? null;
  const active = Boolean(agentId && work);
  const subscribe = useCallback(
    (listener: () => void) => (active ? workClock.subscribe(WORK_TICK_MS, listener) : noop),
    [active],
  );
  const read = useCallback(() => (active ? workClock.read(WORK_TICK_MS) : 0), [active]);
  const now = useSyncExternalStore(subscribe, read, idleNow);
  const channelNames = channelNameMapOf(channels);
  return active
    ? workLine(
        t,
        i18n.language,
        work,
        {
          agentName: (id) => dir.agentById.get(id)?.name,
          channelName: (id) => channelNames?.get(id),
          here: here ?? null,
        },
        now,
      )
    : null;
}

/** Your own row in the people: your presence as you see it (hidden stays hidden) and your line. */
export function useMyPerson(): Person | undefined {
  const orgId = useOrgId();
  const meId = useMeId();
  const people = usePeople(orgId);
  return meId ? personMapOf(people.data)?.get(meId) : undefined;
}

/**
 * The quiet line of a DM's pill (ADR 0084): an agent's presence and what it does (its line, else `doing` from its
 * live run, else `rest`: its role); a person's line with when it clears, else their presence. Undefined while
 * their presence is unknown (`rest` then, for an agent).
 */
export function useDmStatusLine(
  who: { type: string; id: string } | null,
  doing: string | null | undefined,
  rest: string | undefined,
): string | undefined {
  const { t, i18n } = useTranslation();
  const of = usePresenceOf();
  if (!who) return undefined;
  if (who.type === "agent") {
    const a = of.agent(who.id);
    if (!a) return doing ?? rest;
    // Its run here is at work before the list's next read says so.
    const presence = doing ? agentPresenceShown(a.status, true, true) : a.presence;
    return [agentFaceWord(t, presence), a.line ? lineText(a.line) : (doing ?? rest)].filter(Boolean).join(" · ");
  }
  const p = of.person(who.id);
  if (!p) return undefined;
  return p.status ? personLine(t, i18n.language || "en", p.status) : t(`presence.${p.presence}`);
}

export interface AgentProfileStatus {
  presence: AgentFace;
  /** "Trabalhando · ajudando a Ada", "Esperando você · sua aprovação", "Disponível". */
  line: string;
  /** Its line in full, with who wrote it; null: none. */
  card: { emoji: string | null; icon?: typeof LIMIT_ICON; text: string; note: string } | null;
  /** Out of office with conversations waiting for it (ADR 0118): how many, its queue's way in. */
  waiting: number;
}

/**
 * An agent's presence on its profile (ADR 0084 and its addendum): the badge's face, a line with why ("Trabalhando ·
 * ajudando a Ada", "Esperando você · sua aprovação", "Disponível", "Offline · Sem IA conectada") and its status for the
 * card: the line, and who wrote it (its own, with when it clears) or that it is what it does now. Null while the
 * statuses load.
 */
export function useAgentProfileStatus(agentId: string, name: string): AgentProfileStatus | null {
  const { t, i18n } = useTranslation();
  const orgId = useOrgId();
  const dir = useDirectory();
  const channels = useChannels(orgId).data;
  const shown = usePresenceOf().agent(agentId);
  if (!shown) return null;
  const key = agentWhyKey(shown.presence, shown.noAi);
  const channelNames = channelNameMapOf(channels);
  const why = key
    ? t(`presence.agentWhy.${key}`)
    : workDetail(
        t,
        shown.work,
        {
          agentName: (id) => dir.agentById.get(id)?.name,
          channelName: (id) => channelNames?.get(id),
        },
        i18n.language,
      );
  const own = shown.status?.status;
  const until = own?.until ?? null;
  const note = !own
    ? ""
    : own.by !== "self"
      ? t("presence.byAuto")
      : until
        ? t("mobile.status.bySelfUntil", {
            name,
            when: lowerFirst(clearsText(t, i18n.language || "en", until), i18n.language),
          })
        : t("presence.bySelf", { name });
  return {
    presence: shown.presence,
    line: [agentFaceWord(t, shown.presence), why].filter(Boolean).join(" · "),
    card: shown.line ? { ...shown.line, note } : null,
    waiting: own && isOutOfOffice(own) ? (own.count ?? 0) : 0,
  };
}

/** A person's or an agent's presence in a word ("Ocupado"); undefined while unknown or without `who`. */
export function usePresenceWord(who: { type: string; id: string } | null): string | undefined {
  const { t } = useTranslation();
  const of = usePresenceOf();
  if (!who) return undefined;
  if (who.type === "agent") {
    const face = of.agent(who.id)?.presence;
    return face ? agentFaceWord(t, face) : undefined;
  }
  const presence = of.person(who.id)?.presence;
  return presence ? t(`presence.${presence}`) : undefined;
}
