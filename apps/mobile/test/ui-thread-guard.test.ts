import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import {
  badWorkletCalls,
  filesWithWorklets,
  forwardCaptures,
  type ScrollHandler,
  scrollHandlers,
} from "./worklet-calls";

/**
 * The UI thread never dies of a worklet (ADR 0104's addendum of 2026-11-30). TestFlight build 58 closed twice in a
 * day: once mid-scroll (a scroll event's handler, `HermesRuntimeImpl::call` → `throwPendingError` → `abort`) and once
 * a second after opening Ferramentas (a display-link frame running the mappers). Both are a JavaScript exception on the
 * UI runtime with nothing above it. This file holds the three layers that keep that from happening again:
 *
 *  1. **every worklet calls only worklets** (the check that would have caught build 58: `parallax.ts`'s `progress` and
 *     `end-pull.ts`'s `pullTravel` called plain helpers, which throw when called there), and captures no module name
 *     declared below it;
 *  2. **every scroll handler never throws**, run as the UI thread runs it over every event a scroll view can hand it,
 *     a world where its own writes throw included;
 *  3. **the UI runtime's guard** (`src/lib/ui-guard.ts`), installed at the app's start, catches what still slips
 *     through in a mapper, a frame callback, an animation's step or a frame's microtasks, and the frame goes on.
 */

const mobile = resolve(import.meta.dir, "..");
const repo = resolve(mobile, "../..");
const fromApp = createRequire(join(mobile, "package.json"));
const expoPreset = fromApp.resolve("babel-preset-expo");
const babel = createRequire(expoPreset)("@babel/core") as {
  transformSync(code: string, options: Record<string, unknown>): { code: string };
};

const FILES = filesWithWorklets();
const short = (file: string) => file.replace(`${repo}/`, "");

describe("every worklet calls only worklets", () => {
  test("the scan covers the app, its routes and the shared packages", () => {
    expect(FILES.length).toBeGreaterThan(150);
    for (const path of [
      "apps/mobile/src/lib/parallax.ts",
      "apps/mobile/src/features/chat/end-pull.ts",
      "apps/mobile/src/ui/motion/PullDoug.tsx",
      "apps/mobile/src/features/shell/TabScreen.tsx",
      "packages/ui/src/motion/pull.ts",
    ])
      expect(FILES.map(short)).toContain(path);
  });

  test("no worklet calls a plain function, a prop, a hook's function or a library's non-worklet", () => {
    const bad = FILES.flatMap((file) => badWorkletCalls(file)).map(
      (b) => `${b.file} [${b.worklet}] ${b.call} → ${b.why}`,
    );
    expect(bad).toEqual([]);
  }, 120_000);

  test("no worklet made at a module's top captures a name declared below it", () => {
    const bad = FILES.flatMap((file) => forwardCaptures(file)).map((b) => `${b.file} [${b.worklet}] ${b.why}`);
    expect(bad).toEqual([]);
  }, 120_000);

  test("the check sees each way a worklet reaches a plain function (it would have failed build 58)", () => {
    const found = badWorkletCalls(join(mobile, "test/fixtures/worklets/bad.tsx")).map((b) => b.call.split("(")[0]);
    // A local arrow helper (build 58's `number`), a plain function declaration, a plain import, a prop, a setter
    // handed in, and a method of an object of plain functions. The worklets beside them pass, and so do
    // `scheduleOnRN(onDone)` and an animation's callback (made worklets by the plugin).
    expect(found.sort()).toEqual(
      ["clampLocal", "haptics.light", "onDone", "plainDecl", "plainHelper", "setter"].sort(),
    );
  });
});

// ── The scroll handlers, run as the UI thread runs them ────────────────────────────────────────────────────────────

/**
 * Every scroll handler the app has. A new `useAnimatedScrollHandler` (or another hook a scroll view's events call
 * straight) fails the first test until it is here, wrapped in `try … catch (e) { uiThreadCaught(…) }`.
 */
const HANDLERS: Record<string, { sharedValues: string[]; worklets: string[] }> = {
  "apps/mobile/src/ui/cover.tsx": { sharedValues: ["y", "restOffset"], worklets: [] },
  "apps/mobile/src/ui/auth/AuthScaffold.tsx": { sharedValues: ["scrolled"], worklets: ["setStageLift"] },
  "apps/mobile/src/features/shell/TabScreen.tsx": { sharedValues: ["y"], worklets: [] },
  "apps/mobile/src/features/home/HomeWidgets.tsx": { sharedValues: ["x"], worklets: [] },
  "apps/mobile/src/features/chat/MessageSpans.tsx": { sharedValues: ["x"], worklets: [] },
};

const found: ScrollHandler[] = FILES.flatMap((file) => scrollHandlers(file));

