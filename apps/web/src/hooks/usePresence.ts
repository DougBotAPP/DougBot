import type {
  AgentStatus,
  AgentStatusLine,
  AgentWork,
  AiStatus,
  ApiClient,
  Availability,
  MemberPresence,
  MemberStatus,
  Person,
} from "@dougbot/client";
import { keys, useApi } from "@dougbot/client/boot";
import { agentWork } from "@dougbot/client/lib/agent-work";
import { type AgentFace, agentFaceOf, agentStatusText, isAgentOff, liveLine } from "@dougbot/client/lib/presence";
import { agentStateIn, agentWorkingIn } from "@dougbot/client/realtime/streams";
import { type QueryClient, QueryObserver, useQueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import { useOrg } from "@/components/org-context";
import { useStreamsStructural } from "@/realtime/live-context";

/*
 * Presence and written status (ADR 0084) for one person or one agent, read from the lists every screen shares
 * (`…/people`, `…/agent-status`, `…/ai-status`). One shared `PresenceStore` per `(QueryClient, ApiClient, orgId)` holds
 * at most three `QueryObserver`s total and fans out updates only to the listeners whose entity actually changed,
 * keeping snapshots `Object.is`-stable for `useSyncExternalStore`. Only the sidebar polls the agents' list
 * (`useAgentStatuses`): every face doing it would fetch it once per face.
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

type AiAgentState = AiStatus["agents"][number]["state"];
type FaceSnap = Pick<AgentStatus, "presence" | "working">;

interface AgentRawSnapshot {
  status: AgentStatus | null;
  ai: AiAgentState | null;
}

const EMPTY_PRESENCES = new Map<string, MemberPresence>();
const EMPTY_WORKING: ReadonlySet<string> = new Set();
const NO_LINES: ReadonlyMap<string, AgentStatusLine | null> = new Map();
const NO_AGENT_OFF: (agentId: string, working: boolean) => boolean = () => false;
const NOOP_UNSUB = () => {};
const NOOP_SUBSCRIBE = () => NOOP_UNSUB;
const RETURN_NULL = () => null;
const RETURN_EMPTY_PRESENCES = () => EMPTY_PRESENCES;
const RETURN_EMPTY_WORKING = () => EMPTY_WORKING;
const RETURN_NO_AGENT_OFF = () => NO_AGENT_OFF;
const RETURN_NO_LINES = () => NO_LINES;

function shallowEqualRecord(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) return false;
  const ra = a as Record<string, unknown>;
  const rb = b as Record<string, unknown>;
  const ka = Object.keys(ra);
  const kb = Object.keys(rb);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (!Object.hasOwn(rb, k) || !Object.is(ra[k], rb[k])) return false;
  }
  return true;
}

function samePerson(a: Person, b: Person): boolean {
  if (a === b) return true;
  const ra = a as unknown as Record<string, unknown>;
  const rb = b as unknown as Record<string, unknown>;
  const ka = Object.keys(ra);
  const kb = Object.keys(rb);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (!Object.hasOwn(rb, k)) return false;
    if (k === "status") {
      if (!shallowEqualRecord(ra[k], rb[k])) return false;
    } else if (!Object.is(ra[k], rb[k])) {
      return false;
    }
  }
  return true;
}

function sameAgentStatus(a: AgentStatus | null, b: AgentStatus | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.agentId === b.agentId &&
    a.presence === b.presence &&
    a.working === b.working &&
    a.activeAt === b.activeAt &&
    shallowEqualRecord(a.status ?? null, b.status ?? null) &&
    shallowEqualRecord(a.work ?? null, b.work ?? null)
  );
}

function samePresenceMap(a: Map<string, MemberPresence>, b: Map<string, MemberPresence>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) {
    if (b.get(k) !== v) return false;
  }
  return true;
}

function sameLinesMap(
  a: ReadonlyMap<string, AgentStatusLine | null>,
  b: ReadonlyMap<string, AgentStatusLine | null>,
): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) {
    if (!b.has(k) || !shallowEqualRecord(v, b.get(k) ?? null)) return false;
  }
  return true;
}

function sameFacesRecord(a: Record<string, FaceSnap>, b: Record<string, FaceSnap>): boolean {
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    const va = a[k];
    const vb = b[k];
    if (!vb || va?.presence !== vb.presence || va?.working !== vb.working) return false;
  }
  return true;
}

function sameAiRecord(a: Record<string, AiAgentState>, b: Record<string, AiAgentState>): boolean {
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (!Object.hasOwn(b, k) || a[k] !== b[k]) return false;
  }
  return true;
}

const workingIdsOf = (list: AgentStatus[]) =>
  list
    .filter((s) => s.work?.state === "working")
    .map((s) => s.agentId)
    .sort()
    .join(",");

function notifySet(set: Set<() => void> | undefined) {
  if (!set || set.size === 0) return;
  for (const listener of [...set]) listener();
}

export interface PresenceStore {
  readonly orgId: string;
  subscribePerson(userId: string, listener: () => void): () => void;
  getPersonSnapshot(userId: string): PersonPresence | null;
  subscribePresences(listener: () => void): () => void;
  getPresencesSnapshot(): Map<string, MemberPresence>;
  subscribeAgent(agentId: string, listener: () => void): () => void;
  getAgentRawSnapshot(agentId: string): AgentRawSnapshot | null;
  subscribeWorking(listener: () => void): () => void;
  getWorkingSnapshot(): ReadonlySet<string>;
  subscribeOff(listener: () => void): () => void;
  getOffSnapshot(): (agentId: string, working: boolean) => boolean;
  subscribeLines(listener: () => void): () => void;
  getLinesSnapshot(): ReadonlyMap<string, AgentStatusLine | null>;
}

/**
 * One workspace's presence store, shared by every presence hook under `(QueryClient, ApiClient, orgId)`.
 * Keeps at most 3 `QueryObserver`s total (`people`, `agentStatus`, `aiStatus`), ref-counted lazily so unused lists
 * never subscribe or fetch, and cleans itself up when the last subscriber leaves.
 */
export function createPresenceStore(
  qc: QueryClient,
  api: ApiClient,
  orgId: string,
  onEmpty?: () => void,
): PresenceStore {
  const peopleObs = new QueryObserver<Person[]>(qc, {
    queryKey: keys.people(orgId),
    queryFn: () => api.orgs.people(orgId),
    staleTime: 30_000,
  });
  const agentStatusObs = new QueryObserver<AgentStatus[]>(qc, {
    queryKey: keys.agentStatus(orgId),
    queryFn: () => api.agents.statuses(orgId),
    staleTime: 15_000,
  });
  const aiStatusObs = new QueryObserver<AiStatus>(qc, {
    queryKey: keys.aiStatus(orgId),
    queryFn: () => api.agents.aiStatus(orgId),
    staleTime: 30_000,
  });

  // Independent ref-counts so each QueryObserver is only attached while at least one hook needs that query.
  let peopleRefs = 0;
  let agentStatusRefs = 0;
  let aiStatusRefs = 0;
  let peopleStop: (() => void) | null = null;
  let agentStatusStop: (() => void) | null = null;
  let aiStatusStop: (() => void) | null = null;

  // Per-ID and aggregate listener sets.
  const personListeners = new Map<string, Set<() => void>>();
  const presencesListeners = new Set<() => void>();
  const agentListeners = new Map<string, Set<() => void>>();
  const workingListeners = new Set<() => void>();
  const offListeners = new Set<() => void>();
  const linesListeners = new Set<() => void>();

  // Cached source data refs + indexed maps + Object.is-stable snapshots.
  let lastPeopleData: Person[] | undefined;
  let peopleById = new Map<string, Person>();
  const personSnaps = new Map<string, PersonPresence | null>();
  let presencesSnap: Map<string, MemberPresence> = EMPTY_PRESENCES;

  let lastAgentStatusData: AgentStatus[] | undefined;
  let agentStatusById = new Map<string, AgentStatus>();
  let lastAiStatusData: AiStatus | undefined;
  let aiStateById = new Map<string, AiAgentState>();
  const agentRawSnaps = new Map<string, AgentRawSnapshot | null>();

  let workingKey = "";
  let workingSnap: ReadonlySet<string> = EMPTY_WORKING;

  let offLoaded = false;
  let offFaces: Record<string, FaceSnap> = {};
  let offAis: Record<string, AiAgentState> = {};
  let offSnap: (agentId: string, working: boolean) => boolean = NO_AGENT_OFF;

  let linesSnap: ReadonlyMap<string, AgentStatusLine | null> = NO_LINES;

  const totalRefs = () => peopleRefs + agentStatusRefs + aiStatusRefs;

  const readPeople = (): Person[] | undefined =>
    (peopleStop
      ? peopleObs.getCurrentResult()
      : peopleObs.getOptimisticResult(qc.defaultQueryOptions(peopleObs.options))
    ).data;

  const readAgentStatus = (): AgentStatus[] | undefined =>
    (agentStatusStop
      ? agentStatusObs.getCurrentResult()
      : agentStatusObs.getOptimisticResult(qc.defaultQueryOptions(agentStatusObs.options))
    ).data;

  const readAiStatus = (): AiStatus | undefined =>
    (aiStatusStop
      ? aiStatusObs.getCurrentResult()
      : aiStatusObs.getOptimisticResult(qc.defaultQueryOptions(aiStatusObs.options))
    ).data;

  function computePersonSnap(userId: string): PersonPresence | null {
    const person = peopleById.get(userId);
    if (!person) return null;
    const status = liveLine(person.status);
    const prev = personSnaps.get(userId);
    if (prev && samePerson(prev.person, person) && shallowEqualRecord(prev.status, status)) {
      return prev;
    }
    return { presence: person.presence, status, person };
  }

  function syncPeople(notify: boolean): void {
    const data = readPeople();
    if (data === lastPeopleData) return;
    lastPeopleData = data;
    const nextById = new Map<string, Person>();
    if (data) {
      for (const p of data) nextById.set(p.userId, p);
    }
    peopleById = nextById;

    const changedUsers: string[] = [];
    for (const userId of [...personSnaps.keys()]) {
      const prev = personSnaps.get(userId) ?? null;
      const next = computePersonSnap(userId);
      if (next !== prev) {
        personSnaps.set(userId, next);
        if (notify && personListeners.has(userId)) changedUsers.push(userId);
      }
    }
    if (notify) {
      for (const userId of personListeners.keys()) {
        if (!personSnaps.has(userId)) {
          const next = computePersonSnap(userId);
          personSnaps.set(userId, next);
          if (next !== null) changedUsers.push(userId);
        }
      }
    }

    let presencesChanged = false;
    const nextPresences = data && data.length > 0 ? new Map(data.map((p) => [p.userId, p.presence])) : EMPTY_PRESENCES;
    if (!samePresenceMap(presencesSnap, nextPresences)) {
      presencesSnap = nextPresences;
      presencesChanged = true;
    }

    if (notify) {
      for (const userId of changedUsers) notifySet(personListeners.get(userId));
      if (presencesChanged) notifySet(presencesListeners);
    }
  }

  function computeAgentRaw(agentId: string): AgentRawSnapshot | null {
    if (lastAgentStatusData === undefined) return null;
    const status = agentStatusById.get(agentId) ?? null;
    const ai = aiStateById.get(agentId) ?? null;
    const prev = agentRawSnaps.get(agentId);
    if (prev && sameAgentStatus(prev.status, status) && prev.ai === ai) {
      return prev;
    }
    return { status, ai };
  }

  function syncAgentAndAi(notify: boolean): void {
    const statusData = readAgentStatus();
    const aiData = readAiStatus();
    const statusChanged = statusData !== lastAgentStatusData;
    const aiChanged = aiData !== lastAiStatusData;
    if (!statusChanged && !aiChanged) return;

    if (statusChanged) {
      lastAgentStatusData = statusData;
      const nextById = new Map<string, AgentStatus>();
      if (statusData) {
        for (const s of statusData) nextById.set(s.agentId, s);
      }
      agentStatusById = nextById;
    }
    if (aiChanged) {
      lastAiStatusData = aiData;
      const nextAi = new Map<string, AiAgentState>();
      if (aiData) {
        for (const a of aiData.agents) nextAi.set(a.agentId, a.state);
      }
      aiStateById = nextAi;
    }

    const changedAgents: string[] = [];
    for (const agentId of [...agentRawSnaps.keys()]) {
      const prev = agentRawSnaps.get(agentId) ?? null;
      const next = computeAgentRaw(agentId);
      if (next !== prev) {
        agentRawSnaps.set(agentId, next);
        if (notify && agentListeners.has(agentId)) changedAgents.push(agentId);
      }
    }
    if (notify) {
      for (const agentId of agentListeners.keys()) {
        if (!agentRawSnaps.has(agentId)) {
          const next = computeAgentRaw(agentId);
          agentRawSnaps.set(agentId, next);
          if (next !== null) changedAgents.push(agentId);
        }
      }
    }

    let workingChanged = false;
    if (statusChanged) {
      const nextKey = statusData ? workingIdsOf(statusData) : "";
      if (nextKey !== workingKey) {
        workingKey = nextKey;
        workingSnap = nextKey ? new Set(nextKey.split(",")) : EMPTY_WORKING;
        workingChanged = true;
      }
    }

    let offChanged = false;
    const nextLoaded = statusData !== undefined;
    const nextFaces: Record<string, FaceSnap> = statusData
      ? Object.fromEntries(statusData.map((s) => [s.agentId, { presence: s.presence, working: s.working }]))
      : {};
    const nextAis: Record<string, AiAgentState> = aiData
      ? Object.fromEntries(aiData.agents.map((a) => [a.agentId, a.state]))
      : {};
    if (nextLoaded !== offLoaded || !sameFacesRecord(offFaces, nextFaces) || !sameAiRecord(offAis, nextAis)) {
      offLoaded = nextLoaded;
      offFaces = nextFaces;
      offAis = nextAis;
      offSnap = nextLoaded
        ? (agentId, working) => isAgentOff(agentFaceOf(nextFaces[agentId], nextAis[agentId], working).presence)
        : NO_AGENT_OFF;
      offChanged = true;
    }

    let linesChanged = false;
    if (statusChanged) {
      const nextLines: ReadonlyMap<string, AgentStatusLine | null> =
        statusData && statusData.length > 0
          ? new Map(statusData.map((s) => [s.agentId, liveLine(s.status)]))
          : NO_LINES;
      if (!sameLinesMap(linesSnap, nextLines)) {
        linesSnap = nextLines;
        linesChanged = true;
      }
    }

    if (notify) {
      for (const agentId of changedAgents) notifySet(agentListeners.get(agentId));
      if (workingChanged) notifySet(workingListeners);
      if (offChanged) notifySet(offListeners);
      if (linesChanged) notifySet(linesListeners);
    }
  }

  const acquirePeople = () => {
    peopleRefs += 1;
    if (peopleRefs === 1) {
      peopleStop = peopleObs.subscribe(() => syncPeople(true));
      syncPeople(false);
    }
  };
  const releasePeople = () => {
    peopleRefs -= 1;
    if (peopleRefs === 0) {
      peopleStop?.();
      peopleStop = null;
      maybeCleanup();
    }
  };

  const acquireAgentStatus = () => {
    agentStatusRefs += 1;
    if (agentStatusRefs === 1) {
      agentStatusStop = agentStatusObs.subscribe(() => syncAgentAndAi(true));
      syncAgentAndAi(false);
    }
  };
  const releaseAgentStatus = () => {
    agentStatusRefs -= 1;
    if (agentStatusRefs === 0) {
      agentStatusStop?.();
      agentStatusStop = null;
      maybeCleanup();
    }
  };

  const acquireAiStatus = () => {
    aiStatusRefs += 1;
    if (aiStatusRefs === 1) {
      aiStatusStop = aiStatusObs.subscribe(() => syncAgentAndAi(true));
      syncAgentAndAi(false);
    }
  };
  const releaseAiStatus = () => {
    aiStatusRefs -= 1;
    if (aiStatusRefs === 0) {
      aiStatusStop?.();
      aiStatusStop = null;
      maybeCleanup();
    }
  };

  const maybeCleanup = () => {
    if (totalRefs() > 0 || !onEmpty) return;
    queueMicrotask(() => {
      if (totalRefs() === 0) onEmpty();
    });
  };

  return {
    orgId,
    subscribePerson(userId, listener) {
      let set = personListeners.get(userId);
      if (!set) {
        set = new Set();
        personListeners.set(userId, set);
      }
      set.add(listener);
      acquirePeople();
      return () => {
        set.delete(listener);
        if (set.size === 0) {
          personListeners.delete(userId);
          personSnaps.delete(userId);
        }
        releasePeople();
      };
    },
    getPersonSnapshot(userId) {
      syncPeople(false);
      if (!personSnaps.has(userId)) {
        personSnaps.set(userId, computePersonSnap(userId));
      }
      return personSnaps.get(userId) ?? null;
    },
    subscribePresences(listener) {
      presencesListeners.add(listener);
      acquirePeople();
      return () => {
        presencesListeners.delete(listener);
        releasePeople();
      };
    },
    getPresencesSnapshot() {
      syncPeople(false);
      return presencesSnap;
    },
    subscribeAgent(agentId, listener) {
      let set = agentListeners.get(agentId);
      if (!set) {
        set = new Set();
        agentListeners.set(agentId, set);
      }
      set.add(listener);
      acquireAgentStatus();
      acquireAiStatus();
      return () => {
        set.delete(listener);
        if (set.size === 0) {
          agentListeners.delete(agentId);
          agentRawSnaps.delete(agentId);
        }
        releaseAgentStatus();
        releaseAiStatus();
      };
    },
    getAgentRawSnapshot(agentId) {
      syncAgentAndAi(false);
      if (!agentRawSnaps.has(agentId)) {
        agentRawSnaps.set(agentId, computeAgentRaw(agentId));
      }
      return agentRawSnaps.get(agentId) ?? null;
    },
    subscribeWorking(listener) {
      workingListeners.add(listener);
      acquireAgentStatus();
      return () => {
        workingListeners.delete(listener);
        releaseAgentStatus();
      };
    },
    getWorkingSnapshot() {
      syncAgentAndAi(false);
      return workingSnap;
    },
    subscribeOff(listener) {
      offListeners.add(listener);
      acquireAgentStatus();
      acquireAiStatus();
      return () => {
        offListeners.delete(listener);
        releaseAgentStatus();
        releaseAiStatus();
      };
    },
    getOffSnapshot() {
      syncAgentAndAi(false);
      return offSnap;
    },
    subscribeLines(listener) {
      linesListeners.add(listener);
      acquireAgentStatus();
      return () => {
        linesListeners.delete(listener);
        releaseAgentStatus();
      };
    },
    getLinesSnapshot() {
      syncAgentAndAi(false);
      return linesSnap;
    },
  };
}

const presenceRegistry = new WeakMap<QueryClient, WeakMap<ApiClient, Map<string, PresenceStore>>>();

export function getPresenceStore(qc: QueryClient, api: ApiClient, orgId: string): PresenceStore {
  let byApi = presenceRegistry.get(qc);
  if (!byApi) {
    byApi = new WeakMap();
    presenceRegistry.set(qc, byApi);
  }
  let byOrg = byApi.get(api);
  if (!byOrg) {
    byOrg = new Map();
    byApi.set(api, byOrg);
  }
  let store = byOrg.get(orgId);
  if (!store) {
    const created = createPresenceStore(qc, api, orgId, () => {
      if (byOrg.get(orgId) === created) byOrg.delete(orgId);
    });
    byOrg.set(orgId, created);
    store = created;
  }
  return store;
}

/** A person's presence and line; null while the people load or for someone not in the workspace. */
export function usePersonPresence(userId: string | null | undefined): PersonPresence | null {
  const { org } = useOrg();
  const api = useApi();
  const qc = useQueryClient();
  const on = Boolean(userId) && org.id.length > 0;
  const store = on ? getPresenceStore(qc, api, org.id) : null;
  const subscribe = useCallback(
    (listener: () => void) => (store && userId ? store.subscribePerson(userId, listener) : NOOP_UNSUB),
    [store, userId],
  );
  const getSnapshot = useCallback(() => (store && userId ? store.getPersonSnapshot(userId) : null), [store, userId]);
  return useSyncExternalStore(on ? subscribe : NOOP_SUBSCRIBE, on ? getSnapshot : RETURN_NULL, RETURN_NULL);
}

/** Everyone's presence in the workspace by user id (empty while the people load). */
export function usePresences(): Map<string, MemberPresence> {
  const { org } = useOrg();
  const api = useApi();
  const qc = useQueryClient();
  const on = org.id.length > 0;
  const store = on ? getPresenceStore(qc, api, org.id) : null;
  const subscribe = useCallback(
    (listener: () => void) => (store ? store.subscribePresences(listener) : NOOP_UNSUB),
    [store],
  );
  const getSnapshot = useCallback(() => (store ? store.getPresencesSnapshot() : EMPTY_PRESENCES), [store]);
  return useSyncExternalStore(
    on ? subscribe : NOOP_SUBSCRIBE,
    on ? getSnapshot : RETURN_EMPTY_PRESENCES,
    RETURN_EMPTY_PRESENCES,
  );
}

/** An agent's presence as the apps draw it and its line; null while the list loads. */
export function useAgentPresence(agentId: string | null | undefined): AgentShown | null {
  const { org } = useOrg();
  const api = useApi();
  const qc = useQueryClient();
  const on = Boolean(agentId) && org.id.length > 0;
  const store = on ? getPresenceStore(qc, api, org.id) : null;
  const subscribe = useCallback(
    (listener: () => void) => (store && agentId ? store.subscribeAgent(agentId, listener) : NOOP_UNSUB),
    [store, agentId],
  );
  const getSnapshot = useCallback(
    () => (store && agentId ? store.getAgentRawSnapshot(agentId) : null),
    [store, agentId],
  );
  const raw = useSyncExternalStore(on ? subscribe : NOOP_SUBSCRIBE, on ? getSnapshot : RETURN_NULL, RETURN_NULL);
  // A run of its this tab hears: at work before the list's next read says so.
  const workingIn = useStreamsStructural((s) =>
    agentId && agentStateIn(s, agentId) !== "idle" ? agentWorkingIn(s, agentId) : null,
  );
  return useMemo(() => {
    if (!on || raw === null) return null;
    const { status, ai } = raw;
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
  }, [on, raw, workingIn]);
}

/** The agents at work, workspace-wide (their work for this person, ADR 0084 addendum), from the list every face reads. */
export function useAgentsWorking(): ReadonlySet<string> {
  const { org } = useOrg();
  const api = useApi();
  const qc = useQueryClient();
  const on = org.id.length > 0;
  const store = on ? getPresenceStore(qc, api, org.id) : null;
  const subscribe = useCallback(
    (listener: () => void) => (store ? store.subscribeWorking(listener) : NOOP_UNSUB),
    [store],
  );
  const getSnapshot = useCallback(() => (store ? store.getWorkingSnapshot() : EMPTY_WORKING), [store]);
  return useSyncExternalStore(
    on ? subscribe : NOOP_SUBSCRIBE,
    on ? getSnapshot : RETURN_EMPTY_WORKING,
    RETURN_EMPTY_WORKING,
  );
}

/**
 * Whether an agent is off now (`isAgentOff`: out of office, held, or no AI) by the rule its face is drawn by
 * (`agentFaceOf`), so a list that groups by it never disagrees with its row. `working`: a run of its this tab hears.
 * Nobody is off while the list loads.
 */
export function useAgentOff(): (agentId: string, working: boolean) => boolean {
  const { org } = useOrg();
  const api = useApi();
  const qc = useQueryClient();
  const on = org.id.length > 0;
  const store = on ? getPresenceStore(qc, api, org.id) : null;
  const subscribe = useCallback((listener: () => void) => (store ? store.subscribeOff(listener) : NOOP_UNSUB), [store]);
  const getSnapshot = useCallback(() => (store ? store.getOffSnapshot() : NO_AGENT_OFF), [store]);
  return useSyncExternalStore(
    on ? subscribe : NOOP_SUBSCRIBE,
    on ? getSnapshot : RETURN_NO_AGENT_OFF,
    RETURN_NO_AGENT_OFF,
  );
}

/** Every agent's line by id (ADR 0084), from the list every face reads, with no poll of its own. */
export function useAgentLines(): ReadonlyMap<string, AgentStatusLine | null> {
  const { org } = useOrg();
  const api = useApi();
  const qc = useQueryClient();
  const on = org.id.length > 0;
  const store = on ? getPresenceStore(qc, api, org.id) : null;
  const subscribe = useCallback(
    (listener: () => void) => (store ? store.subscribeLines(listener) : NOOP_UNSUB),
    [store],
  );
  const getSnapshot = useCallback(() => (store ? store.getLinesSnapshot() : NO_LINES), [store]);
  return useSyncExternalStore(on ? subscribe : NOOP_SUBSCRIBE, on ? getSnapshot : RETURN_NO_LINES, RETURN_NO_LINES);
}

/** An agent's line in words with its emoji, or null; `locale` words when an agent out of office is back. */
export const agentLine = (t: TFunction, line: AgentStatusLine | null, locale?: string) =>
  line ? agentStatusText(t, line, locale) : null;
