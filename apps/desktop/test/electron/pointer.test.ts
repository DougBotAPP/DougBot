import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { provideApi } from "../../electron/main/api";
import { setCookieJar } from "../../electron/main/cookies";
import { configurePaths } from "../../electron/main/paths";
import {
  chatUrlFor,
  HOLD_ACTIVATE_MS,
  hasActiveRunReceipt,
  installShortcuts,
  parseAgentStatus,
  parseAgents,
  parseMessages,
  resetPointer,
  SHORTCUT_POINT,
  SHORTCUT_QUICK,
  setShortcuts,
  setShortcutsEnabled,
  shortcutsEnabled,
  stepHoldState,
  targets,
  uninstallShortcuts,
} from "../../electron/main/pointer";
import {
  cropBoxFor,
  isHoldTriggerPressed,
  LINUX_HIT_SCRIPT,
  physicalRectToDip,
  rightAltDown,
  screenRefFromHit,
  WINDOWS_WORKER_SCRIPT,
  windowsHoldDown,
} from "../../electron/main/screen-hit";
import * as servers from "../../electron/main/servers";
import * as workspaces from "../../electron/main/workspaces";
import { sitePathAllowed } from "../../electron/main/workspaces";
import { APP_EVENTS, APP_WINDOWS, WINDOW_COMMANDS } from "../../electron/shared/commands";
import { suggestAgentForScreen } from "../../src/pointer/suggest-agent";

afterEach(() => {
  resetPointer();
  provideApi(null);
});

