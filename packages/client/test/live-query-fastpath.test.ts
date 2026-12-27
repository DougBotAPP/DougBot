import { afterEach, describe, expect, test } from "bun:test";
import { onlineManager, QueryCache, QueryClient, type QueryFilters, QueryObserver } from "@tanstack/react-query";
import { LiveQueryClient } from "../src/lib/live-query-client";

const settle = async () => {
  for (let i = 0; i < 8; i++) await Bun.sleep(2);
};

afterEach(() => {
  onlineManager.setOnline(true);
});

describe("LiveQueryClient QueryCache exact lookup fast path", () => {
  test("find and findAll match vanilla QueryClient across filter combinations", async () => {
    const vanilla = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const live = new LiveQueryClient({ defaultOptions: { queries: { retry: false } } });

    const pending = Promise.withResolvers<string>();
    const defs = [
      { key: ["org", "o1", "a"], data: "A", active: true, stale: false, fetching: false },
      { key: ["org", "o1", "b", { z: 2, a: 1 }], data: "B", active: true, stale: true, fetching: false },
      { key: ["org", "o1", "c"], data: "C", active: false, stale: true, fetching: false },
      { key: ["org", "o1", "d"], data: undefined, active: true, stale: true, fetching: true },
    ] as const;

    const offs: (() => void)[] = [];
    for (const qc of [vanilla, live]) {
      for (const d of defs) {
        if (d.data !== undefined) qc.setQueryData(d.key, d.data);
        if (d.active) {
          const obs = new QueryObserver(qc, {
            queryKey: d.key,
            queryFn: () => (d.fetching ? pending.promise : Promise.resolve(d.data ?? "x")),
            staleTime: d.stale ? 0 : 60_000,
          });
          offs.push(obs.subscribe(() => {}));
        }
      }
    }
    await settle();

    const filterCases: QueryFilters[] = [
      { queryKey: ["org", "o1", "a"], exact: true },
      { queryKey: ["org", "o1", "b", { a: 1, z: 2 }], exact: true }, // different object key order
      { queryKey: ["org", "o1", "missing"], exact: true },
      { queryKey: ["org", "o1", "a"], exact: true, type: "active" },
      { queryKey: ["org", "o1", "a"], exact: true, type: "inactive" },
      { queryKey: ["org", "o1", "c"], exact: true, type: "inactive" },
      { queryKey: ["org", "o1", "c"], exact: true, type: "active" },
      { queryKey: ["org", "o1", "a"], exact: true, stale: false },
      { queryKey: ["org", "o1", "a"], exact: true, stale: true },
      { queryKey: ["org", "o1", "b", { z: 2, a: 1 }], exact: true, stale: true },
      { queryKey: ["org", "o1", "d"], exact: true, fetchStatus: "fetching" },
      { queryKey: ["org", "o1", "d"], exact: true, fetchStatus: "idle" },
      { queryKey: ["org", "o1", "a"], exact: true, predicate: (q) => q.state.data === "A" },
      { queryKey: ["org", "o1", "a"], exact: true, predicate: (q) => q.state.data === "NO" },
      { queryKey: ["org", "o1"], exact: false },
      { queryKey: ["org", "o1"] },
      {},
    ];

    for (const f of filterCases) {
      const vAll = vanilla
        .getQueryCache()
        .findAll(f)
        .map((q) => q.queryHash);
      const lAll = live
        .getQueryCache()
        .findAll(f)
        .map((q) => q.queryHash);
      expect(lAll).toEqual(vAll);

      if (f.queryKey) {
        const vOne = vanilla.getQueryCache().find({ ...f, queryKey: f.queryKey })?.queryHash;
        const lOne = live.getQueryCache().find({ ...f, queryKey: f.queryKey })?.queryHash;
        expect(lOne).toEqual(vOne);
      }
    }

    // Verify fast path does not invoke predicate on non-matching queries.
    let predicateCalls = 0;
    const hit = live.getQueryCache().findAll({
      queryKey: ["org", "o1", "a"],
      exact: true,
      predicate: () => {
        predicateCalls++;
        return true;
      },
    });
    expect(hit).toHaveLength(1);
    expect(predicateCalls).toBe(1);

    pending.resolve("D");
    await settle();
    for (const off of offs) off();
    vanilla.clear();
    live.clear();
  });

  test("falls back automatically when a query uses a custom queryKeyHashFn and restores fast path after removal", () => {
    const cache = new QueryCache();
    const live = new LiveQueryClient({ queryCache: cache });
    // Second client sharing the same cache must not double-wrap or break lookups.
    const sibling = new LiveQueryClient({ queryCache: cache });

    live.setQueryData(["normal"], 1);
    const customHash = (key: readonly unknown[]) => `custom:${JSON.stringify(key)}`;
    const obs = new QueryObserver(live, {
      queryKey: ["special"],
      queryKeyHashFn: customHash,
      queryFn: async () => 2,
    });
    const off = obs.subscribe(() => {});

    expect(cache.find({ queryKey: ["special"], exact: true })?.queryHash).toBe('custom:["special"]');
    expect(cache.findAll({ queryKey: ["special"], exact: true })).toHaveLength(1);
    expect(sibling.getQueryCache().find({ queryKey: ["normal"], exact: true })?.state.data).toBe(1);

    off();
    live.removeQueries({ queryKey: ["special"], exact: true });
    expect(cache.find({ queryKey: ["special"], exact: true })).toBeUndefined();
    expect(cache.find({ queryKey: ["normal"], exact: true })?.state.data).toBe(1);

    live.clear();
  });
});

