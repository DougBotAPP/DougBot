import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import {
  type ApiClient,
  ApiError,
  ApiProvider,
  applyUnreadEvent,
  createHttpApi,
  type Issue,
  type IssuesView,
  keys,
  type SidebarItem,
  type SidebarSection,
  type SidebarView,
  useAddChannelMember,
  useApproveJoinRequest,
  useBlockValues,
  useChannelMemberLists,
  useCreateAgent,
  useCreateProposedAgent,
  useDecideActionCard,
  useDeleteCompanyRequest,
  useDenyJoinRequest,
  useImportVaultKeys,
  useMarkChannelRead,
  useReactWhatsApp,
  useSetAgentStyle,
  useSetChatPrefs,
  useSetIssuesView,
  useSetMyStatus,
  useSetNoticePref,
  useSetRightHandApprovals,
  useSetShowActivity,
  useSetSidebarItem,
  useSetSidebarOrder,
  useSetSidebarToolOrder,
  useSetSidebarView,
  useSetStart,
  useSharedBlock,
  useShareIssueWork,
  useStopWork,
  useStorageMigration,
  useTeamCard,
  useUnarchiveAgent,
  type WorkView,
} from "@dougbot/client";
import { useHeldWhile } from "@dougbot/client/lib/hold";
import { ISSUES_VIEW_DEFAULT } from "@dougbot/client/lib/issues-view";
import { useBlockActions, useSpecBlock } from "@dougbot/client/lib/use-spec-block";
import { exhaust } from "@dougbot/ui/testing/property";
import { QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { createQueryClient } from "@/app/query-client";

afterEach(cleanup);

function setup(client: ApiClient) {
  const messages: string[] = [];
  const qc = createQueryClient({
    onUnauthorized: () => messages.push("401"),
    onMutationError: (m) => messages.push(m),
    describeError: () => "toast",
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>
      <ApiProvider client={client}>{children}</ApiProvider>
    </QueryClientProvider>
  );
  return { qc, wrapper, messages };
}

// 0920d70926 f29f16fa86. A changed card refreshes all affected lists. A refusal refreshes only the card.
test("applying a card refreshes even the open invitations list just once, including cards that sent mail", async () => {
  for (const action of ["invite_people", "resend_invitation", "decide_join_request", "other"])
    for (const refused of [false, true]) {
      const where = { channelId: "c", messageId: "m", action };
      const { qc, wrapper } = setup({
        actionCards: {
          async decide() {
            if (refused) throw Error("changed");
            return {
              card: {
                state: "applied",
                params: { action, words: { invited: "a@example.test", email: "a@example.test", variant: "approve" } },
              },
            };
          },
        },
      } as unknown as ApiClient);
      const reads = [
        keys.roles,
        keys.members,
        keys.channels,
        keys.archivedChannels,
        keys.invitations,
        keys.inviteLinks,
        keys.credentials,
        keys.aiStatus,
      ];
      for (const key of reads) for (const org of ["org", "other"]) qc.setQueryData(key(org), true);
      for (const id of ["m", "other"]) qc.setQueryData(keys.actionCard("org", id), {});
      let requests = 0;
      const observer = new QueryObserver(qc, {
        queryKey: keys.allInvitations("org"),
        initialData: 0,
        staleTime: Infinity,
        queryFn: async () => ++requests,
      });
      const off = observer.subscribe(() => {});
      const hook = renderHook(() => useDecideActionCard("org", where), { wrapper });
      try {
        await act(async () => {
          const run = hook.result.current.mutateAsync("apply");
          if (refused) await expect(run).rejects.toThrow("changed");
          else await run;
        });
        expect(requests).toBe(refused ? 0 : 1);
        expect(qc.getQueryState(keys.actionCard("org", "m"))?.isInvalidated).toBe(refused);
        expect(qc.getQueryState(keys.actionCard("org", "other"))?.isInvalidated).toBe(false);
        for (const key of reads)
          for (const org of ["org", "other"])
            expect(qc.getQueryState(key(org))?.isInvalidated).toBe(!refused && org === "org");
      } finally {
        hook.unmount();
        off();
        qc.clear();
      }
    }
});

test("inline errors skip the global toast, successful changes refresh only their own lists and Vault inputs expire", async () => {
  for (const failure of [false, true])
    for (const vault of [true, false]) {
      const calls: unknown[][] = [];
      async function send(...args: unknown[]) {
        calls.push(args);
        if (failure) throw Error("failed");
        return { added: 1 };
      }
      const { qc, wrapper, messages } = setup({
        vault: { importKeys: send },
        whatsapp: { react: send },
      } as unknown as ApiClient);
      const hook = renderHook(() => ({ save: useImportVaultKeys("one"), react: useReactWhatsApp("one", "number") }), {
        wrapper,
      });
      const scopes = [keys.vaultOverview, keys.whatsappOverview];
      for (const key of scopes) for (const org of ["one", "two"]) qc.setQueryData(key(org), true);
      const input = {
        scope: "personal" as const,
        keys: [{ keyName: "test", secret: "synthetic-marker", replace: false }],
      };
      try {
        await act(async () => {
          const run = vault
            ? hook.result.current.save.mutateAsync(input)
            : hook.result.current.react.mutateAsync({ messageId: "msg", emoji: "👍" });
          if (failure) await expect(run).rejects.toThrow("failed");
          else await run;
        });
        expect(calls).toEqual(vault ? [["one", input]] : [["one", "number", "msg", "👍"]]);
        expect(messages).toEqual([]);
        for (const key of scopes)
          for (const org of ["one", "two"])
            expect(qc.getQueryState(key(org))?.isInvalidated).toBe(
              !failure && org === "one" && vault === (key === keys.vaultOverview),
            );
        expect(JSON.stringify(qc.getQueriesData({}))).not.toContain("synthetic-marker");
        hook.unmount();
        if (vault) await waitFor(() => expect(qc.getMutationCache().getAll()).toHaveLength(0));
      } finally {
        qc.clear();
      }
    }
});

// 426d7d5b2d. A read on another device must still reach a second client on the same device.
test("only the client that just marked the channel read suppresses its echo", async () => {
  const clients = [0, 1].map(() => setup({ dms: { markRead: async () => {} } } as unknown as ApiClient));
  const keysToCheck = [keys.channels, keys.dms, keys.unreadThreads];
  try {
    for (const { qc: origin, wrapper } of clients) {
      const hook = renderHook(() => useMarkChannelRead("org"), { wrapper });
      for (const { qc } of clients) for (const key of keysToCheck) qc.setQueryData(key("org"), []);
      const channelId = String(clients.findIndex((c) => c.qc === origin));
      await act(async () => {
        await hook.result.current.mutateAsync(channelId);
      });
      const event = { type: "channel.read", channelId };
      for (const { qc } of clients) {
        applyUnreadEvent(qc, "org", event);
        for (const key of keysToCheck) expect(qc.getQueryState(key("org"))?.isInvalidated).toBe(qc !== origin);
      }
      hook.unmount();
    }
  } finally {
    for (const { qc } of clients) qc.clear();
  }
});

test("unchanged sidebar actions cause no writes before, between or after real edits", async () => {
  for (const count of [0, 1, 5]) {
    const saved: (number | null | undefined)[] = [];
    const { qc, wrapper } = setup({
      orgs: {
        async setSidebarView(_org: string, view: SidebarView) {
          saved.push(view.chatWidth);
          return view;
        },
      },
    } as unknown as ApiClient);
    const hook = renderHook(() => useSetSidebarView("one"), { wrapper });
    try {
      const expected = Array.from({ length: count }, (_, i) => 300 + i);
      const change = hook.result.current;
      await act(async () => {
        change((now) => now);
        for (const width of expected) {
          change((now) => ({ ...now, chatWidth: width }));
          change((now) => now);
        }
      });
      await waitFor(() => expect(qc.isMutating()).toBe(0));
      expect(saved).toStrictEqual(expected);
      expect(qc.getQueryData<SidebarView>(keys.sidebarView("one"))?.chatWidth).toBe(expected.at(-1));
      if (!count) expect(qc.getQueryState(keys.sidebarView("one"))).toBeUndefined();
    } finally {
      hook.unmount();
      qc.clear();
    }
  }
});

// 5dbad587c3, 2d82d2bffe. A refused write may have another optimistic edit behind it.
// The final response is authoritative, even when both edits fail.
for (const kind of ["section", "tool", "item", "notification", "rightHand"] as const) {
  test(`two quick ${kind} choices keep the second preview until the last reply and recover after refusals`, async () => {
    for (let mask = 0; mask < 4; mask++) {
      const org = "one";
      const sections: SidebarSection[][] = [
        ["tools", "channels", "agents", "people"],
        ["agents", "channels", "people", "tools"],
        ["people", "channels", "tools", "agents"],
      ];
      const tools: SidebarItem[][] = [
        ["drive", "issues", "team"],
        ["issues", "team", "drive"],
        ["team", "drive", "issues"],
      ];
      const states = {
        section: sections.map((order) => ({ order, saved: true })),
        tool: tools,
        item: [{}, { drive: "always" }, {}],
        notification: [true, false, true].map((on) => ({ categories: [{ id: "tasks", on }], phones: 0 })),
        rightHand: ["before", "first", "second"].map((guidance) => ({ guidance, enabled: true })),
      }[kind];
      const key = {
        section: [...keys.sidebarOrder(org), "team"],
        tool: [...keys.sidebarToolOrder(org), "team"],
        item: keys.sidebarItems(org),
        notification: keys.noticePrefs(org),
        rightHand: keys.rightHandApprovals(org),
      }[kind];
      const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const;
      let persisted = states[0];
      let started = 0,
        reads = 0;
      const send = async () => {
        const index = started++;
        await gates[index]?.promise;
        if (mask & (1 << index)) throw new Error("refused");
        persisted = states[index + 1];
        return kind === "section" ? sections[index + 1] : persisted;
      };
      const { qc, wrapper } = setup({
        orgs: { setSidebarOrder: send, setSidebarToolOrder: send, setSidebarItem: send },
        notifications: { setPref: send },
        approvals: { setRightHand: send },
      } as unknown as ApiClient);
      qc.setQueryData(key, persisted);
      const observer = new QueryObserver(qc, {
        queryKey: key,
        staleTime: Infinity,
        queryFn: async () => {
          reads++;
          return persisted;
        },
      });
      const off = observer.subscribe(() => {});
      const hook = renderHook(
        () => {
          const section = useSetSidebarOrder(org);
          const tool = useSetSidebarToolOrder(org);
          const item = useSetSidebarItem(org);
          const notification = useSetNoticePref(org);
          const rightHand = useSetRightHandApprovals(org);
          return (i: number) => {
            if (kind === "rightHand") return rightHand.mutateAsync({ guidance: i === 1 ? "first" : "second" });
            if (kind === "section") return section.mutateAsync(sections[i] ?? null);
            if (kind === "tool") return tool.mutateAsync(tools[i] ?? null);
            if (kind === "item") return item.mutateAsync({ item: "drive", place: i === 1 ? "always" : "more" });
            return notification.mutateAsync({ category: "tasks", on: i === 2 });
          };
        },
        { wrapper },
      );
      try {
        let first: Promise<unknown> = Promise.resolve(),
          second = first;
        await act(async () => {
          first = hook.result.current(1).catch(() => null);
          second = hook.result.current(2).catch(() => null);
        });
        expect(started).toBe(1);
        expect(qc.getQueryData(key)).toEqual(states[2]);
        await act(async () => {
          gates[0].resolve();
          await first;
        });
        expect(started).toBe(2);
        expect(qc.getQueryData(key)).toEqual(states[2]);
        await act(async () => {
          gates[1].resolve();
          await second;
        });
        expect(qc.getQueryData(key)).toEqual(states[mask & 2 ? (mask & 1 ? 0 : 1) : 2]);
        expect(reads).toBe(mask & 2 ? 1 : 0);
      } finally {
        for (const gate of gates) gate.resolve();
        off();
        hook.unmount();
        qc.clear();
      }
    }
  });
}

// 75dea5ed19, 44eb26fc31, e42605adf0, 0b61fa89fc. These settings share one profile cache.
test("a refusal restores only the affected preference in its own workspace", async () => {
  for (let mask = 0; mask < 16; mask++) {
    const gate = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    let started = 0;
    const send = (bit: number) => async (_org: string, value: unknown) => {
      if (++started === 4) ready.resolve();
      await gate.promise;
      if (mask & bit) throw Error("refused");
      return value;
    };
    const { qc, wrapper } = setup({
      orgs: { setStart: send(1), setAgentStyle: send(2), setShowActivity: send(4), setChatPrefs: send(8) },
    } as unknown as ApiClient);
    const user = { id: "me" };
    const start = { page: "last" as const, channelId: null };
    const chatPrefs = { simpleMode: true };
    qc.setQueryData(keys.me, { user, organizations: [{ id: "one", agentStyle: null }, { id: "two" }] });
    const hook = renderHook(
      () => [useSetStart("one"), useSetAgentStyle("one"), useSetShowActivity("two"), useSetChatPrefs("two")] as const,
      { wrapper },
    );
    try {
      const [home, style, activity, chat] = hook.result.current;
      await act(async () => {
        const writes = [
          home.mutateAsync(start),
          style.mutateAsync("technical"),
          activity.mutateAsync(true),
          chat.mutateAsync(chatPrefs),
        ];
        await ready.promise;
        qc.setQueryData(keys.me, (me: object | undefined) => ({ ...me, user: { ...user, name: "new" } }));
        gate.resolve();
        await Promise.allSettled(writes);
      });
      expect(qc.getQueryData(keys.me)).toStrictEqual({
        user: { ...user, name: "new" },
        organizations: [
          { id: "one", agentStyle: mask & 2 ? null : "technical", ...(!(mask & 1) && { start }) },
          { id: "two", ...(!(mask & 4) && { showActivity: true }), ...(!(mask & 8) && { chatPrefs }) },
        ],
      });
    } finally {
      gate.resolve();
      hook.unmount();
      qc.clear();
    }
  }
});

test("serialized chat patches replay only surviving previews across refusals and account changes", async () => {
  for (const replace of [false, true])
    for (let mask = 0; mask < 8; mask++) {
      const gates = Array.from({ length: 3 }, () => Promise.withResolvers<void>());
      const patches = [{ fullMessages: true }, { simpleMode: true }, { fullMessages: false }];
      const initial = { advanced: true };
      let started = 0;
      const { qc, wrapper } = setup({
        orgs: {
          async setChatPrefs(_org: string, patch: object) {
            const index = started++;
            await gates[index]?.promise;
            if (mask & (1 << index)) throw Error("refused");
            return patch;
          },
        },
      } as unknown as ApiClient);
      const profile = (chatPrefs: object) => ({ user: { id: "me" }, organizations: [{ id: "one", chatPrefs }] });
      qc.setQueryData(keys.me, profile(initial));
      const hook = renderHook(() => useSetChatPrefs("one"), { wrapper });
      let writes: Promise<unknown>[] = [];
      try {
        await act(async () => {
          writes = patches.map((p) => hook.result.current.mutateAsync(p).catch(() => null));
        });
        expect(started).toBe(1);
        expect(qc.getQueryData(keys.me)).toEqual(profile(Object.assign({}, initial, ...patches)));
        if (replace) {
          qc.removeQueries({ queryKey: keys.me });
          qc.setQueryData(keys.me, profile({}));
          hook.rerender();
        }
        for (const [i, gate] of gates.entries()) {
          await act(async () => {
            gate.resolve();
            await writes[i];
          });
          const remaining = patches.filter((_, k) => k > i || !(mask & (1 << k)));
          expect(qc.getQueryData(keys.me)).toEqual(profile(replace ? {} : Object.assign({}, initial, ...remaining)));
          if (replace) expect(started).toBe(1);
        }
      } finally {
        for (const gate of gates) gate.resolve();
        hook.unmount();
        qc.clear();
      }
    }
});

test("late approval preference replies never replace another account's settings", async () => {
  for (const fail of [true, false]) {
    const gate = Promise.withResolvers<void>();
    let sent = 0;
    const { qc, wrapper } = setup({
      approvals: {
        async setRightHand() {
          sent++;
          await gate.promise;
          if (fail) throw Error("refused");
          return { enabled: true };
        },
      },
    } as unknown as ApiClient);
    const key = keys.rightHandApprovals("one");
    qc.setQueryData(keys.me, { user: { id: "before" } });
    qc.setQueryData(key, { enabled: false });
    const hook = renderHook(() => useSetRightHandApprovals("one"), { wrapper });
    try {
      let pending: Promise<unknown>[] = [];
      await act(async () => {
        pending = [true, false].map((enabled) => hook.result.current.mutateAsync({ enabled }).catch(() => null));
      });
      qc.setQueryData(keys.me, { user: { id: "after" } });
      qc.setQueryData(key, { enabled: false, guidance: "new" });
      hook.rerender();
      await act(async () => {
        gate.resolve();
        await Promise.all(pending);
      });
      expect(sent).toBe(1);
      expect(qc.getQueryData(key)).toStrictEqual({ enabled: false, guidance: "new" });
      expect(qc.getQueryState(key)?.isInvalidated).toBe(false);
    } finally {
      gate.resolve();
      hook.unmount();
      qc.clear();
    }
  }
});

test("7860053adc: every join decision reconciles membership and sidebar counts even after a conflict", async () => {
  for (const approve of [false, true])
    for (const conflict of [false, true]) {
      const decide = async () => {
        if (conflict) throw Error("answered");
      };
      const { qc, wrapper } = setup({ joinRequests: { approve: decide, deny: decide } } as unknown as ApiClient);
      const reads = [keys.people, keys.members, keys.invitations, keys.overview, keys.roles];
      for (const key of reads) for (const org of ["o", "other"]) qc.setQueryData(key(org), true);
      const useDecision = approve ? useApproveJoinRequest : useDenyJoinRequest;
      const hook = renderHook(() => useDecision("o"), { wrapper });
      try {
        await act(async () => {
          const run = hook.result.current.mutateAsync({ id: "request" });
          if (conflict) await expect(run).rejects.toThrow("answered");
          else await run;
        });
        for (const key of reads)
          for (const org of ["o", "other"])
            expect(qc.getQueryState(key(org))?.isInvalidated).toBe(org === "o" && key !== keys.roles);
      } finally {
        hook.unmount();
        qc.clear();
      }
    }
});

test("f3e1e0e64e: only a transition out of a running storage copy refreshes usage and limits", async () => {
  for (const was of ["running", "done", null])
    for (const status of ["running", "done", "failed", null]) {
      const { qc, wrapper } = setup({
        storage: { migration: async () => (status ? { status } : null) },
      } as unknown as ApiClient);
      for (const org of ["o", "other"]) for (const key of [keys.storage, keys.limits]) qc.setQueryData(key(org), true);
      qc.setQueryData(keys.storageMigration("o"), was ? { status: was } : null);
      const hook = renderHook(() => useStorageMigration("o", false), { wrapper });
      try {
        await act(async () => {
          await hook.result.current.refetch({ throwOnError: true });
        });
        for (const org of ["o", "other"])
          for (const key of [keys.storage, keys.limits])
            expect(qc.getQueryState(key(org))?.isInvalidated).toBe(
              org === "o" && was === "running" && status !== "running",
            );
        expect(qc.getQueryState(keys.storageMigration("o"))?.isInvalidated).toBe(false);
      } finally {
        hook.unmount();
        qc.clear();
      }
    }
});

test("a member change waits for its own list, a request form shows errors inline and removes only its own row", async () => {
  for (const fail of [true, false])
    for (const id of ["a", "b"]) {
      const argumentsSeen: unknown[][] = [];
      const write = async (...args: unknown[]) => {
        if (fail) throw Error("refused");
        argumentsSeen.push(args);
      };
      const { qc, wrapper, messages } = setup({
        chat: { addMember: write },
        system: { deleteCompanyRequest: write },
      } as unknown as ApiClient);
      for (const row of ["a", "b"]) qc.setQueryData(keys.companyRequest(row), true);
      const read = Promise.withResolvers<number>();
      let refreshed = false;
      const off = new QueryObserver(qc, {
        queryKey: keys.channelMembers("o", id),
        initialData: 0,
        staleTime: Infinity,
        queryFn: () => {
          refreshed = true;
          return read.promise;
        },
      }).subscribe(() => {});
      const hook = renderHook(() => ({ add: useAddChannelMember("o"), remove: useDeleteCompanyRequest() }), {
        wrapper,
      });
      try {
        await act(async () => {
          const request = hook.result.current.remove.mutateAsync(id);
          if (fail) await expect(request).rejects.toThrow("refused");
          else await request;
          expect(messages).toEqual([]);
          const member = { userId: "u" };
          let settled = false;
          const change = hook.result.current.add.mutateAsync({ channelId: id, member }).finally(() => {
            settled = true;
          });
          if (fail) await expect(change).rejects.toThrow("refused");
          else {
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(refreshed).toBe(true);
            expect(settled).toBe(false);
            read.resolve(1);
            await change;
            expect(argumentsSeen).toEqual([[id], ["o", id, member]]);
          }
        });
        expect(messages).toEqual(fail ? ["toast"] : []);
        expect(refreshed).toBe(!fail);
        for (const row of ["a", "b"])
          expect(qc.getQueryData(keys.companyRequest(row))).toBe(fail || id !== row ? true : undefined);
      } finally {
        read.resolve(1);
        hook.unmount();
        off();
        qc.clear();
      }
    }
});

test("605ecd33e6: block edits stay local to their version and idle renders reuse the state", async () => {
  const writes: unknown[] = [];
  const { qc, wrapper } = setup({
    artifacts: {
      async setBlockState(_org: string, _id: string, version: number, values: Record<string, unknown>) {
        writes.push([version, values]);
        return { id: "b", version, rev: 1, changes: {}, state: values };
      },
    },
  } as unknown as ApiClient);
  for (const version of [1, 2])
    qc.setQueryData(keys.blockState("org", "b", version), {
      id: "b",
      version,
      rev: 0,
      changes: {},
      state: { x: version },
    });
  const h = renderHook((v: number) => useBlockValues("org", "b", v), { wrapper, initialProps: 1 });
  try {
    const first = h.result.current.state;
    h.rerender(1);
    const again = h.result.current.state;
    act(() => h.result.current.set({ x: 7 }));
    expect(h.result.current.state.x).toBe(7);
    h.rerender(2);
    expect(h.result.current.state.x).toBe(2);
    expect(writes).toEqual([[1, { x: 7 }]]);
    expect(again).toBe(first);
  } finally {
    h.unmount();
    qc.clear();
  }
});

test("0c380da6b5: idle renders reuse the computed view, changes to locale or state recompute it", async () => {
  const { qc, wrapper } = setup({} as ApiClient);
  const key = keys.blockState("org", "b", 1);
  const raw = { parts: [{ type: "text", text: "{v:mil}" }], state: { v: 10 } };
  const seed = { id: "b", version: 1, rev: 0, changes: {}, state: { v: 10 } };
  qc.setQueryData(key, seed);
  const h = renderHook(
    (locale: string) => useSpecBlock("org", "b", 1, raw, { locale, thousand: locale === "en" ? "k" : "mil" }),
    { wrapper, initialProps: "en" },
  );
  try {
    const first = h.result.current.view;
    expect(first?.parts[0]).toMatchObject({ text: "R$ 10k" });
    for (const locale of ["en", "pt-BR", "en", "pt-BR"]) {
      h.rerender(locale);
      const view = h.result.current.view;
      expect(view?.parts[0]).toMatchObject({ text: locale === "en" ? "R$ 10k" : "R$ 10 mil" });
      h.rerender(locale);
      expect(h.result.current.view).toBe(view);
    }
    act(() => {
      qc.setQueryData(key, { ...seed, rev: 1, state: { v: 20 } });
    });
    await waitFor(() => expect(h.result.current.view?.parts[0]).toMatchObject({ text: "R$ 20 mil" }));
  } finally {
    h.unmount();
    qc.clear();
  }
});

test("4e3688e11b: expansion survives remounts for the same viewer and version; a double press only replies once after approval", async () => {
  const events: string[] = [];
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { qc, wrapper } = setup({
    artifacts: {
      async blockAct(org: string, id: string, act: string) {
        events.push([org, id, act].join("/"));
      },
      async reply(_org: string, _id: string, text: string) {
        events.push(text);
        return { id: "r" };
      },
    },
  } as unknown as ApiClient);
  const open = (viewer: string, v: number) =>
    renderHook(
      () =>
        useBlockActions("org", "action", v, viewer, null, {
          uuid: () => "request",
          approve: async () => {
            events.push("approval");
            await gate;
            events.push("approved");
          },
          sendFailed: () => events.push("failed"),
          actFailed: () => events.push("failed"),
        }),
      { wrapper },
    );
  const h = open("Ana", 1);
  try {
    act(() => {
      h.result.current.openWhole();
      for (let i = 0; i < 3; i++) h.result.current.say("key", "message", "Approve", true);
    });
    expect(events).toEqual(["approval"]);
    release();
    await waitFor(() => expect(h.result.current.said.has("key")).toBe(true));
    expect(events).toEqual(["approval", "approved", "message"]);
    await act(async () => {
      for (let i = 0; i < 3; i++) h.result.current.act("yes");
    });
    expect(events.slice(3)).toEqual(["org/action/yes"]);
    h.unmount();
    for (const viewer of ["Bia", "Ana"])
      for (const version of [1, 2]) {
        const other = open(viewer, version);
        expect(other.result.current.open).toBe(viewer === "Ana" && version === 1);
        expect(other.result.current.said.has("key")).toBe(viewer === "Ana" && version === 1);
        other.unmount();
      }
  } finally {
    release();
    qc.clear();
  }
});

test("untouched pages never write defaults and an active edit hides only its own key from socket updates", async () => {
  const writes: unknown[] = [];
  const { qc, wrapper } = setup({
    artifacts: {
      async setBlockState(_org: string, _id: string, version: number, values: Record<string, unknown>) {
        writes.push(values);
        return { id: "b", version, rev: 3, state: { ...values, y: 3 }, changes: {} };
      },
    },
  } as unknown as ApiClient);
  const key = keys.blockState("org", "b", 1);
  const seed = { id: "b", version: 1, rev: 1, changes: {}, state: { x: 1, y: 2 } };
  qc.setQueryData(key, seed);
  const h = renderHook(() => useSharedBlock("org", "b", 1), { wrapper });
  try {
    const first = h.result.current.forPage;
    act(() => h.result.current.fromPage({ x: 0, y: 0 }, false));
    h.rerender();
    expect(h.result.current.forPage).toBe(first);
    act(() => h.result.current.fromPage({ x: 0, y: 2 }, true));
    expect(h.result.current.forPage?.state).toEqual({ y: 2 });
    act(() => {
      qc.setQueryData(key, { ...seed, rev: 2, state: { x: 5, y: 3 } });
    });
    h.rerender();
    expect(h.result.current.forPage?.state).toEqual({ y: 3 });
    expect(h.result.current.changing).toEqual(new Set(["x"]));
    h.unmount();
    expect(writes).toEqual([{ x: 0 }]);
  } finally {
    h.unmount();
    qc.clear();
  }
});

test("an optimistic title reset survives partial replies and rolls back only on refusal", async () => {
  for (const groupsName of ["", " \t "])
    for (const refuse of [false, true]) {
      const gate = Promise.withResolvers<void>();
      const { qc, wrapper } = setup({
        orgs: {
          async setChatPrefs(_org: string, patch: object) {
            if (!("groupsName" in patch)) return patch;
            await gate.promise;
            if (refuse) throw Error("refused");
            return { advanced: true };
          },
        },
      } as unknown as ApiClient);
      const profile = (prefs: object) => ({
        user: { id: "me" },
        organizations: [{ id: "one", chatPrefs: { advanced: true, ...prefs } }],
      });
      const old = { groupsName: "Clientes" };
      qc.setQueryData(keys.me, profile(old));
      const hook = renderHook(() => useSetChatPrefs("one"), { wrapper });
      let done: Promise<unknown> | undefined;
      try {
        await act(async () => {
          done = Promise.all([
            hook.result.current.mutateAsync({ groupsName }).catch(() => null),
            hook.result.current.mutateAsync({ simpleMode: false }),
          ]);
        });
        expect(qc.getQueryData(keys.me)).toEqual(profile({ simpleMode: false }));
        await act(async () => {
          gate.resolve();
          await done;
        });
        expect(qc.getQueryData(keys.me)).toEqual(profile({ ...(refuse ? old : {}), simpleMode: false }));
      } finally {
        gate.resolve();
        await done;
        hook.unmount();
        qc.clear();
      }
    }
});

// 9b46140cc6, 93c810637a. The availability picker and text field are independent edits on one row.
test("status previews survive overlapping saves without rolling back another member or a newer profile", async () => {
  for (const availability of ["out", "hidden", "away", "busy", "auto"] as const)
    for (let mask = 0; mask < 4; mask++) {
      const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const;
      const initial = {
        userId: "me",
        availability: "auto",
        presence: "online",
        online: true,
        status: null,
        name: "before",
      };
      const pick = {
        availability,
        presence: availability === "auto" ? "online" : availability,
        online: availability !== "out" && availability !== "hidden",
      };
      const line = { status: { text: "away", emoji: null, until: null } };
      let calls = 0;
      let server = { ...initial } as object;
      const { qc, wrapper } = setup({
        orgs: {
          async setStatus(_org: string, input: { availability?: string }) {
            const i = calls++;
            await gates[i]?.promise;
            if (mask & (1 << i)) throw Error("refused");
            server = { ...server, ...(input.availability ? pick : line) };
            return server;
          },
        },
      } as unknown as ApiClient);
      const key = keys.people("org");
      const other = { userId: "other", name: "new member" };
      qc.setQueryData(key, [initial]);
      const hook = renderHook(() => useSetMyStatus("org", "me"), { wrapper });
      const writes: Promise<unknown>[] = [];
      try {
        await act(async () => {
          writes.push(hook.result.current.mutateAsync({ availability }).catch(() => null));
          writes.push(hook.result.current.mutateAsync({ status: { text: " away " } }).catch(() => null));
        });
        expect(qc.getQueryData(key)).toEqual([{ ...initial, ...pick, ...line }]);
        expect(calls).toBe(1);
        qc.setQueryData(key, [{ ...initial, ...pick, ...line, name: "current" }, other]);
        for (const [i, gate] of gates.entries()) {
          await act(async () => {
            gate.resolve();
            await writes[i];
          });
          expect(qc.getQueryData(key)).toEqual([
            { ...initial, ...(mask & 1 ? {} : pick), ...(i === 1 && mask & 2 ? {} : line), name: "current" },
            other,
          ]);
        }
        expect(calls).toBe(2);
      } finally {
        for (const gate of gates) gate.resolve();
        await Promise.all(writes);
        hook.unmount();
        qc.clear();
      }
    }
});

// 5b7be01470, ae91194337. Every way of adding or restoring an agent changes the same count.
test("agent changes refresh the workspace count and both lists once, only on success", async () => {
  const where = { messageId: "m", channelId: "c" };
  for (const refused of [false, true])
    for (const action of ["create", "proposal", "restore", "team", "undo"] as const) {
      const save = async () => {
        if (refused) throw Error("refused");
        return { proposal: { ...where, state: "created" }, card: { state: action === "undo" ? "undone" : "created" } };
      };
      const { qc, wrapper } = setup({
        agents: { create: save, createProposed: save, unarchive: save, createTeam: save, undoTeam: save },
      } as unknown as ApiClient);
      const hook = renderHook(
        () => {
          const create = useCreateAgent("one"),
            proposal = useCreateProposedAgent("one"),
            restore = useUnarchiveAgent("one"),
            team = useTeamCard("one", where);
          return {
            create: () => create.mutateAsync({ name: "A", handle: "a" }),
            proposal: () => proposal.mutateAsync(where),
            restore: () => restore.mutateAsync("a"),
            team: () => team.create.mutateAsync(),
            undo: () => team.undo.mutateAsync(),
          };
        },
        { wrapper },
      );
      const read: string[] = [];
      const resources = [keys.agents, keys.formerAgents, keys.overview, keys.team];
      const off = ["one", "other"].flatMap((org) =>
        resources.map((key) => {
          const queryKey = key(org);
          return new QueryObserver(qc, {
            queryKey,
            initialData: 1,
            staleTime: Infinity,
            queryFn: async () => read.push(queryKey.join("/")),
          }).subscribe(() => {});
        }),
      );
      try {
        await act(async () => {
          const result = hook.result.current[action]();
          if (refused) await expect(result).rejects.toThrow("refused");
          else await result;
        });
        expect(read.sort()).toEqual(refused ? [] : resources.map((key) => key("one").join("/")).sort());
      } finally {
        for (const stop of off) stop();
        hook.unmount();
        qc.clear();
      }
    }
});

test("late status replies and queued edits cannot cross an account change", async () => {
  for (const refused of [false, true])
    for (const sameUser of [false, true]) {
      const gate = Promise.withResolvers<void>();
      let sends = 0;
      const { qc, wrapper } = setup({
        orgs: {
          async setStatus() {
            sends++;
            await gate.promise;
            if (refused) throw Error("refused");
            return { userId: "me", availability: "away", presence: "away", online: true, status: null };
          },
        },
      } as unknown as ApiClient);
      const key = keys.people("org");
      const people = [{ userId: "me", availability: "auto", presence: "online", online: true, status: null }];
      qc.setQueryData(keys.me, { user: { id: "me" } });
      qc.setQueryData(key, people);
      const hook = renderHook(() => useSetMyStatus("org", "me"), { wrapper });
      let writes: Promise<unknown>[] = [];
      try {
        await act(async () => {
          writes = [true, false].map((first) =>
            hook.result.current.mutateAsync({ availability: first ? "away" : "busy" }).catch(() => null),
          );
        });
        expect(sends).toBe(1);
        qc.removeQueries({ queryKey: keys.me });
        qc.setQueryData(keys.me, { user: { id: sameUser ? "me" : "other" } });
        qc.setQueryData(key, people);
        hook.rerender();
        await act(async () => {
          gate.resolve();
          await Promise.all(writes);
        });
        expect(sends).toBe(1);
        expect(qc.getQueryData(key)).toEqual(people);
      } finally {
        gate.resolve();
        hook.unmount();
        qc.clear();
      }
    }
});

test("stopping or sharing a work never refreshes another stay, even for the same person", async () => {
  for (const share of [true, false])
    for (const switched of [true, false])
      for (const status of [200, 409, 500]) {
        const notices: string[] = [];
        let reads = 0;
        const work = {
          id: "w",
          channelId: "c",
          runId: "r",
          requestedByUserId: "me",
          homeThreadId: "t",
          anchorMessageId: "m",
          status: "live",
        } as WorkView;
        const issue = {
          id: "i",
          channelId: "c",
          backgroundWork: work,
          createdBy: { type: "person", id: "me" },
        } as Issue;
        const perform = async () => {
          if (switched) {
            qc.removeQueries({ queryKey: keys.me });
            qc.setQueryData(keys.me, { user: { id: "me" } });
          }
          if (status !== 200) throw new ApiError(status, "run_finished", "Failed");
        };
        const { qc, wrapper, messages } = setup({
          agents: { cancelRun: perform },
          issues: { share: perform },
          chat: {
            messages: async () => {
              reads++;
              return [{ id: "m", longWork: { ...work, status: "canceled" } }];
            },
          },
        } as unknown as ApiClient);
        const view = keys.thread("o", "c", "t");
        qc.setQueryData(keys.me, { user: { id: "me" } });
        qc.setQueryData(keys.channels("o"), [{ id: "c", visibility: "private" }]);
        qc.setQueryData(view, [{ id: "m", longWork: work }]);
        qc.setQueryData(keys.issues("o"), []);
        const hook = renderHook(
          () => {
            const stop = useStopWork("o", work, () => notices.push("error"));
            const send = useShareIssueWork("o", issue, "me", false, (key) => notices.push(key));
            return { stop, send };
          },
          { wrapper },
        );
        const { stop, send } = hook.result.current;
        if (!send) throw Error("missing share");
        await act(async () => {
          const saving = share ? send.mutateAsync() : stop.mutateAsync("r");
          if (status === 500 || (status === 409 && share)) await expect(saving).rejects.toBeInstanceOf(ApiError);
          else await saving;
        });
        expect(messages).toEqual([]);
        expect(reads).toBe(!switched && !share ? 1 : 0);
        expect(qc.getQueryState(keys.issues("o"))?.isInvalidated).toBe(!switched && share && status === 200);
        expect(qc.getQueryData(view)).toEqual([
          { id: "m", longWork: !switched && !share ? { ...work, status: "canceled" } : work },
        ]);
        expect(notices).toEqual(
          switched
            ? []
            : share
              ? [status === 200 ? "work.shared" : "work.shareFailed"]
              : status === 500
                ? ["error"]
                : [],
        );
        hook.unmount();
        qc.clear();
      }
});

test("153f1fcafc a471026fa0 live additions cannot hide rows or collide with a form while it submits and closes", () => {
  const initialProps = { busy: false, closing: false, live: ["first"] };
  const { result, rerender } = renderHook(({ busy, closing, live }) => useHeldWhile(live, busy || closing), {
    initialProps,
  });
  exhaust(
    Array.from({ length: 64 }, (_, i) => i),
    (mask) => {
      const history = [initialProps];
      rerender(initialProps);
      for (let i = 0; i < 3; i++) {
        const next = {
          busy: Boolean(mask & (1 << (2 * i))),
          closing: Boolean(mask & (2 << (2 * i))),
          live: [`created-${i}`],
        };
        history.push(next);
        rerender(next);
        const visible = history.findLast((r) => !r.busy && !r.closing)?.live ?? initialProps.live;
        expect(result.current).toBe(visible);
        expect(result.current.includes(`created-${i}`)).toBe(!next.busy && !next.closing);
      }
    },
  );
});

test("picker reads share requests while reordering, reopening and refreshing preserve each channel cache", async () => {
  const calls: string[][] = [];
  const org = "org",
    channels = Array.from({ length: 101 }, () => ({ id: crypto.randomUUID() }));
  const api = createHttpApi({
    fetch: async (path) => {
      const ids = new URL(path, "https://example.test").searchParams.get("ids")?.split(",");
      const id = path.split("/").at(-2) ?? "";
      calls.push(ids ?? [id]);
      const members = (channelId: string) => [{ type: "person", id: `${channelId}-${calls.length}` }];
      return Response.json(
        ids
          ? { lists: ids.toReversed().map((channelId) => ({ channelId, members: members(channelId) })) }
          : { members: members(id) },
      );
    },
  });
  const { wrapper, qc } = setup(api);
  const { result, rerender, unmount } = renderHook((list: typeof channels) => useChannelMemberLists(org, list), {
    initialProps: channels.slice(0, 0),
    wrapper,
  });
  expect(calls).toEqual([]);
  rerender(channels);
  expect(result.current.pending).toBe(true);
  await waitFor(() => expect(result.current.pending).toBe(false));
  expect(calls.map((c) => c.length).sort((a, b) => a - b)).toEqual([1, 100]);
  const before = result.current.byId;
  rerender([]);
  rerender(channels.toReversed());
  expect(result.current.byId).toEqual(before);
  expect(calls).toHaveLength(2);
  const id = channels[37]?.id ?? "";
  await act(async () => {
    await qc.invalidateQueries({ queryKey: keys.channelMembers(org, id) });
  });
  await waitFor(() => expect(result.current.byId.get(id)?.[0]?.id).toBe(`${id}-3`));
  expect(calls.slice(2)).toEqual([[id]]);
  exhaust(
    channels.filter((c) => c.id !== id),
    (c) => expect(result.current.byId.get(c.id)).toBe(before.get(c.id)),
  );
  unmount();
  qc.clear();
});

test("edits during the initial sidebar read retain saved folders and never cross workspaces or a discarded read", async () => {
  for (const outcome of ["ok", "reject", "switch", "removed"]) {
    const writes: [string, SidebarView][] = [];
    const { qc, wrapper } = setup({
      orgs: {
        async setSidebarView(org: string, v: SidebarView) {
          writes.push([org, v]);
          return v;
        },
      },
    } as unknown as ApiClient);
    const queryKey = keys.sidebarView("one");
    let finish!: (value: SidebarView) => void;
    let fail!: (e: Error) => void;
    const incoming = new Promise<SidebarView>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
    const saved: SidebarView = {
      agentSort: "mine",
      showAllAgents: true,
      folders: [{ id: "f", name: "Team", items: ["a:1"] }],
      pins: { agents: ["1"], people: [], channels: [] },
    };
    const loading = qc.fetchQuery({ queryKey, queryFn: () => incoming, retry: false }).catch(() => undefined);
    const hook = renderHook((org: string) => useSetSidebarView(org), { wrapper, initialProps: "one" });
    try {
      await act(async () => {
        hook.result.current((now) => ({ ...now, chatWidth: 320 }));
        hook.result.current((now) => ({ ...now, showAllAgents: false }));
      });
      expect(writes).toEqual([]);
      if (outcome === "switch") hook.rerender("two");
      if (outcome === "removed") qc.removeQueries({ queryKey });
      await act(async () => {
        if (outcome === "reject") fail(new Error("unavailable"));
        else finish(saved);
        await loading;
      });
      await waitFor(() => expect(qc.isMutating()).toBe(0));
      const first = { ...saved, chatWidth: 320 };
      expect(writes).toEqual(
        outcome === "ok"
          ? [
              ["one", first],
              ["one", { ...first, showAllAgents: false }],
            ]
          : [],
      );
    } finally {
      hook.unmount();
      qc.clear();
    }
  }
});

test("initial issues view edits keep the incoming fields unless the user resets the view", async () => {
  for (const reset of [false, true]) {
    const writes: IssuesView[] = [];
    const { qc, wrapper } = setup({
      orgs: {
        async setIssuesView(_org: string, v: IssuesView) {
          writes.push(v);
          return v;
        },
      },
    } as unknown as ApiClient);
    const saved = { ...ISSUES_VIEW_DEFAULT, showCanceled: true, labels: ["x"] };
    let finish!: (v: IssuesView) => void;
    const incoming = new Promise<IssuesView>((r) => {
      finish = r;
    });
    const loading = qc.fetchQuery({ queryKey: keys.issuesView("one"), queryFn: () => incoming });
    const hook = renderHook(() => useSetIssuesView("one"), { wrapper });
    try {
      await act(async () => {
        hook.result.current(reset ? null : { hideEmpty: true });
      });
      expect(writes).toEqual([]);
      await act(async () => {
        finish(saved);
        await loading;
      });
      await waitFor(() => expect(writes).toEqual([reset ? ISSUES_VIEW_DEFAULT : { ...saved, hideEmpty: true }]));
    } finally {
      hook.unmount();
      qc.clear();
    }
  }
});
