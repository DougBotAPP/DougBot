import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWhatsAppFileCache } from "../src/whatsapp/file-cache";

const dirs: string[] = [];
async function makeDir() {
  const dir = await mkdtemp(join(tmpdir(), "dougbot-wa-cache-test-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (dirs.length > 0) {
    const d = dirs.pop();
    if (d) await rm(d, { recursive: true, force: true });
  }
});

async function waitForCount(dir: string, expected: number, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const names = (await readdir(dir)).filter((n) => !n.endsWith(".part"));
    if (names.length === expected) return names;
    if (Date.now() >= deadline) return names;
    await Bun.sleep(10);
  }
}

describe("WhatsAppFileCache in-memory LRU index", () => {
  test("lazy-loads pre-existing files from disk and evicts oldest LRU when exceeding maxBytes", async () => {
    const dir = await makeDir();
    // Pre-seed two files on disk before instantiating the cache, with distinct mtimes.
    await writeFile(join(dir, "old-file"), new Uint8Array(60));
    await writeFile(join(dir, "mid-file"), new Uint8Array(60));
    const tOld = new Date(Date.now() - 60_000);
    const tMid = new Date(Date.now() - 30_000);
    await utimes(join(dir, "old-file"), tOld, tOld);
    await utimes(join(dir, "mid-file"), tMid, tMid);

    const cache = createWhatsAppFileCache({ dir, maxBytes: 120 });
    // Putting a third 60-byte file exceeds 120 bytes -> must evict `old-file` first, keeping `mid-file` and `new-file`.
    await cache.put("new-file", new Uint8Array(60));
    const remaining = await waitForCount(dir, 2);
    expect(remaining.sort()).toEqual(["mid-file", "new-file"]);
    expect(await cache.get("old-file")).toBeNull();
    expect(await cache.get("mid-file")).toMatchObject({ size: 60 });
    expect(await cache.get("new-file")).toMatchObject({ size: 60 });
  });

  test("get() refreshes LRU recency so hot entries survive eviction", async () => {
    const dir = await makeDir();
    const cache = createWhatsAppFileCache({ dir, maxBytes: 120 });
    await cache.put("a", new Uint8Array(50));
    await cache.put("b", new Uint8Array(50));
    // Touch `a` so `b` becomes least recently used.
    expect(await cache.get("a")).toMatchObject({ size: 50 });
    // Adding `c` (50 bytes) pushes total to 150 > 120 -> `b` should be evicted, `a` and `c` kept.
    await cache.put("c", new Uint8Array(50));
    const remaining = await waitForCount(dir, 2);
    expect(remaining.sort()).toEqual(["a", "c"]);
    expect(await cache.get("b")).toBeNull();
    expect(await cache.get("a")).toMatchObject({ size: 50 });
  });

  test("overwriting an existing key updates totalBytes without double-counting", async () => {
    const dir = await makeDir();
    const cache = createWhatsAppFileCache({ dir, maxBytes: 100 });
    await cache.put("k1", new Uint8Array(40));
    await cache.put("k2", new Uint8Array(40));
    // Overwrite k1 several times with 40 bytes: total must stay 80 <= 100 so nothing gets evicted.
    for (let i = 0; i < 5; i++) await cache.put("k1", new Uint8Array(40));
    await Bun.sleep(40);
    expect(await cache.get("k1")).toMatchObject({ size: 40 });
    expect(await cache.get("k2")).toMatchObject({ size: 40 });
  });

  test("reconciles externally deleted files on get() and coalesces concurrent puts under maxBytes", async () => {
    const dir = await makeDir();
    const cache = createWhatsAppFileCache({ dir, maxBytes: 150 });
    await cache.put("gone", new Uint8Array(100));
    await rm(join(dir, "gone"), { force: true });
    // `get` detects external removal and frees its 100 bytes from accounting.
    expect(await cache.get("gone")).toBeNull();
    await cache.put("stay1", new Uint8Array(70));
    await cache.put("stay2", new Uint8Array(70));
    await Bun.sleep(40);
    // 70 + 70 = 140 <= 150 -> both must still be present.
    expect(await cache.get("stay1")).toMatchObject({ size: 70 });
    expect(await cache.get("stay2")).toMatchObject({ size: 70 });

    // Burst of concurrent puts exceeding maxBytes coalesces pruning cleanly with no leftover `.part` files.
    await Promise.all(Array.from({ length: 12 }, (_, i) => cache.put(`burst-${i}`, new Uint8Array(50))));
    const remaining = await waitForCount(dir, 3);
    expect(remaining.length).toBeLessThanOrEqual(3);
    const allFiles = await readdir(dir);
    expect(allFiles.some((n) => n.endsWith(".part"))).toBe(false);
  });

  test("through() deduplicates concurrent makers for the same key", async () => {
    const dir = await makeDir();
    const cache = createWhatsAppFileCache({ dir, maxBytes: 1024 });
    let calls = 0;
    const make = async () => {
      calls++;
      await Bun.sleep(20);
      return new Uint8Array(32);
    };
    const [r1, r2, r3] = await Promise.all([
      cache.through("shared", make),
      cache.through("shared", make),
      cache.through("shared", make),
    ]);
    expect(calls).toBe(1);
    expect(r1).toMatchObject({ size: 32 });
    expect(r2).toMatchObject({ size: 32 });
    expect(r3).toMatchObject({ size: 32 });
  });
});
