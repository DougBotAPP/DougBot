import { expect, test } from "bun:test";
import { matchQuery, QueryCache, QueryObserver } from "@tanstack/react-query";
import { keys } from "../src/api/keys";
import { isMessageList, LiveQueryClient } from "../src/lib/live-query-client";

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

// d7f92442e0, 3240e151a9. An early people read can predate our socket.
// The server remains authoritative even if it still reports hidden or offline.
test("presence on first connect and reconnect converges to the latest people list", async () => {
  const choices = ["online", "busy", "away", "hidden", "out", "offline"];
  for (const before of choices)
    for (const after of choices)
      for (const reconnect of [false, true]) {
        const qc = new LiveQueryClient();
        const gate = Promise.withResolvers<void>();
        let reads = 0;
        const observer = new QueryObserver(qc, {
          queryKey: keys.people("o"),
          queryFn: async () => {
            if (++reads === 1) {
              await gate.promise;
              return [{ userId: "me", presence: before }];
            }
            return [
              { userId: "me", presence: after },
              { userId: "new", presence: "online" },
            ];
          },
        });
        const stop = observer.subscribe(() => {});
        try {
          for (let i = 0; i < 3; i++) {
            if (reconnect) qc.refreshAll();
            else void qc.invalidateQueries({ queryKey: keys.people("o") });
          }
          gate.resolve();
          await observer.getCurrentQuery().promise;
          await observer.getCurrentQuery().promise;
          expect(reads).toBe(2);
          expect(observer.getCurrentResult().data).toEqual([
            { userId: "me", presence: after },
            { userId: "new", presence: "online" },
          ]);
        } finally {
          stop();
          qc.clear();
        }
      }
});

test("221ffaf013: returning to chat considers only observed pages in original cache order, even after reattachment", () => {
  for (const count of [1, 8, 61]) {
    const qc = new LiveQueryClient();
    const cache = qc.getQueryCache();
    const active = { type: "active", predicate: isMessageList } as const;
    const observers = Array.from({ length: count }, (_, i) => {
      const key =
        i % 3 === 0
          ? keys.messages("a", String(i))
          : i % 3 === 1
            ? keys.thread("b", "c", String(i))
            : keys.channels(String(i));
      qc.setQueryData(key, i);
      return new QueryObserver(qc, {
        queryKey: key,
        enabled: i % 4 !== 1,
        staleTime: Infinity,
        queryFn: async () => i,
      });
    });
    const check = () => {
      for (const filters of [active, { ...active, stale: true }, { predicate: isMessageList }]) {
        const full = cache.getAll().filter((q) => matchQuery(filters, q));
        expect(cache.findAll(filters).map((q) => q.queryHash)).toEqual(full.map((q) => q.queryHash));
      }
    };
    const stop = observers.toReversed().map((o) => o.subscribe(() => {}));
    check();
    for (const [i, off] of stop.entries()) if (i % 2 === 0) off();
    check();
    for (const [i, o] of observers.entries()) o.setOptions({ ...o.options, enabled: i % 3 === 0 });
    const again = observers.map((o) => o.subscribe(() => {}));
    check();
    for (const [i, q] of cache.getAll().entries())
      if (i % 4 === 0) {
        cache.remove(q);
        qc.setQueryData(q.queryKey, "replacement");
      }
    check();
    for (const off of [...stop, ...again]) off();
    check();
    let nested = false;
    const unsubscribe = cache.subscribe((e) => {
      if (e.type === "removed" && !nested) {
        nested = true;
        qc.setQueryData(keys.messages("in", "clear"), true);
        check();
      }
    });
    qc.clear();
    check();
    unsubscribe();
    qc.clear();
  }
});

test("a foreground chat refresh and a global viewer refresh never scan dormant workspace entries", () => {
  const qc = new LiveQueryClient();
  const cache = qc.getQueryCache();
  for (let i = 0; i < 200; i++) qc.setQueryData(keys.thread("o", "c", String(i)), i);
  qc.setQueryData(keys.me, "me");
  const original = cache.getAll.bind(cache);
  let scans = 0;
  cache.getAll = () => {
    scans++;
    return original();
  };
  qc.refreshOpenChat();
  void qc.invalidateQueries({ queryKey: keys.me });
  expect(qc.getQueryState(keys.me)?.isInvalidated).toBe(true);
  expect(scans).toBe(0);
  qc.clear();
});

test("focus order survives a nested clear, identical keys with custom hashes and legacy workspace identifiers", () => {
  for (const legacy of [false, true]) {
    const qc = new LiveQueryClient();
    const cache = qc.getQueryCache();
    const key = keys.thread("o", "c", "t");
    const filters = { type: "active", predicate: isMessageList } as const;
    const check = () => {
      const expected = cache.getAll().filter((q) => matchQuery(filters, q));
      const actual = cache.findAll(filters);
      expect(actual.length).toBe(expected.length);
      for (const [i, q] of expected.entries()) expect(actual[i]).toBe(q);
    };
    const subscribe = (hash: string, queryKey: readonly unknown[]) => {
      const observer = new QueryObserver(qc, {
        queryKey,
        queryKeyHashFn: () => hash,
        initialData: [],
        staleTime: Infinity,
        queryFn: async () => [],
      });
      return observer.subscribe(() => {});
    };
    const stops = [subscribe("old", key), subscribe("prior", key)];
    let added = false;
    const off = cache.subscribe((event) => {
      if (event.type === "removed" && !added) {
        added = true;
        cache.clear();
        stops.push(subscribe("new", key), subscribe("other", legacy ? ["org", 42, "channel", "c", "messages"] : key));
        check();
      }
    });
    try {
      check();
      qc.clear();
      check();
      expect(cache.findAll(filters).map((q) => q.queryHash)).toEqual(["new", "other"]);
      for (const stop of stops) {
        stop();
        check();
      }
    } finally {
      off();
      for (const stop of stops) stop();
      qc.clear();
    }
  }
});
