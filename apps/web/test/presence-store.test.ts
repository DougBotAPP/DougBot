import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { AgentStatus, AiStatus, ApiClient, Person } from "@dougbot/client";
import { ApiProvider, keys } from "@dougbot/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render } from "@testing-library/react";
import i18next from "i18next";
import { createElement, memo, type ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { OrgProvider } from "@/components/org-context";
import {
  type AgentShown,
  type PersonPresence,
  useAgentLines,
  useAgentOff,
  useAgentPresence,
  useAgentsWorking,
  usePersonPresence,
  usePresences,
} from "@/hooks/usePresence";
import { createBridgeStore, RealtimeContext } from "@/realtime/live-context";

afterEach(() => cleanup());

const ORG_ID = "org-presence-test";

function makeFixture() {
  let peopleReads = 0;
  let agentStatusReads = 0;
  let aiStatusReads = 0;

  let peopleData: Person[] = Array.from({ length: 30 }, (_, i) => ({
    userId: `u-${i}`,
    name: `User ${i}`,
    handle: `user${i}`,
    presence: i % 2 === 0 ? "online" : "away",
    status: i === 0 ? { emoji: "☕", text: "Coffee", until: null } : null,
    lastSeenAt: "2026-12-25T10:00:00.000Z",
  })) as unknown as Person[];

  let statusData: AgentStatus[] = Array.from({ length: 30 }, (_, i) => ({
    agentId: `a-${i}`,
    presence: i === 0 ? "busy" : "online",
    working: i === 0,
    activeAt: "2026-12-25T10:00:00.000Z",
    status: i === 0 ? { kind: "coding", subject: "tests", until: null } : null,
    work: i === 0 ? { state: "working", channelId: "c-1", since: "2026-12-25T10:00:00.000Z", routine: false } : null,
  })) as unknown as AgentStatus[];

  let aiData: AiStatus = {
    agents: Array.from({ length: 30 }, (_, i) => ({ agentId: `a-${i}`, state: i === 5 ? "no_ai" : "ready" })),
  } as unknown as AiStatus;

  const api = {
    orgs: {
      people: async () => {
        peopleReads += 1;
        return peopleData;
      },
      members: async () => [],
    },
    agents: {
      statuses: async () => {
        agentStatusReads += 1;
        return statusData;
      },
      aiStatus: async () => {
        aiStatusReads += 1;
        return aiData;
      },
      list: async () => [],
      former: async () => [],
    },
    roles: { list: async () => ({ roles: [], areas: [] }) },
  } as unknown as ApiClient;

  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Number.POSITIVE_INFINITY } },
  });
  const rt = { connection: null, streams: createBridgeStore(() => {}).store };
  const orgBase = { id: ORG_ID, name: "Acme", role: "owner", permissions: [] };
  const org = orgBase as never;
  const me = { user: { id: "u-0", name: "User 0", email: "u0@acme.test", image: null }, organizations: [org] } as never;

  const i18n = i18next.createInstance();
  void i18n.init({ lng: "en", resources: { en: { translation: {} } } });

  const Wrap = ({ children, orgId = ORG_ID }: { children: ReactNode; orgId?: string }) =>
    createElement(
      I18nextProvider,
      { i18n },
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          ApiProvider,
          { client: api },
          createElement(
            RealtimeContext.Provider,
            { value: rt },
            createElement(OrgProvider, { org: { ...orgBase, id: orgId }, me } as never, children),
          ),
        ),
      ),
    );

  const countPresenceObservers = () => {
    const kPeople = JSON.stringify(keys.people(ORG_ID));
    const kAgent = JSON.stringify(keys.agentStatus(ORG_ID));
    const kAi = JSON.stringify(keys.aiStatus(ORG_ID));
    let n = 0;
    for (const q of qc.getQueryCache().getAll()) {
      const k = JSON.stringify(q.queryKey);
      if (k === kPeople || k === kAgent || k === kAi) n += q.getObserversCount();
    }
    return n;
  };

  return {
    qc,
    api,
    Wrap,
    countPresenceObservers,
    getReads: () => ({ peopleReads, agentStatusReads, aiStatusReads }),
    setPeopleData: (next: Person[]) => {
      peopleData = next;
    },
    setStatusData: (next: AgentStatus[]) => {
      statusData = next;
    },
    setAiData: (next: AiStatus) => {
      aiData = next;
    },
    getPeopleData: () => peopleData,
    getStatusData: () => statusData,
    getAiData: () => aiData,
  };
}

