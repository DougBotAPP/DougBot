import { afterEach, expect, test } from "bun:test";
import { enableCaches, TtlCache } from "../src";

afterEach(() => enableCaches(false));

/** A value that arrives when `release` is called, however many loads wait on it. */
function later<V>() {
  let release!: (value: V) => void;
  const value = new Promise<V>((resolve) => {
    release = resolve;
  });
  return { value, release };
}

test("misses while a load runs share it: one read for all of them", async () => {
  enableCaches();
  const cache = new TtlCache<string>(60_000);
  const row = later<string>();
  let loads = 0;
  const load = () => {
    loads++;
    return row.value;
  };
  const waiting = [cache.getOrLoad("org1:a", load), cache.getOrLoad("org1:a", load), cache.getOrLoad("org1:a", load)];
  row.release("v1");
  expect(await Promise.all(waiting)).toEqual(["v1", "v1", "v1"]);
  expect(loads).toBe(1);
  expect(cache.get("org1:a")).toBe("v1");
});

test("a miss after an invalidation reads again: the load under way may predate the write", async () => {
  enableCaches();
  const cache = new TtlCache<string>(60_000);
  const old = later<string>();
  const first = cache.getOrLoad("org1:a", () => old.value);
  cache.delete("org1:a");
  expect(await cache.getOrLoad("org1:a", async () => "after the write")).toBe("after the write");
  old.release("before the write");
  expect(await first).toBe("before the write");
  expect(cache.get("org1:a")).toBe("after the write");
});

test("a value `keep` refuses isn't shared: whoever waited on it reads again", async () => {
  enableCaches();
  const cache = new TtlCache<string | null>(60_000);
  const absent = later<string | null>();
  const keep = (value: string | null) => value !== null;
  const first = cache.getOrLoad("org1:bia", () => absent.value, keep);
  const second = cache.getOrLoad("org1:bia", async () => "member", keep);
  absent.release(null);
  expect(await first).toBeNull();
  expect(await second).toBe("member");
});

test("getOrLoadMany coalesces with in-flight loads and retires only invalidated keys", async () => {
  enableCaches();
  const cache = new TtlCache<string>(60_000);
  cache.set("u:cached", "hit");
  const inflightSingle = later<string>();
  const single = cache.getOrLoad("u:shared", () => inflightSingle.value);

  const batchLoad = later<Map<string, string>>();
  const requested: string[][] = [];
  const batch = cache.getOrLoadMany(["u:cached", "u:shared", "u:raced", "u:clean", "u:clean"], (missing) => {
    requested.push(missing);
    return batchLoad.value;
  });

  // Only keys neither cached nor already in flight are requested, deduplicated.
  expect(requested).toEqual([["u:raced", "u:clean"]]);

  // Invalidate one key locally and verify remote apply works the same way while batchLoad is still running.
  cache.delete("u:raced");
  inflightSingle.release("from-single");
  batchLoad.release(
    new Map([
      ["u:raced", "stale"],
      ["u:clean", "fresh"],
    ]),
  );

  const [singleVal, batchMap] = await Promise.all([single, batch]);
  expect(singleVal).toBe("from-single");
  expect([...batchMap.entries()].sort()).toEqual([
    ["u:cached", "hit"],
    ["u:clean", "fresh"],
    ["u:raced", "stale"],
    ["u:shared", "from-single"],
  ]);
  // The invalidated key was returned to the caller but never written back to cache; the clean key was cached.
  expect(cache.get("u:raced")).toBeUndefined();
  expect(cache.get("u:clean")).toBe("fresh");
  expect(cache.get("u:shared")).toBe("from-single");
});

test("getOrLoadMany cleans up loading state and notifies waiters when load rejects", async () => {
  enableCaches();
  const cache = new TtlCache<string>(60_000);
  const { promise, reject } = Promise.withResolvers<Map<string, string>>();
  const first = cache.getOrLoadMany(["k:a", "k:b"], () => promise);
  const waiter = cache.getOrLoad("k:a", async () => "should-not-run");
  const results = Promise.allSettled([first, waiter]);
  reject(new Error("boom"));
  const [r1, r2] = await results;
  expect(r1.status === "rejected" && (r1.reason as Error).message).toBe("boom");
  expect(r2.status === "rejected" && (r2.reason as Error).message).toBe("boom");
  // Subsequent load succeeds cleanly without stale loading entries.
  expect(await cache.getOrLoad("k:a", async () => "recovered")).toBe("recovered");
});
