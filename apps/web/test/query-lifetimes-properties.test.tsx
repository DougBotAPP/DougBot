import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import {
  type ApiClient,
  ApiError,
  ApiProvider,
  type ApiRule,
  keys,
  useAgenda,
  useAgentInboxMessages,
  useArtifacts,
  useAudit,
  useCalendar,
  useDevActions,
  useDevBridgeActions,
  useDevDiff,
  useDevIssues,
  useEligibleAgents,
  useGifSearch,
  useGoogleDocRequests,
  useIdRef,
  useIssues,
  useLivePresence,
  useMessageCard,
  useMissionAi,
  useMissionBrain,
  useMissionCommands,
  useMissionDecisions,
  useMissionDeliveries,
  useMissionFiles,
  useMissionJoinRequests,
  useMissionList,
  useMissionParticipants,
  useMissionPlan,
  useMissionReviews,
  useMissionSettings,
  useNotifications,
  useRuleDescribe,
  useScheduleParse,
  useSearch,
  useSetupPreview,
  useTeamAgenda,
  useThreadList,
  useWithdrawGoogleDocActions,
} from "@dougbot/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";

afterEach(cleanup);

function setup(client: unknown) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>
      <ApiProvider client={client as ApiClient}>{children}</ApiProvider>
    </QueryClientProvider>
  );
  return { qc, wrapper };
}

test("filters can keep the last answer only inside the same workspace", async () => {
  const paused = Promise.withResolvers<never>();
  const row = { agentId: "a", calendar: { syncing: false }, artifacts: [] };
  const api = new Proxy(
    {},
    {
      get: () =>
        new Proxy(
          {},
          {
            get: (_, key) => (org: string) =>
              org === "o" ? Promise.resolve(key === "list" ? [] : row) : paused.promise,
          },
        ),
    },
  );
  const { qc, wrapper } = setup(api);
  const hook = renderHook(
    (org: string) => ({
      inbox: useAgentInboxMessages(org, "a").data,
      missions: useMissionList(org).data,
      ai: useMissionAi(org, "a").data,
      audit: useAudit(org, {}).data,
      artifacts: useArtifacts(org, {}).data,
      threads: useThreadList(org, {}).data,
      notices: useNotifications(org, "all").data,
      search: useSearch(org, "x", ["message"]).data,
      issues: useIssues(org).data,
      calendar: useCalendar(org, "a", "b").data,
      agenda: useAgenda(org, new Date("2026-03-03")).data,
      team: useTeamAgenda(org, "today", 1).data,
      presence: useLivePresence(org, ["f"]).data,
      gifs: useGifSearch(org, { q: "x", category: null, lang: "en" }).data,
      changes: useDevDiff(org, "m", "1").data,
      repo: useDevIssues(org, { agentId: "a", repo: "r", q: "" }).data,
      schedule: useScheduleParse(org, "today", true).data,
      rule: useRuleDescribe(org, {} as ApiRule).data,
    }),
    { wrapper, initialProps: "o" },
  );
  try {
    await waitFor(() => expect(Object.values(hook.result.current).every((v) => v !== undefined)).toBe(true));
    for (const other of ["o:1", "__proto__", "🍋"]) {
      hook.rerender(other);
      expect(
        Object.entries(hook.result.current)
          .filter(([, v]) => v !== undefined)
          .map(([name]) => name),
      ).toEqual([]);
      hook.rerender("o");
      expect(Object.values(hook.result.current).every((v) => v !== undefined)).toBe(true);
    }
  } finally {
    hook.unmount();
    qc.clear();
  }
});

test("inbox and project reads can bridge searches but never different sources", async () => {
  const read = async () => "ready";
  const { qc, wrapper } = setup({ mail: { inboxMessages: read }, dev: { issues: read, diff: read } });
  const hook = renderHook(
    ([agent, repo, id, q]: [string, string, string, string]) => [
      useAgentInboxMessages("o", agent, { q }, !q).data,
      useDevIssues("o", { agentId: agent, repo, q }, !q).data,
      useDevDiff("o", id, q, !q).data,
    ],
    { wrapper, initialProps: ["a", "r", "m", ""] as [string, string, string, string] },
  );
  try {
    await waitFor(() => expect(hook.result.current.map(Boolean)).toEqual([true, true, true]));
    for (const agent of ["a", "b"])
      for (const repo of ["r", "r:s"])
        for (const id of ["m", "n"]) {
          hook.rerender([agent, repo, id, "next"]);
          expect(hook.result.current.map(Boolean)).toEqual([agent === "a", agent === "a" && repo === "r", id === "m"]);
        }
  } finally {
    hook.unmount();
    qc.clear();
  }
});

