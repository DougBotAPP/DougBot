import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { relayUrl } from "@dougbot/client/browser/voice/leg-house";
import { provideApi } from "../../electron/main/api";
import { readElementSnapshot } from "../../electron/main/mac-native";
import { outsidePanel, SidebarRegion } from "../../electron/main/panel-hit";
import { configurePaths } from "../../electron/main/paths";
import {
  afterPoint,
  aimClick,
  beginPointFlight,
  cueFrame,
  discardPointCue,
  preparePointCue,
  showPointCue,
  startControlCue,
} from "../../electron/main/point-cue";
import {
  chatUrlFor,
  HOLD_ACTIVATE_MS,
  hasActiveRunReceipt,
  installShortcuts,
  parseAgentStatus,
  parseAgents,
  parseMessages,
  pointedScreen,
  resetPointer,
  resolvePointerTargets,
  SHORTCUT_AUTO,
  SHORTCUT_POINT,
  SHORTCUT_QUICK,
  SHORTCUT_STOP,
  setShortcutsEnabled,
  shortcutsEnabled,
  stepHoldState,
  uninstallShortcuts,
} from "../../electron/main/pointer";
import { changedPercent, PointerReview } from "../../electron/main/pointer-review";
import { pointKey } from "../../electron/main/pointer-shortcuts";
import { LOCAL_CSP, answer as serveLocal } from "../../electron/main/protocol";
import {
  captureRegions,
  cropBoxFor,
  hitTestWindows,
  LINUX_HIT_SCRIPT,
  rightAltDown,
  screenRefFromHit,
  WINDOWS_WORKER_SCRIPT,
} from "../../electron/main/screen-hit";
import { pointCardsWithSession, sitePathAllowed } from "../../electron/main/workspaces";
import { APP_EVENTS, APP_WINDOWS, WINDOW_COMMANDS } from "../../electron/shared/commands";
import { suggestAgentForScreen } from "../../src/pointer/suggest-agent";

afterEach(() => {
  resetPointer();
  provideApi(null);
});

