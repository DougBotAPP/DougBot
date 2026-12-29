import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { codeAndBoldParts } from "@dougbot/client/lib/markdown";

const MOBILE = resolve(import.meta.dir, "..");
const SRC = join(MOBILE, "src");
const readSrc = (rel: string) => readFileSync(join(SRC, rel), "utf8");
const fromApp = createRequire(join(MOBILE, "package.json"));
const expoPreset = fromApp.resolve("babel-preset-expo");
const babel = createRequire(expoPreset)("@babel/core") as {
  transformSync(code: string, options: Record<string, unknown>): { code: string };
};

/**
 * Compiles a single TypeScript/TSX source module through the app's Expo Babel preset into CommonJS and runs it
 * with explicit stubbed imports, avoiding process-global `mock.module` pollution across sibling mobile test files.
 */
function loadIsolated<T = Record<string, unknown>>(rel: string, stubs: Record<string, unknown>): T {
  const filePath = join(SRC, rel);
  const { code } = babel.transformSync(readFileSync(filePath, "utf8"), {
    filename: filePath,
    babelrc: false,
    configFile: false,
    presets: [[expoPreset, { reanimated: false }]],
    caller: { name: "metro", bundler: "metro", platform: "ios", isDev: false },
  });
  const mod = { exports: {} as Record<string, unknown> };
  const fromPreset = createRequire(expoPreset);
  const req = (spec: string) => {
    if (spec in stubs) return stubs[spec];
    if (spec.startsWith("@babel/runtime/")) {
      try {
        return fromApp(spec);
      } catch {
        return fromPreset(spec);
      }
    }
    throw new Error(`Unexpected import "${spec}" while loading ${rel} in isolation`);
  };
  new Function("module", "exports", "require", code)(mod, mod.exports, req);
  return mod.exports as T;
}

describe("W20 Mobile Group B: memoized ownSource() across 41 media call sites", () => {
  test("stabilizes object and header identity, invalidates on cookie change, and enforces bounded eviction", () => {
    let cookie = "session=alpha";
    let headerBuilds = 0;
    const mod = loadIsolated<{
      ownSource: (
        uri: string,
        cacheKey?: string,
      ) => { uri: string; headers: Record<string, string>; cacheKey?: string };
    }>("features/review/media.ts", {
      "@dougbot/client": { ApiError: Error, reviewWords: () => ({}) },
      "expo-file-system": { File: class {} },
      "react-i18next": { useTranslation: () => ({ i18n: { language: "en" } }) },
      "@/lib/auth": {
        lastCookie: () => cookie,
        appHeaders: (c: string) => {
          headerBuilds += 1;
          return c ? { "X-Agentes-Client": "mobile", Cookie: c } : { "X-Agentes-Client": "mobile" };
        },
      },
      "./logic": { FILE_PART_MAX_BYTES: 1024, fitsFilePart: () => true },
    });

    const a1 = mod.ownSource("https://cdn.example/a.png");
    const a2 = mod.ownSource("https://cdn.example/a.png");
    expect(a2).toBe(a1);
    expect(a1.cacheKey).toBeUndefined();
    expect(a1.headers).toEqual({ "X-Agentes-Client": "mobile", Cookie: "session=alpha" });

    // `ownSource(uri, uri)` and `ownSource(uri, custom)` keep distinct cache entries without colliding with bare `uri`.
    const k1 = mod.ownSource("https://cdn.example/a.png", "https://cdn.example/a.png");
    const k2 = mod.ownSource("https://cdn.example/a.png", "https://cdn.example/a.png");
    expect(k2).toBe(k1);
    expect(k1).not.toBe(a1);
    expect(k1.cacheKey).toBe("https://cdn.example/a.png");
    expect(k1.headers).toBe(a1.headers);

    const c1 = mod.ownSource("https://cdn.example/a.png", "v2");
    const c2 = mod.ownSource("https://cdn.example/a.png", "v2");
    expect(c2).toBe(c1);
    expect(c1).not.toBe(k1);
    expect(c1.cacheKey).toBe("v2");
    expect(headerBuilds).toBe(1);

    // Cookie change invalidates all cached entries immediately so stale session cookies are never reused.
    cookie = "session=beta";
    const a3 = mod.ownSource("https://cdn.example/a.png");
    expect(a3).not.toBe(a1);
    expect(a3.headers.Cookie).toBe("session=beta");
    expect(headerBuilds).toBe(2);

    // Bounded capacity (256): inserting 300 distinct URIs evicts the earliest entry while keeping recent entries cached.
    const first = mod.ownSource("https://cdn.example/item-0");
    let recent = first;
    for (let i = 1; i < 300; i++) recent = mod.ownSource(`https://cdn.example/item-${i}`);
    expect(mod.ownSource("https://cdn.example/item-299")).toBe(recent);
    expect(mod.ownSource("https://cdn.example/item-0")).not.toBe(first);
  });
});

