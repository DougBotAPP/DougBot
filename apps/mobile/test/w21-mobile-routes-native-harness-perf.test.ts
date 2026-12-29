import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRouteMatcher, readDefaults } from "../harness/defaults";
import { fieldsOf, fillValue, readShapes } from "../harness/shapes";
import { centralFromUrl } from "../src/features/doug-central/logic";
import { appLinkFromUrl } from "../src/features/links/app-links";
import { talkFromUrl } from "../src/features/shortcuts/logic";

const MOBILE_ROOT = join(import.meta.dir, "..");
const REPO_ROOT = join(MOBILE_ROOT, "../..");
const readMobile = (rel: string) => readFileSync(join(MOBILE_ROOT, rel), "utf8");

describe("+native-intent.tsx fast-path guards and parser parity", () => {
  const source = readMobile("app/+native-intent.tsx");

  test("preserves contract hooks and adds zero-import O(1) entry guards", () => {
    expect(source).toContain('if (!path || path === "/") return path;');
    expect(source).toContain("const TALK_HINT = /talk/i;");
    expect(source).toContain("const CENTRAL_HINT = /central/i;");
    expect(source).toContain("const HTTP_HINT = /^https?:\\/\\//i;");
    expect(source).toContain("centralFromUrl(path)");
    expect(source).toContain("openOwnPage(path);");
  });

  test("fast-path hints are sound supersets of talkFromUrl, centralFromUrl and appLinkFromUrl", () => {
    const TALK_HINT = /talk/i;
    const CENTRAL_HINT = /central/i;
    const HTTP_HINT = /^https?:\/\//i;

    const samples = [
      "",
      "/",
      "dougbot://chat/00000000-0000-4000-8000-000000000101",
      "dougbot://connect?token=abc",
      "dougbot://dataUrl=file:///tmp/photo.jpg",
      "dougbot://talk",
      "dougbot://TALK?mode=dictate&agent=a-1",
      "agenteschat://talk?org=o-1&k=abcdefghijklmnop",
      "/talk?mode=voice",
      "dougbot://central",
      "dougbot://CENTRAL?ws=org_9",
      "/central?ws=org_9",
      "https://dougbot.app/central?ws=org_9",
      "https://dougbot.app/org/o-1/chat/c-1",
      "  HTTPS://dougbot.app/invite/token123  ",
      "http://localhost:3000/onboarding?account=delete",
      "https://dougbot.app/unknown-page",
    ];

    for (const url of samples) {
      if (talkFromUrl(url) !== null) expect(TALK_HINT.test(url)).toBe(true);
      if (centralFromUrl(url) !== null) expect(CENTRAL_HINT.test(url)).toBe(true);
      if (appLinkFromUrl(url) !== null) expect(HTTP_HINT.test(url.trim())).toBe(true);
    }

    // Normal launch and non-matching deep links bypass all three heavy parsers.
    for (const bypass of ["", "/", "dougbot://chat/c-1", "dougbot://connect?code=123"]) {
      expect(TALK_HINT.test(bypass)).toBe(false);
      expect(CENTRAL_HINT.test(bypass)).toBe(false);
      expect(HTTP_HINT.test(bypass.trim())).toBe(false);
      expect(talkFromUrl(bypass)).toBeNull();
      expect(centralFromUrl(bypass)).toBeNull();
      expect(appLinkFromUrl(bypass)).toBeNull();
    }
  });

  test("redirectSystemPath skips eager parser calls on non-matching paths and routes matches accurately", () => {
    const script = `
      import { mock } from "bun:test";
      const calls = { talk: 0, central: 0, appLink: 0, openOwn: 0, remember: 0 };
      mock.module("react-native", () => ({ Platform: { OS: "ios" } }));
      mock.module("@/features/ai/parts", () => ({ openOwnPage: () => { calls.openOwn++; } }));
      mock.module("@/features/links/pending", () => ({ rememberLink: () => { calls.remember++; } }));
      mock.module("@/features/share/inbox", () => ({ SHARE_ROUTE: "/share" }));
      mock.module("@/features/shortcuts/native", () => ({ talkEntry: { consume: () => false } }));
      mock.module("@/features/shortcuts/pending", () => ({
        pressTalk: (ask, proved) => ({ ask, proved }),
        talkHref: () => "/talk-open",
      }));
      mock.module("@/features/shortcuts/logic", () => ({
        talkFromUrl: (p) => { calls.talk++; return p.includes("talk") ? { ask: {}, proof: null } : null; },
      }));
      mock.module("@/features/doug-central/logic", () => ({
        centralFromUrl: (p) => { calls.central++; return p.includes("central") ? "/central" : null; },
      }));
      mock.module("@/features/links/app-links", () => ({
        appLinkFromUrl: (p) => { calls.appLink++; return p.includes("/org/") ? { href: "/link?org=o1&to=%2F" } : null; },
      }));

      const { redirectSystemPath } = await import(${JSON.stringify(join(MOBILE_ROOT, "app/+native-intent.tsx"))});
      const r1 = redirectSystemPath({ path: "/", initial: true });
      const r2 = redirectSystemPath({ path: "", initial: true });
      const r3 = redirectSystemPath({ path: "dougbot://chat/c1", initial: false });
      const r4 = redirectSystemPath({ path: "dougbot://dataUrl=abc", initial: false });
      const coldCalls = { ...calls };

      const r5 = redirectSystemPath({ path: "dougbot://talk?mode=dictate", initial: false });
      const afterTalk = { ...calls };

      const r6 = redirectSystemPath({ path: "dougbot://central?ws=o1", initial: false });
      const afterCentral = { ...calls };

      const r7 = redirectSystemPath({ path: "https://dougbot.app/org/o1/chat/c1", initial: false });
      const afterHttp = { ...calls };

      console.log(JSON.stringify({ r1, r2, r3, r4, r5, r6, r7, coldCalls, afterTalk, afterCentral, afterHttp }));
    `;
    const res = spawnSync("bun", ["-e", script], { cwd: REPO_ROOT, encoding: "utf8" });
    expect(res.status).toBe(0);
    const out = JSON.parse(res.stdout.trim());
    expect(out.r1).toBe("/");
    expect(out.r2).toBe("");
    expect(out.r3).toBe("dougbot://chat/c1");
    expect(out.r4).toBe("/share");
    expect(out.coldCalls).toEqual({ talk: 0, central: 0, appLink: 0, openOwn: 0, remember: 0 });
    expect(out.r5).toBe("/talk-open");
    expect(out.afterTalk).toEqual({ talk: 1, central: 0, appLink: 0, openOwn: 0, remember: 0 });
    expect(out.r6).toBe("/central");
    expect(out.afterCentral).toEqual({ talk: 1, central: 1, appLink: 0, openOwn: 0, remember: 1 });
    expect(out.r7).toBe("/link?org=o1&to=%2F");
    expect(out.afterHttp).toEqual({ talk: 1, central: 1, appLink: 1, openOwn: 0, remember: 2 });
  });
});

