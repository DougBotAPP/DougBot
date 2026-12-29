import { expect, jest, test } from "bun:test";
import { hashKey, matchQuery, QueryClient } from "@tanstack/react-query";
import { notifyOncePerFrame, onQueryEvent } from "../src/api/boot-queries";
import { keys } from "../src/api/keys";
import { LiveQueryClient } from "../src/lib/live-query-client";

// 7375245169. A hidden tab's timer can win before the browser delivers its frame.
test("a late frame cannot release a newer batch, even when scheduling from a callback", () => {
  jest.useFakeTimers();
  try {
    for (const n of [1, 3, 10]) {
      const frames: (() => void)[] = [];
      const schedule = notifyOncePerFrame((f) => frames.push(f), 20);
      const log: number[] = [];
      for (let i = 0; i < n; i++) {
        schedule(() => log.push(i));
        jest.advanceTimersByTime(20);
      }
      schedule(() => {
        log.push(n);
        schedule(() => log.push(n + 1));
      });
      for (const f of frames.slice(0, n).reverse()) f();
      expect(log).toEqual(Array.from({ length: n }, (_, i) => i));
      frames[n]?.();
      expect(log.at(-1)).toBe(n);
      jest.advanceTimersByTime(20);
      for (const f of frames) f();
      expect(log).toEqual(Array.from({ length: n + 2 }, (_, i) => i));
    }
  } finally {
    jest.useRealTimers();
  }
});

// a9b4bcf401, 3da76236b4. Subscribers consume snapshots. An update burst needs one delivery per reader.
test("only active readers of the affected cache and hash receive a burst, once each", () => {
  jest.useFakeTimers();
  try {
    for (const n of [1, 3, 100]) {
      const clients = [new QueryClient(), new LiveQueryClient()] as const;
      const key = keys.messages("one", "c");
      const counts = [0, 0, 0];
      const stops = clients.flatMap((qc, i) =>
        Array.from({ length: n }, () =>
          onQueryEvent(qc.getQueryCache(), hashKey(key), ["updated"], () => {
            counts[i] = (counts[i] ?? 0) + 1;
          }),
        ),
      );
      try {
        const first = clients[0];
        const leave = onQueryEvent(first.getQueryCache(), hashKey(key), ["updated"], () => {
          counts[2] = 1;
        });
        for (let i = 0; i < n + 2; i++) first.setQueryData(key, i);
        leave();
        first.setQueryData(keys.messages("other", "c"), 1);
        jest.runOnlyPendingTimers();
        expect(counts).toEqual([n, 0, 0]);
        first.setQueryData(key, 1000);
        jest.runOnlyPendingTimers();
        expect(counts).toEqual([2 * n, 0, 0]);
      } finally {
        for (const stop of stops) stop();
        for (const client of clients) client.clear();
      }
    }
  } finally {
    jest.useRealTimers();
  }
});

test("repeated cleanup never detaches a replacement subscription", () => {
  for (const Client of [QueryClient, LiveQueryClient]) {
    const qc = new Client();
    const cache = qc.getQueryCache();
    const subscribe = () => onQueryEvent(cache, "x", ["updated"], () => {});
    const old = subscribe();
    old();
    let subscriptions = 0;
    const listen = cache.subscribe.bind(cache);
    cache.subscribe = (fn) => {
      subscriptions++;
      return listen(fn);
    };
    const newer = subscribe();
    old();
    const second = subscribe();
    try {
      expect(subscriptions).toBe(1);
    } finally {
      newer();
      second();
      qc.clear();
    }
    expect(cache.hasListeners()).toBeFalse();
  }
});

test("clearing preserves insertion order and replacements across nested clears and aborted listeners", () => {
  for (const mode of ["normal", "nested", "throw"])
    for (const n of [1, 2, 11]) {
      const qc = new LiveQueryClient();
      const cache = qc.getQueryCache();
      const prefix = keys.approvals("one");
      const a = keys.approval("one", "0");
      const check = () => {
        for (const queryKey of [prefix, a, keys.approvals("two")]) {
          const expected = cache.getAll().filter((q) => matchQuery({ queryKey }, q));
          const found = cache.findAll({ queryKey });
          expect(found.length).toBe(expected.length);
          expect(found.every((q, i) => q === expected[i])).toBeTrue();
        }
      };
      for (let i = 0; i < n; i++) qc.setQueryData(keys.approval("one", String(i)), i);
      let first = true;
      const stop = cache.subscribe(({ type }) => {
        check();
        if (type !== "removed" || !first) return;
        first = false;
        if (mode === "nested") cache.clear();
        qc.setQueryData(a, "new");
        qc.setQueryData(keys.approval("two", "0"), "other");
        if (mode === "throw") throw new Error("interrupted");
      });
      try {
        if (mode === "throw") expect(() => cache.clear()).toThrow("interrupted");
        else cache.clear();
        check();
        expect(qc.getQueryData(a)).toBe("new");
        expect(cache.getAll().length).toBe(mode === "throw" ? n + 1 : 2);
      } finally {
        stop();
        qc.clear();
      }
    }
});

test("every add and remove preserves the order of the surviving views at each bucket size", () => {
  const qc = new LiveQueryClient();
  const cache = qc.getQueryCache();
  const prefixes = [
    ["org", "1:a", "bc", "__proto__"],
    ["org", "1:ab", "c", "__proto__"],
    ["org", "🍋", "🌎", ""],
  ];
  const check = () => {
    for (const queryKey of prefixes) {
      const expected = cache.getAll().filter((q) => matchQuery({ queryKey }, q));
      const actual = cache.findAll({ queryKey });
      expect(actual.length).toBe(expected.length);
      expect(actual.every((q, i) => q === expected[i])).toBeTrue();
      actual.reverse();
    }
  };
  try {
    for (const n of [1, 2, 3, 7])
      for (let start = 0; start < n; start++) {
        const keys = prefixes.flatMap((prefix) => Array.from({ length: n }, (_, i) => [...prefix, i]));
        for (const key of keys) {
          qc.setQueryData(key, 1);
          check();
        }
        for (const key of [...keys.slice(start), ...keys.slice(0, start)]) {
          qc.removeQueries({ queryKey: key });
          check();
        }
      }
  } finally {
    qc.clear();
  }
});