describe("floating screen pointer", () => {
  test.skipIf(process.platform !== "linux" || !Bun.which("python3"))(
    "a39e8aca9e: AT-SPI finds elements beyond the scan limit and keeps adjacent bounds disjoint",
    () => {
      const fixture = `
import sys
from types import SimpleNamespace as Record
def element(name, width, children=(), left=0, top=0):
    node = Record(get_name=lambda: name, get_role_name=lambda: "label", get_process_id=lambda: 42,
        get_child_count=lambda: len(children), get_child_at_index=lambda index: children[index],
        get_text_iface=lambda: None, get_component_iface=lambda: node,
        get_extents=lambda coord: Record(x=left, y=top, width=width, height=60))
    return node
event = element("Review", 160)
calendar = element("Calendar", 640, [element("Day", 320)] + [None] * int(sys.argv[2]) + [event])
if sys.argv[1] == "adjacent":
    calendar = element("Calendar", 640, [element("Left", 120), element("Right", 120, left=120)])
if sys.argv[1] == "below":
    calendar = element("Calendar", 640, [element("Above", 140, top=-35), element("Below", 140, top=25)])
if sys.argv[1] == "point":
    calendar.get_accessible_at_point = lambda left, top, coord: event if (left, top) == (120, 25) else None
desktop = element("Desktop", 1024, [element("Agenda", 800, [calendar])])
sys.modules["gi"] = Record(require_version=lambda *args: None)
sys.modules["gi.repository"] = Record(
    Atspi=Record(get_desktop=lambda index: desktop, CoordType=Record(SCREEN=0)),
    GLib=Record(MainContext=Record(default=lambda: Record(pending=lambda: False))))
`;
      for (const [mode, siblings, label] of [
        ["point", 78, "Review"],
        ["point", 79, "Review"],
        ["point", 100, "Review"],
        ["unsupported", 100, "Day"],
        ["adjacent", 0, "Right"],
        ["below", 0, "Below"],
      ] as const) {
        const at = { app: "Agenda", label };
        const input = ["120 25 99", "120 25 42", "invalid", "900 400 99", "120 25 99"];
        const result = Bun.spawnSync(["python3", "-I", "-c", fixture + LINUX_HIT_SCRIPT, mode, String(siblings)], {
          stdin: Buffer.from(`${input.join("\n")}\n`),
        });
        expect(result.exitCode).toBe(0);
        const rows = result.stdout
          .toString()
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        expect(rows).toMatchObject([at, null, null, null, at]);
      }
    },
  );

  test("cropBoxFor maps screen DIP rect onto retina display thumbnail and clamps cleanly", () => {
    const crop = cropBoxFor(
      { x: 100, y: 50, width: 200, height: 100 },
      { x: 0, y: 0, width: 1440, height: 900 },
      { width: 2880, height: 1800 },
    );
    expect(crop).toEqual({ x: 200, y: 100, width: 400, height: 200 });

    // Clamps out-of-bounds rect on a secondary monitor with negative x offset.
    const clamped = cropBoxFor(
      { x: -1600, y: -20, width: 400, height: 120 },
      { x: -1440, y: 0, width: 1440, height: 900 },
      { width: 1440, height: 900 },
    );
    expect(clamped).toEqual({ x: 0, y: 0, width: 240, height: 100 });
  });

  test("screenRefFromHit produces a clean ScreenRefInput payload", () => {
    const ref = screenRefFromHit({
      app: "  Slack  ",
      windowTitle: "#support · Acme Labs",
      role: "AXStaticText",
      label: "Jenny 9:21 AM",
      text: "where does this actually stand?",
      rect: { x: 12, y: 34, width: 300, height: 60 },
    });
    expect(ref).toEqual({
      app: "Slack",
      windowTitle: "#support · Acme Labs",
      role: "AXStaticText",
      label: "Jenny 9:21 AM",
      text: "where does this actually stand?",
      rect: { x: 12, y: 34, width: 300, height: 60 },
    });
  });

  test("parseAgents puts the right-hand agent first and skips archived agents", () => {
    const agents = parseAgents({
      agents: [
        { id: "11111111-1111-4111-8111-111111111111", name: "Junin", handle: "junin", isRightHand: false },
        { id: "22222222-2222-4222-8222-222222222222", name: "Doug", handle: "doug", isRightHand: true },
        {
          id: "33333333-3333-4333-8333-333333333333",
          name: "Old",
          handle: "old",
          archivedAt: "2026-01-01T00:00:00Z",
        },
      ],
    });
    expect(agents.map((a) => a.name)).toEqual(["Doug", "Junin"]);
  });

  test("parseMessages and parseAgentStatus parse server payloads cleanly", () => {
    const msgs = parseMessages(
      {
        messages: [
          {
            id: "m2",
            createdAt: "2026-12-11T18:00:05Z",
            author: { type: "agent", id: "a1", name: "Doug" },
            body: "Two things changed since last time.",
          },
          {
            id: "m1",
            createdAt: "2026-12-11T18:00:01Z",
            author: { type: "person", id: "u1", name: "Ana" },
            body: "what changed?",
            meta: { screen: { app: "Calendar", label: "Launch review" } },
          },
        ],
      },
      "2026-12-11T18:00:00Z",
    );
    expect(msgs.map((m) => m.id)).toEqual(["m1", "m2"]);
    expect(msgs[0]?.screen).toEqual({ app: "Calendar", label: "Launch review" });

    const status = parseAgentStatus(
      {
        agents: [{ agentId: "a1", presence: "busy", status: { by: "auto", text: "Digging around" } }],
      },
      "a1",
    );
    expect(status).toEqual({ working: true, statusText: "Digging around" });

    expect(
      hasActiveRunReceipt(
        {
          messages: [{ receipts: { handled: [{ agentId: "a1", status: "running" }] } }],
        },
        "a1",
      ),
    ).toBe(true);
    expect(
      hasActiveRunReceipt(
        {
          messages: [{ receipts: { handled: [{ agentId: "a1", status: "done" }] } }],
        },
        "a1",
      ),
    ).toBe(false);
  });

  test("physicalRectToDip scales Windows HiDPI coordinates back to DIPs cleanly", () => {
    expect(physicalRectToDip({ x: 300, y: 150, width: 600, height: 300 }, 1.5)).toEqual({
      x: 200,
      y: 100,
      width: 400,
      height: 200,
    });
    expect(WINDOWS_WORKER_SCRIPT).toContain("AutomationElement]::FromPoint");
    expect(WINDOWS_WORKER_SCRIPT).toContain("[Console]::In.ReadLine()");
  });

  test("Right Alt reads the held bit independently of the Windows UI Automation worker", () => {
    expect(WINDOWS_WORKER_SCRIPT).not.toContain("GetAsyncKeyState");
    expect(WINDOWS_WORKER_SCRIPT).not.toContain("-eq 'key'");
    const visible = { downSince: 1000, visible: true, openedByHold: true, locked: false };
    for (const state of [-32768, -32767, 0x8000]) {
      const pressed = rightAltDown((key) => (key === 0xa5 ? state : 0));
      expect(stepHoldState(pressed, 1500, visible)).toBeNull();
    }
    const released = rightAltDown(() => 1);
    expect(stepHoldState(released, 1500, visible)).toBe("hide");
    expect(rightAltDown((key) => (key === 0xa4 ? -32768 : 0))).toBe(false);
  });

  test("stepHoldState activates after HOLD_ACTIVATE_MS and closes on release unless locked", () => {
    expect(
      stepHoldState(true, 1000 + HOLD_ACTIVATE_MS - 10, {
        downSince: 1000,
        visible: false,
        openedByHold: false,
        locked: false,
      }),
    ).toBeNull();
    expect(
      stepHoldState(true, 1000 + HOLD_ACTIVATE_MS, {
        downSince: 1000,
        visible: false,
        openedByHold: false,
        locked: false,
      }),
    ).toBe("open");
    // Releasing without locking closes cleanly.
    expect(stepHoldState(false, 1500, { downSince: null, visible: true, openedByHold: true, locked: false })).toBe(
      "hide",
    );
    // Releasing AFTER locking a selection keeps the composer open!
    expect(stepHoldState(false, 1500, { downSince: null, visible: true, openedByHold: true, locked: true })).toBeNull();
  });

  test("chatUrlFor only accepts known servers, valid IDs, and safe org paths", () => {
    const ok = chatUrlFor(["https://dougbot.app"], "https://dougbot.app", "org-1234", "agent-5678", null);
    expect(ok?.href).toBe("https://dougbot.app/org/org-1234/dm/agent/agent-5678");

    const issue = chatUrlFor(
      ["https://dougbot.app"],
      "https://dougbot.app",
      "org-1234",
      "agent-5678",
      null,
      "/org/org-1234/issues/42",
    );
    expect(issue?.href).toBe("https://dougbot.app/org/org-1234/issues/42");

    // Rejects cross-org or query injection custom paths (falls back to DM URL).
    const crossOrg = chatUrlFor(
      ["https://dougbot.app"],
      "https://dougbot.app",
      "org-1234",
      "agent-5678",
      null,
      "/org/other-org/issues/99",
    );
    expect(crossOrg?.href).toBe("https://dougbot.app/org/org-1234/dm/agent/agent-5678");

    expect(chatUrlFor(["https://dougbot.app"], "https://evil.example", "org-1234", "agent-5678", null)).toBeNull();
  });

  test("sitePathAllowed permits pointer DM, messages, agent-status, and issues routes only", () => {
    expect(sitePathAllowed("POST", "/api/app/organizations/org-1234/dms")).toBe(true);
    expect(sitePathAllowed("POST", "/api/app/organizations/org-1234/issues")).toBe(true);
    expect(sitePathAllowed("GET", "/api/app/organizations/org-1234/channels/ch-5678/messages")).toBe(true);
    expect(sitePathAllowed("GET", "/api/app/organizations/org-1234/agent-status")).toBe(true);
    expect(sitePathAllowed("DELETE", "/api/app/organizations/org-1234/dms")).toBe(false);
    expect(sitePathAllowed("DELETE", "/api/app/organizations/org-1234/issues")).toBe(false);
  });

  test("suggestAgentForScreen picks the right specialist for code and creative apps", () => {
    const team = [
      { id: "a-doug", name: "Doug", handle: "doug", isRightHand: true },
      { id: "a-junin", name: "Junin", handle: "junin", isRightHand: false },
      { id: "a-chess", name: "Chess", handle: "chess", isRightHand: false },
    ];
    const codePick = suggestAgentForScreen(team, {
      app: "VS Code",
      windowTitle: "pointer.ts",
      text: "TypeError: cannot read property",
      rect: { x: 0, y: 0, width: 100, height: 100 },
    });
    expect(codePick?.agent.id).toBe("a-junin");

    const designPick = suggestAgentForScreen(team, {
      app: "Figma",
      windowTitle: "Campanha Reels",
      rect: { x: 0, y: 0, width: 100, height: 100 },
    });
    expect(designPick?.agent.id).toBe("a-chess");

    const generalPick = suggestAgentForScreen(team, {
      app: "Calendar",
      windowTitle: "December 2026",
      rect: { x: 0, y: 0, width: 100, height: 100 },
    });
    expect(generalPick).toBeNull();
  });

  test("IPC security tables include pointer window and commands", () => {
    expect(APP_WINDOWS).toContain("pointer");
    expect(WINDOW_COMMANDS.pointer).toContain("pointer_hit");
    expect(WINDOW_COMMANDS.pointer).toContain("pointer_ask");
    expect(WINDOW_COMMANDS.pointer).toContain("pointer_transcribe");
    expect(WINDOW_COMMANDS.pointer).toContain("pointer_handoff_notch");
    expect(WINDOW_COMMANDS.pointer).toContain("pointer_paste_reply");
    expect(WINDOW_COMMANDS.pointer).toContain("pointer_create_task");
    expect(WINDOW_COMMANDS.pointer).toContain("pointer_poll");
    expect(APP_EVENTS).toContain("pointer://open");
  });

  test("installShortcuts registers the default shortcuts and uninstalls cleanly", () => {
    const home = mkdtempSync(join(tmpdir(), "dougbot-pointer-"));
    configurePaths({ home, env: {} });
    const registered: string[] = [];
    const unregistered: string[] = [];
    provideApi({
      globalShortcut: {
        register: (accel: string) => {
          registered.push(accel);
          return true;
        },
        unregister: (accel: string) => {
          unregistered.push(accel);
        },
      } as unknown as Electron.GlobalShortcut,
    });

    try {
      installShortcuts();
      expect(shortcutsEnabled()).toBe(true);
      expect(registered).toEqual([SHORTCUT_QUICK, SHORTCUT_POINT]);
      setShortcutsEnabled(false);
      expect(shortcutsEnabled()).toBe(false);
      expect(unregistered).toEqual([SHORTCUT_QUICK, SHORTCUT_POINT]);
      uninstallShortcuts();
    } finally {
      configurePaths(null);
      rmSync(home, { recursive: true, force: true });
    }
  });
});

