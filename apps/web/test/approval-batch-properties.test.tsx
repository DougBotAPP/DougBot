import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import {
  type ApiClient,
  ApiProvider,
  type Approval,
  keys,
  useCancelApproval,
  useDecideApproval,
  useDecideApprovals,
} from "@dougbot/client";
import { approvalDrafts } from "@dougbot/client/lib/approval-draft";
import { isCancelledError, QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";

afterEach(cleanup);

test("one decision response publishes each list and refreshes each counter once, preserving earlier outcomes", async () => {
  for (const count of [50, 5, 1])
    for (const mode of ["approve", "refuse"] as const) {
      const qc = new QueryClient();
      const list = keys.approvals("org");
      const card = [...list, "card", "m"];
      const events = Array.from(
        { length: count },
        (_, i) =>
          ({
            id: String(i),
            status: mode === "approve" ? "approved" : "refused",
            messageId: i % 3 === 2 ? "other" : "m",
            threadId: "thread",
            routineId: "routine",
            canDecide: false,
          }) as Approval,
      );
      const pending = events.map((row) => ({ ...row, status: "pending" as const, canDecide: true }));
      const known = pending.slice(0, Math.ceil(count / 2));
      qc.setQueryData(list, known);
      qc.setQueryData(keys.approvals("other"), known);
      qc.setQueryData(
        card,
        known.filter((x) => x.messageId === "m"),
      );
      const first = events[0];
      if (!first) throw Error("missing first request");
      const latest = mode === "approve" ? { ...first, result: { ok: true, text: "done" } } : first;
      qc.setQueryData(keys.approval("org", first.id), latest);
      const counters = [keys.unreadThreads("org"), keys.routines("org")];
      const reads = [0, 0];
      const stops = counters.map((queryKey, i) =>
        new QueryObserver(qc, {
          queryKey,
          initialData: 0,
          staleTime: Infinity,
          queryFn: async () => {
            reads[i] = (reads[i] ?? 0) + 1;
            return reads[i];
          },
        }).subscribe(() => {}),
      );
      const client = {
        approvals: { decideMany: async () => ({ approvals: events, skipped: [] }) },
      } as unknown as ApiClient;
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={qc}>
          <ApiProvider client={client}>{children}</ApiProvider>
        </QueryClientProvider>
      );
      const hook = renderHook(() => useDecideApprovals("org"), { wrapper });
      try {
        await act(async () => {
          await hook.result.current.mutateAsync({ ids: events.map((x) => x.id), decision: mode });
        });
        const merged = events.map((x) => (x.id === first.id ? latest : x));
        const expected = [...merged.slice(known.length).reverse(), ...merged.slice(0, known.length)];
        expect(qc.getQueryData(list)).toEqual(expected);
        expect(qc.getQueryData(card)).toEqual(expected.filter((x) => x.messageId === "m"));
        expect(qc.getQueryData([...list, "card", "other"])).toBeUndefined();
        expect(qc.getQueryData(keys.approvals("other"))).toEqual(known);
        for (const a of merged) expect(qc.getQueryData(keys.approval("org", a.id))).toEqual(a);
        expect([qc.getQueryState(list)?.dataUpdateCount, qc.getQueryState(card)?.dataUpdateCount, ...reads]).toEqual([
          2, 2, 1, 1,
        ]);
      } finally {
        hook.unmount();
        for (const stop of stops) stop();
        qc.clear();
      }
    }
});