describe("W20 Mobile Group B: closedNotices() parsed cache and stable snapshots", () => {
  test("avoids repeated JSON.parse on cache hits, updates on write, and invalidates on storage clear", () => {
    const store = new Map<string, string | null>([["outages-dismissed", JSON.stringify(["m1:1", "m2:2"])]]);
    let parseCalls = 0;
    const subscribeArgs: unknown[] = [];
    const snapshotArgs: unknown[] = [];
    const mod = loadIsolated<{
      closedNotices: (name: string) => string[];
      keepClosedNotices: (name: string, list: readonly string[]) => void;
      forgetClosedNotices: (name: string, live: ReadonlySet<string>) => void;
      subscribeClosedNotices: (listener: () => void) => () => void;
      useNoticeClosings: () => number;
    }>("features/shared/closed-notices.ts", {
      react: {
        useSyncExternalStore: (sub: unknown, get: unknown) => {
          subscribeArgs.push(sub);
          snapshotArgs.push(get);
          return (get as () => number)();
        },
      },
      "@/lib/storage": {
        readValueSync: (k: string) => store.get(k) ?? null,
        writeValueSync: (k: string, v: string) => void store.set(k, v),
      },
      "../outages/logic": {
        dismissedOutages: (raw: string | null) => {
          parseCalls += 1;
          try {
            const v: unknown = JSON.parse(raw ?? "[]");
            return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
          } catch {
            return [];
          }
        },
      },
    });

    const first = mod.closedNotices("outages-dismissed");
    expect(first).toEqual(["m1:1", "m2:2"]);
    expect(parseCalls).toBe(1);
    for (let i = 0; i < 50; i++) expect(mod.closedNotices("outages-dismissed")).toBe(first);
    expect(parseCalls).toBe(1);

    // Writing updates cache directly without re-parsing and notifies subscribers.
    let notified = 0;
    const off = mod.subscribeClosedNotices(() => notified++);
    mod.keepClosedNotices("outages-dismissed", ["m2:2"]);
    const updated = mod.closedNotices("outages-dismissed");
    expect(updated).toEqual(["m2:2"]);
    expect(parseCalls).toBe(1);
    expect(notified).toBe(1);

    // `forgetClosedNotices` is a no-op when all stored keys are still live.
    mod.forgetClosedNotices("outages-dismissed", new Set(["m2:2"]));
    expect(notified).toBe(1);
    mod.forgetClosedNotices("outages-dismissed", new Set());
    expect(mod.closedNotices("outages-dismissed")).toEqual([]);
    expect(notified).toBe(2);
    off();

    // Sign-out clearing storage underneath invalidates the parsed cache automatically.
    store.set("outages-dismissed", JSON.stringify(["m9:9"]));
    expect(mod.closedNotices("outages-dismissed")).toEqual(["m9:9"]);
    expect(parseCalls).toBe(2);
    store.set("outages-dismissed", null);
    expect(mod.closedNotices("outages-dismissed")).toEqual([]);
    expect(parseCalls).toBe(3);

    // `useNoticeClosings` passes identical module-level subscribe & snapshot callbacks across renders.
    mod.useNoticeClosings();
    mod.useNoticeClosings();
    expect(subscribeArgs[0]).toBe(subscribeArgs[1]);
    expect(snapshotArgs[0]).toBe(snapshotArgs[1]);
  });
});

