import { afterEach, expect, test } from "bun:test";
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
