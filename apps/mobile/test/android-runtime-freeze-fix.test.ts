import { describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// The native modules the files under test import, so they load outside a phone.
const kept = new Map<string, string>();
mock.module("expo-secure-store", () => ({
  getItem: (key: string) => kept.get(key) ?? null,
  setItem: (key: string, value: string) => void kept.set(key, value),
  getItemAsync: async (key: string) => kept.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => void kept.set(key, value),
  deleteItemAsync: async (key: string) => void kept.delete(key),
}));
mock.module("expo-constants", () => ({ default: {} }));
mock.module("react-native", () => ({
  AppState: { currentState: "active", addEventListener: () => ({ remove: () => undefined }) },
}));
mock.module("@/providers/org", () => ({ useOrg: () => ({ orgId: "o1" }) }));
mock.module("@/providers/realtime", () => ({ useRealtime: () => ({ connection: null }) }));
mock.module("@/ui", () => ({
  haptics: { light: () => undefined },
  rememberAgentLooks: () => undefined,
  useTheme: () => ({ colors: {} }),
  useToast: () => () => undefined,
}));

const { createCachedStorage } = await import("../src/lib/storage");
const { createClockHub, directoryOf } = await import("../src/features/shared/hooks");

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

const src = (file: string) => readFileSync(join(import.meta.dir, "../src", file), "utf8");

/** A store that counts its calls and answers when told. */
function fakeStore() {
  const values = new Map<string, string>();
  const calls: string[] = [];
  const held: (() => void)[] = [];
  let failing = false;
  let holding = false;
  const later = <T>(run: () => T): Promise<T> =>
    new Promise((resolve, reject) => {
      const go = () => {
        if (failing) reject(new Error("keystore unavailable"));
        else resolve(run());
      };
      if (holding) held.push(go);
      else queueMicrotask(go);
    });
  return {
    values,
    calls,
    fail: (on: boolean) => {
      failing = on;
    },
    hold: (on: boolean) => {
      holding = on;
    },
    release: () => {
      for (const go of held.splice(0)) go();
    },
    backend: {
      getItem: (k: string) => {
        calls.push(`get ${k}`);
        if (failing) throw new Error("keystore unavailable");
        return values.get(k) ?? null;
      },
      getItemAsync: (k: string) => {
        calls.push(`getAsync ${k}`);
        return later(() => values.get(k) ?? null);
      },
      setItemAsync: (k: string, v: string) => {
        calls.push(`set ${k}=${v}`);
        return later(() => void values.set(k, v));
      },
      deleteItemAsync: (k: string) => {
        calls.push(`delete ${k}`);
        return later(() => void values.delete(k));
      },
    },
  };
}

describe("values kept in memory before the keystore", () => {
  test("a value is read from the store once; every later read is memory", async () => {
    const store = fakeStore();
    store.values.set("a", "1");
    const cached = createCachedStorage(store.backend);
    expect(cached.readSync("a")).toBe("1");
    expect(cached.readSync("a")).toBe("1");
    expect(await cached.read("a")).toBe("1");
    expect(cached.readSync("missing")).toBeNull();
    expect(cached.readSync("missing")).toBeNull();
    expect(store.calls).toEqual(["get a", "get missing"]);
  });

  test("an async read fills memory for the sync reads after it", async () => {
    const store = fakeStore();
    store.values.set("b", "x");
    const cached = createCachedStorage(store.backend);
    expect(await cached.read("b")).toBe("x");
    expect(cached.readSync("b")).toBe("x");
    expect(store.calls).toEqual(["getAsync b"]);
  });

  test("a write is read back in the same render, before the store has it", async () => {
    const store = fakeStore();
    store.hold(true);
    const cached = createCachedStorage(store.backend);
    cached.writeSync("theme", "dark");
    expect(cached.readSync("theme")).toBe("dark");
    expect(store.values.has("theme")).toBe(false);
    // The store is asked after the render, off the JS hot path.
    expect(store.calls).toEqual([]);
    await tick();
    expect(store.calls).toEqual(["set theme=dark"]);
    store.hold(false);
    store.release();
    await cached.flush();
    expect(store.values.get("theme")).toBe("dark");
  });

  test("rapid writes of one key reach the store in order, one after another", async () => {
    const store = fakeStore();
    store.hold(true);
    const cached = createCachedStorage(store.backend);
    cached.writeSync("k", "1");
    cached.writeSync("k", "2");
    void cached.write("k", null);
    cached.writeSync("k", "3");
    // Only the first is in flight: the next waits for it.
    await tick();
    expect(store.calls).toEqual(["set k=1"]);
    for (let i = 0; i < 4; i++) {
      store.release();
      await tick();
    }
    await cached.flush();
    expect(store.calls).toEqual(["set k=1", "set k=2", "delete k", "set k=3"]);
    expect(store.values.get("k")).toBe("3");
    expect(cached.readSync("k")).toBe("3");
  });

  test("a delete is null at once and in the store", async () => {
    const store = fakeStore();
    store.values.set("d", "v");
    const cached = createCachedStorage(store.backend);
    expect(cached.readSync("d")).toBe("v");
    await cached.write("d", null);
    expect(cached.readSync("d")).toBeNull();
    expect(await cached.read("d")).toBeNull();
    expect(store.values.has("d")).toBe(false);
  });

  test("a write made while an async read waits wins over what the store read", async () => {
    const store = fakeStore();
    store.values.set("r", "old");
    store.hold(true);
    const cached = createCachedStorage(store.backend);
    const reading = cached.read("r");
    cached.writeSync("r", "new");
    store.hold(false);
    store.release();
    expect(await reading).toBe("new");
    await cached.flush();
    expect(store.values.get("r")).toBe("new");
  });

  test("a failing store never throws: reads are null, writes stay in memory", async () => {
    const store = fakeStore();
    store.fail(true);
    const cached = createCachedStorage(store.backend);
    expect(cached.readSync("x")).toBeNull();
    expect(await cached.read("y")).toBeNull();
    cached.writeSync("x", "1");
    await cached.write("y", "2");
    await cached.flush();
    expect(cached.readSync("x")).toBe("1");
    expect(await cached.read("y")).toBe("2");
    // A later write still goes after a failed one.
    store.fail(false);
    await cached.write("x", "3");
    expect(store.values.get("x")).toBe("3");
  });

  test("clearing every value leaves memory and the store agreeing, device preferences kept", async () => {
    const store = fakeStore();
    store.values.set("org", "o1");
    store.values.set("theme", "dark");
    const cached = createCachedStorage(store.backend);
    expect(cached.readSync("org")).toBe("o1");
    // As `clearStoredValues` does: every name but the device's preferences written as null.
    await Promise.all(["org", "push-token"].map((name) => cached.write(name, null)));
    expect(cached.readSync("org")).toBeNull();
    expect(cached.readSync("theme")).toBe("dark");
    expect([...store.values.keys()]).toEqual(["theme"]);
  });

  test("the app's storage goes through the cache, and clearing and the right hand's list through it too", () => {
    // Read as source: loading the app's own store here would share its memory with other test files.
    const storage = src("lib/storage.ts");
    expect(storage).toContain("const stored = createCachedStorage(SecureStore);");
    expect(storage).toContain(".map((name) => writeValue(name, null))");
    expect(storage).toContain("() => readValueSync(STORED.rightHandSeen)");
    expect(storage).toContain("(value) => writeValueSync(STORED.rightHandSeen, value)");
    expect(storage).not.toMatch(/SecureStore\.(getItem|setItem)\(/);
  });
});

function fakeClock() {
  let now = 1_000;
  let nextId = 1;
  const intervals = new Map<number, { fn: () => void; ms: number }>();
  let onActive: (active: boolean) => void = () => undefined;
  let active = true;
  const hub = createClockHub({
    now: () => now,
    setInterval: (fn, ms) => {
      const id = nextId++;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearInterval: (id) => void intervals.delete(id as number),
    active: () => active,
    watchActive: (listener) => {
      onActive = listener;
    },
  });
  return {
    hub,
    intervals,
    advance(ms: number) {
      now += ms;
      for (const i of [...intervals.values()]) if (i.ms <= ms) i.fn();
    },
    set active(on: boolean) {
      active = on;
      onActive(on);
    },
    get now() {
      return now;
    },
  };
}

describe("one clock for the whole app", () => {
  test("a hundred rows at one pace are one interval; another pace is one more", () => {
    const f = fakeClock();
    const offs = Array.from({ length: 100 }, () => f.hub.subscribe(30_000, () => undefined));
    expect(f.intervals.size).toBe(1);
    const fast = f.hub.subscribe(1000, () => undefined);
    expect(f.intervals.size).toBe(2);
    for (const off of offs) off();
    expect(f.intervals.size).toBe(1);
    fast();
    expect(f.intervals.size).toBe(0);
  });

  test("every reader of a pace sees the same time, which moves once per interval", () => {
    const f = fakeClock();
    let heard = 0;
    f.hub.subscribe(1000, () => heard++);
    f.hub.subscribe(1000, () => heard++);
    const first = f.hub.read(1000);
    expect(f.hub.read(1000)).toBe(first);
    f.advance(1000);
    expect(heard).toBe(2);
    expect(f.hub.read(1000)).toBe(first + 1000);
  });

  test("no interval in the background; back in front, the time is read afresh at once", () => {
    const f = fakeClock();
    let heard = 0;
    f.hub.subscribe(30_000, () => heard++);
    expect(f.intervals.size).toBe(1);
    f.active = false;
    expect(f.intervals.size).toBe(0);
    f.advance(600_000);
    expect(heard).toBe(0);
    f.active = true;
    expect(f.intervals.size).toBe(1);
    expect(heard).toBe(1);
    expect(f.hub.read(30_000)).toBe(f.now);
  });

  test("a pace nobody read for a whole interval reads afresh, never older than the pace", () => {
    const f = fakeClock();
    const first = f.hub.read(1000);
    f.advance(400);
    expect(f.hub.read(1000)).toBe(first);
    f.advance(5_000);
    expect(f.hub.read(1000)).toBe(f.now);
    // A pace that makes no sense falls back to the default rather than spinning.
    f.hub.subscribe(Number.NaN, () => undefined);
    expect([...f.intervals.values()].map((i) => i.ms)).toEqual([30_000]);
  });
});

describe("one directory for every row", () => {
  const agents = [{ id: "a1", name: "junin", listed: true }] as never;
  const members = [{ userId: "u1", name: "Ana", handle: "Ana" }] as never;

  test("the same lists give back the very same directory and maps", () => {
    const a = directoryOf("o1", agents, undefined, members, false, false);
    const b = directoryOf("o1", agents, undefined, members, false, false);
    expect(b).toBe(a);
    expect(b.agentById).toBe(a.agentById);
    expect(a.agentById.get("a1")?.name).toBe("Junin");
    expect(a.memberByHandle.get("ana")?.name).toBe("Ana");
    expect(a.nameOf({ type: "person", id: "u1" })).toBe("Ana");
  });

  test("a new list or another workspace makes a new one", () => {
    const a = directoryOf("o2", agents, undefined, members, false, false);
    const loading = directoryOf("o2", agents, undefined, members, true, false);
    expect(loading).not.toBe(a);
    expect(loading.loading).toBe(true);
    const other = directoryOf("o3", agents, undefined, members, true, false);
    expect(other).not.toBe(loading);
    expect(directoryOf("o2", agents, undefined, [...(members as unknown[])] as never, true, false)).not.toBe(loading);
  });
});

describe("the notice island at rest", () => {
  test("its tick runs only while a notice is up", () => {
    const island = src("features/island/NoticeIsland.tsx");
    const tick = island.indexOf("setInterval(() => island.tick(TICK_MS), TICK_MS)");
    expect(tick).toBeGreaterThan(-1);
    const effect = island.slice(island.lastIndexOf("useEffect(", tick), island.indexOf("}, [", tick) + 20);
    expect(effect).toContain("if (!ticking) return;");
    expect(effect).toContain("}, [ticking]);");
    expect(island).toContain("const ticking = snap.items.length > 0;");
  });
});