/** What a scroll view may hand: ordinary, at rest, pulled, flung, broken numbers, missing fields, unmeasured. */
const OFFSETS = [0, -0, 1, 120, -64, -1e4, 1e7, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
const EVENTS: unknown[] = [
  ...OFFSETS.flatMap((y) => [
    {
      eventName: "onScroll",
      contentOffset: { x: 0, y },
      contentSize: { width: 390, height: 2000 },
      layoutMeasurement: { width: 390, height: 844 },
    },
    { eventName: "onScroll", contentOffset: { x: y, y: 0 } },
  ]),
  // Content smaller than the viewport, nothing measured yet.
  {
    eventName: "onScroll",
    contentOffset: { x: 0, y: 0 },
    contentSize: { width: 0, height: 0 },
    layoutMeasurement: { width: 0, height: 0 },
  },
  // Fields missing: an event shape the handler never expected.
  { eventName: "onScroll" },
  { eventName: "onScroll", contentOffset: null },
  { eventName: "onScroll", contentOffset: {} },
  { eventName: "onScroll", contentOffset: { y: "12" } },
  undefined,
  null,
];
/** What a shared value may hold when the event comes: its start, nothing, a broken number. */
const STATES = [0, undefined, Number.NaN, 300];

type World = "plain" | "writes throw";

function sharedValue(initial: unknown, world: World) {
  let value = initial;
  return {
    get value() {
      return value;
    },
    set value(next: unknown) {
      if (world === "writes throw") throw new TypeError("a write that threw");
      value = next;
    },
  };
}

function runHandler(handler: ScrollHandler, event: unknown, state: unknown, world: World) {
  const spec = HANDLERS[handler.file];
  if (!spec) throw new Error(`no spec for ${handler.file}`);
  const caught: string[] = [];
  const values: Record<string, { value: unknown }> = {};
  const closure = handler.closure.map((name) => {
    if (name === "uiThreadCaught") return (where: string) => caught.push(where);
    if (spec.sharedValues.includes(name)) {
      const sv = sharedValue(state, world);
      values[name] = sv;
      return sv;
    }
    if (spec.worklets.includes(name))
      return () => {
        if (world === "writes throw") throw new TypeError("a worklet it calls threw");
      };
    throw new Error(`${handler.file}: closure name ${name} isn't described in HANDLERS`);
  });
  const fn = new Function(`return ${handler.code}`)() as (this: unknown, e: unknown, ctx: unknown) => void;
  fn.call({ __closure: closure }, event, {});
  return { caught, values };
}

describe("scroll handlers never throw", () => {
  test("every scroll handler in the app is listed, and every listed one is found", () => {
    expect([...new Set(found.map((h) => h.file))].sort()).toEqual(Object.keys(HANDLERS).sort());
  });

  test("each one catches, and reports what it caught", () => {
    for (const handler of found) {
      expect(handler.code).toMatch(/try\s*\{/);
      expect(handler.closure).toContain("uiThreadCaught");
    }
  });

  test("none throws for any event and any state, and what it writes is a finite number", () => {
    const errors: string[] = [];
    for (const handler of found) {
      for (const event of EVENTS) {
        for (const state of STATES) {
          try {
            const { values } = runHandler(handler, event, state, "plain");
            for (const [name, sv] of Object.entries(values)) {
              // Only the values the handler writes are held to it (`restOffset` is read, set by the screen).
              if (name === "restOffset") continue;
              if (!Number.isFinite(sv.value as number))
                errors.push(`${handler.file} ${name}=${String(sv.value)} after ${JSON.stringify(event)} from ${state}`);
            }
          } catch (error) {
            errors.push(`${handler.file} threw for ${JSON.stringify(event)} from ${String(state)}: ${String(error)}`);
          }
        }
      }
    }
    expect(errors).toEqual([]);
  });

  test("in a world where its own writes and calls throw, it reports instead of throwing", () => {
    for (const handler of found) {
      const { caught } = runHandler(handler, EVENTS[0], 0, "writes throw");
      expect(caught.length).toBe(1);
      expect(caught[0]).toMatch(/^scroll:/);
    }
  });
});

// ── The UI runtime's guard ─────────────────────────────────────────────────────────────────────────────────────────

type Fn = ((...args: unknown[]) => unknown) & { __closure?: unknown[]; __initData?: { code?: string } };

/** Loads a file without imports the way the bundler does (iOS release), as CommonJS. */
function load(file: string): Record<string, Fn> {
  const { code } = babel.transformSync(readFileSync(file, "utf8"), {
    filename: file,
    babelrc: false,
    configFile: false,
    presets: [[expoPreset, {}]],
    caller: { name: "metro", bundler: "metro", platform: "ios", isDev: false },
  });
  const module = { exports: {} as Record<string, Fn> };
  const fromPreset = createRequire(expoPreset);
  const require = (name: string) => {
    try {
      return fromApp(name);
    } catch {
      return fromPreset(name);
    }
  };
  new Function("module", "exports", "require", code)(module, module.exports, require);
  return module.exports;
}

/** A worklet rebuilt from its serialized code, with only its closure: as the UI thread holds it. */
function onUi(fn: Fn, closure = fn.__closure ?? []): (...args: unknown[]) => unknown {
  const built = new Function(`return ${fn.__initData?.code}`)() as Fn;
  return (...args) => built.apply({ __closure: closure }, args);
}

describe("the UI runtime's guard", () => {
  const guard = load(join(mobile, "src/lib/ui-guard.ts"));
  // `guardUiRuntime` calls `guarded`, a worklet of the same file: its closure holds it, rebuilt the same way.
  const guardedOnUi = onUi(guard.guarded as Fn);
  const install = onUi(guard.guardUiRuntime as Fn, [guardedOnUi]);

  function fakeRuntime() {
    const frame: ((t: number) => void)[] = [];
    const jobs: (() => void)[] = [];
    const g: Record<string, unknown> = {
      requestAnimationFrame: (cb: (t: number) => void) => frame.push(cb),
      // Hermes takes a job off the queue, then runs it: one that throws leaves the rest queued.
      __drainMicrotasks: () => {
        while (jobs.length) (jobs.shift() as () => void)();
      },
      _frameCallbackRegistry: {
        callbacks: new Map<number, (info: unknown) => void>(),
        registerFrameCallback(cb: (info: unknown) => void, id: number) {
          (this as { callbacks: Map<number, (info: unknown) => void> }).callbacks.set(id, cb);
        },
      },
    };
    return { g, frame, jobs };
  }

  test("a mapper that throws is caught and the others in the frame still run", () => {
    const { g } = fakeRuntime();
    const caught: string[] = [];
    expect(install(g, (where: string) => caught.push(where))).toBe(true);
    // Reanimated makes its registry on the first mapper: after the guard.
    const started: (() => void)[] = [];
    g.__mapperRegistry = { start: (_id: number, worklet: () => void) => started.push(worklet) };
    const registry = g.__mapperRegistry as { start: (id: number, w: () => void, i: unknown, o: unknown) => void };
    let ran = 0;
    registry.start(
      1,
      () => {
        throw new Error('[Worklets] Tried to synchronously call a Remote Function. Called "number"');
      },
      [],
      [],
    );
    registry.start(2, () => ran++, [], []);
    for (const mapper of started) expect(() => mapper()).not.toThrow();
    expect(ran).toBe(1);
    expect(caught).toEqual(["mapper"]);
  });

  test("an animation step and a frame callback that throw are caught, and a frame's microtasks go on", () => {
    const { g, frame, jobs } = fakeRuntime();
    const caught: string[] = [];
    install(g, (where: string) => caught.push(where));
    (g.requestAnimationFrame as (cb: () => void) => void)(() => {
      throw new TypeError("undefined is not an object");
    });
    for (const cb of frame) expect(() => cb(16)).not.toThrow();
    const frames = g._frameCallbackRegistry as {
      registerFrameCallback: (cb: (info: unknown) => void, id: number) => void;
      callbacks: Map<number, (info: unknown) => void>;
    };
    frames.registerFrameCallback(() => {
      throw new RangeError("bad");
    }, 7);
    expect(() => frames.callbacks.get(7)?.({})).not.toThrow();
    let after = 0;
    jobs.push(() => {
      throw new Error("a job that threw");
    });
    jobs.push(() => after++);
    expect(() => (g.__drainMicrotasks as () => void)()).not.toThrow();
    expect(after).toBe(1);
    expect(caught).toEqual(["frame", "frame_callback", "microtask"]);
  });

  test("it installs once per runtime, and wraps a registry that was there before it", () => {
    const { g } = fakeRuntime();
    const started: (() => void)[] = [];
    g.__mapperRegistry = { start: (_id: number, worklet: () => void) => started.push(worklet) };
    const caught: string[] = [];
    expect(install(g, (where: string) => caught.push(where))).toBe(true);
    expect(install(g, (where: string) => caught.push(where))).toBe(false);
    (g.__mapperRegistry as { start: (id: number, w: () => void) => void }).start(1, () => {
      throw new Error("x");
    });
    expect(() => started[0]?.()).not.toThrow();
    expect(caught).toEqual(["mapper"]);
  });

  test("a report is sent once per place and message in its window", () => {
    const report = onUi(guard.shouldReport as Fn);
    const seen = new Map<string, number>();
    expect(report(seen, "mapper|x", 0, 30_000)).toBe(true);
    expect(report(seen, "mapper|x", 100, 30_000)).toBe(false);
    expect(report(seen, "frame|x", 100, 30_000)).toBe(true);
    expect(report(seen, "mapper|x", 30_001, 30_000)).toBe(true);
  });

  test("the app installs it as it starts, before any screen", () => {
    const layout = readFileSync(join(mobile, "app/_layout.tsx"), "utf8");
    expect(layout).toMatch(/^installUiThreadGuard\(\);$/m);
    expect(layout.indexOf("installUiThreadGuard();")).toBeLessThan(
      layout.indexOf("export default function RootLayout"),
    );
  });
});
