import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { keys, type Message, useCachedMessages, useRoutineReport } from "@dougbot/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";

afterEach(cleanup);

const message = (id: string, body: string): Message => ({
  id,
  body,
  channelId: "c",
  threadId: null,
  author: { type: "person", id: "u" },
  createdAt: "2026-01-01T00:00:00.000Z",
  mentionedAgentIds: [],
  agentRunId: null,
});

// 3da76236b4. The requested report can arrive later in either list. Keep the lists' order and exact ids.
test("cached rows follow late channel and thread arrivals, replacements and removal", async () => {
  const qc = new QueryClient({ defaultOptions: { queries: { structuralSharing: false } } });
  const base = keys.messages("o", "c");
  const thread = keys.thread("o", "c", "t");
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  const hook = renderHook((ids: string[]) => useCachedMessages("o", "c", "t", ids), {
    wrapper,
    initialProps: ["report"],
  });
  try {
    expect(hook.result.current).toEqual([]);
    const one = message("report", "first");
    const two = message("report", "second");
    const extra = message("extra", "extra");
    await act(async () => {
      qc.setQueryData(thread, [two]);
    });
    await waitFor(() => expect(hook.result.current).toEqual([two]));
    await act(async () => {
      qc.setQueryData(base, [extra, one]);
    });
    await waitFor(() => expect(hook.result.current).toEqual([one, two]));
    const stable = hook.result.current;
    await act(async () => {
      qc.setQueryData(base, [one, extra]);
    });
    hook.rerender(["report"]);
    expect(hook.result.current).toBe(stable);
    await act(async () => {
      qc.removeQueries({ queryKey: thread, exact: true });
    });
    await waitFor(() => expect(hook.result.current).toEqual([one]));
    for (const n of [0, 2, 100]) {
      const page = [
        ...Array.from({ length: n }, (_, i) => message(String(i), "row")),
        extra,
        one,
        two,
        message("report extra", "combined"),
        message("", "empty"),
      ];
      await act(async () => {
        qc.setQueryData(base, page);
      });
      for (const ids of [
        ["report"],
        ["report", "extra"],
        ["report extra"],
        ["extra", "extra"],
        [""],
        ["42"],
        ["none"],
        [],
      ]) {
        hook.rerender(ids);
        const wanted = page.filter((m) => ids.includes(m.id));
        expect(hook.result.current).toEqual(wanted);
        expect(hook.result.current.every((m, i) => m === wanted[i])).toBeTrue();
      }
    }
    expect(qc.getQueryCache().hasListeners()).toBeFalse();
  } finally {
    hook.unmount();
    qc.clear();
  }
});

// a9b4bcf401. The page is immutable and shared. Rendering more references must not rescan it for every row.
test("readers of one page share the cost of resolving message ids", () => {
  for (const [n, copies] of [
    [40, 1],
    [200, 1],
    [200, 2],
  ] as const) {
    const qc = new QueryClient();
    const cache = qc.getQueryCache();
    let reads = 0;
    const page = Array.from({ length: n }, (_, i) => ({
      ...message(String(i), "row"),
      get id() {
        reads++;
        return String(Math.floor(i / copies));
      },
    }));
    qc.setQueryData(keys.messages("o", "c"), page);
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const hook = renderHook((id: string) => useCachedMessages("o", "c", null, [id]), { wrapper, initialProps: "0" });
    try {
      for (let i = 0; i < n; i += copies) {
        hook.rerender(String(i / copies));
        expect(hook.result.current).toHaveLength(copies);
        for (let j = 0; j < copies; j++) expect(hook.result.current[j]).toBe(page[i + j]);
      }
      expect(reads).toBeLessThanOrEqual(4 * n);
    } finally {
      hook.unmount();
      qc.clear();
    }
    expect(cache.hasListeners()).toBeFalse();
  }
});

// 3da76236b4. Either page can arrive first or disappear while its reply stays mounted.
test("a report follows its reply across channel and thread updates, including duplicate cached ids", async () => {
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const target = { channelId: "c", threadId: "t" };
  const hook = renderHook((id: string) => useRoutineReport("o", target, id), { wrapper, initialProps: "report" });
  const keysFor = [keys.messages("o", "c"), keys.thread("o", "c", "t")];
  try {
    for (const order of [keysFor, [...keysFor].reverse()]) {
      const seen = new Map();
      for (const key of [...order, ...order, ...order]) {
        const text = `${String(seen.size)}:${key[0]}`;
        const notice = { kind: "routine_handoff", text };
        const rows = [
          { ...message("report", ""), meta: { notice } },
          { ...message("report", "later"), meta: { notice } },
        ];
        await act(async () => {
          if (seen.has(key) && seen.get(key) !== null) {
            seen.set(key, null);
            client.removeQueries({ queryKey: key, exact: true });
          } else {
            seen.set(key, text);
            client.setQueryData(key, rows);
          }
        });
        const expected = keysFor.map((key) => seen.get(key)).find(Boolean) ?? null;
        await waitFor(() => expect(hook.result.current).toBe(expected));
        hook.rerender("other");
        expect(hook.result.current).toBeNull();
        hook.rerender("report");
        expect(hook.result.current).toBe(expected);
      }
      await act(async () => client.clear());
      await waitFor(() => expect(hook.result.current).toBeNull());
    }
  } finally {
    hook.unmount();
    client.clear();
  }
});