test("Windows samples only the selected trigger and ignores AltGr and modified keys", () => {
  const read =
    (...keys: number[]) =>
    (key: number) =>
      keys.includes(key) ? 0x8000 : 0;
  expect(windowsHoldDown(read(0xa5), "RightAlt")).toBe(true);
  expect(windowsHoldDown(read(0xa5, 0x11), "RightAlt")).toBe(false);
  expect(windowsHoldDown(read(5), "Mouse4")).toBe(true);
  expect(windowsHoldDown(read(5), "Mouse5")).toBe(false);
  expect(windowsHoldDown(read(6), "Mouse5")).toBe(true);
  expect(windowsHoldDown(read(120), "F9")).toBe(true);
  expect(windowsHoldDown(read(120, 0x11), "F9")).toBe(false);
});
test("custom delay and toggle respect release and a locked selection", () => {
  const state = { downSince: 0, visible: false, openedByHold: false, locked: false };
  const control = { key: "Mouse5", delay: 400, toggle: true } as const;
  expect(stepHoldState(true, 399, state, control)).toBeNull();
  expect(stepHoldState(true, 400, state, control)).toBe("open");
  state.visible = true;
  expect(stepHoldState(false, 401, state, control)).toBeNull();
  expect(stepHoldState(true, 810, state, control)).toBe("hide");
  state.locked = true;
  expect(stepHoldState(true, 820, state, control)).toBeNull();
});