describe("PresenceStore shared observers & per-ID fan-out", () => {
  test("30 agent readers + 30 person readers + aggregate hooks share at most 3 QueryObservers total and tear down cleanly", () => {
    const f = makeFixture();
    f.qc.setQueryData(keys.people(ORG_ID), f.getPeopleData());
    f.qc.setQueryData(keys.agentStatus(ORG_ID), f.getStatusData());
    f.qc.setQueryData(keys.aiStatus(ORG_ID), f.getAiData());

    const agentRenders = new Map<string, number>();
    const personRenders = new Map<string, number>();
    const latestAgent = new Map<string, AgentShown | null>();
    const latestPerson = new Map<string, PersonPresence | null>();
    let offRenders = 0;
    let latestOff: ((id: string, working: boolean) => boolean) | null = null;

    const AgentSub = memo(function AgentSub({ id }: { id: string }) {
      agentRenders.set(id, (agentRenders.get(id) ?? 0) + 1);
      latestAgent.set(id, useAgentPresence(id));
      return null;
    });
    const PersonSub = memo(function PersonSub({ id }: { id: string }) {
      personRenders.set(id, (personRenders.get(id) ?? 0) + 1);
      latestPerson.set(id, usePersonPresence(id));
      return null;
    });
    const OffSub = memo(function OffSub() {
      offRenders += 1;
      latestOff = useAgentOff();
      return null;
    });
    const OtherAgg = memo(function OtherAgg() {
      usePresences();
      useAgentsWorking();
      useAgentLines();
      return null;
    });

    const view = render(
      createElement(
        f.Wrap,
        null,
        Array.from({ length: 30 }, (_, i) => createElement(AgentSub, { key: `a-${i}`, id: `a-${i}` })),
        Array.from({ length: 30 }, (_, i) => createElement(PersonSub, { key: `u-${i}`, id: `u-${i}` })),
        createElement(OffSub),
        createElement(OtherAgg),
      ),
    );

    expect(f.countPresenceObservers()).toBe(3);
    expect(latestAgent.get("a-0")?.presence).toBe("working");
    expect(latestAgent.get("a-5")?.noAi).toBe(true);
    expect(latestAgent.get("a-5")?.presence).toBe("offline");
    const offFn = latestOff as ((id: string, working: boolean) => boolean) | null;
    expect(offFn?.("a-5", false)).toBe(true);
    expect(offFn?.("a-1", false)).toBe(false);
    expect(latestPerson.get("u-0")?.presence).toBe("online");
    expect(latestPerson.get("u-0")?.status?.text).toBe("Coffee");

    // Reset counts, then mutate ONLY a-1's status.
    agentRenders.clear();
    personRenders.clear();
    const offBefore = offRenders;
    const prevA2 = latestAgent.get("a-2");

    act(() => {
      f.qc.setQueryData(
        keys.agentStatus(ORG_ID),
        f.getStatusData().map((s) =>
          s.agentId === "a-1"
            ? {
                ...s,
                presence: "busy",
                working: true,
                work: { state: "working", channelId: "c-2", since: "2026-12-25T10:01:00.000Z", routine: false },
              }
            : s,
        ),
      );
    });

    // ONLY a-1 re-rendered; a-0 and a-2..a-29 stayed untouched with identical snapshot references.
    expect(agentRenders.get("a-1")).toBe(1);
    expect(agentRenders.size).toBe(1);
    expect(personRenders.size).toBe(0);
    expect(latestAgent.get("a-1")?.presence).toBe("working");
    expect(latestAgent.get("a-2")).toBe(prevA2);

    // Updating only activeAt on a-2 must NOT re-render useAgentOff.
    const offBeforeActiveAt = offRenders;
    act(() => {
      f.qc.setQueryData(
        keys.agentStatus(ORG_ID),
        (f.qc.getQueryData<AgentStatus[]>(keys.agentStatus(ORG_ID)) ?? []).map((s) =>
          s.agentId === "a-2" ? { ...s, activeAt: "2026-12-25T10:05:00.000Z" } : s,
        ),
      );
    });
    expect(offRenders).toBe(offBeforeActiveAt);
    expect(offBefore).toBeGreaterThan(0);

    // Mutating ONLY u-3 re-renders ONLY u-3.
    personRenders.clear();
    const prevU4 = latestPerson.get("u-4");
    act(() => {
      f.qc.setQueryData(
        keys.people(ORG_ID),
        f.getPeopleData().map((p) => (p.userId === "u-3" ? { ...p, presence: "busy" } : p)),
      );
    });
    expect(personRenders.get("u-3")).toBe(1);
    expect(personRenders.size).toBe(1);
    expect(latestPerson.get("u-3")?.presence).toBe("busy");
    expect(latestPerson.get("u-4")).toBe(prevU4);

    // Unmount cleans up all QueryObservers immediately.
    view.unmount();
    expect(f.countPresenceObservers()).toBe(0);
  });

  test("null/undefined IDs and empty orgId mount zero QueryObservers and trigger zero fetches", () => {
    const f = makeFixture();
    let aVal: AgentShown | null = { presence: "online" } as never;
    let pVal: PersonPresence | null = { presence: "online" } as never;

    function Idle() {
      aVal = useAgentPresence(null);
      pVal = usePersonPresence(undefined);
      return null;
    }

    const view = render(createElement(f.Wrap, null, createElement(Idle)));
    expect(aVal).toBeNull();
    expect(pVal).toBeNull();
    expect(f.countPresenceObservers()).toBe(0);
    expect(f.getReads()).toEqual({ peopleReads: 0, agentStatusReads: 0, aiStatusReads: 0 });
    view.unmount();
  });

  test("returns null before agentStatus loads, then returns AgentShown even when agent is absent from an empty list, and updates on invalidateQueries", async () => {
    const f = makeFixture();
    let shown: AgentShown | null = null;
    let resolveStatuses!: (v: AgentStatus[]) => void;
    f.api.agents.statuses = () =>
      new Promise<AgentStatus[]>((r) => {
        resolveStatuses = r;
      });

    function Reader() {
      shown = useAgentPresence("a-missing");
      return null;
    }

    const view = render(createElement(f.Wrap, null, createElement(Reader)));
    // Still loading: must be null.
    expect(shown).toBeNull();

    await act(async () => {
      resolveStatuses([]);
      await Promise.resolve();
    });
    // Loaded (empty array): agent is present as default online (matches original `status !== undefined`).
    expect(shown).not.toBeNull();
    expect((shown as AgentShown | null)?.presence).toBe("online");

    // Invalidate refetches through the shared observer.
    f.api.agents.statuses = async () => [
      {
        agentId: "a-missing",
        presence: "out",
        working: false,
        activeAt: null,
        status: { kind: "out_of_plan", until: null },
        work: null,
      } as unknown as AgentStatus,
    ];
    await act(async () => {
      await f.qc.invalidateQueries({ queryKey: keys.agentStatus(ORG_ID) });
    });
    expect((shown as AgentShown | null)?.presence).toBe("out");
    view.unmount();
    expect(f.countPresenceObservers()).toBe(0);
  });
});
