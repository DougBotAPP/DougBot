import { describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const kept = new Map<string, string>();
mock.module("expo-secure-store", () => ({
  getItem: (key: string) => kept.get(key) ?? null,
  setItem: (key: string, value: string) => void kept.set(key, value),
  getItemAsync: async (key: string) => kept.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => void kept.set(key, value),
  deleteItemAsync: async (key: string) => void kept.delete(key),
}));
mock.module("expo-constants", () => ({ default: {} }));

const { createCachedStorage, createPrefsStorage, SECRET_PREFS, STORED } = await import("../src/lib/storage");

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function makeLegacyStore(initial: Record<string, string> = {}) {
  const values = new Map<string, string>(Object.entries(initial));
  const calls: string[] = [];
  const held: (() => void)[] = [];
  let holding = false;
  const later = <T>(run: () => T): Promise<T> =>
    new Promise((resolve) => {
      const go = () => resolve(run());
      if (holding) held.push(go);
      else queueMicrotask(go);
    });
  const cached = createCachedStorage({
    getItem: (k) => {
      calls.push(`get ${k}`);
      return values.get(k) ?? null;
    },
    getItemAsync: (k) => {
      calls.push(`getAsync ${k}`);
      return later(() => values.get(k) ?? null);
    },
    setItemAsync: (k, v) => {
      calls.push(`set ${k}=${v}`);
      return later(() => void values.set(k, v));
    },
    deleteItemAsync: (k) => {
      calls.push(`delete ${k}`);
      return later(() => void values.delete(k));
    },
  });
  return {
    values,
    calls,
    cached,
    hold: (on: boolean) => {
      holding = on;
    },
    release: () => {
      for (const go of held.splice(0)) go();
    },
  };
}

function makeFakeFile(initial: string | null = null) {
  let content: string | null = initial;
  let reads = 0;
  let writes = 0;
  let failWrite = false;
  let failRead = false;
  let holdingWrite = false;
  const heldWrites: (() => void)[] = [];
  const writtenSnapshots: string[] = [];
  return {
    get content() {
      return content;
    },
    get reads() {
      return reads;
    },
    get writes() {
      return writes;
    },
    writtenSnapshots,
    setFailWrite: (on: boolean) => {
      failWrite = on;
    },
    setFailRead: (on: boolean) => {
      failRead = on;
    },
    holdWrite: (on: boolean) => {
      holdingWrite = on;
    },
    releaseWrites: () => {
      for (const go of heldWrites.splice(0)) go();
    },
    backend: {
      readTextSync: () => {
        reads++;
        if (failRead) throw new Error("read failed");
        return content;
      },
      writeTextAsync: (next: string) =>
        new Promise<void>((resolve, reject) => {
          const run = () => {
            writes++;
            if (failWrite) {
              reject(new Error("disk full"));
              return;
            }
            content = next;
            writtenSnapshots.push(next);
            resolve();
          };
          if (holdingWrite) heldWrites.push(run);
          else queueMicrotask(run);
        }),
    },
  };
}

describe("prefs.json single-file storage with lazy SecureStore migration", () => {
  test("first boot migrates keys once from SecureStore, caches null sentinels, and deletes migrated keys after prefs.json lands", async () => {
    const legacy = makeLegacyStore({ "agenteschat.theme": "dark", "agenteschat.org": "org-1" });
    const file = makeFakeFile(null);
    const prefs = createPrefsStorage(() => file.backend, legacy.cached);

    // First boot: reads present keys and absent keys synchronously
    expect(prefs.readSync("agenteschat.theme")).toBe("dark");
    expect(prefs.readSync("agenteschat.org")).toBe("org-1");
    expect(prefs.readSync("agenteschat.sounds")).toBeNull();
    // Repeated reads hit memory with zero additional SecureStore IPCs
    expect(prefs.readSync("agenteschat.theme")).toBe("dark");
    expect(prefs.readSync("agenteschat.sounds")).toBeNull();

    // Flush coalesced migration batch
    await prefs.flush();
    expect(file.reads).toBe(1);
    expect(file.writes).toBe(1);

    // Persisted JSON keeps both string values and explicit null sentinels
    const persisted = JSON.parse(file.content ?? "{}") as Record<string, string | null>;
    expect(persisted).toEqual({
      "agenteschat.theme": "dark",
      "agenteschat.org": "org-1",
      "agenteschat.sounds": null,
    });

    // Non-null migrated keys were cleaned up from SecureStore after prefs.json succeeded
    expect(legacy.values.has("agenteschat.theme")).toBe(false);
    expect(legacy.values.has("agenteschat.org")).toBe(false);
    expect(legacy.calls.filter((c) => c.startsWith("delete "))).toEqual([
      "delete agenteschat.theme",
      "delete agenteschat.org",
    ]);

    // Second boot: fresh store loads prefs.json ONCE and makes ZERO SecureStore IPCs!
    const legacy2 = makeLegacyStore({});
    const prefs2 = createPrefsStorage(() => file.backend, legacy2.cached);
    expect(prefs2.readSync("agenteschat.theme")).toBe("dark");
    expect(prefs2.readSync("agenteschat.org")).toBe("org-1");
    expect(prefs2.readSync("agenteschat.sounds")).toBeNull();
    expect(await prefs2.read("agenteschat.sounds")).toBeNull();
    expect(legacy2.calls).toEqual([]);
    expect(file.reads).toBe(2); // 1 read on boot #1 + 1 read on boot #2
  });

  test("a failed prefs.json write never deletes migrated keys from SecureStore", async () => {
    const legacy = makeLegacyStore({ "agenteschat.org": "org-keep" });
    const file = makeFakeFile(null);
    file.setFailWrite(true);
    const prefs = createPrefsStorage(() => file.backend, legacy.cached);

    expect(prefs.readSync("agenteschat.org")).toBe("org-keep");
    await prefs.flush();
    // Disk write failed -> SecureStore MUST still hold the key!
    expect(legacy.values.get("agenteschat.org")).toBe("org-keep");

    // Once disk recovers and another write triggers flush, cleanup completes safely.
    file.setFailWrite(false);
    await prefs.write("agenteschat.sounds", "soft");
    await prefs.flush();
    expect(legacy.values.has("agenteschat.org")).toBe(false);
    expect(JSON.parse(file.content ?? "{}")).toEqual({
      "agenteschat.org": "org-keep",
      "agenteschat.sounds": "soft",
    });
  });

  test("async read coalesces concurrent calls and loses to a concurrent write", async () => {
    const legacy = makeLegacyStore({ "agenteschat.locale": "en", "agenteschat.race": "old" });
    legacy.hold(true);
    const file = makeFakeFile(null);
    const prefs = createPrefsStorage(() => file.backend, legacy.cached);

    const [p1, p2] = [prefs.read("agenteschat.locale"), prefs.read("agenteschat.locale")];
    const raceRead = prefs.read("agenteschat.race");
    prefs.writeSync("agenteschat.race", "new");
    legacy.hold(false);
    legacy.release();

    expect(await Promise.all([p1, p2])).toEqual(["en", "en"]);
    expect(await raceRead).toBe("new");
    expect(legacy.calls.filter((c) => c === "getAsync agenteschat.locale")).toHaveLength(1);

    await prefs.flush();
    expect(JSON.parse(file.content ?? "{}")).toEqual({
      "agenteschat.locale": "en",
      "agenteschat.race": "new",
    });
  });

  test("burst writes coalesce into one file write and serialize subsequent writes in order", async () => {
    const legacy = makeLegacyStore();
    const file = makeFakeFile("{}");
    file.holdWrite(true);
    const prefs = createPrefsStorage(() => file.backend, legacy.cached);

    // Burst in same JS turn -> coalesces to 1 snapshot
    prefs.writeSync("a", "1");
    prefs.writeSync("b", "2");
    prefs.writeSync("a", "3");
    await tick();
    // Write #1 is now in flight; queue another mutation while write #1 is pending
    const w2 = prefs.write("c", "4");
    await tick();
    // Still waiting on write #1 before write #2 runs
    expect(file.writes).toBe(0);

    file.holdWrite(false);
    file.releaseWrites();
    await w2;
    await prefs.flush();

    expect(file.writes).toBe(2);
    expect(JSON.parse(file.writtenSnapshots[0] ?? "{}")).toEqual({ a: "3", b: "2" });
    expect(JSON.parse(file.writtenSnapshots[1] ?? "{}")).toEqual({ a: "3", b: "2", c: "4" });
  });

  test("clear across all non-device non-secret keys coalesces into one prefs.json write and preserves DEVICE_PREFS", async () => {
    const legacy = makeLegacyStore();
    const seeded: Record<string, string> = {};
    for (const name of Object.values(STORED)) {
      if (!SECRET_PREFS.has(name)) seeded[`agenteschat.${name}`] = `v-${name}`;
    }
    const file = makeFakeFile(JSON.stringify(seeded));
    const prefs = createPrefsStorage(() => file.backend, legacy.cached);

    const nonSecretNonDevice = Object.values(STORED).filter((n) => !SECRET_PREFS.has(n) && n !== STORED.theme);
    await Promise.all(nonSecretNonDevice.map((n) => prefs.write(`agenteschat.${n}`, null)));
    await prefs.flush();

    expect(file.writes).toBe(1);
    expect(prefs.readSync(`agenteschat.${STORED.theme}`)).toBe(`v-${STORED.theme}`);
    for (const n of nonSecretNonDevice) {
      expect(prefs.readSync(`agenteschat.${n}`)).toBeNull();
    }
    expect(legacy.calls).toEqual([]);
  });

  test("falls back cleanly to SecureStore when file backend is unavailable or throws, and recovers from corrupt JSON", async () => {
    const legacy1 = makeLegacyStore({ k: "from-secure" });
    const noFs = createPrefsStorage(() => null, legacy1.cached);
    expect(noFs.readSync("k")).toBe("from-secure");
    await noFs.write("k", "updated");
    expect(legacy1.values.get("k")).toBe("updated");

    const legacy2 = makeLegacyStore({ k: "from-secure-2" });
    const brokenFile = makeFakeFile(null);
    brokenFile.setFailRead(true);
    const broken = createPrefsStorage(() => brokenFile.backend, legacy2.cached);
    expect(broken.readSync("k")).toBe("from-secure-2");

    const legacy3 = makeLegacyStore({ k: "recovered" });
    const corruptFile = makeFakeFile("{not-valid-json");
    const recovered = createPrefsStorage(() => corruptFile.backend, legacy3.cached);
    expect(recovered.readSync("k")).toBe("recovered");
    await recovered.flush();
    expect(JSON.parse(corruptFile.content ?? "{}")).toEqual({ k: "recovered" });
  });

  test("SECRET_PREFS keeps all credentials and tokens strictly in SecureStore", () => {
    expect([...SECRET_PREFS].sort()).toEqual(
      [STORED.appLockPin, STORED.invite, STORED.joinAsked, STORED.pushToken].sort(),
    );
    const storageSrc = readFileSync(join(import.meta.dir, "../src/lib/storage.ts"), "utf8");
    expect(storageSrc).toContain("SECRET_PREFS.has(name) ? stored : prefs");
    expect(storageSrc).toContain("const authStored = createCachedStorage(SecureStore);");
  });
});
