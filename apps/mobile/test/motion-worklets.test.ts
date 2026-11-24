import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

/**
 * The animations' shared numbers (packages/ui/src/motion, docs/adr/doug-0060-animations.md) as the app really runs them:
 * through the app's own Babel preset, which adds Reanimated's worklets plugin. That plugin turns every `"worklet"`
 * function into a `const` made where it stands, capturing what it calls right then: a worklet calling a helper defined
 * below it got `undefined` on the phone (iOS's transform makes the `const` a `var`) and crashed the web at load (a
 * `const` read before it exists). Plain imports of the TypeScript, as the other tests do, never see it.
 *
 * Every module loads under both transforms, and every function it exports is called and gives what the untransformed
 * module gives. A new export with no call here fails, so nothing goes untried.
 */

const mobile = resolve(import.meta.dir, "..");
const motionDir = resolve(mobile, "../../packages/ui/src/motion");
const fromApp = createRequire(join(mobile, "package.json"));
const expoPreset = fromApp.resolve("babel-preset-expo");
const babel = createRequire(expoPreset)("@babel/core") as {
  transformSync(code: string, options: Record<string, unknown>): { code: string };
};

type Module = Record<string, unknown>;

/** The callers to load as: the phone's release build, and the web's dev build (where a `const` read early throws). */
const CALLERS = [
  { name: "metro", bundler: "metro", platform: "ios", isDev: false },
  { name: "metro", bundler: "metro", platform: "web", isDev: true },
] as const;

/** Loads `file` as the bundler would: the app's preset, CommonJS, sibling files transformed the same way. */
function loader(caller: (typeof CALLERS)[number]) {
  const cache = new Map<string, Module>();
  const load = (file: string): Module => {
    const known = cache.get(file);
    if (known) return known;
    const { code } = babel.transformSync(readFileSync(file, "utf8"), {
      filename: file,
      babelrc: false,
      configFile: false,
      presets: [[expoPreset, {}]],
      caller,
    });
    const module = { exports: {} as Module };
    cache.set(file, module.exports);
    const local = createRequire(file);
    const require = (name: string): unknown => {
      if (name.startsWith(".")) {
        const sibling = [".ts", ".tsx", ".js"].map((ext) => resolve(dirname(file), name + ext)).find(existsSync);
        if (sibling) return load(sibling);
      }
      for (const from of [local, fromApp, createRequire(expoPreset)]) {
        try {
          return from(name);
        } catch {}
      }
      throw new Error(`cannot require ${name} from ${file}`);
    };
    new Function("module", "exports", "require", code)(module, module.exports, require);
    cache.set(file, module.exports);
    return module.exports;
  };
  return load;
}

const FILES = readdirSync(motionDir).filter((f) => f.endsWith(".ts") && !f.endsWith(".gen.ts"));

const from = { x: 148, y: 380, size: 93.75 };
const to = { x: 16, y: 69, size: 28 };

