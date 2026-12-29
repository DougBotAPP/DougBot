import { describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { array, forAll, int, mulberry32, pick, record } from "../../../packages/ui/testing/property";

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
  Platform: { OS: "android" },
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
  const agents = [{ id: "a1", name: "junin", handle: "junin", listed: true }] as never;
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
  test("the notice island at rest > its tick runs only while a notice is up", () => {
    const island = src("features/island/NoticeIsland.tsx");
    const tick = island.indexOf("setInterval(() => island.tick(TICK_MS), TICK_MS)");
    expect(tick).toBeGreaterThan(-1);
    const effect = island.slice(island.lastIndexOf("useEffect(", tick), island.indexOf("}, [", tick) + 20);
    expect(effect).toContain("if (!ticking) return;");
    expect(effect).toContain("}, [ticking]);");
    expect(island).toContain("const ticking = snap.items.length > 0;");
  });
});

describe("property-based invariants for cached storage & shared clocks", () => {
  test("property: createCachedStorage linearizes arbitrary sync/async ops, coalesces concurrent reads, and drains flush", async () => {
    const keys = ["k0", "k1", "k2"] as const;
    const vals = ["v0", "v1", null] as const;
    const rand = mulberry32(0xa11ce);

    for (let run = 0; run < 60; run++) {
      const store = fakeStore();
      store.values.set("k0", "seed0");
      const cached = createCachedStorage(store.backend);
      const model = new Map<string, string | null>([
        ["k0", "seed0"],
        ["k1", null],
        ["k2", null],
      ]);

      // Cold concurrent async reads coalesce into a single backend getItemAsync per key.
      const beforeGets = store.calls.filter((c) => c === "getAsync k0").length;
      const [r1, r2, r3] = await Promise.all([cached.read("k0"), cached.read("k0"), cached.read("k0")]);
      expect([r1, r2, r3]).toEqual(["seed0", "seed0", "seed0"]);
      expect(store.calls.filter((c) => c === "getAsync k0").length - beforeGets).toBe(1);

      const ops = 25;
      const inFlightOps: Promise<unknown>[] = [];
      for (let i = 0; i < ops; i++) {
        const k = keys[Math.floor(rand() * keys.length)] as string;
        const kind = Math.floor(rand() * 6);
        store.hold(rand() < 0.45);
        store.fail(rand() < 0.15);

        if (kind === 0) {
          expect(cached.readSync(k)).toBe(model.get(k) ?? null);
        } else if (kind === 1) {
          const expected = model.get(k) ?? null;
          inFlightOps.push(cached.read(k));
          // Synchronous reads immediately after queueing a read never throw and match once flushed.
          expect(cached.readSync(k)).toBe(expected);
        } else if (kind === 2) {
          const v = vals[Math.floor(rand() * vals.length)];
          if (typeof v === "string") {
            model.set(k, v);
            cached.writeSync(k, v);
            expect(cached.readSync(k)).toBe(v);
          }
        } else if (kind === 3) {
          const v = vals[Math.floor(rand() * vals.length)] ?? null;
          model.set(k, v);
          inFlightOps.push(cached.write(k, v));
          expect(cached.readSync(k)).toBe(v);
        } else if (kind === 4) {
          store.hold(false);
          store.release();
          await tick();
        } else {
          store.fail(false);
          store.hold(false);
          // Enqueue one more write as flush begins so completeness loop is stressed.
          const flushPromise = cached.flush();
          model.set("k2", "tail");
          cached.writeSync("k2", "tail");
          store.release();
          await flushPromise;
          await tick();
        }
      }

      store.fail(false);
      store.hold(false);
      store.release();
      await Promise.all(inFlightOps);
      await cached.flush();

      for (const k of keys) {
        expect(cached.readSync(k)).toBe(model.get(k) ?? null);
        expect(await cached.read(k)).toBe(model.get(k) ?? null);
      }
    }
  });

  test("property: createClockHub keeps <= 1 timer per active pace, 0 in background, and never serves stale reads after idle", () => {
    const stepGen = record({
      kind: pick(["sub", "unsub", "read", "advance", "bg", "fg"] as const),
      ms: pick([Number.NaN, -5, 0, 500, 1000, 30_000] as const),
      dt: int(1, 35_000),
      idx: int(0, 15),
    });

    const runs = forAll(
      array(stepGen, { min: 5, max: 35 }),
      (steps) => {
        const f = fakeClock();
        const subs: Array<{ unsub: () => void; pace: number }> = [];
        let active = true;
        const norm = (ms: number) => (Number.isFinite(ms) && ms > 0 ? ms : 30_000);

        for (const s of steps) {
          if (s.kind === "sub") {
            const pace = norm(s.ms);
            subs.push({ unsub: f.hub.subscribe(s.ms, () => undefined), pace });
            if (active) {
              const t = f.hub.read(s.ms);
              expect(t).toBeLessThanOrEqual(f.now);
              expect(f.now - t).toBeLessThan(pace);
            }
          } else if (s.kind === "unsub" && subs.length > 0) {
            const [removed] = subs.splice(s.idx % subs.length, 1);
            removed?.unsub();
          } else if (s.kind === "read") {
            const t = f.hub.read(s.ms);
            expect(Number.isFinite(t)).toBe(true);
            expect(t).toBeLessThanOrEqual(f.now);
          } else if (s.kind === "advance") {
            f.advance(s.dt);
          } else if (s.kind === "bg") {
            active = false;
            f.active = false;
          } else if (s.kind === "fg") {
            active = true;
            f.active = true;
          }

          if (!active) {
            expect(f.intervals.size).toBe(0);
            expect(f.hub.running()).toBe(0);
          } else {
            const distinctPaces = new Set(subs.map((x) => x.pace));
            expect(f.intervals.size).toBe(distinctPaces.size);
            expect(f.hub.running()).toBe(distinctPaces.size);
          }
        }
        for (const sub of subs) sub.unsub();
        expect(f.intervals.size).toBe(0);
      },
      { runs: 200 },
    );
    expect(runs).toBe(200);
  });
});

// 26f634154e, b652e6cefa. A rename keeps old mentions valid until the handle has a new owner.
test("the shared mention directory respects names, aliases, collisions and unlisted agents across refreshes", () => {
  for (let n = 1; n <= 40; n++) {
    const agents = Array.from({ length: n }, (_, i) => ({
      id: String(i),
      name: `agent${i}`,
      handle: `Handle${i}`,
      previousHandles: [`OLD${i}`, `handle${i + 1}`],
      listed: i % 2 === 1,
    }));
    for (const list of [agents, [...agents].reverse()]) {
      const dir = directoryOf("mentions", list as never, undefined, undefined, false, false);
      expect(dir.agentByHandle).toBe(
        directoryOf("mentions", list as never, undefined, undefined, false, false).agentByHandle,
      );
      for (const a of list)
        for (const handle of [a.handle, a.previousHandles[0] ?? ""]) {
          expect(dir.agentByHandle.get(handle.toLowerCase())).toBe(dir.agentById.get(a.id));
        }
      expect(dir.agentByHandle.get(`handle${n}`)?.id).toBe(String(n - 1));
      expect(dir.agentByHandle.has(`old${n}`)).toBe(false);
    }
  }
});
