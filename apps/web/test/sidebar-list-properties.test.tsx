import { afterEach, expect, spyOn, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { keys } from "@dougbot/client";
import { RouterContextProvider } from "@tanstack/react-router";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { channelInitials } from "@/components/Sidebar";
import { useWarmDesktopDmRoutes } from "@/hooks/useWarmDesktopDmRoutes";
import * as env from "@/lib/desktop-env";
import { STORAGE_KEYS } from "@/lib/storage";
import { createFakeApi, ORG_ID, seedLegacyState, seedState } from "./fake-api";
import { renderApp, renderPage, settle } from "./render";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

function roster(n: number, legacy = false) {
  const state = legacy ? seedLegacyState() : seedState();
  const a = state.agents[0];
  if (!a) throw Error("missing agent");
  state.agents = Array.from({ length: n }, (_, i) => ({
    ...a,
    id: `agent-${i}`,
    name: `Analyst ${i}`,
    handle: `analyst-${i}`,
    canManage: true,
    canTalk: true,
  }));
  state.dms = [];
  state.channels = [];
  state.agentGroups = [];
  state.messages = [];
  state.sidebarView = {
    agentSort: "recent",
    showAllAgents: false,
    hiddenAgents: [],
    pins: { agents: state.agents.slice(0, 5).map((a) => a.id), people: [], channels: [] },
  };
  return state;
}
async function open(state: ReturnType<typeof roster>) {
  const result = await renderApp(`/org/${ORG_ID}/home`, { api: createFakeApi(state) });
  await settle(6);
  return result.services.queryClient;
}

test("all pinned conversations stay reachable exactly once in every grouping", async () => {
  for (const group of ["kind", "category", "none"])
    for (const n of [1, 5]) {
      const state = roster(n);
      localStorage.setItem(
        `${STORAGE_KEYS.sidebarArrangement}.${state.me?.user.id}.${ORG_ID}`,
        JSON.stringify({ group, pins: "rows" }),
      );
      await open(state);
      expect(document.querySelector(".lab-side") !== null).toBe(true);
      const rows = Array.from(document.querySelectorAll(".lab-side [data-row-key]"), (r) =>
        r.getAttribute("data-row-key"),
      ).sort();
      expect(rows).toEqual(state.agents.map((a) => `a:${a.id}`).sort());
      cleanup();
    }
}, 20000);

test("f94069facf: the pinned strip has no spoken separator as the number of unpinned conversations changes", async () => {
  for (const n of [5, 6, 9]) {
    const state = roster(n);
    localStorage.setItem(
      `${STORAGE_KEYS.sidebarArrangement}.${state.me?.user.id}.${ORG_ID}`,
      JSON.stringify({ group: "none", pins: "faces" }),
    );
    await open(state);
    expect(document.querySelectorAll(".lab-side [data-pin-key]").length).toBe(5);
    expect(document.querySelectorAll(".lab-side__scroll > .lab-side__sep").length).toBe(Number(n > 5));
    expect(document.querySelectorAll(".lab-side__scroll > :is(hr,[role=separator])").length).toBe(0);
    cleanup();
  }
}, 20000);

test("sidebar menu subscriptions do not scale with the number of agents on older servers", async () => {
  const counts = [];
  for (const n of [1, 24]) {
    const state = roster(n, true);
    const qc = await open(state);
    expect(document.querySelectorAll("[data-agent-row]").length).toBe(n);
    counts.push(
      [keys.sidebarView(ORG_ID), keys.agentGroups(ORG_ID), keys.channels(ORG_ID)].map((queryKey) =>
        qc.getQueryCache().find({ queryKey })?.getObserversCount(),
      ),
    );
    cleanup();
  }
  expect(counts[1]).toEqual(counts[0]);
}, 20000);

test("e3c0b617c4: a compact channel label uses two initials, or two letters for a single word", () => {
  for (const word of ["alpha", "ÁGUA", "beta", "🌞Sol"])
    for (const sep of [".", "_", "-", " ", "-- . "]) {
      const [first, second] = Array.from(word);
      expect(channelInitials(`${sep + word + sep}mundo`)).toBe(`${first?.toUpperCase()}m`);
      expect(channelInitials(sep + word + sep)).toBe(first?.toUpperCase() + (second?.toLowerCase() ?? ""));
    }
});

test("a directory refresh replaces pinned and unpinned labels without stale rows", async () => {
  const state = roster(7);
  const qc = await open(state);
  for (const suffix of ["blue", "green"]) {
    await act(async () => {
      qc.setQueryData(
        keys.agents(ORG_ID),
        state.agents.map((a) => ({ ...a, name: `${a.name} ${suffix}` })),
      );
      await settle(4);
    });
    await waitFor(() => {
      const rows = document.querySelectorAll(".lab-side [data-row-key]");
      expect(rows.length).toBe(7);
      for (const row of rows) expect(row.textContent).toContain(suffix);
    });
  }
});

test("canceling a desktop idle job allows a retry and each DM kind warms once per workspace", async () => {
  const jobs = new Set<() => void>();
  const desktop = spyOn(env, "inDesktopApp").mockReturnValue(true);
  const idle = spyOn(env, "onDesktopIdle").mockImplementation((task) => {
    jobs.add(task);
    return () => {
      jobs.delete(task);
    };
  });
  try {
    const { router } = await renderPage(null, { api: createFakeApi(roster(1)) });
    const preload = spyOn(router, "preloadRoute").mockResolvedValue(undefined);
    const hook = renderHook(
      ([org, agent, person]: [string, string, string]) => useWarmDesktopDmRoutes(org, agent, person),
      {
        initialProps: ["one", "a", ""] as [string, string, string],
        wrapper: ({ children }) => <RouterContextProvider router={router}>{children}</RouterContextProvider>,
      },
    );
    const flush = () => {
      expect(jobs.size).toBe(1);
      for (const task of jobs) task();
      jobs.clear();
    };
    hook.rerender(["one", "b", ""]);
    flush();
    hook.rerender(["one", "c", "u"]);
    flush();
    hook.rerender(["one", "a", "v"]);
    expect(jobs.size).toBe(0);
    hook.rerender(["two", "a", "v"]);
    flush();
    expect<unknown[]>(preload.mock.calls.map(([r]) => r.params)).toEqual([
      { orgId: "one", agentId: "b" },
      { orgId: "one", userId: "u" },
      { orgId: "two", agentId: "a" },
      { orgId: "two", userId: "v" },
    ]);
    hook.rerender(["three", "x", "y"]);
    hook.unmount();
    expect(jobs.size).toBe(0);
    preload.mockRestore();
  } finally {
    idle.mockRestore();
    desktop.mockRestore();
  }
});

test("agent rows share the status, AI and people queries regardless of roster size", async () => {
  const observations = [];
  for (const n of [1, 24]) {
    const state = roster(n);
    for (const a of state.agents) a.role = "Planning";
    const qc = await open(state);
    expect(document.querySelectorAll(".lab-side [data-row-key]").length).toBe(n);
    const count = (queryKey: readonly unknown[]) => qc.getQueryCache().find({ queryKey })?.getObserversCount() ?? 0;
    observations.push([count(keys.people(ORG_ID)), count(keys.agentStatus(ORG_ID)), count(keys.aiStatus(ORG_ID))]);
    cleanup();
    qc.clear();
  }
  expect(observations[1]).toEqual(observations[0]);
}, 20000);

test("live presence supplies a missing agent line until a role becomes available", async () => {
  const state = roster(2);
  for (const a of state.agents) a.role = " ";
  const qc = await open(state);
  const line = () => document.querySelector('.lab-side [data-row-key="a:agent-0"] .lab-side__row-line')?.textContent;
  await waitFor(() => expect(line()).toBeTruthy());
  const online = line();
  for (const working of [true, false]) {
    await act(async () => {
      qc.setQueryData(keys.agentStatus(ORG_ID), [{ agentId: "agent-0", presence: "online", working }]);
      await settle(4);
    });
    await waitFor(() => {
      expect(line()).toBeTruthy();
      expect(line() === online).toBe(!working);
    });
  }
  await act(async () => {
    qc.setQueryData(
      keys.agents(ORG_ID),
      state.agents.map((a) => ({ ...a, role: "Planning" })),
    );
    await settle(4);
  });
  await waitFor(() => expect(line()).toBe("Planning"));
});