test("an account switch ends a pending decision before another request or cache update", async () => {
  for (const mode of ["edited", "plain", "single", "cancel", "failure"])
    for (const replace of [false, true]) {
      const qc = new QueryClient();
      const list = keys.approvals("org");
      const second = [{ id: "current" }];
      const arrived = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const calls: string[] = [];
      const submit = async (_org: string, id: string) => {
        calls.push(id);
        arrived.resolve();
        await release.promise;
        return { id, status: "approved", canDecide: false };
      };
      const client = {
        approvals: {
          approve: submit,
          cancel: submit,
          decideMany: async () => {
            const a = await submit("org", "batch");
            if (mode === "failure") throw Error("old");
            return { approvals: [a], skipped: [] };
          },
        },
      } as unknown as ApiClient;
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={qc}>
          <ApiProvider client={client}>{children}</ApiProvider>
        </QueryClientProvider>
      );
      qc.setQueryData(keys.me, { user: { id: "old" } });
      const hook = renderHook(
        () => ({ batch: useDecideApprovals("org"), one: useDecideApproval("org"), cancel: useCancelApproval("org") }),
        { wrapper },
      );
      try {
        if (mode === "edited")
          for (const id of ["a", "b"]) {
            approvalDrafts.open(id, {
              from: null,
              bcc: null,
              subject: null,
              body: { value: "initial", maxLength: 100, required: true },
            });
            approvalDrafts.set(id, { body: "edited" });
          }
        await act(async () => {
          const mutations = hook.result.current;
          const send =
            mode === "cancel"
              ? mutations.cancel.mutateAsync("a")
              : mode === "single"
                ? mutations.one.mutateAsync({ id: "a", decision: "approve" })
                : mutations.batch.mutateAsync({ ids: ["a", "b", "c"], decision: "approve" });
          await arrived.promise;
          if (replace) qc.clear();
          qc.setQueryData(keys.me, { user: { id: replace ? "old" : "new" } });
          qc.setQueryData(list, second);
          release.resolve();
          await send.catch((error) => {
            if (mode !== "failure" && !isCancelledError(error)) throw error;
          });
        });
        expect(calls.length).toBe(1);
        expect(qc.getQueryData(list)).toEqual(second);
        expect(qc.getQueryState(list)?.isInvalidated).toBeFalse();
        expect(qc.getQueryCache().findAll({ queryKey: list }).length).toBe(1);
      } finally {
        hook.unmount();
        approvalDrafts.clear();
        qc.clear();
      }
    }
});

test("a session ending before the first send or during publication never hands the batch to its replacement", async () => {
  for (const when of ["click", "publish"]) {
    const qc = new QueryClient();
    const list = keys.approvals("org");
    const second = [{ id: "current" }];
    let calls = 0;
    const client = {
      approvals: {
        decideMany: async () => {
          calls++;
          return { approvals: [{ id: "old", status: "refused" }], skipped: [] };
        },
      },
    } as unknown as ApiClient;
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>
        <ApiProvider client={client}>{children}</ApiProvider>
      </QueryClientProvider>
    );
    qc.setQueryData(keys.me, { user: { id: "old" } });
    qc.setQueryData(list, []);
    const hook = renderHook(() => useDecideApprovals("org"), { wrapper });
    const swap = () => {
      qc.clear();
      qc.setQueryData(keys.me, { user: { id: "new" } });
      qc.setQueryData(list, second);
    };
    let switched = false;
    const stop = qc.getQueryCache().subscribe(({ query, type }) => {
      if (!switched && when === "publish" && type === "updated" && query.queryKey[2] === "approvals") {
        switched = true;
        swap();
      }
    });
    try {
      await act(async () => {
        const send = hook.result.current.mutateAsync({ ids: ["old"], decision: "refuse" });
        if (when === "click") swap();
        await send.catch((error) => {
          if (!isCancelledError(error)) throw error;
        });
      });
      expect(calls).toBe(when === "click" ? 0 : 1);
      expect(qc.getQueryData(list)).toEqual(second);
      expect(qc.getQueryState(list)?.isInvalidated).toBeFalse();
      expect(qc.getQueryData(keys.approval("org", "old"))).toBeUndefined();
    } finally {
      stop();
      hook.unmount();
      qc.clear();
    }
  }
});

test("rerendering into another account cannot rebind a queued decision", async () => {
  for (const replace of [false, true]) {
    const qc = new QueryClient({ defaultOptions: { mutations: { scope: { id: "serial" } } } });
    const gate = Promise.withResolvers<void>();
    const sent: string[] = [];
    const client = {
      approvals: {
        async decideMany(_org: string, input: { ids: string[] }) {
          sent.push(...input.ids);
          await gate.promise;
          return { approvals: [], skipped: [] };
        },
      },
    } as unknown as ApiClient;
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>
        <ApiProvider client={client}>{children}</ApiProvider>
      </QueryClientProvider>
    );
    qc.setQueryData(keys.me, { user: { id: "before" } });
    const hook = renderHook(() => useDecideApprovals("org"), { wrapper });
    try {
      let pending: Promise<unknown>[] = [];
      await act(async () => {
        pending = ["a", "b"].map((id) =>
          hook.result.current.mutateAsync({ ids: [id], decision: "approve" }).catch((error) => {
            if (!isCancelledError(error)) throw error;
          }),
        );
      });
      expect(sent).toEqual(["a"]);
      if (replace) qc.removeQueries({ queryKey: keys.me });
      qc.setQueryData(keys.me, { user: { id: replace ? "before" : "after" } });
      hook.rerender();
      await act(async () => {
        gate.resolve();
        await Promise.all(pending);
      });
      expect(sent).toEqual(["a"]);
    } finally {
      gate.resolve();
      hook.unmount();
      qc.clear();
    }
  }
});