describe("W20 Mobile Group B: lazy voice/speed & deferred last-crash startup I/O", () => {
  test("voice/speed performs zero synchronous storage reads at module import time", () => {
    let reads = 0;
    let writes = 0;
    const mod = loadIsolated<{
      voiceSpeed: () => number;
      setVoiceSpeed: (next: number) => void;
      subscribeVoiceSpeed: (cb: () => void) => () => void;
    }>("features/voice/speed.ts", {
      "@dougbot/client/lib/voice": {
        voiceSpeedOf: (raw: string | null) => (raw === "1.5" ? 1.5 : 1),
      },
      "@/lib/storage": {
        STORED: { voiceSpeed: "voice-speed" },
        readValueSync: () => {
          reads += 1;
          return "1.5";
        },
        writeValue: () => {
          writes += 1;
          return Promise.resolve();
        },
      },
    });

    expect(reads).toBe(0);
    expect(mod.voiceSpeed()).toBe(1.5);
    expect(reads).toBe(1);
    expect(mod.voiceSpeed()).toBe(1.5);
    expect(reads).toBe(1);

    let fired = 0;
    const stop = mod.subscribeVoiceSpeed(() => fired++);
    mod.setVoiceSpeed(2);
    expect(mod.voiceSpeed()).toBe(2);
    expect(writes).toBe(1);
    expect(fired).toBe(1);
    stop();
    mod.setVoiceSpeed(1);
    expect(fired).toBe(1);
  });

  test("keepLastCrash runs zero synchronous filesystem syscalls on cold boot and guards against in-run crash writes", async () => {
    let existsCalls = 0;
    let textSyncCalls = 0;
    let textAsyncCalls = 0;
    let deleteCalls = 0;
    let writeCalls = 0;
    const alerts: { title: string; text: string }[] = [];
    const scheduled: { fn: () => void; ms: number }[] = [];
    const realSetTimeout = globalThis.setTimeout;
    const realErrorUtils = (globalThis as Record<string, unknown>).ErrorUtils;

    class FakeFile {
      get exists() {
        existsCalls += 1;
        return true;
      }
      textSync() {
        textSyncCalls += 1;
        return "old crash";
      }
      async text() {
        textAsyncCalls += 1;
        return "prior crash stack";
      }
      delete() {
        deleteCalls += 1;
      }
      write() {
        writeCalls += 1;
      }
    }

    let installedHandler: ((error: unknown, isFatal?: boolean) => void) | null = null;
    let prevCalled = 0;

    try {
      (globalThis as Record<string, unknown>).ErrorUtils = {
        getGlobalHandler: () => () => {
          prevCalled += 1;
        },
        setGlobalHandler: (h: (error: unknown, isFatal?: boolean) => void) => {
          installedHandler = h;
        },
      };
      (globalThis as unknown as Record<string, unknown>).setTimeout = (fn: () => void, ms: number) => {
        scheduled.push({ fn, ms });
        return scheduled.length;
      };

      const mod = loadIsolated<{
        keepLastCrash: () => void;
        keepError: (error: unknown, where?: string) => void;
      }>("lib/last-crash.ts", {
        "expo-clipboard": { setStringAsync: async () => {} },
        "expo-file-system": { File: FakeFile, Paths: { document: "/tmp" } },
        "react-native": { Alert: { alert: (title: string, text: string) => alerts.push({ title, text }) } },
        "./breadcrumbs": { formatBreadcrumbTrail: () => "", getBreadcrumbs: () => [] },
      });

      mod.keepLastCrash();
      // Cold boot must do zero synchronous FS I/O.
      expect(existsCalls).toBe(0);
      expect(textSyncCalls).toBe(0);
      expect(deleteCalls).toBe(0);
      expect(scheduled).toHaveLength(1);
      expect(scheduled[0]?.ms).toBe(4000);

      // Running the deferred 4s timer reads asynchronously, deletes the old file, and shows the alert.
      scheduled[0]?.fn();
      await Promise.resolve();
      await Promise.resolve();
      expect(existsCalls).toBe(1);
      expect(textSyncCalls).toBe(0);
      expect(textAsyncCalls).toBe(1);
      expect(deleteCalls).toBe(1);
      expect(alerts).toEqual([{ title: "Erro da última vez", text: "prior crash stack" }]);

      // If an error occurs during the first 4s, the deferred check skips clobbering the fresh crash file.
      mod.keepLastCrash();
      expect(installedHandler).not.toBeNull();
      (installedHandler as unknown as (e: unknown, f?: boolean) => void)(new Error("boom"), true);
      expect(writeCalls).toBe(1);
      expect(prevCalled).toBe(1);
      const deletesBefore = deleteCalls;
      scheduled[1]?.fn();
      await Promise.resolve();
      await Promise.resolve();
      expect(deleteCalls).toBe(deletesBefore);
    } finally {
      (globalThis as unknown as Record<string, unknown>).setTimeout = realSetTimeout;
      if (realErrorUtils === undefined) delete (globalThis as Record<string, unknown>).ErrorUtils;
      else (globalThis as Record<string, unknown>).ErrorUtils = realErrorUtils;
    }
  });
});