describe("floating screen pointer", () => {
  test("frames account for monitor scale and discard implausible or cross-display geometry", () => {
    const display = { x: -1400, y: -800, width: 1400, height: 800 };
    const start = { x: -400, y: -200 };
    const target = { ...start, width: 640, height: 68 };
    expect(cueFrame(target, 2, start, display)).toEqual({ width: 320, height: 34 });
    expect(cueFrame(target, 2, { ...start, x: -15 }, display)).toBeUndefined();
    for (const width of [NaN, Infinity, -20, 1, 4200])
      expect(cueFrame({ ...target, width }, 2, start, display)).toBeUndefined();
  });
  test("a successful point shows a passive ring at the native cursor, never follows the person", async () => {
    let position = { x: -350, y: 120 };
    let moveWhileLoading = false;
    const calls: string[] = [];
    const styles: string[] = [];
    const removed: number[] = [];
    class Ring {
      closed?: () => void;
      destroyed = false;
      webContents = {
        insertCSS: async (style: string) => styles.push(style),
        removeInsertedCSS: async (key: number) => removed.push(key),
        capturePage: async () => ({ toBitmap: () => Buffer.from([5, 250, 156, 255]) }),
      };
      bounds = { x: 0, y: 0, width: 168, height: 168 };
      setBounds(bounds: Electron.Rectangle) {
        this.bounds = { ...bounds, y: Math.max(0, bounds.y) };
      }
      getBounds() {
        return this.bounds;
      }
      constructor(options: Electron.BrowserWindowConstructorOptions) {
        expect(options).toMatchObject({
          x: position.x - 84,
          y: position.y - 84,
          focusable: false,
          show: false,
          webPreferences: { sandbox: true, nodeIntegration: false, javascript: false },
        });
      }
      once(event: string, callback: () => void) {
        expect(event).toBe("closed");
        this.closed = callback;
      }
      setAlwaysOnTop() {}
      setVisibleOnAllWorkspaces() {}
      setIgnoreMouseEvents(ignore: boolean) {
        expect(ignore).toBe(true);
        calls.push("pass");
      }
      async loadURL(url: string) {
        expect(url.endsWith("/point.html")).toBe(true);
        if (moveWhileLoading) position = { x: 180, y: 0 };
      }
      isDestroyed() {
        return this.destroyed;
      }
      isVisible() {
        return calls.at(-1) === "shown";
      }
      hide() {}
      destroy() {
        this.destroyed = true;
        this.closed?.();
        calls.push("closed");
      }
      showInactive() {
        calls.push("shown");
      }
    }
    provideApi({
      BrowserWindow: Ring as unknown as typeof Electron.BrowserWindow,
      screen: {
        getCursorScreenPoint: () => position,
        screenToDipPoint: (point: Electron.Point) => ({ x: point.x / 2, y: point.y / 2 }),
        getDisplayNearestPoint: () => ({ bounds: { x: position.x < 0 ? -800 : 0, y: 0, width: 900, height: 700 } }),
      } as unknown as Electron.Screen,
    });
    let restored = 0;
    const finish = afterPoint(() => {
      restored++;
    });
    await showPointCue();
    expect(restored).toBe(1);
    finish();
    expect(restored).toBe(1);
    expect(calls).toEqual(["pass", "shown"]);
    position = { x: -245, y: 105 };
    await Bun.sleep(70);
    expect(calls).toEqual(["pass", "shown", "closed"]);
    moveWhileLoading = true;
    await showPointCue();
    expect(calls.slice(3)).toEqual(["pass", "closed"]);
    moveWhileLoading = false;
    preparePointCue(Date.now() + 5000);
    preparePointCue(Date.now() + 5000);
    expect(calls.slice(5)).toEqual(["pass"]);
    position = { x: 730, y: 8 };
    await showPointCue();
    expect(calls.slice(5)).toEqual(["pass", "shown"]);
    expect(styles).toHaveLength(2);
    expect(styles[0]).toContain("--side: -1");
    expect(styles[1]).toContain("--x: 84px; --y: 8px; --side: 1");
    position = { x: 730, y: 48 };
    await Bun.sleep(70);
    preparePointCue(Date.now() + 5000);
    discardPointCue();
    expect(calls.slice(7)).toEqual(["closed", "pass", "closed"]);
    preparePointCue(Date.now() + 5000);
    await showPointCue({ x: 0, y: 0 });
    expect(calls.slice(10)).toEqual(["pass", "closed"]);
    await showPointCue(process.platform === "darwin" ? position : { x: position.x * 2, y: position.y * 2 });
    expect(calls.slice(12)).toEqual(["pass", "shown"]);
    await showPointCue({ x: Number.NaN, y: 0 });
    expect(calls.slice(14)).toEqual(["closed"]);
    position = { x: -798, y: 697 };
    await showPointCue();
    expect(styles.at(-1)).toContain("--x: 2px; --y: 165px; --side: -1; --shift: 23px");
    position = { x: 899, y: 1 };
    await showPointCue();
    expect(styles.at(-1)).toContain("--x: 167px; --y: 1px; --side: 1; --shift: -24px");
    await showPointCue({ x: 0, y: 0 });
    preparePointCue(Date.now() + 5000);
    beginPointFlight();
    await Bun.sleep(5);
    expect(styles.at(-1)).toContain("--edge:1");
    const scale = process.platform === "darwin" ? 1 : 2;
    const target = { x: 810 * scale, y: 680 * scale };
    const arrival = aimClick("home/ref", target);
    expect(aimClick("home/ref", target)).toBe(arrival);
    expect(await arrival).toBe(true);
    expect(styles.at(-1)).toContain("--x: 810px; --y: 680px");
    expect(styles.at(-1)).toContain("--dx:89px; --dy:-679px");
    expect(styles.at(-1)).toContain("--duration:126ms");
    // A body default shadows the duration injected by Electron. Use var() fallbacks instead.
    const html = await Bun.file(join(import.meta.dir, "../../point.html")).text();
    expect(html).not.toMatch(/--duration\s*:/);
    expect(html).toContain("fly var(--duration");
    expect(styles.at(-1)).toContain("--flip-x:-1; --flip-y:-1");
    expect(styles.at(-1)).toContain("--cursor:block; --tap:none");
    const count = calls.length;
    await showPointCue(target, "click");
    expect(calls).toHaveLength(count);
    expect(styles.at(-1)).toContain(".tap {display:block");
    await showPointCue(target, "click");
    expect(styles.at(-1)).toContain("--cursor:none");
    await showPointCue(undefined, "work");
    expect(styles.at(-1)).toContain("--cursor:none; --tap:none");
    expect(styles.at(-1)).toContain("--edge:1");
    discardPointCue();
    expect(calls.at(-1)).toBe("closed");
    const baseline = calls.length;
    await startControlCue();
    expect(styles.at(-1)).toContain("html body {animation:none");
    expect(styles.at(-1)).toContain("body .rim::after {display:none}");
    expect(styles.at(-1)).toContain("body main {will-change:transform}");
    expect(styles.at(-1)).toContain("--cursor:block");
    await Bun.sleep(1550);
    await startControlCue();
    preparePointCue(Date.now() + 5000);
    beginPointFlight();
    expect(await aimClick("session/one", target)).toBe(true);
    expect(styles.at(-1)).toContain("--edge:1");
    await showPointCue(target, "click");
    await showPointCue(undefined, "work");
    expect(await aimClick("session/two", { x: 400 * scale, y: 330 * scale })).toBe(true);
    expect(styles.at(-1)).toContain("--x: 400px; --y: 330px");
    expect(removed).toHaveLength(3);
    expect(calls.slice(baseline)).toEqual(["pass", "shown"]);
    discardPointCue();
    expect(calls.at(-1)).toBe("closed");
  });
  test.skipIf(process.platform !== "linux" || !Bun.which("python3"))(
    "AT-SPI finds elements beyond the sibling scan limit and keeps a bounded fallback",
    () => {
      const fixture = `
import sys
from types import SimpleNamespace as Record
def element(name, width, children=()):
    node = Record(get_name=lambda: name, get_role_name=lambda: "label", get_process_id=lambda: 42,
        get_child_count=lambda: len(children), get_child_at_index=lambda index: children[index],
        get_text_iface=lambda: None, get_component_iface=lambda: node,
        get_extents=lambda coord: Record(x=0, y=0, width=width, height=60))
    return node
event = element("Review", 160)
calendar = element("Calendar", 640, [element("Day", 320)] + [None] * 100 + [event])
if sys.argv[4] == "point":
    calendar.get_accessible_at_point = lambda left, top, coord: event if (left, top) == (120, 25) else None
desktop = element("Desktop", 1024, [element("Agenda", 800, [calendar])])
sys.modules["gi"] = Record(require_version=lambda *args: None)
sys.modules["gi.repository"] = Record(Atspi=Record(get_desktop=lambda index: desktop, CoordType=Record(SCREEN=0)))
`;
      for (const [mode, label] of [
        ["point", "Review"],
        ["unsupported", "Day"],
      ] as const) {
        const result = Bun.spawnSync(["python3", "-I", "-c", fixture + LINUX_HIT_SCRIPT, "120", "25", "99", mode]);
        expect(result.exitCode).toBe(0);
        expect(JSON.parse(result.stdout.toString())).toMatchObject({ app: "Agenda", label });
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
    const bounds = { x: 0, y: 0, width: 800, height: 600 };
    expect(cropBoxFor({ ...bounds, x: -800 }, bounds, bounds)).toBeNull();
    expect(cropBoxFor({ ...bounds, y: 601 }, bounds, bounds)).toBeNull();
    expect(cropBoxFor({ ...bounds, x: NaN }, bounds, bounds)).toBeNull();
    expect(cropBoxFor({ ...bounds, x: 0.1, y: -0.5 }, bounds, bounds)).toEqual({ x: 1, y: 0, width: 799, height: 599 });
  });

  test("five crops use one frame and never fall back to a different display", async () => {
    const bounds = { x: -800, y: 0, width: 800, height: 600 };
    const rects = Array.from({ length: 5 }, (_, index) => ({ x: index * 32, y: 12, width: 26, height: 18 }));
    const cropped: unknown[] = [];
    let frames = 0;
    let display = "23";
    const image = {
      toPNG: () => Buffer.from("crop"),
      toDataURL: () => "preview",
      resize: () => ({ toBitmap: () => Buffer.alloc(4) }),
    };
    provideApi({
      screen: {
        getAllDisplays: () => [
          { id: 23, bounds, scaleFactor: 1 },
          { id: 24, bounds: { ...bounds, x: 0 } },
        ],
      } as unknown as Electron.Screen,
      desktopCapturer: {
        getSources: async () => {
          frames++;
          return [
            {
              display_id: display,
              thumbnail: {
                isEmpty: () => false,
                getSize: () => bounds,
                crop: (box: unknown) => {
                  cropped.push(box);
                  return image;
                },
              },
            },
          ];
        },
      } as unknown as Electron.DesktopCapturer,
    });
    expect(await captureRegions(23, bounds, rects)).toHaveLength(5);
    expect(frames).toBe(1);
    expect(cropped).toEqual(rects);
    display = "24";
    await expect(captureRegions(23, bounds, rects)).rejects.toBe("capture_unavailable");
    expect(cropped).toHaveLength(5);
  });

  test("reviews freeze pixels, compare aligned crops, expire and reject stale destinations or in-flight captures", async () => {
    let now = 100;
    const review = new PointerReview(() => now);
    const target = { server: "https://example.test", orgId: "org", agentId: "one" };
    const rects = [{ x: 2, y: 1, width: 80, height: 20 }];
    const first = { png: Buffer.from("first"), thumbnail: "before", sample: Buffer.alloc(8) };
    const second = {
      png: Buffer.from("second"),
      thumbnail: "after",
      sample: Buffer.from([255, 0, 0, 0, 10, 10, 10, 255]),
    };
    expect(changedPercent(first.sample, second.sample)).toBe(50);
    const initial = await review.capture(target, rects, null, async () => [first]);
    expect(review.images(initial.id, target, rects)[0]?.bytes.toString()).toBe("first");
    expect(() => review.images(initial.id, { ...target, agentId: "other" }, rects)).toThrow();
    expect(() => review.images(initial.id, target, [])).toThrow();
    const pair = await review.capture(target, rects, initial.id, async () => [second]);
    expect(pair.items).toEqual([{ before: "before", after: "after", changed: 50 }]);
    expect(() => review.images(initial.id, target, rects)).toThrow();
    review.clear(initial.id);
    expect(review.images(pair.id, target, rects).map((file) => file.bytes.toString())).toEqual(["first", "second"]);
    now = initial.expires;
    expect(() => review.images(pair.id, target, rects)).toThrow();
    const pending = review.capture(target, rects, null, async () => [first]);
    review.clear();
    await expect(pending).rejects.toBe("review_expired");
  });

  test("the voice card lookup accepts only fixed channel paths and leaves general queries disabled", async () => {
    expect(sitePathAllowed("GET", "/api/app/organizations/org/channels/dm/messages?include=cards")).toBe(false);
    expect(sitePathAllowed("GET", "/api/app/organizations/org/channels/dm/messages?include=approvals")).toBe(false);
    expect(sitePathAllowed("POST", "/api/app/organizations/org/approvals/move/approve-point")).toBe(false);
    for (const invalid of ["../org", "dm?include=cards", "dm%2Fmore"]) {
      await expect(pointCardsWithSession("https://example.test", "org", invalid)).rejects.toBe("bad_conversation");
      await expect(pointCardsWithSession("https://example.test", invalid, "dm")).rejects.toBe("bad_conversation");
    }
  });

  test("sidebar clips in window coordinates, restores the full display and survives a monitor change", () => {
    let width = 1120;
    let closed = false;
    const history: Electron.Rectangle[][] = [];
    const region = new SidebarRegion({
      isDestroyed: () => closed,
      getContentBounds: () => ({ x: -width, y: 40, width, height: 700 }),
      setShape: (rectangles) => history.push(rectangles),
    });
    const pane = { x: 744, y: 12, width: 364, height: 676 };
    expect(region.update(null, true)).toBe(false);
    expect(region.update({ ...pane, x: 744.3 })).toBe(false);
    expect(region.update({ ...pane, width: 0 })).toBe(false);
    expect(history).toHaveLength(0);
    expect(region.update(pane)).toBe(true);
    expect(region.update({ ...pane, x: 900 })).toBe(false);
    expect(region.update(null)).toBe(false);
    width = 1920;
    expect(region.update(null, true)).toBe(false);
    closed = true;
    expect(region.update(pane)).toBe(false);
    expect(history).toEqual([
      [pane],
      [{ x: 0, y: 0, width: 1120, height: 700 }],
      [{ x: 0, y: 0, width: 1920, height: 700 }],
    ]);
  });

  test("the call sees only the marked text, and clicks outside the bar go through on the second display", () => {
    const rect = { x: 82, y: 120, width: 140, height: 32 };
    const display = { x: -1800, y: 0, width: 1800, height: 1000 };
    expect(outsidePanel(rect, display, { x: -1680, y: 145 })).toBe(false);
    expect(outsidePanel(rect, display, { x: -900, y: 145 })).toBe(true);
    const panel = { x: 82, y: 120, width: 308, height: 245 };
    const face = { x: 191, y: 120, width: 90, height: 90 };
    const dock = { x: 139, y: 212, width: 194, height: 40 };
    const approval = { x: 82, y: 260, width: 308, height: 105 };
    const zones = [face, dock, approval];
    expect(outsidePanel(panel, display, { x: -1680, y: 145 }, zones)).toBe(true);
    expect(outsidePanel(panel, display, { x: -1560, y: 145 }, zones)).toBe(false);
    expect(outsidePanel(panel, display, { x: -1680, y: 235 }, zones)).toBe(true);
    expect(outsidePanel(panel, display, { x: -1560, y: 235 }, zones)).toBe(false);
    expect(outsidePanel(panel, display, { x: -1680, y: 310 }, zones)).toBe(false);
    expect(outsidePanel(panel, display, { x: -1680, y: 235 }, [])).toBe(false);
    const hit = {
      app: "Notes",
      selection: "marked",
      windowTitle: "private",
      surroundingText: "other line",
      text: "full",
      rect,
    };
    expect(pointedScreen([hit])).toEqual({ app: "Notes", selection: "marked", rect });
    expect(pointedScreen([{ ...hit, selection: "a".repeat(4001), label: "private" }])).toEqual({
      app: "Notes",
      selection: "a".repeat(4000),
      rect,
    });
    expect(pointedScreen([{ ...hit, selection: undefined, text: "b".repeat(8100), label: "c".repeat(400) }])).toEqual({
      app: "Notes",
      text: "b".repeat(8000),
      label: "c".repeat(300),
      rect,
    });
    expect(pointedScreen([hit, hit])?.items).toHaveLength(2);
    expect(pointedScreen([])).toBeNull();
    expect(() => pointedScreen(Array(6).fill(hit))).toThrow();
    expect(() => pointedScreen([{ ...hit, rect: { ...rect, x: NaN } }])).toThrow();
  });

  test("a call's ticket can only leave via the workspace relay and the audio worklet stays local", async () => {
    const session = { path: "/api/live-voice/relay", ticket: "single/?&" };
    expect(relayUrl("https://work.example", session)).toBe(
      "wss://work.example/api/live-voice/relay?ticket=single%2F%3F%26&early=1",
    );
    expect(relayUrl("http://localhost:3200", session)).toStartWith("ws://localhost:3200/");
    expect(() => relayUrl("http://work.example", session)).toThrow();
    expect(() => relayUrl("https://work.example", { ...session, path: "//elsewhere.example/" })).toThrow();
    expect(LOCAL_CSP).toContain("script-src 'self';");
    const response = await serveLocal({ url: "dougbot-desktop://app/voice-capture.js" }, { root: "/fixture" });
    expect(response.headers.get("Content-Type")).toContain("javascript");
    expect(await response.text()).toContain("registerProcessor");
    for (const command of [
      "pointer_focus",
      "pointer_panel",
      "pointer_local_input",
      "pointer_open_site",
      "pointer_live_start",
      "pointer_live_screen",
      "pointer_live_end",
      "pointer_decide_point",
      "pointer_decide_click",
    ]) {
      expect(
        Object.entries(WINDOW_COMMANDS)
          .filter(([, list]) => (list as readonly string[]).includes(command))
          .map(([label]) => label),
      ).toEqual(["pointer"]);
    }
    expect(sitePathAllowed("POST", "/api/app/organizations/org/live-voice/sessions")).toBe(false);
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

  test("control history requires server metadata and never exposes a decision token", () => {
    const title = 'Click once: Laptop · Agenda · button "Aplicar"';
    const message = {
      id: "m1",
      createdAt: "2026-12-11T18:00:05Z",
      author: { type: "agent" },
      body: `Approval request: ${title}`,
    };
    const meta = { approvalId: "id1", bodyCode: "approval_request", bodyParams: { title } };
    const messages = parseMessages({
      messages: [message, { ...message, meta }, { ...message, meta, author: { type: "person" } }],
    });
    expect(messages.map((row) => row.control)).toEqual([
      undefined,
      { action: "click", label: 'Laptop · Agenda · button "Aplicar"' },
      undefined,
    ]);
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

  test("Windows uses the monitor origin at mixed DPI and rejects stale or malformed hits", async () => {
    const physical = { x: 2070, y: -300, width: 300, height: 60 };
    const dip = { x: 2020, y: -200, width: 200, height: 40 };
    const calls: unknown[] = [];
    provideApi({
      screen: {
        dipToScreenPoint(point: Electron.Point) {
          calls.push(point);
          return { x: 2085, y: -285 };
        },
        screenToDipRect(window: unknown, rect: Electron.Rectangle) {
          calls.push([window, rect]);
          return dip;
        },
      } as unknown as Electron.Screen,
    });
    const hit = await hitTestWindows(2030, -190, 31, async (x, y, pid) => {
      calls.push([x, y, pid]);
      return { app: "Editor", rect: physical };
    });
    expect(hit).toEqual({ app: "Editor", rect: dip });
    expect(calls).toEqual([{ x: 2030, y: -190 }, [2085, -285, 31], [null, physical]]);
    for (const rect of [
      { ...physical, x: 2086 },
      { ...physical, height: 15 },
      { ...physical, width: NaN },
    ]) {
      expect(await hitTestWindows(2030, -190, 31, async () => ({ app: "Other", rect }))).toBeNull();
    }
    expect(calls).toHaveLength(6);
    expect(WINDOWS_WORKER_SCRIPT).toContain("AutomationElement]::FromPoint");
    expect(WINDOWS_WORKER_SCRIPT).toContain("[Console]::In.ReadLine()");
  });

  test("Mac hit testing rejects password fields and their children before reading any text", () => {
    for (const secure of ["leaf", "parent"]) {
      const reads: unknown[] = [];
      const released: unknown[] = [];
      const runtime = {
        attrs: { AXSubrole: "subrole", AXParent: "parent" },
        runningApp: () => ({ name: "Test" }),
        copyAttributeValue(element: string, key: string, output: unknown[]) {
          reads.push(key);
          if (key === "parent") output[0] = "parent";
          else if (key === "subrole" && secure === element) output[0] = "AXSecureTextField";
          else return -1;
          return 0;
        },
        cfGetTypeId: () => 1,
        cfStringTypeId: 1,
        cfStringGetCString: (value: string, bytes: Buffer) => !!bytes.write(value),
        cfRelease: (value: unknown) => released.push(value),
      } as unknown as Parameters<typeof readElementSnapshot>[0];
      expect(readElementSnapshot(runtime, "leaf", 21)).toBeNull();
      expect(reads).toEqual(secure === "leaf" ? ["subrole"] : ["subrole", "parent", "subrole"]);
      expect(released).toEqual(secure === "leaf" ? ["AXSecureTextField"] : ["AXSecureTextField", "parent"]);
    }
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
    expect(sitePathAllowed("POST", "/api/app/organizations/org-1234/approvals/card/approve")).toBe(false);
    expect(sitePathAllowed("POST", "/api/app/organizations/org-1234/approvals/card/refuse")).toBe(false);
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
    expect(WINDOW_COMMANDS.pointer).toContain("pointer_review");
    expect(WINDOW_COMMANDS.prefs).not.toContain("pointer_review");
    expect(WINDOW_COMMANDS.pointer).toContain("pointer_transcribe");
    expect(WINDOW_COMMANDS.pointer).toContain("pointer_handoff_notch");
    expect(WINDOW_COMMANDS.pointer).toContain("pointer_paste_reply");
    expect(WINDOW_COMMANDS.pointer).toContain("pointer_create_task");
    expect(WINDOW_COMMANDS.pointer).toContain("pointer_poll");
    expect(APP_EVENTS).toContain("pointer://open");
  });

  test("installShortcuts registers Alt+Space and Alt+Shift+Space and uninstalls cleanly", () => {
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
      expect(registered).toEqual([
        ...new Set([SHORTCUT_QUICK, SHORTCUT_AUTO, pointKey, SHORTCUT_POINT, SHORTCUT_STOP]),
      ]);
      setShortcutsEnabled(false);
      expect(shortcutsEnabled()).toBe(false);
      expect(unregistered).toEqual([...new Set([SHORTCUT_QUICK, SHORTCUT_AUTO, pointKey, SHORTCUT_POINT])]);
      uninstallShortcuts();
      expect(unregistered).toEqual([
        ...new Set([SHORTCUT_QUICK, SHORTCUT_AUTO, pointKey, SHORTCUT_POINT, SHORTCUT_STOP]),
      ]);
    } finally {
      configurePaths(null);
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("workspace selection for automatic voice", () => {
  const places = ["primary", "previous", "offline"].map((server) => ({ server, orgId: "same-id", orgName: "Work" }));
  const agent = (id: string) => ({ id, handle: id, name: id, isRightHand: true });
  const chosen = { server: "previous", orgId: "same-id", agentId: "doug" };
  test("only the chosen server needs to answer before opening the microphone", async () => {
    for (const choice of [null, chosen]) {
      const requested: string[] = [];
      const result = await resolvePointerTargets(places, choice, true, async ({ server }) => {
        requested.push(server);
        if (server === "offline") throw Error("offline");
        return [agent("doug")];
      });
      const expected = choice?.server ?? "primary";
      expect(requested).toEqual([expected]);
      expect(result).toMatchObject({ partial: true, defaultServer: expected, defaultAgentId: "doug" });
    }
  });
  test("a slower preferred workspace wins even after the other accounts respond", async () => {
    const otherStarted = Promise.withResolvers<void>();
    const requests: string[] = [];
    const auto = await resolvePointerTargets(places, chosen, true, async ({ server }) => {
      requests.push(server);
      if (server === "previous") await otherStarted.promise;
      else otherStarted.resolve();
      return [agent("doug")];
    });
    expect(requests).toEqual(["previous", "primary", "offline"]);
    expect(auto.defaultServer).toBe("previous");
  });
  test("a missing agent or offline workspace falls back exactly like the full picker", async () => {
    for (const missing of ["agent", "server"]) {
      const requests: string[] = [];
      const load = async ({ server }: { server: string }) => {
        requests.push(server);
        if (server === "previous" && missing === "server") throw Error("signed out");
        return [agent(server === "previous" ? "another" : "doug")];
      };
      const auto = await resolvePointerTargets(places, chosen, true, load);
      expect(requests.sort()).toEqual(["offline", "previous", "primary"]);
      expect(auto.defaultServer).toBe("primary");
      const full = await resolvePointerTargets(places, chosen, false, load);
      expect(auto).toEqual({ ...full, partial: true, workspaces: full.workspaces.slice(0, 1) });
    }
  });
});