test("targets() fetches org agents concurrently with order & error isolation and caches with invalidation on sign-out/server change", async () => {
  const home = mkdtempSync(join(tmpdir(), "dougbot-pointer-targets-"));
  const origFetch = globalThis.fetch;
  try {
    configurePaths({
      home,
      platform: "linux",
      env: { XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local/share") },
      resources: null,
    });
    const s1 = "https://p1.example.test";
    const s2 = "https://p2.example.test";
    servers.load();
    servers.choose(s1);
    servers.choose(s2); // s2 is now preferred!
    setCookieJar({
      get: async () => [
        { name: "s", value: "t1", domain: "p1.example.test", path: "/", secure: true },
        { name: "s", value: "t2", domain: "p2.example.test", path: "/", secure: true },
      ],
      remove: async () => {},
    });

    let inFlight = 0;
    let maxInFlight = 0;
    let agentFetches = 0;
    let failOrg = "org-fail";

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/app/me")) {
        const isS2 = url.startsWith(s2);
        return new Response(
          JSON.stringify({
            organizations: isS2
              ? [
                  { id: "org-a", name: "Alpha", logo: null, permissions: [] },
                  { id: "org-fail", name: "Broken", logo: null, permissions: [] },
                  { id: "org-b", name: "Beta", logo: null, permissions: [] },
                ]
              : [{ id: "org-c", name: "Gamma", logo: null, permissions: [] }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/api/app/me/unread"))
        return new Response(JSON.stringify({ organizations: [] }), { status: 200 });
      if (url.endsWith("/api/app/device-accounts"))
        return new Response(JSON.stringify({ accounts: [] }), { status: 200 });
      if (url.endsWith("/api/auth/sign-out")) return new Response("{}", { status: 200 });
      if (url.endsWith("/agents")) {
        agentFetches += 1;
        inFlight += 1;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        await new Promise((r) => setTimeout(r, 15));
        inFlight -= 1;
        if (failOrg && url.includes(`/${failOrg}/`)) return new Response("{}", { status: 500 });
        return new Response(
          JSON.stringify({
            agents: [{ id: "11111111-1111-4111-8111-111111111111", name: "Doug", handle: "doug", isRightHand: true }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    workspaces.resetWorkspaces();
    await workspaces.refreshNow();

    // First call: all 4 orgs run in parallel; org-fail is isolated; preferred server (s2) comes first.
    const first = await targets();
    expect(maxInFlight).toBe(4);
    expect(first.workspaces.map((ws) => `${ws.server}/${ws.orgId}`)).toEqual([
      `${s2}/org-a`,
      `${s2}/org-b`,
      `${s1}/org-c`,
    ]);
    // Because org-fail errored, the partial result is not cached (recovers on next call once healthy).
    failOrg = "";
    agentFetches = 0;
    const recovered = await targets();
    expect(agentFetches).toBe(4);
    expect(recovered.workspaces.map((ws) => ws.orgId)).toEqual(["org-a", "org-fail", "org-b", "org-c"]);

    // Healthy call is cached for 30s (0 network requests on immediate repeat).
    agentFetches = 0;
    const warm = await targets();
    expect(agentFetches).toBe(0);
    expect(warm.workspaces.map((ws) => ws.orgId)).toEqual(["org-a", "org-fail", "org-b", "org-c"]);

    // Switching preferred server invalidates the cache immediately.
    servers.choose(s1);
    const afterSwitch = await targets();
    expect(agentFetches).toBe(4);
    expect(afterSwitch.workspaces[0]?.server).toBe(s1);

    // Signing out invalidates the cache immediately too.
    agentFetches = 0;
    await servers.signOut(s1);
    await targets();
    expect(agentFetches).toBe(4);
  } finally {
    globalThis.fetch = origFetch;
    setCookieJar(null);
    workspaces.resetWorkspaces();
    configurePaths(null);
    rmSync(home, { recursive: true, force: true });
  }
});

test("hold-to-point watcher pauses on powerMonitor lock-screen/suspend and resumes on unlock/resume with clean teardown", async () => {
  const home = mkdtempSync(join(tmpdir(), "dougbot-pointer-power-"));
  const pm = new EventEmitter();
  try {
    configurePaths({ home, platform: "darwin", env: {} });
    provideApi({
      globalShortcut: {
        register: () => true,
        unregister: () => {},
      } as unknown as Electron.GlobalShortcut,
      powerMonitor: pm as unknown as Electron.PowerMonitor,
    });

    // Cached mac-native dynamic import resolves cleanly on repeated calls.
    expect(await isHoldTriggerPressed()).toBe(false);
    expect(await isHoldTriggerPressed()).toBe(false);

    installShortcuts();
    // Hold-to-point is off by default; turning it on starts the 55ms watcher and subscribes to powerMonitor.
    expect(pm.listenerCount("lock-screen")).toBe(0);

    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    let activeIntervals = 0;
    const tracked = new Set<unknown>();
    globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
      const id = origSetInterval(...args);
      tracked.add(id);
      activeIntervals += 1;
      return id;
    }) as typeof setInterval;
    globalThis.clearInterval = ((id?: Parameters<typeof clearInterval>[0]) => {
      if (tracked.delete(id)) activeIntervals -= 1;
      return origClearInterval(id);
    }) as typeof clearInterval;

    try {
      setShortcuts({ on: true, holdToPoint: true });
      expect(pm.listenerCount("lock-screen")).toBe(1);
      expect(pm.listenerCount("suspend")).toBe(1);
      expect(pm.listenerCount("unlock-screen")).toBe(1);
      expect(pm.listenerCount("resume")).toBe(1);
      expect(activeIntervals).toBe(1);

      // Lock screen stops the 55ms interval completely (0 wakeups while locked).
      pm.emit("lock-screen");
      expect(activeIntervals).toBe(0);
      pm.emit("unlock-screen");
      expect(activeIntervals).toBe(1);

      // Suspend stops the interval completely too; resume restarts it.
      pm.emit("suspend");
      expect(activeIntervals).toBe(0);
      pm.emit("resume");
      expect(activeIntervals).toBe(1);

      uninstallShortcuts();
      expect(activeIntervals).toBe(0);
      expect(pm.listenerCount("lock-screen")).toBe(0);
      expect(pm.listenerCount("suspend")).toBe(0);
      expect(pm.listenerCount("unlock-screen")).toBe(0);
      expect(pm.listenerCount("resume")).toBe(0);
    } finally {
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
    }
  } finally {
    resetPointer();
    configurePaths(null);
    rmSync(home, { recursive: true, force: true });
  }
});
