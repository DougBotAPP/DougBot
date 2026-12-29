import { afterEach, expect, setSystemTime, test } from "bun:test";
import { createMemoryPubSub, listenResumedTopic } from "@dougbot/adapters";
import { CACHE_TOPIC, caches, enableCaches, shareCacheInvalidations, TtlCache } from "../src/cache";

afterEach(() => enableCaches(false));

test("f9b9ef2d24: writing through supersedes a pending read, even if the new value is evicted", async () => {
  enableCaches();
  for (const write of ["set", "updateAndNotify"] as const) {
    for (const max of [1, 2]) {
      for (const at of ["load", "waiting", "keep"]) {
        const c = new TtlCache<string>(60_000, max);
        const events: string[] = [];
        c.onInvalidate = (op, key) => events.push(`${op} ${key}`);
        function replace() {
          c[write]("a:x", "new");
          c.set("b:x", "other");
        }
        const old = c.getOrLoad(
          "a:x",
          async () => {
            if (at === "load") replace();
            return "old";
          },
          () => {
            if (at === "keep") replace();
            return true;
          },
        );
        if (at === "waiting") replace();
        expect(await old).toBe("old");
        expect(c.get("a:x")).toBe(max === 1 ? undefined : "new");
        expect(c.get("b:x")).toBe("other");
        expect(events).toEqual(write === "set" ? [] : ["delete a:x"]);
      }
    }
  }
});

test("aba0091e63 15b8f418bf: remote invalidation and LISTEN gaps retire only affected loads in either order", async () => {
  enableCaches();
  const bus = createMemoryPubSub();
  const stop = shareCacheInvalidations(bus);
  const cache = caches.orgResources;
  const key = "a:account:1";
  try {
    for (const [op, target] of [
      ["delete", key],
      ["deletePrefix", "a:account:"],
      ["deletePrefix", "a:"],
      ["deletePrefix", "a"],
      ["clear", ""],
      ["resume", ""],
    ] as const) {
      for (const first of ["old", "new"]) {
        cache.apply("clear", "");
        const one = Promise.withResolvers<string>();
        const two = Promise.withResolvers<string>();
        const old = cache.getOrLoad(key, () => one.promise);
        const other = cache.getOrLoad("ab:account:1", () => one.promise);
        if (op === "resume") await bus.publish(listenResumedTopic, { type: "pubsub.resumed" });
        else await bus.publish(CACHE_TOPIC, { type: "cache.invalidate", cache: "orgResources", op, key: target });
        const fresh = cache.getOrLoad(key, () => two.promise);
        if (first === "old") {
          one.resolve("old");
          await old;
          expect(cache.get(key)).toBeUndefined();
        } else {
          two.resolve("new");
          await fresh;
        }
        const joined = cache.getOrLoad(key, async () => "unexpected");
        one.resolve("old");
        two.resolve("new");
        expect(await Promise.all([old, other, fresh, joined])).toEqual(["old", "old", "new", "new"]);
        expect(cache.get(key)).toBe("new");
        expect(cache.get("ab:account:1")).toBe(op === "clear" || op === "resume" || target === "a" ? undefined : "old");
      }
    }
  } finally {
    stop();
  }
});

test("c2443a53e7: failures are retriable, null and undefined are hits, and a loader may invalidate synchronously", async () => {
  enableCaches();
  for (const value of [null, undefined, ""]) {
    const c = new TtlCache<string | null | undefined>(60_000);
    for (const sync of [false, true]) {
      const read = c.getOrLoad("k", () => {
        if (sync) throw Error("failed");
        return Promise.reject(Error("failed"));
      });
      await expect(read).rejects.toThrow("failed");
    }
    expect(
      await c.getOrLoad("k", async () => {
        c.delete("k");
        return "invalidated";
      }),
    ).toBe("invalidated");
    expect(await c.getOrLoad("k", async () => value)).toBe(value);
    expect(await c.getOrLoad("k", async () => "miss")).toBe(value);
  }
});