describe("pane.tsx memoization, boolean selectors and 4 tab roots", () => {
  test("usePane memoizes its object and usePaneHome/usePaneBeside do not subscribe to useWindowDimensions", () => {
    const script = `
      import { mock } from "bun:test";
      import React from "react";
      import { renderToStaticMarkup } from "react-dom/server";

      let win = { width: 390, height: 844, fontScale: 1, scale: 3 };
      let windowDimCalls = 0;
      mock.module("react-native", () => ({
        StyleSheet: { create: (s) => s },
        View: ({ children }) => React.createElement("div", null, children),
        useWindowDimensions: () => { windowDimCalls++; return win; },
      }));
      const SafeCtx = React.createContext({ top: 0, bottom: 0, left: 0, right: 0 });
      mock.module("react-native-safe-area-context", () => ({
        SafeAreaInsetsContext: SafeCtx,
        useSafeAreaInsets: () => React.useContext(SafeCtx),
      }));

      const { PaneRoom, usePane, usePaneHome, usePaneBeside } = await import(${JSON.stringify(
        join(MOBILE_ROOT, "src/ui/pane.tsx"),
      )});

      let seenHome = null;
      let seenBeside = null;
      function FlagsProbe() {
        seenHome = usePaneHome();
        seenBeside = usePaneBeside();
        return null;
      }

      // Outside PaneRoom: defaults to false, zero useWindowDimensions subscriptions.
      windowDimCalls = 0;
      renderToStaticMarkup(React.createElement(FlagsProbe));
      const outside = { home: seenHome, beside: seenBeside, windowDimCalls };

      // Inside PaneRoom(home=true, beside=true): reads context directly, zero useWindowDimensions subscriptions.
      windowDimCalls = 0;
      renderToStaticMarkup(
        React.createElement(
          PaneRoom,
          { width: 600, height: 834, form: "ipad", beside: true, home: true },
          React.createElement(FlagsProbe),
        ),
      );
      const inside = { home: seenHome, beside: seenBeside, windowDimCalls };

      // Verify usePane() returns the exact memoized reference across re-renders using a tiny custom React dispatcher
      // is unnecessary when we can mount into a minimal DOM or render through React. Instead, verify both outside and
      // inside PaneRoom values and test memo identity via react-dom/client if HappyDOM is available, or renderToStaticMarkup.
      let paneValue = null;
      function PaneProbe() {
        paneValue = usePane();
        return null;
      }
      renderToStaticMarkup(
        React.createElement(
          PaneRoom,
          { width: 600, height: 834, form: "ipad", beside: true, home: true },
          React.createElement(PaneProbe),
        ),
      );
      // Verify usePane() stability across two renders using a lightweight React client root via happy-dom.
      const { Window } = await import(${JSON.stringify(join(REPO_ROOT, "packages/ui/node_modules/happy-dom/lib/index.js"))});
      const dom = new Window();
      globalThis.window = dom.window;
      globalThis.document = dom.document;
      globalThis.navigator = dom.navigator;
      globalThis.HTMLElement = dom.HTMLElement;
      globalThis.IS_REACT_ACT_ENVIRONMENT = true;
      const { createRoot } = await import("react-dom/client");
      const { act } = React;
      const seen = [];
      let trigger = null;
      function MemoProbe() {
        const [, setTick] = React.useState(0);
        trigger = () => setTick((n) => n + 1);
        seen.push(usePane());
        return null;
      }
      const container = dom.document.createElement("div");
      dom.document.body.appendChild(container);
      const root = createRoot(container);
      await act(async () => {
        root.render(
          React.createElement(
            PaneRoom,
            { width: 600, height: 834, form: "ipad", beside: true, home: true },
            React.createElement(MemoProbe),
          ),
        );
      });
      // Re-render with identical window dimensions -> exact same object reference.
      await act(async () => { trigger(); });
      const sameOnRerender = Object.is(seen[0], seen[1]);
      // Re-render when window.width ticks while PaneRoom keeps width=600 -> still exact same object reference!
      win = { ...win, width: 412 };
      await act(async () => { trigger(); });
      const sameOnWindowWidthTickInsideRoom = Object.is(seen[1], seen[2]);
      // Re-render when fontScale changes -> new object with updated fontScale.
      win = { ...win, fontScale: 1.25 };
      await act(async () => { trigger(); });
      const updatedOnFontScale = !Object.is(seen[2], seen[3]) && seen[3].fontScale === 1.25;
      await act(async () => { root.unmount(); });
      dom.close();
      console.log(
        JSON.stringify({ outside, inside, paneValue, sameOnRerender, sameOnWindowWidthTickInsideRoom, updatedOnFontScale }),
      );
    `;
    const res = spawnSync("bun", ["-e", script], { cwd: MOBILE_ROOT, encoding: "utf8" });
    expect(res.status).toBe(0);
    const out = JSON.parse(res.stdout.trim());
    expect(out.outside).toEqual({ home: false, beside: false, windowDimCalls: 0 });
    expect(out.inside).toEqual({ home: true, beside: true, windowDimCalls: 0 });
    expect(out.sameOnRerender).toBe(true);
    expect(out.sameOnWindowWidthTickInsideRoom).toBe(true);
    expect(out.updatedOnFontScale).toBe(true);
    expect(out.paneValue).toEqual({
      width: 600,
      height: 834,
      fontScale: 1,
      scale: 3,
      form: "ipad",
      part: "page",
      beside: true,
      x: 0,
      home: true,
      side: 0,
    });
  });

  test("pane.tsx memoizes usePane and all 4 primary tab roots use boolean selectors", () => {
    const paneSrc = readMobile("src/ui/pane.tsx");
    expect(paneSrc).toContain("export const usePaneHome = () => useContext(PaneContext)?.home ?? false;");
    expect(paneSrc).toContain("export const usePaneBeside = () => useContext(PaneContext)?.beside ?? false;");
    expect(paneSrc).toMatch(/export function usePane\(\): Pane \{[\s\S]*?return useMemo\(/);

    const chats = readMobile("app/(app)/(tabs)/(chats)/index.tsx");
    expect(chats).toContain("usePaneHome()");
    expect(chats).not.toContain("usePane(");

    for (const rel of [
      "app/(app)/(tabs)/portal/index.tsx",
      "app/(app)/(tabs)/reviews/index.tsx",
      "app/(app)/(tabs)/tools/index.tsx",
    ]) {
      const src = readMobile(rel);
      expect(src).toContain("usePaneBeside()");
      expect(src).not.toContain("usePane(");
    }
  });
});

describe("mobile route wrappers, Android tab layout and stack screenOptions", () => {
  test("AndroidTabsLayout isolates useTabPlaces inside AndroidTabBarSlot and stabilizes navigator props", () => {
    const layout = readMobile("app/(app)/(tabs)/_layout.android.tsx");
    const slotMatch = /function AndroidTabBarSlot[\s\S]*?^\}/m.exec(layout)?.[0] ?? "";
    const mainMatch = /export default function AndroidTabsLayout[\s\S]*?^\}/m.exec(layout)?.[0] ?? "";
    expect(slotMatch).toContain("useTabPlaces()");
    expect(mainMatch).not.toContain("useTabPlaces()");
    expect(mainMatch).toContain("useMemo(");
    expect(layout).toContain("const HIDDEN_OPTIONS = { href: null } as const;");
    expect(layout).toContain("const renderTabBar = (props: BottomTabBarProps) => <AndroidTabBarSlot {...props} />;");
    expect(layout).toContain("name={SEARCH_TAB_ROUTE} options={{ href: null }}");
  });

  test("former eager top-level re-export routes are function wrappers compatible with inlineRequires", () => {
    const cases: [string, string][] = [
      ["app/(app)/me/scan.tsx", "<Scan />"],
      ["app/(app)/me/proactivity.tsx", "<ProactivityPage />"],
      ["app/(app)/office.tsx", "<OfficeScreen />"],
    ];
    for (const [rel, jsx] of cases) {
      const src = readMobile(rel);
      expect(src).toMatch(/export default function \w+\(\)/);
      expect(src).toContain(jsx);
      expect(src).not.toMatch(/^export\s*\{[^}]*\bas\s+default\b/m);
      expect(src).not.toMatch(/^export default [A-Z]\w*;/m);
    }
  });

  test("route split arrays and stack screenOptions are memoized or hoisted", () => {
    const consult = readMobile("app/(app)/consultation/[id].tsx");
    expect(consult).toContain('group.split(",").filter(isSafeId)');
    expect(consult).toContain("useMemo(");

    const wiki = readMobile("app/(app)/wiki-agents.tsx");
    expect(wiki).toContain("useMemo(");

    const find = readMobile("app/(app)/(tabs)/find/_layout.tsx");
    expect(find).toContain('const SCREEN_OPTIONS = { contentStyle: { backgroundColor: "transparent" } } as const;');
    expect(find).toContain("screenOptions={SCREEN_OPTIONS}");

    const you = readMobile("app/(app)/(tabs)/you/_layout.tsx");
    expect(you).toContain("const indexOptions = useMemo(() => ({ ...pushed, ...coverBarOptions }), [pushed]);");

    const auth = readMobile("app/(auth)/_layout.tsx");
    expect(auth).toContain("const screenOptions = useMemo(");
    expect(auth).toContain("<Stack screenOptions={screenOptions} />");
  });
});

