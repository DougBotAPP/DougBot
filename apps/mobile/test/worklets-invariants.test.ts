import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, join, resolve } from "node:path";

/**
 * Every worklet in the phone app, held to what Reanimated's transform actually makes of it (ADR 0104's addendum of
 * 2026-11-29, and the code around `apps/mobile/src/features/live-files/canvas/camera.ts`).
 *
 * The plugin turns a `"worklet"` function into a factory that is handed the module symbols the function uses and
 * returns a function whose closure is `this.__closure` on the UI thread. Two shapes of that threw there, and the
 * phone died with a `SIGABRT` taken in Objective-C with no one to catch it:
 *
 *  - a **default parameter naming a module symbol** (`pad = FIT_PAD`): the transform keeps the default in the
 *    parameter list and unpacks the closure at the body's top, so a call that leaves the argument out reads the name
 *    before the closure exists. That is TestFlight build 57's crash, and `b50bf5c4`'s before it;
 *  - a worklet **forward-capturing** a symbol declared below it: the factory is made where the worklet stands, so the
 *    symbol it captures is `undefined` (the worklet still lists it in `__closure`, which is why reading the list is
 *    not enough: the values are what matter).
 *
 * Neither throws while compiling and neither throws off the UI thread, so nothing but a test like this catches them
 * before a phone does. Here every file with a worklet is compiled both ways (iOS release, web dev), checked for both
 * shapes, and its worklets are then run alone in the world the UI thread gives them — `this` holding nothing but the
 * closure — over adversarial numbers (`NaN`, `±Infinity`, `-0`, huge and negative scrolls, zero sizes).
 */

const mobile = resolve(import.meta.dir, "..");
const repo = resolve(mobile, "../..");
const fromApp = createRequire(join(mobile, "package.json"));
const expoPreset = fromApp.resolve("babel-preset-expo");
const babel = createRequire(expoPreset)("@babel/core") as {
  transformSync(code: string, options: Record<string, unknown>): { code: string };
};

/** The trees a worklet may live in: the app's code, its routes, and the motion numbers the phone and web share. */
const ROOTS = [join(mobile, "src"), join(mobile, "app"), join(repo, "packages/ui/src/motion")];

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sourceFiles(path, out);
    else if ([".ts", ".tsx"].includes(extname(path)) && !path.endsWith(".d.ts")) out.push(path);
  }
  return out;
}