describe("W20 Mobile Group B: shared AppState listeners, live-update watcher & light wake motion", () => {
  test("subscribeAppActive collapses N callers into 1 native AppState listener and tears down cleanly", () => {
    let appState = "active";
    let addCalls = 0;
    let removeCalls = 0;
    const handlers = new Set<(next: string) => void>();
    const emit = (next: string) => {
      appState = next;
      for (const h of [...handlers]) h(next);
    };

    const appActiveMod = loadIsolated<{
      subscribeAppActive: (cb: (active: boolean) => void) => () => void;
    }>("lib/useAppActive.ts", {
      react: { useEffect: () => {}, useState: (v: unknown) => [v, () => {}] },
      "react-native": {
        AppState: {
          get currentState() {
            return appState;
          },
          addEventListener: (_event: string, cb: (s: string) => void) => {
            addCalls += 1;
            handlers.add(cb);
            return {
              remove: () => {
                removeCalls += 1;
                handlers.delete(cb);
              },
            };
          },
        },
      },
    });

    const seen: boolean[][] = [];
    const offs: (() => void)[] = [];
    for (let i = 0; i < 12; i++) {
      const log: boolean[] = [];
      seen.push(log);
      offs.push(appActiveMod.subscribeAppActive((a) => log.push(a)));
    }
    expect(addCalls).toBe(1);

    // Transition active -> inactive notifies once; inactive -> background is deduplicated (0 extra callbacks).
    emit("inactive");
    emit("background");
    for (const log of seen) expect(log).toEqual([false]);

    emit("active");
    for (const log of seen) expect(log).toEqual([false, true]);

    for (let i = 0; i < 11; i++) offs[i]?.();
    expect(removeCalls).toBe(0);
    offs[11]?.();
    expect(removeCalls).toBe(1);
    expect(handlers.size).toBe(0);
  });

  test("useLiveUpdateWatcher triggers zero state updates and registers no listener when updates are disabled", () => {
    let subscribeCalls = 0;
    let unsubscribeCalls = 0;
    let activeCb: ((active: boolean) => void) | null = null;
    let checkCalls = 0;
    let effectCleanup: (() => void) | undefined;

    const makeMod = (enabled: boolean, channel: string | null) =>
      loadIsolated<{ useLiveUpdateWatcher: () => void }>("features/updates/live-update.ts", {
        "expo-updates": {
          isEnabled: enabled,
          channel,
          checkForUpdateAsync: async () => {
            checkCalls += 1;
            return { isAvailable: false };
          },
          fetchUpdateAsync: async () => {},
          useUpdates: () => ({ isUpdatePending: false }),
          reloadAsync: async () => {},
        },
        react: {
          useEffect: (fn: () => (() => void) | undefined) => {
            effectCleanup = fn();
          },
        },
        "react-native": { AppState: { currentState: "background" } },
        "@/lib/useAppActive": {
          subscribeAppActive: (cb: (active: boolean) => void) => {
            subscribeCalls += 1;
            activeCb = cb;
            return () => {
              unsubscribeCalls += 1;
              activeCb = null;
            };
          },
        },
        "./android-update-logic": { shouldAutoCheck: () => true },
      });

    // Disabled build: registers 0 listeners.
    makeMod(false, null).useLiveUpdateWatcher();
    expect(subscribeCalls).toBe(0);

    // Enabled build: subscribes via shared AppState listener, checks on active transition, and cleans up on unmount.
    makeMod(true, "production").useLiveUpdateWatcher();
    expect(subscribeCalls).toBe(1);
    activeCb?.(false);
    expect(checkCalls).toBe(0);
    activeCb?.(true);
    expect(checkCalls).toBe(1);
    effectCleanup?.();
    expect(unsubscribeCalls).toBe(1);
  });

  test("useWakeStyle shares the singleton AppState listener across tabs with zero setState calls", () => {
    let appState = "active";
    let appAddCalls = 0;
    let appRemoveCalls = 0;
    const appHandlers = new Set<(next: string) => void>();
    const emitApp = (next: string) => {
      appState = next;
      for (const h of [...appHandlers]) h(next);
    };

    const cleanups: (() => void)[] = [];
    const cancelled: unknown[] = [];
    const timings: number[] = [];
    const scales: { value: number }[] = [];

    const lightMod = loadIsolated<{
      useWakeStyle: () => unknown;
      useAppInFront: () => boolean;
    }>("ui/motion/light.ts", {
      react: {
        useEffect: (fn: () => (() => void) | undefined) => {
          const off = fn();
          if (off) cleanups.push(off);
        },
        useRef: <T>(initial: T) => ({ current: initial }),
        useSyncExternalStore: (sub: (cb: () => void) => () => void, get: () => unknown) => {
          const off = sub(() => {});
          cleanups.push(off);
          return get();
        },
      },
      "react-native": {
        AccessibilityInfo: {
          isReduceMotionEnabled: async () => false,
          addEventListener: () => ({ remove: () => {} }),
        },
        AppState: {
          get currentState() {
            return appState;
          },
          addEventListener: (_e: string, cb: (s: string) => void) => {
            appAddCalls += 1;
            appHandlers.add(cb);
            return {
              remove: () => {
                appRemoveCalls += 1;
                appHandlers.delete(cb);
              },
            };
          },
        },
      },
      "react-native-reanimated": {
        cancelAnimation: (sv: unknown) => cancelled.push(sv),
        Easing: { bezier: () => () => 0, linear: () => 0 },
        FadeIn: { duration: () => ({ easing: () => ({ reduceMotion: () => ({}) }) }) },
        FadeInDown: {
          duration: () => ({ easing: () => ({ withInitialValues: () => ({ reduceMotion: () => ({}) }) }) }),
        },
        FadeInRight: {
          duration: () => ({ easing: () => ({ withInitialValues: () => ({ reduceMotion: () => ({}) }) }) }),
        },
        FadeOut: { duration: () => ({ easing: () => ({ reduceMotion: () => ({}) }) }) },
        FadeOutRight: { duration: () => ({ easing: () => ({ reduceMotion: () => ({}) }) }) },
        LinearTransition: {
          springify: () => ({
            damping: () => ({ stiffness: () => ({ mass: () => ({ reduceMotion: () => ({}) }) }) }),
          }),
        },
        ReduceMotion: { Never: "never" },
        useAnimatedStyle: (fn: () => unknown) => fn,
        useSharedValue: (v: number) => {
          const sv = { value: v };
          scales.push(sv);
          return sv;
        },
        withDelay: (_ms: number, v: number) => v,
        withTiming: (to: number) => {
          timings.push(to);
          return to;
        },
      },
      "./light-logic": {
        LIGHT: {
          ease: [0.2, 0.8, 0.2, 1],
          enterMs: 280,
          fadeMs: 140,
          rise: 8,
          hiddenAtMostMs: 1200,
          openInMs: 180,
          openOutMs: 120,
          openSpring: { damping: 24, stiffness: 300, mass: 1 },
          wakeFrom: 0.96,
          wakeMs: 220,
        },
        entranceDelay: () => 0,
        entranceIsNew: () => true,
      },
    });

    // Mount 5 independent tabs + 1 app-in-front subscriber -> still exactly 1 native AppState listener.
    const readAppInFront = lightMod.useAppInFront;
    const mountWakeTab = lightMod.useWakeStyle;
    readAppInFront();
    for (let i = 0; i < 5; i++) mountWakeTab();
    expect(appAddCalls).toBe(1);

    // Momentary inactive -> active does NOT wake.
    emitApp("inactive");
    emitApp("active");
    expect(timings).toHaveLength(0);

    // Full background -> active wakes all 5 tabs directly on SharedValues without re-rendering.
    emitApp("background");
    emitApp("active");
    expect(cancelled).toHaveLength(5);
    expect(timings).toEqual([1, 1, 1, 1, 1]);

    for (const off of cleanups) off();
    expect(appRemoveCalls).toBe(1);
    expect(appHandlers.size).toBe(0);
  });
});

