import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ControlStatus } from "@dougbot/adapters/runner-control";
import { DesktopStore } from "../src/control/store";
import { firstTools } from "../src/control/this-mac";
import type { Host } from "../src/host/types";

const SRC = join(import.meta.dir, "..", "src");
const read = (rel: string) => readFileSync(join(SRC, rel), "utf8");

describe("DynamicIsland read-before-write layout batching", () => {
  test("runResizeStep skips container getComputedStyle when idle and reads compact sizes before cancel()", () => {
    const src = read("notch/DynamicIsland.tsx");
    const step = src.slice(
      src.indexOf("const runResizeStep = useCallback("),
      src.indexOf("useLayoutEffect(() => {\n    if (!sharedLeadingEnabled)"),
    );
    expect(step).toContain("if (activeCount > 0) {\n      const computed = getComputedStyle(container);");
    expect(step.indexOf("let compactContentTargets = compactAnimating")).toBeLessThan(
      step.indexOf("for (const active of resizeAnimationsRef.current) active.cancel();"),
    );

    const blurFn = src.slice(src.indexOf("function animateIslandBlur("));
    expect(blurFn.indexOf("getComputedStyle(target).filter")).toBeLessThan(blurFn.indexOf("target.animate("));
  });
});

describe("cover idle timer, parallel IPC check, and scoped font subsets", () => {
  test("cover disarms idle 1s tickTimer and runs currentServer + localStatus in parallel", () => {
    const main = read("cover/main.ts");
    expect(main).toContain("Promise.all([currentServer(), localStatus()])");
    expect(main).toContain("function syncTickTimer()");
    expect(main).toContain("if (timersActive && (waitSince !== null || aside !== null))");
    expect(main).not.toContain("@fontsource-variable/inter/index.css");
    expect(main).not.toContain("@fontsource-variable/manrope/index.css");
    expect(main).toContain('import "./cover-fonts.css";');
  });

  test("cover-fonts.css and widget.css drop unused cyrillic-ext, greek, and vietnamese subsets", () => {
    const coverFonts = read("cover/cover-fonts.css");
    const widgetCss = read("widget/widget.css");
    for (const css of [coverFonts, widgetCss]) {
      expect(css).toContain("-latin-wght-normal.woff2");
      expect(css).toContain("-latin-ext-wght-normal.woff2");
      expect(css).toContain("-cyrillic-wght-normal.woff2");
      expect(css).not.toContain("cyrillic-ext");
      expect(css).not.toContain("greek");
      expect(css).not.toContain("vietnamese");
      expect(css).not.toContain("/index.css");
    }
  });
});

describe("parallel desktop IPC in firstTools and Servers.remove", () => {
  test("firstTools dispatches all 4 tools.set IPC requests concurrently via Promise.all", async () => {
    const pending: Array<{ id: string; tool?: string; resolve: () => void }> = [];
    let onLine: (homeId: string, line: string) => void = () => {};
    const status: ControlStatus = {
      paired: true,
      server: "https://agentes.test",
      org: { id: "o1", name: "Acme" },
      machine: { id: "m1", name: "Mac" },
      connection: "online",
      version: "0.1.0",
      protocol: 10,
      paused: { paused: false, until: null },
      executors: {},
      agents: [],
    };
    const host = {
      window: "popover",
      fake: true,
      platform: "mac",
      listRunners: async () => [{ homeId: "h1", dir: "/tmp/h1", running: true, hello: null }],
      onLine: (cb: typeof onLine) => {
        onLine = cb;
        return () => {};
      },
      onRunnerState: () => () => {},
      send: async (homeId: string, line: string) => {
        const req = JSON.parse(line) as { id: string; type: string; tool?: string };
        if (req.type === "tools.set") {
          pending.push({
            id: req.id,
            tool: req.tool,
            resolve: () => onLine(homeId, JSON.stringify({ type: "reply", id: req.id, ok: true, data: {} })),
          });
          return;
        }
        const data =
          req.type === "status"
            ? status
            : req.type === "jobs"
              ? { jobs: [] }
              : req.type === "access.pending"
                ? { requests: [] }
                : req.type === "org.logo"
                  ? { logo: null }
                  : null;
        queueMicrotask(() => onLine(homeId, JSON.stringify({ type: "reply", id: req.id, ok: true, data })));
      },
    } as unknown as Host;

    const store = new DesktopStore(host, { idPrefix: "p" });
    store.start();
    await new Promise((r) => setTimeout(r, 15));

    const done = firstTools(store, "h1");
    await new Promise((r) => setTimeout(r, 15));
    // All 4 tools.set requests must be in flight simultaneously before any reply resolves.
    expect(pending.map((p) => p.tool)).toEqual(["claude", "codex", "commands", "browser"]);
    for (const p of pending) p.resolve();
    await done;
  });

  test("Servers.tsx unpairs and removes paired homes concurrently with Promise.all", () => {
    const src = read("windows/prefs/Servers.tsx");
    const removeFn = src.slice(src.indexOf("const remove = async () => {"), src.indexOf("return (\n    <>"));
    expect(removeFn).toContain("await Promise.all(");
    expect(removeFn).toContain("homesOf(removing).map(");
  });
});