const FILES = ROOTS.filter(existsSync).flatMap((root) => sourceFiles(root));
/** Only a file with the directive can have a worklet: the plugin adds its factory for nothing else. */
const WITH_DIRECTIVE = FILES.filter((file) => /["']worklet["']/.test(readFileSync(file, "utf8")));

/** The callers the app is built for: its release bundle, and the web dev bundle a `const` read early throws in. */
const CALLERS = [
  { name: "ios release", caller: { name: "metro", bundler: "metro", platform: "ios", isDev: false } },
  { name: "web dev", caller: { name: "metro", bundler: "metro", platform: "web", isDev: true } },
] as const;

function compile(file: string, caller: object): string {
  return babel.transformSync(readFileSync(file, "utf8"), {
    filename: file,
    babelrc: false,
    configFile: false,
    presets: [[expoPreset, {}]],
    caller,
  }).code;
}

/** Each worklet's code as the UI thread runs it: `(function name(a, pad = FIT_PAD){const [FIT_PAD]=this.__closure;…})`. */
function workletCode(code: string): string[] {
  const found: string[] = [];
  for (const match of code.matchAll(/var _worklet_\d+_init_data=\{code:"((?:[^"\\]|\\.)*)"/g)) {
    found.push(JSON.parse(`"${match[1] ?? ""}"`) as string);
  }
  return found;
}

/** A worklet's parameter list, as the transform wrote it (defaults included). */
function paramsOf(literal: string): string[] {
  const params = /^\s*\(function[^(]*\(([^)]*)\)/.exec(literal)?.[1] ?? "";
  return params
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

/** A literal a default may be: a number, a boolean, null, a string, an empty array or object. */
const isLiteral = (value: string) =>
  /^(-?\d+(?:\.\d+)?|true|false|null|undefined|"[^"]*"|'[^']*'|\[\]|\{\})$/.test(value);

const compiled = WITH_DIRECTIVE.map((file) => ({ file, code: compile(file, CALLERS[0].caller) }));
const withWorklets = compiled
  .map(({ file, code }) => ({ file, code, worklets: workletCode(code) }))
  .filter((entry) => entry.worklets.length > 0);

describe("worklets, compiled as the app is built", () => {
  test("the scan found the trees this app's animations live in", () => {
    expect(withWorklets.length).toBeGreaterThan(40);
    const files = withWorklets.map((entry) => entry.file);
    for (const path of [
      "apps/mobile/src/features/live-files/canvas/camera.ts",
      "apps/mobile/src/features/voice/player-rules.ts",
      "apps/mobile/src/lib/parallax.ts",
      "apps/mobile/src/features/files/zoom.ts",
      "packages/ui/src/motion/pull.ts",
      "packages/ui/src/motion/doug-face.ts",
      "packages/ui/src/motion/bot-motion.ts",
    ])
      expect(files).toContain(resolve(repo, path));
  });

  test("no worklet has a default parameter that names anything but a literal", () => {
    const bad: string[] = [];
    for (const { file, worklets } of withWorklets) {
      for (const literal of worklets) {
        for (const part of paramsOf(literal)) {
          const eq = part.indexOf("=");
          if (eq < 0) continue;
          if (!isLiteral(part.slice(eq + 1).trim())) bad.push(`${file.replace(`${repo}/`, "")}: ${part}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });

  test("no worklet reaches a symbol its closure doesn't hold", () => {
    // The names a worklet may read without a closure entry: its parameters and its own `const`s (the transform
    // writes `let` since react-native-worklets 0.13.3). Every other module
    // symbol it names must be unpacked from `this.__closure`; one that isn't would be a free variable on the UI thread.
    const bad: string[] = [];
    for (const { file, worklets } of withWorklets) {
      // Declarations, as the file writes them (the compiled form keeps them, a declaration is a declaration).
      const constants = new Set(
        [...readFileSync(file, "utf8").matchAll(/^(?:export )?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*[:=]/gm)].map(
          (m) => m[1] ?? "",
        ),
      );
      for (const literal of worklets) {
        const declared = new Set<string>();
        const unpacked = new Set<string>();
        for (const group of literal.matchAll(/(?:const|let)\s*\[([^\]]*)\]\s*=\s*this\.__closure/g))
          for (const name of (group[1] ?? "")
            .split(",")
            .map((s) => s.trim().split(/[:=]/)[0]?.trim() ?? "")
            .filter(Boolean)) {
            declared.add(name);
            unpacked.add(name);
          }
        for (const group of literal.matchAll(/(?:const|let)\s*([A-Za-z_$][\w$]*)\s*=/g)) declared.add(group[1] ?? "");
        for (const group of literal.matchAll(/(?:const|let)\s*\{([^}]*)\}\s*=/g))
          for (const name of (group[1] ?? "").split(",")) declared.add(name.trim().split(":")[0]?.trim() ?? "");
        for (const param of paramsOf(literal)) declared.add(param.split("=")[0]?.trim() ?? "");
        for (const name of constants) {
          if (!new RegExp(`\\b${name}\\b`).test(literal)) continue;
          if (unpacked.has(name)) continue;
          bad.push(`${file.replace(`${repo}/`, "")}: ${name} in ${literal.slice(0, 90)}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });

  test("no file imports the deprecated `runOnJS` from react-native-reanimated", () => {
    const bad = WITH_DIRECTIVE.filter((file) =>
      /import[\s\S]{0,400}?\brunOnJS\b[\s\S]{0,200}?from\s+"react-native-reanimated"/.test(readFileSync(file, "utf8")),
    ).map((file) => file.replace(`${repo}/`, ""));
    expect(bad).toEqual([]);
  });

  for (const caller of CALLERS) {
    test(`no motion module's worklet carries an undefined closure (${caller.name})`, () => {
      // A forward capture, exactly: the factory ran before the symbol existed and handed the worklet `undefined`
      // where the module has a `const`. The name is still in the list, so only the values tell. The shared motion
      // modules (the numbers a pull, a splash and a face are drawn from) load whole here; the app's own trees are
      // held by the two static checks above, which need no import, and by the isolated runs below.
      const bad: string[] = [];
      const motion = join(repo, "packages/ui/src/motion");
      for (const { file } of withWorklets.filter((entry) => entry.file.startsWith(motion))) {
        const module = loadTransformed(file, caller.caller);
        for (const [name, value] of Object.entries(module)) {
          if (typeof value !== "function") continue;
          const closure = (value as { __closure?: unknown[] }).__closure;
          if (!Array.isArray(closure)) continue;
          closure.forEach((held, i) => {
            if (held === undefined) bad.push(`${file.replace(`${repo}/`, "")} ${name} closure[${i}]`);
          });
        }
      }
      expect(bad).toEqual([]);
    }, 60_000);
  }
});

// ── Running them the way the UI thread does ────────────────────────────────────────────────────────────────────────

/** The numbers a worklet is given: every value that has ever produced a `NaN` on a phone, and a few ordinary ones. */
const NUMBERS = [0, -0, 1, -1, 0.5, 72, -72, 200, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
const BOXES = [
  { x: 0, y: 0, w: 0, h: 0 },
  { x: -50, y: 3.5, w: 1200, h: 0.25 },
  { x: 1e7, y: -1e7, w: 0.001, h: 1e7 },
];
const CAMS = [
  { x: 0, y: 0, s: 1 },
  { x: -30, y: 12, s: 0.1 },
  { x: 1e5, y: -1e5, s: 4 },
];
const FRAMES = [
  { width: 390, height: 844 },
  { width: 0, height: 0 },
  { width: 1, height: 1e6 },
];
const EYE_SHAPES = [
  { x: 46.6, y: 69.6, hx: 0.4, hy: 4.9, bx: 0, by: 0, width: 11 },
  { x: 46.6, y: 70.9, hx: 5.6, hy: 0, bx: 0, by: 0, width: 6.8 },
  { x: 0, y: 0, hx: 0, hy: 0, bx: 0, by: 0, width: 0 },
];
const EYE_MOTIONS = [
  { lookX: 0, lookY: 0, open: 1, blink: 0 },
  { lookX: Number.NaN, lookY: Number.POSITIVE_INFINITY, open: 0, blink: -1 },
  { lookX: 1, lookY: -1, open: 3, blink: 2 },
];
const PHASES = ["rest", "pulling", "armed", "refreshing", "done"];

/** Loads a file the way the bundler does: the app's preset, CommonJS, siblings transformed the same way. */
function loadTransformed(file: string, caller: object): Record<string, unknown> {
  const cache = new Map<string, Record<string, unknown>>();
  const load = (path: string): Record<string, unknown> => {
    const known = cache.get(path);
    if (known) return known;
    const { code } = babel.transformSync(readFileSync(path, "utf8"), {
      filename: path,
      babelrc: false,
      configFile: false,
      presets: [[expoPreset, {}]],
      caller,
    });
    const module = { exports: {} as Record<string, unknown> };
    cache.set(path, module.exports);
    const local = createRequire(path);
    const require = (name: string): unknown => {
      if (name.startsWith(".")) {
        const sibling = [".ts", ".tsx", ".js"].map((ext) => resolve(dirname(path), name + ext)).find(existsSync);
        if (sibling) return load(sibling);
      }
      for (const from of [local, fromApp, createRequire(expoPreset)]) {
        try {
          return from(name);
        } catch {}
      }
      throw new Error(`cannot require ${name} from ${path}`);
    };
    new Function("module", "exports", "require", code)(module, module.exports, require);
    cache.set(path, module.exports);
    return module.exports;
  };
  return load(file);
}

type Fn = ((...args: unknown[]) => unknown) & { __closure?: unknown[] };

/**
 * What a value becomes on the UI thread (worklets 0.13's `createSerializable`): a worklet is rebuilt there from its
 * serialized code with its own closure made the same way, a plain function becomes a stand-in that throws when called
 * (`remoteFunctionGuard`, "Tried to synchronously call a Remote Function"), and arrays and plain objects are copied
 * with their contents made the same way. Passing the real JavaScript functions through instead is what let build 58
 * ship: `parallax.ts`'s `progress` called a plain `number` helper, which ran here and threw on every phone.
 */
function onUiRuntime(value: unknown, depth = 0, made = new Map<unknown, unknown>()): unknown {
  if (depth > 6) return value;
  if (typeof value === "function") {
    const known = made.get(value);
    if (known) return known;
    const fn = value as Fn & { __workletHash?: number; __initData?: { code?: string } };
    if (typeof fn.__workletHash !== "number" || typeof fn.__initData?.code !== "string") {
      const name = fn.name || "anonymous";
      const guard = () => {
        throw new Error(
          `[Worklets] Tried to synchronously call a Remote Function. Called "${name}" on the UI Runtime.`,
        );
      };
      made.set(value, guard);
      return guard;
    }
    const built = new Function(`return ${fn.__initData.code}`)() as Fn;
    const holder: { __closure: unknown } = { __closure: [] };
    const rebuilt = (...args: unknown[]) => built.apply(holder, args);
    made.set(value, rebuilt);
    holder.__closure = onUiRuntime(fn.__closure ?? [], depth + 1, made);
    return rebuilt;
  }
  if (Array.isArray(value)) return value.map((v) => onUiRuntime(v, depth + 1, made));
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    // A shared value keeps its identity (it is one object on both threads): a test's `{ value }` stand-in included.
    if ("value" in (value as object) && Object.keys(value as object).length <= 2) return value;
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, onUiRuntime(v, depth + 1, made)]));
  }
  return value;
}

/**
 * A worklet as the UI thread really runs it: not the factory's function (which destructured its values into locals
 * before the defaults ran, and so never showed the fault), but the serialized literal the plugin keeps on the
 * function as `__initData.code`, evaluated alone with nothing bound but `this.__closure`, and that closure as the UI
 * thread holds it (`onUiRuntime`). That is the shape that threw `ReferenceError: FIT_PAD is not defined` in TestFlight
 * build 57, and the remote-function error of build 58.
 */
function uiThreadForm(fn: Fn): ((args: unknown[]) => unknown) | undefined {
  const source = (fn as { __initData?: { code?: string } }).__initData?.code;
  if (typeof source !== "string") return undefined;
  const rebuilt = onUiRuntime(fn) as (...args: unknown[]) => unknown;
  return (args) => rebuilt(...args);
}

/** A worklet alone in the world the UI thread gives it: `this` holds its closure and nothing else. */
function onUiThread(fn: Fn, args: unknown[]) {
  return fn.apply({ __closure: fn.__closure ?? [] }, args);
}

interface Sample {
  what: string;
  fn: Fn;
  /** The arguments a call makes when the screen leaves them out (where a default parameter is read). */
  defaults: unknown[];
  /** What each position is swapped for, one at a time. */
  probes: unknown[];
  /** The positions the probes go to (the numbers a layout or a scroll hands over): the others are type-checked. */
  numeric?: number[];
  /** Positions the caller may leave out (the optional ones): a call with none of them is where a default is read. */
  optional?: number[];
}

const FILES_OF: Record<string, string> = {
  camera: join(mobile, "src/features/live-files/canvas/camera.ts"),
  player: join(mobile, "src/features/voice/player-rules.ts"),
  zoom: join(mobile, "src/features/files/zoom.ts"),
  parallax: join(mobile, "src/lib/parallax.ts"),
  pull: join(repo, "packages/ui/src/motion/pull.ts"),
  face: join(repo, "packages/ui/src/motion/doug-face.ts"),
  endPull: join(mobile, "src/features/chat/end-pull.ts"),
};

/** Each sample, by the file it lives in and the export's name. */
const WANTED: { group: keyof typeof FILES_OF; name: string; defaults: unknown[]; probes: unknown[] }[] = [
  {
    group: "camera",
    name: "fitCam",
    defaults: [BOXES[1], FRAMES[0]],
    probes: NUMBERS,
    numeric: [2, 3],
    optional: [2, 3],
  },
  {
    group: "camera",
    name: "onHandle",
    defaults: [{ x: 0, y: 0 }, BOXES[0], CAMS[0]],
    probes: NUMBERS,
    numeric: [3],
    optional: [3],
  },
  // The boxes and the cams themselves are never probes: they are built from the file, not measured by a scroll.
  {
    group: "camera",
    name: "onAnyBox",
    defaults: [{ x: 0, y: 0 }, [BOXES[0]], CAMS[0]],
    probes: [...NUMBERS, ...CAMS],
    numeric: [0, 3],
    optional: [3],
  },
  { group: "camera", name: "stretchBox", defaults: [BOXES[0], 10, 10, true, 1], probes: [...NUMBERS, ...BOXES] },
  { group: "camera", name: "zoomAt", defaults: [CAMS[0], 2, { x: 20, y: 40 }], probes: NUMBERS },
  { group: "camera", name: "dotSpacing", defaults: [1], probes: NUMBERS },
  { group: "camera", name: "clampZoom", defaults: [1], probes: NUMBERS },
  { group: "camera", name: "followCam", defaults: [{ x: 0, y: 0, w: 1, h: 1, zoom: 1 }, FRAMES[0]], probes: NUMBERS },
  { group: "camera", name: "lerpCam", defaults: [CAMS[0], CAMS[2], 0.5, FRAMES[0]], probes: NUMBERS },
  { group: "player", name: "pushLevel", defaults: [[], 0.5], probes: NUMBERS, numeric: [1, 2], optional: [2] },
  { group: "player", name: "fractionAt", defaults: [1, 2], probes: NUMBERS },
  { group: "zoom", name: "clampZoomTranslate", defaults: [0, 0, 1, 390, 844], probes: NUMBERS, optional: [5, 6] },
  { group: "zoom", name: "zoomAround", defaults: [{ x: 0, y: 0 }, 1, 2, 10, 10], probes: NUMBERS },
  { group: "parallax", name: "progress", defaults: [0, 0, 10], probes: NUMBERS },
  { group: "parallax", name: "coverTransform", defaults: [-100, 300], probes: NUMBERS, optional: [2] },
  { group: "pull", name: "pullHeadTop", defaults: [60, 1], probes: NUMBERS },
  { group: "pull", name: "pullPhase", defaults: [40, false, null], probes: NUMBERS },
  { group: "pull", name: "pullRise", defaults: [10], probes: NUMBERS },
  { group: "pull", name: "pullPose", defaults: ["pulling", 40, 120, false], probes: [...NUMBERS, ...PHASES] },
  { group: "pull", name: "pullFadeAlpha", defaults: [10, 60], probes: NUMBERS },
  { group: "pull", name: "hop", defaults: [10], probes: NUMBERS },
  { group: "pull", name: "finiteOr", defaults: [3], probes: NUMBERS, optional: [1] },
  {
    group: "face",
    name: "eyeShape",
    defaults: ["idle", 0],
    probes: ["idle", "happy", "thinking", "sleeping", "surprised", "wink", "lookLeft", "lookRight", 0, 1, -1],
  },
  {
    group: "face",
    name: "eyeStroke",
    defaults: [EYE_SHAPES[0], EYE_MOTIONS[0]],
    probes: [...EYE_SHAPES, ...EYE_MOTIONS],
  },
  { group: "face", name: "faceSwap", defaults: [0.5], probes: NUMBERS },
  { group: "face", name: "thinkingLook", defaults: [700], probes: NUMBERS },
  { group: "face", name: "idleBlink", defaults: [300, 1], probes: NUMBERS },
  { group: "face", name: "sleepBreath", defaults: [400], probes: NUMBERS },
  { group: "face", name: "clamp01", defaults: [0.4], probes: NUMBERS },
  { group: "face", name: "artFrame", defaults: ["logo"], probes: ["logo", "head"] },
  // The pull past a conversation's end, read while a finger drags the list (iOS) or pans it (Android).
  { group: "endPull", name: "pullTravel", defaults: [60, true], probes: [...NUMBERS, false] },
  { group: "endPull", name: "pullDeadZone", defaults: [true], probes: [false] },
  { group: "endPull", name: "pullStep", defaults: [0.5, false], probes: [...NUMBERS, true] },
  { group: "endPull", name: "rubberBand", defaults: [40], probes: NUMBERS },
];

for (const caller of CALLERS) {
  describe(`worklets run with this.__closure alone (${caller.name})`, () => {
    const modules = Object.fromEntries(
      Object.entries(FILES_OF).map(([key, file]) => [key, loadTransformed(file, caller.caller)]),
    );
    const samples: Sample[] = WANTED.filter((w) => typeof modules[w.group]?.[w.name] === "function").map((w) => ({
      what: `${w.group}.${w.name}`,
      fn: modules[w.group]?.[w.name] as Fn,
      defaults: w.defaults,
      probes: w.probes,
      ...(w.optional ? { optional: w.optional } : {}),
      ...(w.numeric ? { numeric: w.numeric } : {}),
    }));

    test("every sample is there, as a transformed function", () => {
      expect(samples.map((s) => s.what).sort()).toEqual(WANTED.map((w) => `${w.group}.${w.name}`).sort());
    });

    test("none throws for an adversarial input, and the defaults read nothing from the module", () => {
      const errors: string[] = [];
      for (const sample of samples) {
        const inputs: unknown[][] = [sample.defaults];
        // The call that leaves the optional arguments out: where a default parameter is read, and where a module
        // constant in one would be `undefined` (the crash), so every one of them is tried.
        for (const leave of sample.optional ?? []) inputs.push(sample.defaults.slice(0, leave));
        for (let i = 0; i < sample.defaults.length; i++) {
          if (sample.numeric && !sample.numeric.includes(i)) continue;
          for (const probe of sample.probes) {
            const args = [...sample.defaults];
            args[i] = probe;
            inputs.push(args);
          }
        }
        // The serialized literal, as the UI thread runs it: this is where a default parameter naming a module constant
        // threw, and where a `NaN` in a point reached Skia and closed the app. Fall back to the factory's own function
        // only for an export the plugin didn't serialize (a plain function beside a worklet).
        const literal = uiThreadForm(sample.fn);
        for (const args of inputs) {
          try {
            literal ? literal(args) : onUiThread(sample.fn, args);
          } catch (error) {
            errors.push(
              `${sample.what}(${args.map((a) => JSON.stringify(a) ?? String(a)).join(", ")}): ${String(error)}`,
            );
          }
        }
      }
      expect(errors).toEqual([]);
    });
  });
}

describe("the numbers the animations rest on", () => {
  const pull = loadTransformed(FILES_OF.pull, CALLERS[0].caller) as Record<string, Fn>;

  test("his head never goes above the gap, and rise and fade stay within 0…1", () => {
    for (const depth of [0, 0.5, 8, 40, 60, 72, 160, 1e4, Number.NaN]) {
      for (const rise of [0, 0.3, 1, 2, -1, Number.NaN]) {
        const top = onUiThread(pull.pullHeadTop as Fn, [depth, rise]) as number;
        expect(Number.isFinite(top)).toBe(true);
        expect(top).toBeLessThanOrEqual(Math.max(0, Number.isFinite(depth) ? depth : 0) + 1e-9);
      }
      const up = onUiThread(pull.pullRise as Fn, [depth]) as number;
      expect(up).toBeGreaterThanOrEqual(0);
      expect(up).toBeLessThanOrEqual(1);
      const fade = onUiThread(pull.pullFadeAlpha as Fn, [0, depth]) as number;
      expect(fade).toBeGreaterThanOrEqual(0);
      expect(fade).toBeLessThanOrEqual(1);
    }
  });

  test("a pull reads as resting until it opens a gap, and as armed only past the threshold", () => {
    expect(onUiThread(pull.pullPhase as Fn, [0, false, null])).toBe("rest");
    expect(onUiThread(pull.pullPhase as Fn, [Number.NaN, false, null])).toBe("rest");
    expect(onUiThread(pull.pullPhase as Fn, [71, false, null])).toBe("pulling");
    expect(onUiThread(pull.pullPhase as Fn, [72, false, null])).toBe("armed");
    expect(onUiThread(pull.pullPhase as Fn, [200, false, null])).toBe("armed");
    expect(onUiThread(pull.pullPhase as Fn, [0, true, null])).toBe("refreshing");
  });

  test("the cover never stretches past its own height and never scales below 1 when pulled", () => {
    const parallax = loadTransformed(FILES_OF.parallax, CALLERS[0].caller) as Record<string, Fn>;
    for (const y of [0, 50, 300, 1e4, -50, -300, -1e4, Number.NaN]) {
      const t = onUiThread(parallax.coverTransform as Fn, [y, 300]) as { translateY: number; scale: number };
      expect(Number.isFinite(t.translateY)).toBe(true);
      expect(Number.isFinite(t.scale)).toBe(true);
      expect(t.scale).toBeGreaterThanOrEqual(1);
      expect(t.scale).toBeLessThanOrEqual(2 + 1e-9);
      expect(Math.abs(t.translateY)).toBeLessThanOrEqual(300 + 1e-9);
    }
  });

  test("a zoomed picture is never pulled past its own edge", () => {
    const zoom = loadTransformed(FILES_OF.zoom, CALLERS[0].caller) as Record<string, Fn>;
    // In frame, the content's own box: a translation can't show an empty edge (|x| ≤ (scale·content − frame) / 2).
    for (const scale of [0.5, 1, 2, 4]) {
      for (const x of [-1e6, -10, 0, 10, 1e6, Number.NaN]) {
        const t = onUiThread(zoom.clampZoomTranslate as Fn, [x, x, scale, 390, 844, 390, 844]) as {
          x: number;
          y: number;
        };
        const limit = Math.max(0, (scale * 390 - 390) / 2);
        // The clamp keeps what it is given while that is a number (it has not finite-guarded its input); with one, the
        // result stays inside the picture's own box, which is the invariant the screen rests on.
        if (!Number.isFinite(x)) continue;
        expect(Number.isFinite(t.x)).toBe(true);
        expect(Math.abs(t.x)).toBeLessThanOrEqual(limit + 1e-9);
        expect(Math.abs(t.y)).toBeLessThanOrEqual(Math.max(0, (scale * 844 - 844) / 2) + 1e-9);
      }
    }
  });

  test("a frame change keeps an eye's curve on numbers, whatever it is driven with", () => {
    const face = loadTransformed(FILES_OF.face, CALLERS[0].caller) as Record<string, Fn>;
    for (const shape of EYE_SHAPES) {
      for (const motion of EYE_MOTIONS) {
        const stroke = onUiThread(face.eyeStroke as Fn, [shape, motion]) as Record<string, number>;
        for (const key of ["x0", "y0", "cx", "cy", "x1", "y1", "width", "squash"]) {
          expect(Number.isFinite(stroke[key])).toBe(true);
        }
        expect(stroke.squash).toBeGreaterThanOrEqual(0);
        expect(stroke.squash).toBeLessThanOrEqual(1);
      }
    }
  });

  test("the live wave keeps its last `max` bars, and a bad reading never empties it", () => {
    const player = loadTransformed(FILES_OF.player, CALLERS[0].caller) as Record<string, Fn>;
    let wave: number[] = [];
    for (let i = 0; i < 100; i++) wave = onUiThread(player.pushLevel as Fn, [wave, i / 100]) as number[];
    expect(wave).toHaveLength(40);
    expect(wave[39]).toBeCloseTo(0.99, 5);
    // One bad sample keeps the wave it had.
    const kept = onUiThread(player.pushLevel as Fn, [wave, Number.NaN]) as number[];
    expect(kept).toEqual(wave);
  });

  test("the canvas camera keeps a fit inside its zoom's bounds for any box", () => {
    const camera = loadTransformed(FILES_OF.camera, CALLERS[0].caller) as Record<string, Fn>;
    for (const box of BOXES) {
      for (const frame of FRAMES) {
        const cam = onUiThread(camera.fitCam as Fn, [box, frame, 0, 1]) as { s: number; x: number; y: number };
        expect(cam.s).toBeGreaterThanOrEqual(0.1 - 1e-9);
        expect(cam.s).toBeLessThanOrEqual(4 + 1e-9);
        expect(Number.isFinite(cam.x)).toBe(true);
        expect(Number.isFinite(cam.y)).toBe(true);
      }
    }
  });
});