describe("harness shapes memoization, defaults matcher and server/up.sh invariants", () => {
  test("fieldsOf memoizes per shapes map and fillValue fills nested objects/arrays accurately", () => {
    const dir = mkdtempSync(join(tmpdir(), "w21-shapes-"));
    try {
      const typesFile = join(dir, "types.ts");
      writeFileSync(
        typesFile,
        `
        export interface BaseItem { id: string; count: number; }
        export interface ChildItem extends BaseItem { label: string; note?: string; }
        export type ChildList = ChildItem[];
        export interface PageResponse { items: ChildList; total: number; }
        `,
      );
      const shapesA = readShapes([typesFile]);
      const shapesB = readShapes([typesFile]);

      const first = fieldsOf(shapesA, "ChildItem");
      const second = fieldsOf(shapesA, "ChildItem");
      const other = fieldsOf(shapesB, "ChildItem");

      expect(first).not.toBeNull();
      expect(second).toBe(first);
      expect(other).not.toBe(first);
      expect(first?.get("id")).toEqual({ type: "string", optional: false });
      expect(first?.get("label")).toEqual({ type: "string", optional: false });
      expect(first?.get("note")).toEqual({ type: "string", optional: true });

      // Unknown primitive/non-object types memoize null cleanly.
      expect(fieldsOf(shapesA, "string")).toBeNull();
      expect(fieldsOf(shapesA, "string")).toBeNull();

      const filled = fillValue(shapesA, "PageResponse", { items: [{ id: "x1" }] });
      expect(filled).toEqual({
        items: [{ id: "x1", count: 0, label: "" }],
        total: 0,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("readDefaults deduplicates routes and createRouteMatcher matches linear scan identically", () => {
    const { routes, fill } = readDefaults(REPO_ROOT);
    expect(routes.length).toBeGreaterThan(50);

    // Zero duplicate (method, template) keys.
    const seen = new Set<string>();
    for (const r of routes) {
      const key = `${r.method}\0${r.template}`;
      expect(seen.has(key)).toBe(false);
      seen.add(key);
    }

    const match = createRouteMatcher(routes, 4);
    const probes: [string, string][] = [
      ["GET", "/api/app/organizations/o-1/agents"],
      ["GET", "/api/app/organizations/o-1/channels"],
      ["GET", "/api/app/organizations/o-1/channels/c-1/messages"],
      ["POST", "/api/app/organizations/o-1/channels/c-1/messages"],
      ["GET", "/api/app/organizations/o-1/does-not-exist-route"],
      ["DELETE", "/api/app/organizations/o-1/agents/a-1"],
      ["PATCH", "/api/app/organizations/o-1/agents/a-1"],
    ];

    for (const [method, path] of probes) {
      const expected = routes.find((d) => d.method === method && d.pattern.test(path)) ?? null;
      // First lookup populates cache, second hits cache, plus cache eviction past maxCache=4 stays consistent.
      expect(match(method, path)).toBe(expected);
      expect(match(method, path)).toBe(expected);
    }

    const agentsRoute = match("GET", "/api/app/organizations/o-1/agents");
    expect(agentsRoute).not.toBeNull();
    if (agentsRoute) {
      const completed = fill(agentsRoute.type, { agents: [{ id: "a-1", name: "Doug" }] }) as {
        agents: Record<string, unknown>[];
      };
      expect(completed.agents[0]?.id).toBe("a-1");
      expect(completed.agents[0]?.name).toBe("Doug");
    }
  });

  test("server.ts, up.sh and web/safe-area.tsx preserve startup and request-path optimizations", () => {
    const server = readMobile("harness/server.ts");
    expect(server).toContain("createRouteMatcher(defaults)");
    expect(server).toContain("const fixturesByMethod = new Map");
    expect(server).toContain("const ME_BODY =");
    expect(server).toContain("const MARK_ROUTE =");
    expect(server).toContain("let voiceAudioReady = false;");

    const up = readMobile("harness/up.sh");
    expect(up).toContain('if [ "${1:-}" != "server" ]; then');
    expect(up).toContain("/api/health");
    expect(up).not.toContain("sleep 3");

    const safeArea = readMobile("harness/web/safe-area.tsx");
    expect(safeArea).toContain("const HARNESS_CORNER_INSETS =");
    expect(safeArea).toContain("useMemo(() => ({ x: 0, y: 0, width, height }), [width, height])");
  });
});

describe("harness ssim.py batch parity and shoot pipeline batching", () => {
  test("ssim.py --batch matches single-call mode identically and handles repeated mocks and missing files", () => {
    const ssimPy = join(MOBILE_ROOT, "harness/ssim.py");
    const compileCheck = spawnSync("python3", ["-m", "py_compile", ssimPy], { encoding: "utf8" });
    expect(compileCheck.status).toBe(0);

    const hasImagingDeps = spawnSync("python3", ["-c", "import numpy, PIL"], { encoding: "utf8" }).status === 0;

    const dir = mkdtempSync(join(tmpdir(), "w21-ssim-test-"));
    try {
      if (!hasImagingDeps) {
        // CI runners without numpy/Pillow: verify real Python execution of ssim.py --batch,
        // single-call parity, LRU mock caching, missing-file null, and empty batch via a stdlib shim.
        const shimRun = spawnSync(
          "python3",
          [
            "-c",
            `
import io, json, math, os, runpy, sys, types

class Arr:
    def __init__(self, rows):
        self.rows = rows
        self.shape = (len(rows), len(rows[0]) if rows else 0)
    def __mul__(self, o):
        if isinstance(o, Arr):
            return Arr([[a * b for a, b in zip(r1, r2)] for r1, r2 in zip(self.rows, o.rows)])
        return Arr([[a * o for a in r] for r in self.rows])
    __rmul__ = __mul__
    def __add__(self, o):
        if isinstance(o, Arr):
            return Arr([[a + b for a, b in zip(r1, r2)] for r1, r2 in zip(self.rows, o.rows)])
        return Arr([[a + o for a in r] for r in self.rows])
    __radd__ = __add__
    def __sub__(self, o):
        if isinstance(o, Arr):
            return Arr([[a - b for a, b in zip(r1, r2)] for r1, r2 in zip(self.rows, o.rows)])
        return Arr([[a - o for a in r] for r in self.rows])
    def __truediv__(self, o):
        if isinstance(o, Arr):
            return Arr([[a / b for a, b in zip(r1, r2)] for r1, r2 in zip(self.rows, o.rows)])
        return Arr([[a / o for a in r] for r in self.rows])
    def __pow__(self, p):
        return Arr([[a ** p for a in r] for r in self.rows])
    def __getitem__(self, key):
        rs, cs = key
        rows = self.rows[rs] if isinstance(rs, slice) else [self.rows[rs]]
        return Arr([r[cs] if isinstance(cs, slice) else [r[cs]] for r in rows])
    def mean(self):
        flat = [v for r in self.rows for v in r]
        return sum(flat) / len(flat)

class Vec(list):
    def __sub__(self, x): return Vec([a - x for a in self])
    def __pow__(self, p): return Vec([a ** p for a in self])
    def __neg__(self): return Vec([-a for a in self])
    def __truediv__(self, x): return Vec([a / x for a in self])
    def sum(self): return sum(self)

np = types.ModuleType("numpy")
np.float64 = float
np.arange = lambda n: Vec(range(n))
np.exp = lambda v: Vec([math.exp(x) for x in v])
def pad(arr, pads, mode="reflect"):
    (pt, pb), (pl, pr) = pads
    rows = [r[pl:0:-1] + r + r[-2:-2-pr:-1] if (pl or pr) else list(r) for r in arr.rows]
    if pt or pb:
        rows = rows[pt:0:-1] + rows + rows[-2:-2-pb:-1]
    return Arr(rows)
np.pad = pad
np.asarray = lambda x, dtype=None: x

open_counts = {}
class FakeImg:
    def __init__(self, path):
        data = open(path, "rb").read()
        open_counts[path] = open_counts.get(path, 0) + 1
        vals = [float(b) for b in data]
        self.arr = Arr([vals[i:i+16] for i in range(0, 256, 16)])
    def __enter__(self): return self
    def __exit__(self, *a): return False
    def convert(self, _): return self
    def resize(self, *_): return self.arr

pil = types.ModuleType("PIL")
pil_img = types.ModuleType("PIL.Image")
pil_img.LANCZOS = 1
pil_img.open = lambda p: FakeImg(p)
pil.Image = pil_img
sys.modules["numpy"] = np
sys.modules["PIL"] = pil
sys.modules["PIL.Image"] = pil_img

ssim_py, d = sys.argv[1], sys.argv[2]
base = os.path.join(d, "base.png")
near = os.path.join(d, "near.png")
other = os.path.join(d, "other.png")
missing = os.path.join(d, "missing.png")
open(base, "wb").write(bytes((i * 13 + 7) % 256 for i in range(256)))
open(near, "wb").write(bytes(((i * 13 + 7) % 256) ^ 3 for i in range(256)))
open(other, "wb").write(bytes((255 - ((i * 29 + 11) % 256)) for i in range(256)))

def run_cli(argv, stdin_str=""):
    old_argv, old_in, old_out = sys.argv, sys.stdin, sys.stdout
    buf = io.StringIO()
    sys.argv, sys.stdin, sys.stdout = [ssim_py] + argv, io.StringIO(stdin_str), buf
    try:
        runpy.run_path(ssim_py, run_name="__main__")
    finally:
        sys.argv, sys.stdin, sys.stdout = old_argv, old_in, old_out
    return buf.getvalue().strip()

expected = [float(run_cli([p, base, "16", "16"])) for p in (base, near, other)]
assert expected[0] == 1.0, expected
assert expected[1] > expected[2], expected
open_counts.clear()
batch_out = json.loads(run_cli(["--batch", "16", "16"], json.dumps([[base, base], [near, base], [other, base], [missing, base]])))
assert batch_out == expected + [None], (batch_out, expected)
# Repeated mock path 'base' is cached by lru_cache across the 3 valid pairs (opened once as mock + once as shot).
assert open_counts[base] == 2, open_counts
assert json.loads(run_cli(["--batch", "16", "16"], "[]")) == []
`,
            ssimPy,
            dir,
          ],
          { encoding: "utf8" },
        );
        expect(shimRun.stderr).toBe("");
        expect(shimRun.status).toBe(0);
        return;
      }

      const makePngs = spawnSync(
        "python3",
        [
          "-c",
          `
import sys, os
import numpy as np
from PIL import Image
d = sys.argv[1]
rng = np.random.default_rng(7)
base = rng.integers(0, 255, (120, 80, 3), dtype=np.uint8)
near = np.clip(base.astype(np.int16) + rng.integers(-20, 21, (120, 80, 3)), 0, 255).astype(np.uint8)
other = rng.integers(0, 255, (120, 80, 3), dtype=np.uint8)
Image.fromarray(base).save(os.path.join(d, "base.png"))
Image.fromarray(near).save(os.path.join(d, "near.png"))
Image.fromarray(other).save(os.path.join(d, "other.png"))
`,
          dir,
        ],
        { encoding: "utf8" },
      );
      expect(makePngs.status).toBe(0);

      const base = join(dir, "base.png");
      const near = join(dir, "near.png");
      const other = join(dir, "other.png");
      const missing = join(dir, "missing.png");

      const single = (a: string, b: string) => {
        const r = spawnSync("python3", [ssimPy, a, b, "80", "120"], { encoding: "utf8" });
        expect(r.status).toBe(0);
        return Number(r.stdout.trim());
      };

      const expectedSame = single(base, base);
      const expectedNear = single(near, base);
      const expectedOther = single(other, base);
      expect(expectedSame).toBe(1);
      expect(expectedNear).toBeGreaterThan(expectedOther);

      // Batch run with repeated mock path (exercises LRU stats cache) and one missing path.
      const batch = spawnSync("python3", [ssimPy, "--batch", "80", "120"], {
        input: JSON.stringify([
          [base, base],
          [near, base],
          [other, base],
          [missing, base],
        ]),
        encoding: "utf8",
      });
      expect(batch.status).toBe(0);
      expect(JSON.parse(batch.stdout)).toEqual([expectedSame, expectedNear, expectedOther, null]);

      // Empty batch returns empty array.
      const empty = spawnSync("python3", [ssimPy, "--batch", "80", "120"], { input: "[]", encoding: "utf8" });
      expect(empty.status).toBe(0);
      expect(JSON.parse(empty.stdout)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("shoot.mjs and shoot-all.mjs batch Chrome jobs and SSIM calls and avoid CDP listener leaks", () => {
    const shoot = readMobile("harness/shoot.mjs");
    expect(shoot).toContain('opt("jobs-file", "")');
    expect(shoot).toContain("const sessionListeners = new Map();");
    expect(shoot).toContain("onSession:");
    expect(shoot).toContain("unsub();");
    expect(shoot).toContain("await Promise.all([");
    expect(shoot).toContain("await sleep(100);");
    expect(shoot).not.toContain("await sleep(400);");

    const shootAll = readMobile("harness/shoot-all.mjs");
    expect(shootAll).toContain('"--jobs-file"');
    expect(shootAll).toContain('"--batch"');
  });
});

describe("watchOS and iOS widget/intent Swift performance invariants", () => {
  test("WatchModels.swift caches defaults, fast-paths safeId, compares fields directly and deduplicates metadata writes", () => {
    const src = readMobile("targets/watch/Models/WatchModels.swift");
    expect(src).toContain("static let defaults: UserDefaults =");
    expect(src).not.toContain("static var defaults: UserDefaults");
    expect(src).toContain("id.utf8.allSatisfy");
    expect(src).toContain("func sameContent(as other: WatchWidgetSnapshot) -> Bool");
    expect(src).not.toContain("a.updatedAt = .distantPast");
    expect(src).toContain("private final class WriteCache: @unchecked Sendable");
    expect(src).toContain("guard Self.writeCache.shouldWrite(data) else { return }");
    expect(src).toContain("writeCache.clear()");
  });

  test("WatchSessionBridge.swift offloads WCSession IPC, deduplicates face writes, fast-acks replies and guards empty payloads", () => {
    const src = readMobile("targets/watch/Services/WatchSessionBridge.swift");
    expect(src).toContain('DispatchQueue(label: "app.dougbot.watch.bridge"');
    expect(src).toContain("sendQueue.async {");
    expect(src).toContain("guard !dictionary.isEmpty else { return nil }");
    expect(src).toContain("if let existing = try? Data(contentsOf: target), existing == incoming {");
    expect(src).toContain("try incoming.write(to: target, options: .atomic)");
    // replyHandler must be invoked before received(message) in didReceiveMessage:replyHandler:.
    const handlerBody =
      /didReceiveMessage message:[\s\S]*?replyHandler:[\s\S]*?\{([\s\S]*?)\n  \}/.exec(src)?.[1] ?? "";
    const ackIdx = handlerBody.indexOf('replyHandler(["ok": true])');
    const recvIdx = handlerBody.indexOf("received(message)");
    expect(ackIdx).toBeGreaterThan(-1);
    expect(recvIdx).toBeGreaterThan(ackIdx);
  });

  test("DougTalkIntents.swift caches defaults and decoded Config behind NSLock and uses Set in entities(for:)", () => {
    const src = readMobile("targets/live-activity/DougTalkIntents.swift");
    expect(src).toContain("static let defaults: UserDefaults = {");
    expect(src).not.toContain("static var defaults: UserDefaults");
    expect(src).toContain("private final class ConfigCache: @unchecked Sendable");
    expect(src).toContain("private let lock = NSLock()");
    expect(src).toContain("if cachedData == data {");
    expect(src).toContain("let wanted = Set(identifiers)");
    expect(src).toContain("return all.filter { wanted.contains($0.id) }");
  });
});
