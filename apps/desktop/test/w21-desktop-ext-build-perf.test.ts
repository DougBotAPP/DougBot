import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ControlJob, ControlStatus } from "@dougbot/adapters/runner-control";
import { Kbd, Switch } from "@dougbot/ui";
import { setupDom } from "@dougbot/ui/testing/dom";
import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { serialQueue } from "../../extension/src/serial";
import { parseLocalAppLink } from "../electron/main/local-apps/link";
import { tunnelReport, waitForTunnel } from "../electron/main/public-tunnel";
import { baseLabel, isCoverLabel, isMainLabel } from "../electron/shared/commands";
import {
  conflictsWithHold,
  defaultHold,
  pointShortcutFromKey,
  validPointShortcut,
} from "../electron/shared/pointer-shortcut";
import { accountsOf } from "../src/control/accounts";
import { computerUseView, sameComputerUse } from "../src/control/computer-use";
import { foundServers, terminalStartCommand } from "../src/control/first-run";
import { nextOffer, unpairedWorkspaces } from "../src/control/pair";
import { combinedPause } from "../src/control/pause";
import { permissionAsks } from "../src/control/permissions";
import { macStateOf, type TrayInput, trayStateOf } from "../src/control/tray";
import { compareVersions, noteLines } from "../src/control/version";
import type { PointerAgent, ScreenHitTarget } from "../src/host/types";
import { DynamicIslandIdentity } from "../src/notch/DynamicIslandIdentity";
import { suggestAgentForScreen } from "../src/pointer/suggest-agent";
import { readPref, writePref } from "../src/preferences";
import { AgentFace, BrandFace, ConnectionChip, DevicePortrait, MenuRow, OrgTile, Spinner } from "../src/ui/bits";
import { ServerTile } from "../src/ui/here";
import { PrefRow } from "../src/ui/settings";
import { Icon as WidgetIcon } from "../src/widget/icons";

const REPO = join(import.meta.dir, "..", "..", "..");
const REACT_MEMO_TYPE = Symbol.for("react.memo");

setupDom();
afterEach(() => {
  localStorage.clear();
});