describe("LiveQueryClient onlineManager reconnect dedupe", () => {
  test("without focusGroup (/login, /onboarding): browser online refetches stale queries normally", async () => {
    onlineManager.setOnline(true);
    const qc = new LiveQueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.mount();
    let calls = 0;
    const obs = new QueryObserver(qc, {
      queryKey: ["auth-config"],
      queryFn: async () => ++calls,
      staleTime: 0,
    });
    const off = obs.subscribe(() => {});
    await settle();
    expect(calls).toBe(1);

    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
    await settle();
    expect(calls).toBe(2);

    off();
    qc.unmount();
    qc.clear();
  });

  test("with focusGroup set: browser online skips redundant refetches while resuming paused fetches", async () => {
    onlineManager.setOnline(true);
    const qc = new LiveQueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.mount();
    qc.groupFocusReads({ has: () => true, read: async () => true });

    let idleCalls = 0;
    const idleObs = new QueryObserver(qc, {
      queryKey: ["org", "o1", "channels"],
      queryFn: async () => ++idleCalls,
      staleTime: 0,
    });
    const offIdle = idleObs.subscribe(() => {});
    await settle();
    expect(idleCalls).toBe(1);

    // Go offline and mount a new query whose fetch pauses waiting for network.
    onlineManager.setOnline(false);
    let pausedCalls = 0;
    const pausedObs = new QueryObserver(qc, {
      queryKey: ["org", "o1", "paused-read"],
      queryFn: async () => ++pausedCalls,
    });
    const offPaused = pausedObs.subscribe(() => {});
    await settle();
    expect(pausedObs.getCurrentResult().fetchStatus).toBe("paused");
    expect(pausedCalls).toBe(0);

    // Back online: idle stale query is NOT stormed (RealtimeConnection.onReconnect runs catchUpWorkspace),
    // while the paused mid-flight query DOES resume cleanly.
    onlineManager.setOnline(true);
    await settle();
    expect(idleCalls).toBe(1);
    expect(pausedCalls).toBe(1);

    // Leaving workspace (`groupFocusReads(null)`) restores standard online refetch behavior.
    qc.groupFocusReads(null);
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
    await settle();
    expect(idleCalls).toBe(2);

    offIdle();
    offPaused();
    qc.unmount();
    qc.clear();
  });
});