describe("W20 Mobile Group B: zero-spread UI guard, CodeWords fast-path & stable external stores", () => {
  test("ui-guard uses zero-spread wrappers for 0-arg mappers and 1-arg frame/rAF callbacks", async () => {
    const { guarded, guardUiRuntime } = await import("../src/lib/ui-guard");
    const caught: [string, unknown][] = [];
    const onCatch = (w: string, e: unknown) => caught.push([w, e]);

    const w0 = guarded("mapper", () => 42, onCatch, 0);
    expect(w0()).toBe(42);
    expect(w0.toString()).not.toContain("...args");

    const w1 = guarded("frame", (ts: number) => ts * 2, onCatch, 1);
    expect(w1(16)).toBe(32);
    expect(w1.toString()).not.toContain("...args");

    // Generic variadic callers still forward arbitrary argument lists.
    const wN = guarded("custom", (a: number, b: number, c: number) => a + b + c, onCatch);
    expect(wN(1, 2, 3)).toBe(6);

    // Runtime installation passes arguments through and catches throws.
    let started: (() => void) | null = null;
    let frameCb: ((info: unknown) => void) | null = null;
    let rafCb: ((ts: number) => void) | null = null;
    const g: Record<string, unknown> = {
      __mapperRegistry: { start: (_id: number, fn: () => void) => (started = fn) },
      _frameCallbackRegistry: {
        registerFrameCallback(fn: (info: unknown) => void) {
          frameCb = fn;
        },
      },
      requestAnimationFrame: (fn: (ts: number) => void) => (rafCb = fn),
    };
    expect(guardUiRuntime(g, onCatch)).toBe(true);
    (g.__mapperRegistry as { start: (id: number, fn: () => void, a: unknown, b: unknown) => void }).start(
      1,
      () => {
        throw new Error("m");
      },
      [],
      [],
    );
    (
      g._frameCallbackRegistry as { registerFrameCallback: (fn: (info: { dt: number }) => void, id: number) => void }
    ).registerFrameCallback((info) => {
      if (info.dt < 0) throw new Error("fc");
    }, 1);
    (g.requestAnimationFrame as (fn: (ts: number) => void) => void)((ts) => {
      if (ts === 0) throw new Error("raf");
    });
    (started as unknown as () => void)();
    (frameCb as unknown as (info: { dt: number }) => void)({ dt: -1 });
    (rafCb as unknown as (ts: number) => void)(0);
    expect(caught.map(([where]) => where)).toEqual(["mapper", "frame_callback", "frame"]);
  });

  test("CodeWords returns plain text without subscribing to useTheme() or invoking regex splitting", () => {
    let themeReads = 0;
    let parseCalls = 0;
    const mod = loadIsolated<{
      CodeWords: (props: { text: string }) => unknown;
    }>("ui/CodeWords.tsx", {
      "@dougbot/client/lib/markdown": {
        codeAndBoldParts: (text: string) => {
          parseCalls += 1;
          return codeAndBoldParts(text);
        },
      },
      react: {
        memo: <T>(fn: T) => fn,
      },
      "react/jsx-runtime": {
        jsx: (type: unknown, props: Record<string, unknown>) => ({ type, props }),
        jsxs: (type: unknown, props: Record<string, unknown>) => ({ type, props }),
      },
      "react-native": {
        Text: "RNText",
        StyleSheet: { create: <T>(s: T) => s },
      },
      "./theme": {
        fonts: { mono: "monospace" },
        useTheme: () => {
          themeReads += 1;
          return { colors: { sunken: "#eee", ink2: "#222" } };
        },
      },
    });

    // Plain text fast-path: zero theme subscriptions, zero regex parses.
    expect(mod.CodeWords({ text: "Workspace settings saved" })).toBe("Workspace settings saved");
    expect(mod.CodeWords({ text: "Single *star* is plain text" })).toBe("Single *star* is plain text");
    expect(themeReads).toBe(0);
    expect(parseCalls).toBe(0);

    // Rich text delegates to RichCodeWords child element.
    const rich = mod.CodeWords({ text: "Run `bun test` **now**" }) as {
      type: (props: { text: string }) => unknown[];
      props: { text: string };
    };
    expect(typeof rich.type).toBe("function");
    const rendered = rich.type(rich.props);
    expect(themeReads).toBe(1);
    expect(parseCalls).toBe(1);
    expect(rendered).toHaveLength(4);
  });

  test("external stores pass referentially stable subscribe callbacks across re-renders", () => {
    const captureStore = <T extends Record<string, unknown>>(rel: string, extraStubs: Record<string, unknown> = {}) => {
      const subs: unknown[] = [];
      const gets: unknown[] = [];
      const mod = loadIsolated<T>(rel, {
        react: {
          useCallback: <F>(fn: F) => fn,
          useEffect: () => {},
          useRef: <V>(v: V) => ({ current: v }),
          useState: <V>(v: V) => [v, () => {}],
          useSyncExternalStore: (sub: unknown, get: () => unknown) => {
            subs.push(sub);
            gets.push(get);
            return get();
          },
        },
        ...extraStubs,
      });
      return { mod, subs, gets };
    };

    // 1. lib/new-workspace.ts
    const nw = captureStore<{
      askNewWorkspace: (s: string) => void;
      newWorkspaceDone: () => void;
      useNewWorkspaceAsk: () => unknown;
    }>("lib/new-workspace.ts", {
      "@dougbot/client/lib/server": { CLOUD_SERVER: "https://dougbot.app" },
      "./server-choice": { serverOf: (s: string) => s },
    });
    expect(nw.mod.useNewWorkspaceAsk()).toBeNull();
    nw.mod.askNewWorkspace("https://team.example");
    expect(nw.mod.useNewWorkspaceAsk()).toEqual({ server: "https://team.example" });
    expect(nw.subs[0]).toBe(nw.subs[1]);
    expect(nw.gets[0]).toBe(nw.gets[1]);
    nw.mod.newWorkspaceDone();

    // 2. features/wide/list-hidden.ts
    let storedHidden: string | null = null;
    const lh = captureStore<{
      setListHidden: (next: boolean) => void;
      useListHidden: () => boolean;
    }>("features/wide/list-hidden.ts", {
      "@/lib/storage": {
        STORED: { listHidden: "list-hidden" },
        readValueSync: () => storedHidden,
        writeValueSync: (_k: string, v: string) => {
          storedHidden = v;
        },
      },
    });
    expect(lh.mod.useListHidden()).toBe(false);
    lh.mod.setListHidden(true);
    expect(lh.mod.useListHidden()).toBe(true);
    expect(lh.subs[0]).toBe(lh.subs[1]);
    expect(lh.gets[0]).toBe(lh.gets[1]);

    // 3. features/routines/zone.ts
    const rz = captureStore<{
      setRoutineZone: (z: string | null) => void;
      useRoutineZone: () => string | null;
    }>("features/routines/zone.ts");
    expect(rz.mod.useRoutineZone()).toBeNull();
    rz.mod.setRoutineZone("America/Sao_Paulo");
    expect(rz.mod.useRoutineZone()).toBe("America/Sao_Paulo");
    expect(rz.subs[0]).toBe(rz.subs[1]);
    expect(rz.gets[0]).toBe(rz.gets[1]);

    // 4. features/members/draft.ts
    const md = captureStore<{
      EMPTY_INVITE: unknown;
      setInviteDraft: (k: string, next: unknown) => void;
      useInviteDraft: (k: string) => unknown;
    }>("features/members/draft.ts", {
      "@dougbot/client/lib/invite-start": { INVITE_LINK_TTL: "7d" },
      "@dougbot/client/lib/join-requests": { INVITE_NOTE_MAX: 240 },
    });
    expect(md.mod.useInviteDraft("invite")).toBeNull();
    md.mod.setInviteDraft("invite", md.mod.EMPTY_INVITE);
    expect(md.mod.useInviteDraft("invite")).toBe(md.mod.EMPTY_INVITE);
    expect(md.subs[0]).toBe(md.subs[1]);
  });
});