describe("extension serialQueue draining queue & GC release", () => {
  test("preserves strict FIFO order, re-entrant enqueue, and error isolation (sync & async)", async () => {
    const enqueue = serialQueue();
    const trace: string[] = [];

    let nested: Promise<string> | undefined;
    const p1 = enqueue(async () => {
      trace.push("1:start");
      await Promise.resolve();
      nested = enqueue(async () => {
        trace.push("nested");
        return "nested-ok";
      });
      trace.push("1:end");
      return "1-ok";
    });

    const p2 = enqueue(() => {
      trace.push("2:sync-throw");
      throw new Error("sync boom");
    });

    const p3 = enqueue(async () => {
      trace.push("3:async-reject");
      await Promise.resolve();
      throw new Error("async boom");
    });

    const p4 = enqueue(async () => {
      trace.push("4:ok");
      return 42;
    });

    expect(await p1).toBe("1-ok");
    await expect(p2).rejects.toThrow("sync boom");
    await expect(p3).rejects.toThrow("async boom");
    expect(await p4).toBe(42);
    expect(await nested).toBe("nested-ok");
    expect(trace).toEqual(["1:start", "1:end", "2:sync-throw", "3:async-reject", "4:ok", "nested"]);
  });

  test("drains burst larger than compaction threshold (>64) in exact order", async () => {
    const enqueue = serialQueue();
    const seen: number[] = [];
    const tasks = Array.from({ length: 160 }, (_, i) =>
      enqueue(async () => {
        seen.push(i);
        return i;
      }),
    );
    const results = await Promise.all(tasks);
    expect(results).toEqual(Array.from({ length: 160 }, (_, i) => i));
    expect(seen).toEqual(results);
  });

  test("does not retain resolved value in an idle queue (WeakRef GC proof)", async () => {
    const enqueue = serialQueue();
    let ref: WeakRef<object> | undefined;

    await (async () => {
      const result = await enqueue(async () => ({ payload: new Uint8Array(2 * 1024 * 1024) }));
      ref = new WeakRef(result);
    })();

    // Give microtasks + GC several deterministic sweeps while keeping `enqueue` strongly referenced.
    for (let i = 0; i < 6 && ref?.deref() !== undefined; i++) {
      Bun.gc(true);
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(typeof enqueue).toBe("function");
    expect(ref?.deref()).toBeUndefined();
  });
});

describe("desktop pointer suggestAgentForScreen", () => {
  const doug: PointerAgent = { id: "a0", handle: "doug", name: "Doug", isRightHand: true };
  const coder: PointerAgent = { id: "a1", handle: "junin", name: "Junin Dev", isRightHand: false };
  const creative: PointerAgent = { id: "a2", handle: "rosa", name: "Rosa Design", isRightHand: false };
  const plain: PointerAgent = { id: "a3", handle: "ana", name: "Ana Ops", isRightHand: false };

  const rect = { x: 0, y: 0, width: 200, height: 40 };

  test("matches specialists, memoizes repeated (agents, target) identity, and skips non-specialist workspaces", () => {
    const agents = [doug, coder, creative];
    const codeTarget: ScreenHitTarget = {
      app: "Cursor",
      rect,
      windowTitle: "index.ts",
      text: "TypeError: cannot read property",
    };
    const first = suggestAgentForScreen(agents, codeTarget);
    const second = suggestAgentForScreen(agents, codeTarget);
    expect(first).toEqual({ agent: coder, reason: "código" });
    expect(second).toBe(first);

    const designTarget: ScreenHitTarget = {
      app: "Figma",
      rect,
      windowTitle: "Landing Hero",
      text: "Campanha de criativo",
    };
    expect(suggestAgentForScreen(agents, designTarget)).toEqual({ agent: creative, reason: "criativo" });

    // Workspace without specialists returns null immediately without scanning text.
    expect(suggestAgentForScreen([doug, plain], codeTarget)).toBeNull();
    // Right-hand agent matching coder regex is not suggested as specialist.
    const devRightHand: PointerAgent = { id: "a4", handle: "dev-doug", name: "Dev Doug", isRightHand: true };
    expect(suggestAgentForScreen([devRightHand, coder], codeTarget)).toBeNull();
  });

  test("bounds corpus at 1200 characters matching legacy slice semantics", () => {
    const agents = [doug, coder, creative];
    const farSignalTarget: ScreenHitTarget = {
      app: "Notes",
      rect,
      text: `${"x".repeat(1300)} TypeError in TypeScript`,
    };
    expect(suggestAgentForScreen(agents, farSignalTarget)).toBeNull();

    const nearSignalTarget: ScreenHitTarget = {
      app: "Notes",
      rect,
      text: `${"x".repeat(100)} TypeError ${"y".repeat(5000)}`,
    };
    expect(suggestAgentForScreen(agents, nearSignalTarget)?.agent).toBe(coder);
  });
});

describe("desktop UI memoization, appearance cache & :has() attribute replacements", () => {
  test("hot-path UI primitives are wrapped in React.memo", () => {
    for (const component of [
      AgentFace,
      OrgTile,
      BrandFace,
      DevicePortrait,
      Spinner,
      ConnectionChip,
      DynamicIslandIdentity,
      ServerTile,
      WidgetIcon,
    ]) {
      expect((component as { $$typeof?: symbol }).$$typeof).toBe(REACT_MEMO_TYPE);
    }
  });

  test("AgentFace comparator skips equivalent wrapped agent objects and renders consistently", () => {
    const compare = (AgentFace as unknown as { compare: (a: unknown, b: unknown) => boolean }).compare;
    const look = { color: "sky", eyes: "happy", accessory: "crown" };
    expect(
      compare(
        { agent: { name: "Doug", look }, size: "sm", state: "idle" },
        { agent: { name: "Doug", look }, size: "sm", state: "idle" },
      ),
    ).toBe(true);
    expect(
      compare(
        { agent: { name: "Doug", look: { ...look } }, size: "sm" },
        { agent: { name: "Doug", look: { ...look } }, size: "sm" },
      ),
    ).toBe(true);
    expect(
      compare(
        { agent: { name: "Doug", look: { color: "sky" } }, size: "sm" },
        { agent: { name: "Doug", look: { color: "rose" } }, size: "sm" },
      ),
    ).toBe(false);

    const html1 = renderToStaticMarkup(createElement(AgentFace, { agent: { name: "Doug", look }, size: "sm" }));
    const html2 = renderToStaticMarkup(createElement(AgentFace, { agent: { name: "Doug", look }, size: "sm" }));
    expect(html1).toBe(html2);
  });

  test("MenuRow marks data-kbd when trailing contains Kbd and omits it otherwise", () => {
    const withKbd = renderToStaticMarkup(
      createElement(
        MenuRow,
        {
          onClick: () => {},
          trailing: createElement(Fragment, null, createElement(Kbd, null, "⌘"), createElement(Kbd, null, "O")),
        } as unknown as Parameters<typeof MenuRow>[0],
        "Open",
      ),
    );
    expect(withKbd).toContain('class="dk-mi__end" data-kbd=""');

    const withoutKbd = renderToStaticMarkup(
      createElement(
        MenuRow,
        {
          onClick: () => {},
          trailing: createElement("span", { className: "dk-mi__hint" }, "See notes"),
        } as unknown as Parameters<typeof MenuRow>[0],
        "Update",
      ),
    );
    expect(withoutKbd).toContain('class="dk-mi__end"');
    expect(withoutKbd).not.toContain("data-kbd");
  });

  test("PrefRow marks data-switch only for direct Switch and data-wide for dk-shortcut-actions", () => {
    const directSwitchHtml = renderToStaticMarkup(
      createElement(PrefRow, {
        title: "Notify",
        end: createElement(Switch, { checked: true, onCheckedChange: () => {} }),
      }),
    );
    expect(directSwitchHtml).toContain('class="dk-crow" data-switch=""');
    expect(directSwitchHtml).not.toContain("data-wide");

    const shortcutRowHtml = renderToStaticMarkup(
      createElement(PrefRow, {
        title: "Shortcut",
        end: createElement(
          "div",
          { className: "dk-shortcut-actions" },
          createElement(Switch, { checked: true, onCheckedChange: () => {} }),
        ),
      }),
    );
    expect(shortcutRowHtml).not.toContain("data-switch");
    expect(shortcutRowHtml).toContain('class="dk-crow__end" data-wide=""');
  });

  test("widget Icon caches static shapes and falls back cleanly on unknown names", () => {
    const known1 = renderToStaticMarkup(createElement(WidgetIcon, { name: "widgets", size: 18 }));
    const known2 = renderToStaticMarkup(createElement(WidgetIcon, { name: "widgets", size: 18 }));
    const unknown = renderToStaticMarkup(createElement(WidgetIcon, { name: "does-not-exist", size: 18 }));
    expect(known1).toBe(known2);
    expect(unknown).toBe(known1);
  });

  test("CSS :has() rules removed cleanly while preserving untouched .dk-pbody:has(> .dk-about) and lazy imports", () => {
    const labCss = readFileSync(join(REPO, "apps/desktop/src/lab.css"), "utf8");
    expect(labCss).toContain(".dk-mi__end[data-kbd]");
    expect(labCss).toContain(".dk-crow[data-switch] .dk-crow__title");
    expect(labCss).not.toContain(".dk-mi__end:has(.ac-kbd)");
    expect(labCss).not.toContain(".dk-crow:has(> .dk-crow__end > .ac-switch)");
    expect(labCss).toContain(".dk-pbody:has(> .dk-about)");

    const shortcutCss = readFileSync(join(REPO, "apps/desktop/src/windows/prefs/pointer-shortcut.css"), "utf8");
    expect(shortcutCss).toContain(".dk-crow__end[data-wide]");
    expect(shortcutCss).not.toContain(":has(");

    const electronHost = readFileSync(join(REPO, "apps/desktop/src/host/electron.ts"), "utf8");
    const bitsTsx = readFileSync(join(REPO, "apps/desktop/src/ui/bits.tsx"), "utf8");
    expect(electronHost).not.toMatch(/^import\s+.*@dougbot\/client\/lib\/server/m);
    expect(bitsTsx).not.toMatch(/^import\s+.*@dougbot\/client\/lib\/server/m);
    expect(electronHost).toContain('import("@dougbot/client/lib/server")');
    expect(bitsTsx).toContain('import("@dougbot/client/lib/server")');

    const micTs = readFileSync(join(REPO, "apps/extension/src/mic.ts"), "utf8");
    expect(micTs).toContain("let pending = false");
    expect(micTs).toContain("ask.disabled = true");
  });
});

describe("desktop control, preferences & electron shared/main hot paths", () => {
  const mkStatus = (over: Partial<ControlStatus> = {}): ControlStatus => ({
    paired: true,
    connection: "online",
    version: "0.1.0",
    protocol: 10,
    paused: { paused: false },
    executors: {},
    agents: [],
    ...over,
  });
  const job: ControlJob = { id: "j1", kind: "exec", summary: "run", startedAt: "2026-10-17T15:00:00Z" };
  const mkHome = (over: Partial<ControlStatus> = {}, jobs: ControlJob[] = [], running = true): TrayInput => ({
    running,
    status: mkStatus(over),
    jobs,
  });

  test("trayStateOf & macStateOf preserve complete priority lattice", () => {
    expect(trayStateOf([mkHome()], false)).toBe("idle");
    expect(trayStateOf([mkHome()], true)).toBe("update");
    expect(trayStateOf([mkHome({ connection: "offline" })], true)).toBe("offline");
    expect(trayStateOf([mkHome({}, [job])], true)).toBe("working");
    expect(trayStateOf([mkHome({ browsers: [{ agentId: "a1", open: true }] }), mkHome({}, [job])], true)).toBe(
      "browsing",
    );
    expect(
      trayStateOf(
        [mkHome({ browsers: [{ agentId: "a1", open: true }] }), mkHome({ paused: { paused: true, until: null } })],
        true,
      ),
    ).toBe("paused");
    expect(
      trayStateOf(
        [
          mkHome({ browsers: [{ agentId: "a1", open: true, handoff: { status: "pending" } }] }),
          mkHome({ paused: { paused: true, until: null } }),
        ],
        true,
      ),
    ).toBe("needs");
    // Stopped home's browser does not trigger badge.
    expect(
      trayStateOf(
        [mkHome({ browsers: [{ agentId: "a1", open: true, handoff: { status: "pending" } }] }, [], false)],
        false,
      ),
    ).toBe("offline");
    expect(macStateOf([mkHome({ paused: { paused: true } }), mkHome()])).toBe("paused");
    expect(macStateOf([mkHome({ connection: "offline" }), mkHome()])).toBe("online");
    expect(macStateOf([mkHome({ paired: false })])).toBe("offline");
  });

  test("computerUse, pause, permissions, pair, first-run, accounts, version & preferences", () => {
    const at = "2026-10-17T15:00:00.000Z";
    expect(
      sameComputerUse(
        [{ agentId: "a", agentName: "A", using: ["computer", "browser"], usingAt: at }],
        [{ agentId: "a", agentName: "A", using: ["computer", "browser"], usingAt: at }],
      ),
    ).toBe(true);
    expect(
      sameComputerUse(
        [{ agentId: "a", agentName: "A", using: ["computer"], usingAt: at }],
        [{ agentId: "a", agentName: "A", using: ["browser"], usingAt: at }],
      ),
    ).toBe(false);
    expect(computerUseView([], [], []).agents).toEqual([]);

    const t1 = "2026-10-17T16:00:00.000Z";
    const t2 = "2026-10-17T18:00:00.000Z";
    expect(combinedPause([{ paused: false }])).toBeNull();
    expect(
      combinedPause([
        { paused: true, until: t1 },
        { paused: true, until: t2 },
      ]),
    ).toEqual({
      paused: true,
      until: t2,
    });
    expect(
      combinedPause([
        { paused: true, until: t2 },
        { paused: true, until: null },
      ]),
    ).toEqual({
      paused: true,
      until: null,
    });

    expect(permissionAsks([])).toEqual([]);
    expect(
      unpairedWorkspaces(
        [
          {
            server: "https://dougbot.app",
            signedIn: true,
            agentsHere: true,
            orgs: [{ id: "o1", name: "Acme", logo: null, pair: true, unread: 0, waiting: 0 }],
          },
        ],
        { loaded: true, homes: [] },
      ),
    ).toEqual([{ server: "https://dougbot.app", orgId: "o1", name: "Acme", logo: null }]);
    expect(
      nextOffer(
        [
          {
            server: "https://dougbot.app",
            signedIn: true,
            agentsHere: true,
            orgs: [
              { id: "o1", name: "Offered", logo: null, pair: true, unread: 0, waiting: 0 },
              { id: "o2", name: "Fresh", logo: null, pair: true, unread: 0, waiting: 0 },
            ],
          },
        ],
        [],
        { loaded: true, homes: [] },
        ["https://dougbot.app o1"],
      )?.orgId,
    ).toBe("o2");

    expect(
      foundServers(
        [
          { server: "https://a.example", where: "here" },
          { server: "https://a.example", where: "tailnet" },
        ],
        [
          { ok: false, server: "https://a.example", problem: "unreachable" },
          {
            ok: true,
            server: "https://a.example",
            instance: {
              name: "A",
              version: "1.0.0",
              api: 1,
              minApi: 1,
              url: "https://a.example",
              signIn: { email: true, google: false, github: false, apple: false },
              signup: "invite",
              ownerClaim: false,
            },
          },
        ],
      ),
    ).toEqual([{ server: "https://a.example", where: "tailnet" }]);
    expect(terminalStartCommand("/Users/ana/.dougbot")).toBe("dougbot-server");
    expect(terminalStartCommand("/tmp/custom")).toBe('dougbot-server --data "/tmp/custom"');

    expect(
      accountsOf(
        [
          { id: "2", kind: "claude_code", loggedIn: true, email: "b@example.com" },
          { id: "1", kind: "claude_code", loggedIn: true, email: "a@example.com" },
          { id: "3", kind: "claude_code", loggedIn: false },
        ],
        "claude_code",
      ).map((a) => a.id),
    ).toEqual(["1", "2", "3"]);

    expect(compareVersions("1.2.3", "1.2.3-beta.1")).toBe(1);
    expect(noteLines("# Heading\n- First\n• Second\n")).toEqual(["First", "Second"]);

    localStorage.setItem("dougbot.desktop.flag", "true");
    expect(readPref("flag", false)).toBe(true);
    localStorage.setItem("dougbot.desktop.flag", "false");
    expect(readPref("flag", true)).toBe(false);
    localStorage.setItem("dougbot.desktop.flag", "null");
    expect(readPref<string | null>("flag", "fallback")).toBeNull();
    writePref("obj", { a: 1 });
    expect(readPref("obj", { a: 0 })).toEqual({ a: 1 });
  });

  test("electron commands, pointer-shortcut, local-apps link & public-tunnel", async () => {
    expect(isMainLabel("main")).toBe(true);
    expect(isMainLabel("main:42")).toBe(true);
    expect(isMainLabel("main:")).toBe(false);
    expect(isMainLabel("main:1a")).toBe(false);
    expect(isCoverLabel("main-cover")).toBe(true);
    expect(isCoverLabel("main-cover:0")).toBe(true);
    expect(isCoverLabel("main-cover:")).toBe(false);
    expect(baseLabel("popover")).toBe("popover");
    expect(baseLabel("pointer")).toBe("pointer");
    expect(baseLabel("main:7")).toBe("main");
    expect(baseLabel("main-cover:7")).toBe("main-cover");

    expect(conflictsWithHold({ ...defaultHold, key: "F8" }, "Control+Shift+F8")).toBe(true);
    expect(conflictsWithHold({ ...defaultHold, key: "F8" }, "Control+Shift+Space")).toBe(false);
    expect(validPointShortcut("Control+Shift+Space")).toBe(true);
    expect(validPointShortcut("Control+Q")).toBe(false);
    expect(
      pointShortcutFromKey({
        key: "k",
        code: "KeyK",
        ctrlKey: true,
        shiftKey: true,
        altKey: false,
        metaKey: false,
      }),
    ).toBe("Control+Shift+K");

    expect(parseLocalAppLink(`dougbot://app/org_1/la_1234567890abcdef?x=${"a".repeat(600)}`)).toBeNull();
    expect(parseLocalAppLink("dougbot://app/org_1/la_1234567890abcdef?window=1")).toEqual({
      orgId: "org_1",
      appId: "la_1234567890abcdef",
      window: true,
    });

    expect(
      tunnelReport(JSON.stringify({ url: "https://ana.doug.example", publicTunnel: { status: "ready" } })),
    ).toEqual({
      status: "ready",
      url: "https://ana.doug.example",
    });
    expect(
      await waitForTunnel(
        async () => ({ status: "starting" }),
        () => false,
        10,
      ),
    ).toEqual({ ok: false, problem: { reason: "unavailable" } });
  });
});

describe("monorepo incremental tsconfigs & package.json sideEffects", () => {
  const INCREMENTAL_TSCONFIGS = [
    "packages/db/tsconfig.json",
    "packages/adapters/tsconfig.json",
    "packages/modules/tsconfig.json",
    "packages/client/tsconfig.json",
    "packages/i18n/tsconfig.json",
    "packages/config/tsconfig.json",
    "packages/live/tsconfig.json",
    "packages/setup/tsconfig.json",
    "packages/cli/tsconfig.json",
    "packages/providers/tsconfig.json",
    "clients/tsconfig.json",
  ];

  test("all 11 target tsconfigs enable incremental build info in gitignored node_modules/.cache", () => {
    for (const rel of INCREMENTAL_TSCONFIGS) {
      const parsed = JSON.parse(readFileSync(join(REPO, rel), "utf8")) as {
        compilerOptions?: { incremental?: boolean; tsBuildInfoFile?: string };
      };
      expect(parsed.compilerOptions?.incremental).toBe(true);
      expect(parsed.compilerOptions?.tsBuildInfoFile).toBe("./node_modules/.cache/tsc.tsbuildinfo");
    }
    const tokensTsconfig = JSON.parse(readFileSync(join(REPO, "packages/tokens/tsconfig.json"), "utf8")) as {
      compilerOptions?: { incremental?: boolean };
    };
    expect(tokensTsconfig.compilerOptions?.incremental).toBeUndefined();
  });

  test("package.json sideEffects declarations & parallel web typecheck match AST audit", () => {
    const tokensPkg = JSON.parse(readFileSync(join(REPO, "packages/tokens/package.json"), "utf8")) as {
      sideEffects?: unknown;
    };
    expect(tokensPkg.sideEffects).toBe(false);

    const clientsPkg = JSON.parse(readFileSync(join(REPO, "clients/package.json"), "utf8")) as {
      sideEffects?: unknown;
    };
    expect(clientsPkg.sideEffects).toBe(false);

    const clientPkg = JSON.parse(readFileSync(join(REPO, "packages/client/package.json"), "utf8")) as {
      sideEffects?: string[];
    };
    expect(clientPkg.sideEffects).toEqual(["./src/realtime/steer.ts", "./src/realtime/consults.ts"]);
    for (const rel of clientPkg.sideEffects ?? []) {
      expect(existsSync(join(REPO, "packages/client", rel))).toBe(true);
    }

    const webPkg = JSON.parse(readFileSync(join(REPO, "apps/web/package.json"), "utf8")) as {
      scripts?: { typecheck?: string };
    };
    expect(webPkg.scripts?.typecheck).toContain("Promise.all");
    expect(webPkg.scripts?.typecheck).toContain("tsconfig.json");
    expect(webPkg.scripts?.typecheck).toContain("tsconfig.node.json");
  });
});
