import { expect, test } from "bun:test";
import { QueryCache, QueryObserver } from "@tanstack/react-query";
import { LiveQueryClient } from "../src/lib/live-query-client";

class CountedCache extends QueryCache {
  scans = 0;
  subscriptions = 0;

  constructor() {
    super();
    const subscribe = this.subscribe;
    this.subscribe = (listener) => {
      this.subscriptions++;
      return subscribe(listener);
    };
  }

  override findAll(...args: Parameters<QueryCache["findAll"]>) {
    this.scans++;
    return super.findAll(...args);
  }
}

function watch(qc: LiveQueryClient, queryKey: string[], hash?: string) {
  const held = Promise.withResolvers<void>();
  let reads = 0;
  const observer = new QueryObserver(qc, {
    queryKey,
    ...(hash ? { queryKeyHashFn: () => hash } : {}),
    gcTime: Infinity,
    retry: false,
    queryFn: async () => {
      const current = ++reads;
      if (current === 1) await held.promise;
      return current;
    },
  });
  const off = observer.subscribe(() => {});
  return { observer, off, release: held.resolve, count: () => reads };
}

async function finish(read: ReturnType<typeof watch>) {
  read.release();
  await read.observer.getCurrentQuery().promise?.catch(() => {});
  await read.observer.getCurrentQuery().promise?.catch(() => {});
}

test("3240e151a9 221ffaf013: completing an invalidated batch takes one subscription and no further cache scans", async () => {
  for (const size of [1, 2, 19, 76]) {
    for (const reconnect of [false, true]) {
      const cache = new CountedCache();
      const qc = new LiveQueryClient({ queryCache: cache });
      const reads = Array.from({ length: size }, (_, i) =>
        watch(qc, ["org", "o", "channel", String(i), i % 2 ? "thread" : "messages"]),
      );
      try {
        for (let n = 0; n < 3; n++) {
          if (reconnect) qc.refreshAll();
          else void qc.invalidateQueries({ queryKey: ["org", "o"] });
        }
        const scans = cache.scans;
        await Promise.all(reads.reverse().map(finish));
        for (const read of reads) {
          expect(read.count()).toBe(2);
          expect(read.observer.getCurrentResult().data).toBe(2);
        }
        expect(cache.hasListeners()).toBe(false);
        expect(cache.subscriptions).toBe(1);
        expect(cache.scans - scans).toBe(0);
      } finally {
        for (const read of reads) read.off();
        qc.clear();
      }
    }
  }
});

test("3240e151a9: a late invalidation follows only the matching query, even with separate hashes of one key", async () => {
  for (const order of [false, true]) {
    const qc = new LiveQueryClient();
    const reads = ["a", "b"].map((id) => watch(qc, ["people"], id));
    try {
      void qc.invalidateQueries({ predicate: (q) => q.queryHash === "a" });
      for (const read of order ? reads.toReversed() : reads) await finish(read);
      expect(reads.map((r) => r.count())).toEqual([2, 1]);
    } finally {
      for (const read of reads) read.off();
      qc.clear();
    }
  }
});

test("3240e151a9: removing, disabling or leaving a list before delivery never reopens it", async () => {
  for (const action of ["remove", "disable", "leave", "clear"]) {
    const qc = new LiveQueryClient();
    const read = watch(qc, ["people"]);
    void qc.invalidateQueries();
    if (action === "remove") qc.removeQueries({ queryKey: ["people"] });
    if (action === "disable") read.observer.setOptions({ ...read.observer.options, enabled: false });
    if (action === "leave") read.off();
    if (action === "clear") qc.clear();
    await finish(read);
    expect(read.count()).toBe(1);
    expect(qc.getQueryCache().hasListeners()).toBe(false);
    if (action === "disable" || action === "leave") expect(qc.getQueryState(["people"])?.isInvalidated).toBe(true);
    else expect(qc.getQueryState(["people"])).toBeUndefined();
    read.off();
    qc.clear();
  }
});

test("3240e151a9: clients sharing a cache coalesce the same invalidation and release the listener after an error", async () => {
  for (const fail of [false, true]) {
    const cache = new CountedCache();
    const a = new LiveQueryClient({ queryCache: cache });
    const b = new LiveQueryClient({ queryCache: cache });
    for (let n = 0; n < 3; n++) {
      const first = Promise.withResolvers<string>();
      let attempts = 0;
      const observer = new QueryObserver(a, {
        queryKey: ["members", n],
        queryFn: () => (++attempts === 1 ? first.promise : Promise.resolve("current")),
        retry: false,
      });
      const off = observer.subscribe(() => {});
      for (const client of [a, b, a]) void client.invalidateQueries({ queryKey: ["members"] });
      if (fail) first.reject(new Error("first read failed"));
      else first.resolve("before");
      await observer.getCurrentQuery().promise?.catch(() => {});
      await observer.getCurrentQuery().promise;
      expect(observer.getCurrentResult().data).toBe("current");
      expect(attempts).toBe(2);
      expect(cache.subscriptions).toBe(n + 1);
      expect(cache.hasListeners()).toBe(false);
      off();
      cache.clear();
    }
  }
});