/** Each exported function's calls: a few representative arguments, the reduced-motion branches included. */
const CALLS: Record<string, Record<string, unknown[][]>> = {
  "doug-face.ts": {
    clamp01: [[-1], [0.4], [2]],
    eyeShape: ["idle", "lookLeft", "lookRight", "happy", "thinking", "sleeping", "surprised", "wink"].flatMap((f) => [
      [f, 0],
      [f, 1],
    ]),
    eyeStroke: [
      [
        { x: 46.6, y: 69.6, hx: 0.4, hy: 4.9, bx: 0, by: 0, width: 11 },
        { lookX: 0.5, lookY: -0.3, open: 1.1, blink: 0.5 },
      ],
      [
        { x: 46.6, y: 70.9, hx: 5.6, hy: 0, bx: 0, by: 0, width: 6.8 },
        { lookX: 1, lookY: 1, open: 1, blink: 2 },
      ],
    ],
    eyePathD: [[{ x0: 1, y0: 2, cx: 3, cy: 4, x1: 5, y1: 6, width: 7, mx: 3, my: 4, squash: 0.5 }]],
    faceSwap: [[0], [0.3], [0.7], [1]],
    idleBlink: [
      [0, 1],
      [2650, 2],
      [9000, 3],
    ],
    thinkingLook: [[0], [700]],
    sleepBreath: [[0], [1600]],
    artFrame: [["logo"], ["head"]],
    artTransform: [["logo"], ["head"]],
  },
  "pull.ts": {
    pullHeadTop: [
      [0, 1],
      [20, 1],
      [60, 1],
      [60, 0.5],
      [160, 1],
    ],
    pullFadeAlpha: [
      [10, 60],
      [52, 60],
      [60, 60],
    ],
    pullPhase: [
      [0, false, null],
      [30, false, null],
      [90, false, null],
      [60, true, null],
      [0, false, 100],
    ],
    pullRise: [[0], [36], [100]],
    pullPose: ["rest", "pulling", "armed", "refreshing", "done"].flatMap((phase) => [
      [phase, 40, 300, false],
      [phase, 40, 300, true],
    ]),
    holdsOpen: [
      [true, null, true],
      [false, 100, true],
      [false, 100, false],
    ],
    hop: [[0], [130], [400]],
  },
  "launch.ts": {
    tilePop: [[0], [100], [300]],
    tileGlow: [[0], [90], [500]],
    introHead: [[0], [200], [500]],
    launchFrame: [
      [0, null, from, to, false],
      [300, null, from, to, false],
      [700, 540, from, to, false],
      [200, 0, from, null, false],
      [100, null, from, to, true],
      [300, 200, from, to, true],
    ],
    launchLength: [
      [540, false],
      [0, true],
    ],
  },
  "micro.ts": {
    tabPillX: [
      [2, 5, 340],
      [9, 5, 340],
    ],
    tabLightCenter: [
      [2, 5, 340],
      [0, 0, 340],
    ],
    createTileIn: [
      [0, 0],
      [0.6, 1],
      [1, 3],
    ],
    messageEnters: [
      [2000, 1000, false],
      [2000, 1000, true],
    ],
    sendPop: [
      [0, false],
      [60, false],
      [150, false],
      [60, true],
    ],
    checkDrawn: [[0], [130], [400]],
    confettiPiece: [
      [3, 0],
      [3, 300],
      [7, 700],
    ],
    toastNod: [[0], [100], [500]],
    importantApproval: [["github_merge_pull_request"], ["slack_post"], [null]],
  },
};

const plain: Record<string, Module> = Object.fromEntries(
  await Promise.all(FILES.map(async (f) => [f, (await import(join(motionDir, f))) as Module] as const)),
);

describe("the motion modules through the app's worklets transform", () => {
  test("every module has its calls here, and every exported function is called", () => {
    expect(Object.keys(CALLS).sort()).toEqual([...FILES].sort());
    for (const file of FILES) {
      const functions = Object.entries(plain[file] ?? {})
        .filter(([, v]) => typeof v === "function")
        .map(([k]) => k)
        .sort();
      expect({ file, functions }).toEqual({ file, functions: Object.keys(CALLS[file] ?? {}).sort() });
    }
  });

  for (const caller of CALLERS) {
    test(`loads and gives the same results as the TypeScript (${caller.platform}, ${caller.isDev ? "dev" : "release"})`, () => {
      const load = loader(caller);
      for (const file of FILES) {
        const transformed = load(join(motionDir, file));
        for (const [name, calls] of Object.entries(CALLS[file] ?? {})) {
          const fn = transformed[name] as (...args: unknown[]) => unknown;
          const ref = plain[file]?.[name] as (...args: unknown[]) => unknown;
          expect({ file, name, type: typeof fn }).toEqual({ file, name, type: "function" });
          for (const args of calls) {
            expect({ file, name, args, out: fn(...args) }).toEqual({ file, name, args, out: ref(...args) });
          }
        }
      }
    });
  }
});