test("calendar intervals with a common start keep independent answers", async () => {
  const { qc, wrapper } = setup({
    calendar: {
      range: async (_org: string, start: string, end: string) => ({
        events: [],
        routines: [],
        proposals: [],
        deadlines: [{ issueId: "1", number: 1, title: start, date: end }],
      }),
    },
  });
  const hook = renderHook((to: string) => useCalendar("o", "2026-01-01", to), { wrapper, initialProps: "2026-01-02" });
  try {
    for (const end of ["2026-01-02", "2026-01-08", "2026-02-01", "2026-01-02"]) {
      hook.rerender(end);
      await waitFor(
        () => expect(hook.result.current.data?.deadlines.map((d) => [d.title, d.date])).toEqual([["2026-01-01", end]]),
        { timeout: 300 },
      );
    }
  } finally {
    hook.unmount();
    qc.clear();
  }
});

// d52b3b1152. Opening the picker must observe a newly connected computer even with an otherwise fresh cache.
test("every opening refreshes eligible agents once, never while closed", async () => {
  let count = 0;
  const { qc, wrapper } = setup({
    missions: {
      eligibleAgents: async () => [{ agentId: "a", eligible: ++count % 2 === 1, machine: { id: String(count) } }],
    },
  });
  const hook = renderHook((enabled: boolean) => useEligibleAgents("o", enabled), { wrapper, initialProps: false });
  try {
    for (let i = 1; i <= 4; i++) {
      expect(count).toBe(i - 1);
      hook.rerender(true);
      await waitFor(() =>
        expect(hook.result.current.data?.map((a) => [a.machine?.id, a.eligible])).toEqual([[String(i), i % 2 === 1]]),
      );
      hook.rerender(false);
    }
  } finally {
    hook.unmount();
    qc.clear();
  }
});

// 4cd13b473d. Inaccessible links settle to null, retaining their height on a reread.
test("a missing or forbidden reference stays resolved through refetch, other failures stay errors", async () => {
  for (const status of [403, 404, 409, 500]) {
    const error = new ApiError(status, "code", "refused");
    const read = async () => {
      throw error;
    };
    const { qc, wrapper } = setup({ chat: { idRef: read, messageCard: read } });
    const hook = renderHook(() => [useIdRef("o", "m"), useMessageCard("o", "m")], { wrapper });
    try {
      await waitFor(() => expect(hook.result.current.every((q) => q.isFetched)).toBe(true));
      for (const q of hook.result.current) {
        if (status === 403 || status === 404) {
          expect(q.data).toBeNull();
          expect(q.isSuccess).toBe(true);
          const again = q.refetch();
          expect(hook.result.current.every((v) => !v.isPending)).toBe(true);
          await act(async () => {
            await again;
          });
        } else expect(q.error).toBe(error);
      }
    } finally {
      hook.unmount();
      qc.clear();
    }
  }
});

test("each mission part reads its own endpoint and key, and a missing mission reads none", async () => {
  const names = [
    "brain",
    "commands",
    "decisions",
    "deliveries",
    "files",
    "joinRequests",
    "participants",
    "plan",
    "reviews",
    "settings",
  ];
  const calls: string[] = [];
  const missions = Object.fromEntries(
    names.map((name) => [
      name,
      async (org: string, id: string) => {
        calls.push(name);
        return { org, id, name };
      },
    ]),
  );
  const { qc, wrapper } = setup({ missions });
  const hook = renderHook(
    (id: string) => [
      useMissionBrain("o", id),
      useMissionCommands("o", id),
      useMissionDecisions("o", id),
      useMissionDeliveries("o", id),
      useMissionFiles("o", id),
      useMissionJoinRequests("o", id),
      useMissionParticipants("o", id),
      useMissionPlan("o", id),
      useMissionReviews("o", id),
      useMissionSettings("o", id),
    ],
    { wrapper, initialProps: "" },
  );
  try {
    expect(calls).toEqual([]);
    for (const id of ["m", "one:two", "__proto__"]) {
      hook.rerender(id);
      await waitFor(() =>
        expect<unknown[]>(hook.result.current.map((q) => q.data)).toEqual(
          names.map((name) => ({ org: "o", id, name })),
        ),
      );
      for (const name of names)
        expect(qc.getQueryData(keys.missionPart("o", id, name))).toEqual({ org: "o", id, name });
      expect(calls.splice(0).sort()).toEqual([...names].sort());
    }
  } finally {
    hook.unmount();
    qc.clear();
  }
});