describe("W20 Mobile Group B: component query gating, view-node & timer isolation contracts", () => {
  test("FanStrip gates useAgentsQueue behind fanShows early-return and is memoized", () => {
    const code = readSrc("features/queue/parts.tsx");
    expect(code).toContain("export const FanStrip = memo(function FanStrip");
    const outer = code.slice(code.indexOf("export const FanStrip"), code.indexOf("function FanStripBody"));
    expect(outer).toContain("if (!receipt || !fanShows(m, fanOutOf(receipt), receipt)) return null;");
    expect(outer).not.toContain("useAgentsQueue(");
  });

  test("SettingsCard gates useCardProposals on non-empty IDs and memoizes SettingsRow with Map lookups", () => {
    const code = readSrc("features/right-hand/SettingsCard.tsx");
    const outer = code.slice(
      code.indexOf("export const SettingsProposals"),
      code.indexOf("function SettingsProposalList"),
    );
    expect(outer).not.toContain("useCardProposals");
    expect(outer).toContain("if (ids.length === 0) return null;");
    expect(code).toContain("function ProposalRowById");
    expect(code).toContain("function AgentProposalByMessage");
    expect(code).toContain("const SettingsRow = memo(function SettingsRow");
    expect(code).toContain("new Map(channelsData.map");
    expect(code).toContain("new Map(rolesData.map");
  });

  test("WorkspaceScreen drops dead useInvitations and gates useConnections on shown('connectors')", () => {
    const code = readSrc("features/settings/WorkspaceScreen.tsx");
    expect(code).not.toContain("useInvitations");
    expect(code).toContain('useConnections(orgId, shown("connectors"))');
  });

  test("AwayPill isolates useNow(30_000) to actively waiting outages only", () => {
    const code = readSrc("features/outages/WaitCard.tsx");
    const outer = code.slice(code.indexOf("export const AwayPill"), code.indexOf("function AwayPillClock"));
    expect(outer).not.toContain("useNow(");
    expect(code).toContain("function AwayPillClock");
  });

  test("VoiceMessage & GroupPhoto eliminate post-commit useEffect double-renders", () => {
    const voice = readSrc("features/voice/VoiceMessage.tsx");
    expect(voice).not.toContain("useEffect");
    const photo = readSrc("features/shared/GroupPhoto.tsx");
    expect(photo).not.toContain("useEffect");
    expect(photo).toContain("export const GroupPhoto = memo(");
    expect(photo).toContain("export const FacePair = memo(");
  });

  test("AppMark & RoleMark replace 7-node RNSVG gradients with memoized expo-linear-gradient", () => {
    for (const rel of ["ui/AppMark.tsx", "ui/RoleMark.tsx"]) {
      const code = readSrc(rel);
      expect(code).not.toContain("react-native-svg");
      expect(code).toContain('from "expo-linear-gradient"');
      expect(code).toContain("memo(function");
    }
  });

  test("SiteIcon, CoverBarBackdrop, OwnSegmented, OfficeMonitor, WorkspacesPages & MissionScreen keep optimizations", () => {
    const site = readSrc("features/shared/SiteIcon.tsx");
    expect(site).toContain("export const SiteIcon = memo(");
    expect(site).toContain('cachePolicy="memory-disk"');
    expect(site).toContain("recyclingKey={host}");
    expect(site).toContain("transition={0}");

    const cover = readSrc("ui/cover.tsx");
    const outerCover = cover.slice(
      cover.indexOf("export function CoverBarBackdrop"),
      cover.indexOf("const CoverBarBackdropInner"),
    );
    expect(outerCover).toContain("if (liquidGlass) return null;");
    expect(outerCover).not.toContain("useScrollFade");

    const seg = readSrc("ui/Segmented.tsx");
    expect(seg).not.toContain("withTiming");
    expect(seg).toContain("boxesRef");
    expect(seg).toContain("const OwnSegmented = memo(");

    const monitor = readSrc("features/team/OfficeMonitor.tsx");
    expect(monitor).toContain("export const OfficeMonitor = memo(");
    expect(monitor).toContain("const MonitorImage = memo(");
    expect(monitor).toContain("useMemo(");

    const workspaces = readSrc("features/me/WorkspacesPages.tsx");
    expect(workspaces).toContain("if (currentWithOrgs)");
    expect(workspaces).toContain("function PersonalWorkspaceMark");
    const markOuter = workspaces.slice(
      workspaces.indexOf("export const WorkspaceMark"),
      workspaces.indexOf("function PersonalWorkspaceMark"),
    );
    expect(markOuter).not.toContain("useMyFace");

    const mission = readSrc("features/missions/MissionScreen.tsx");
    expect(mission).toContain("const actId = m?.canAct ? id : null;");
    expect(mission).toContain("useMissionReviews(orgId, actId)");
    expect(mission).toContain("useMissionCommands(orgId, actId)");
    expect(mission).toContain("useMissionDeliveries(orgId, actId)");
    const missionMain = mission.slice(mission.indexOf("function Mission("), mission.indexOf("const MissionSubtitle"));
    expect(missionMain).not.toContain("useNow(");
  });

  test("me/parts.tsx and settings/GeneralScreen.tsx hoist useSyncExternalStore subscribe & snapshot callbacks", () => {
    const meParts = readSrc("features/me/parts.tsx");
    expect(meParts).toContain("useSyncExternalStore(subscribeAccountDraft, getAccountDraft, getAccountDraft)");
    const general = readSrc("features/settings/GeneralScreen.tsx");
    expect(general).toContain("useSyncExternalStore(subscribeZonePick, getZonePick, getZonePick)");
  });
});