test("aba0091e63 file, channel, override and message invalidations retire UUID aliases without folding user IDs", async () => {
  enableCaches();
  const org = crypto.randomUUID();
  const id = crypto.randomUUID();
  for (const cache of [
    caches.artifacts,
    caches.artifactVersions,
    caches.channels,
    caches.channelMembers,
    caches.channelOverrides,
    caches.recentMessages,
    caches.membership,
  ]) {
    const membership = cache === caches.membership;
    const key = `${org}:${id}`;
    const alias = `${org.toUpperCase()}:${membership ? id : id.toUpperCase()}`;
    for (const op of ["delete", "deletePrefix"] as const) {
      for (const [write, read] of [
        [key, alias],
        [alias, key],
      ] as const) {
        const gate = Promise.withResolvers<string>();
        const pending = cache.getOrLoad(write, () => gate.promise);
        const joined = cache.getOrLoad(read, async () => "unexpected");
        cache.apply(op, op === "delete" ? read : read.slice(0, org.length + 1));
        gate.resolve("old");
        expect(await Promise.all([pending, joined])).toEqual(["old", "old"]);
        expect(cache.get(write)).toBeUndefined();
        cache.set(write, "value");
        expect(cache.get(read)).toBe("value");
        if (membership) expect(cache.get(key.toUpperCase())).toBeUndefined();
        cache.apply(op, op === "delete" ? read : read.slice(0, org.length + 1));
        expect(cache.get(write)).toBeUndefined();
      }
    }
  }
});

test("aba0091e63: channel-only events retire all copies across pending loads, evictions and prefix clears", async () => {
  enableCaches();
  for (const max of [1, 2, 4]) {
    for (const action of ["evict", "replace", "expire", "clear", "prefix", "reject"]) {
      const c = new TtlCache<string>(60_000, max, true, (key) => key.toLowerCase());
      c.set("A:CD", "a", action === "expire" ? 0 : Date.now());
      const gate = Promise.withResolvers<string>();
      const old = c.getOrLoad("B:CD", () => gate.promise);
      const other = c.getOrLoad("C:BCD", async () => "untouched");
      if (action === "replace") c.set("b:cd", "replacement");
      if (action === "prefix") c.deletePrefix("B:");
      if (action === "expire") expect(c.get("a:cd")).toBeUndefined();
      if (action === "clear") c.clear();
      if (action === "reject") {
        gate.reject(Error("failed"));
        await expect(old).rejects.toThrow("failed");
      }
      await other;
      const again = c.getOrLoad("b:cd", async () => "new");
      c.apply("delete", ":Cd");
      gate.resolve("old");
      await again;
      if (action !== "reject") await old;
      expect(c.get("A:cd")).toBeUndefined();
      expect(c.get("b:CD")).toBeUndefined();
      expect(c.get("c:bcd")).toBe(action === "clear" ? undefined : "untouched");
      expect(await c.getOrLoad("B:cd", async () => "fresh")).toBe("fresh");
    }
  }
});

test("a slow membership load cannot extend the window for a missed invalidation", async () => {
  enableCaches();
  const start = Date.now();
  try {
    for (const latency of [1, 15_000, 30_000, 30_001]) {
      for (const pending of [true, false]) {
        const cache = new TtlCache<string>(30_000);
        setSystemTime(new Date(start));
        const gate = Promise.withResolvers<string>();
        const old = cache.getOrLoad("org:member", () => gate.promise);
        if (!pending) {
          setSystemTime(new Date(start + latency));
          gate.resolve("old");
          await old;
          if (latency < 30_000) expect(cache.get("org:member")).toBe("old");
        }
        setSystemTime(new Date(start + 30_001));
        const next = cache.getOrLoad("org:member", async () => "fresh");
        gate.resolve("old");
        expect(await Promise.all([old, next])).toEqual(["old", "fresh"]);
        expect(cache.get("org:member")).toBe("fresh");
      }
    }
  } finally {
    setSystemTime();
  }
});