// aae6038063. Focus must not replay setup checks for every agent in the team.
test("only changes to the setup or team repeat a stale preview", async () => {
  const calls: unknown[] = [];
  const { qc, wrapper } = setup({
    agents: {
      applySetup: async (_org: string, input: unknown) => {
        calls.push(input);
        return [];
      },
    },
  });
  qc.setDefaultOptions({ queries: { staleTime: 0, retry: false, gcTime: Infinity } });
  const hook = renderHook(
    ({ model, ids }: { model: string; ids: string[] }) =>
      useSetupPreview("o", model ? { brain: "model", model } : null, ids),
    { wrapper, initialProps: { model: "", ids: ["a"] } },
  );
  try {
    hook.rerender({ model: "m", ids: [] });
    expect(calls).toEqual([]);
    for (const [model, ids] of [
      ["m", ["a"]],
      ["m", ["a", "b"]],
      ["next", ["a", "b"]],
    ] as const) {
      hook.rerender({ model, ids: [...ids] });
      await waitFor(() => expect(hook.result.current.isSuccess).toBe(true));
      for (let i = 0; i < 4; i++) qc.getQueryCache().onFocus();
      expect(calls.splice(0)).toEqual([{ setup: { brain: "model", model }, agentIds: ids, preview: true }]);
    }
  } finally {
    hook.unmount();
    qc.clear();
  }
});

test("Google requests retain the document kind on read and withdrawal", async () => {
  for (const kind of ["document", "presentation"] as const) {
    const other = kind === "document" ? "presentation" : "document";
    const { qc, wrapper } = setup({
      approvals: {
        googleDocRequests: async (_org: string, _id: string, _channel: string, value: string) => ({ value }),
        withdrawGoogleDocActions: async (_org: string, _id: string, _channel: string, input: { kind: string }) => ({
          value: `${input.kind} changed`,
        }),
      },
    });
    const hook = renderHook(
      () => ({
        current: useGoogleDocRequests("o", "d", "c", kind),
        other: useGoogleDocRequests("o", "d", "c", other),
        withdraw: useWithdrawGoogleDocActions("o", "d", "c", kind),
      }),
      { wrapper },
    );
    try {
      await waitFor(() => expect(hook.result.current.other.isSuccess).toBe(true));
      expect<unknown>(hook.result.current.other.data).toEqual({ value: other });
      await act(async () => {
        await hook.result.current.withdraw.mutateAsync({ editId: "e", actions: [1] });
      });
      await waitFor(() => expect<unknown>(hook.result.current.current.data).toEqual({ value: `${kind} changed` }));
      expect<unknown>(hook.result.current.other.data).toEqual({ value: other });
    } finally {
      hook.unmount();
      qc.clear();
    }
  }
});

test("DEV actions update only the affected mission parts on success and refusal", async () => {
  const failure = new Error("refused");
  const session = { sessionId: "s", tool: "orca" } as const;
  const pull = { number: 1, headSha: "h" };
  for (const refused of [false, true]) {
    const dev = new Proxy(
      {},
      {
        get: (_, name) => async () => {
          if (refused) throw failure;
          return { name };
        },
      },
    );
    const { qc, wrapper } = setup({ dev });
    const hook = renderHook(() => ({ bridge: useDevBridgeActions("o", "m"), actions: useDevActions("o", "m") }), {
      wrapper,
    });
    try {
      const { bridge, actions } = hook.result.current;
      const operations = {
        connectOrca: () => bridge.connectOrca.mutateAsync(),
        startT3: () => bridge.startT3.mutateAsync({ prompt: "p" }),
        startOrca: () => bridge.startOrca.mutateAsync({ agent: "codex", prompt: "p" }),
        sendSession: () => bridge.send.mutateAsync({ ...session, message: "text" }),
        stopSession: () => bridge.stop.mutateAsync(session),
        commit: () => actions.commit.mutateAsync({}),
        land: () => actions.land.mutateAsync(),
        openPull: () => actions.openPull.mutateAsync({}),
        update: () => actions.update.mutateAsync(pull),
        merge: () => actions.merge.mutateAsync({ ...pull, method: "merge" }),
        rerun: () => actions.rerun.mutateAsync("1"),
      };
      for (const [name, run] of Object.entries(operations)) {
        const folder = !["merge", "rerun"].includes(name);
        const writesPull = ["openPull", "update", "merge", "rerun"].includes(name);
        const branch = writesPull || ["commit", "land"].includes(name);
        const expected = { bridge: !branch, pull: branch, changes: folder, diff: folder, files: false };
        for (const id of ["m", "other"])
          for (const part of Object.keys(expected))
            qc.setQueryData(keys.missionPart("o", id, `dev-${part}`), { name: "old" });
        await act(async () => {
          if (refused) await expect(run()).rejects.toBe(failure);
          else await run();
        });
        for (const id of ["m", "other"])
          for (const [part, touched] of Object.entries(expected)) {
            const state = qc.getQueryState(keys.missionPart("o", id, `dev-${part}`));
            const writes = id === "m" && touched && !refused && (part === "bridge" || (part === "pull" && writesPull));
            expect(state?.isInvalidated).toBe(id === "m" && touched && !writes);
            expect(state?.data).toEqual({ name: writes ? name : "old" });
          }
      }
    } finally {
      hook.unmount();
      qc.clear();
    }
  }
});
