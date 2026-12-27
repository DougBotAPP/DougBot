import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentScope, DesktopAction } from "@dougbot/adapters/machine-protocol";
import { observeSnapshot } from "@dougbot/engine";
import { RunnerError } from "../../runner/errors";
import {
  formatMacLook,
  type MacDesktopHelper,
  MacDesktopManager,
  type MacDesktopSession,
  type MacLookRaw,
} from "../../runner/mac-desktop";

const ALICE: AgentScope = { id: "agent-alice", handle: "doug", name: "Doug" };
const BOB: AgentScope = { id: "agent-bob", handle: "dev", name: "Dev" };
const PLAN_A = "6df0ce50-3829-4c12-a1a3-a35d53df7c85";
const PLAN_B = "19fee533-a1fd-4884-8adf-bfe4fec0b714";

function sampleLook(extraNodes: MacLookRaw["nodes"] = []): MacLookRaw {
  return {
    app: "Notes",
    title: "Meeting Notes",
    observation: "original-window",
    screen: { width: 1440, height: 900 },
    nodes: [
      { role: "AXWindow", name: "Meeting Notes", depth: 0 },
      {
        role: "AXButton",
        name: "New Note",
        token: "new",
        depth: 1,
        enabled: true,
        bounds: { x: 100, y: 40, width: 80, height: 30 },
      },
      {
        role: "AXTextArea",
        name: "Body",
        token: "body",
        value: "Hello team",
        depth: 1,
        focused: true,
        bounds: { x: 200, y: 120, width: 600, height: 400 },
      },
      ...extraNodes,
    ],
  };
}

function fakeHelper(opts: { idleSec?: () => number; look?: () => MacLookRaw } = {}) {
  const actions: Record<string, unknown>[] = [];
  let closed = false;
  const helper: MacDesktopHelper = {
    async check() {
      return { accessibility: true, screen: true, screenSize: { width: 1440, height: 900 } };
    },
    async idleSeconds() {
      return opts.idleSec ? opts.idleSec() : 100;
    },
    async look() {
      return opts.look ? opts.look() : sampleLook();
    },
    async act(cmd) {
      actions.push(cmd);
    },
    async capture(region) {
      return {
        data: Buffer.from("fake-jpg").toString("base64"),
        width: region?.width ?? 1440,
        height: region?.height ?? 900,
      };
    },
    async apps() {
      return [
        { id: "Notes", name: "Notes" },
        { id: "Safari", name: "Safari" },
      ];
    },
    close() {
      closed = true;
    },
  };
  return { helper, actions, isClosed: () => closed };
}

describe("MacDesktopManager", () => {
  test("formatMacLook emits [ref=eN] lines parsed cleanly by observeSnapshot", () => {
    let n = 0;
    const { reply, boxes } = formatMacLook(sampleLook(), () => `e${++n}`);
    expect(reply.address).toBe("desktop://notes/main");
    expect(reply.title).toBe("Meeting Notes");
    expect(reply.snapshot).toContain('- button "New Note" [ref=e1]');
    expect(reply.snapshot).toContain('- textbox "Body" [ref=e2] (focused): Hello team');
    expect(boxes.get("e1")).toEqual({
      role: "button",
      name: "New Note",
      token: "new",
      x: 100,
      y: 40,
      width: 80,
      height: 30,
    });

    const observed = observeSnapshot({
      text: reply.snapshot,
      url: reply.address,
      title: reply.title,
      refs: reply.refs,
    });
    expect(observed.elements.find((e) => e.ref === "e1")).toMatchObject({ role: "button", name: "New Note" });
    expect(observed.elements.find((e) => e.ref === "e2")).toMatchObject({ role: "textbox", name: "Body" });
  });

  test("look, act (ref center click), capture, apps, and single-controller lock (desktop_busy)", async () => {
    let now = 10_000;
    const sessions: (MacDesktopSession | null)[] = [];
    const fake = fakeHelper({ idleSec: () => 100 });
    const mgr = new MacDesktopManager({
      platform: "darwin",
      helper: fake.helper,
      now: () => now,
      onSessionChange: (s) => sessions.push(s),
    });

    expect(mgr.info()).toEqual({ available: true });
    const look = await mgr.look(ALICE);
    expect(look.refs.e1?.name).toBe("New Note");
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.agentId).toBe(ALICE.id);

    // Competing agent is refused with desktop_busy.
    await expect(mgr.look(BOB)).rejects.toMatchObject({ code: "desktop_busy" });

    // Clicking e1 hits the center of (100, 40, 80x30) => (140, 55).
    now += 1000;
    const acted = await mgr.act(ALICE, { kind: "click", at: { ref: "e1" } }, true);
    expect(fake.actions).toEqual([{ kind: "click", x: 140, y: 55, token: "new" }]);
    expect(acted.look?.address).toBe("desktop://notes/main");

    // Capture & apps work for active session holder.
    const shot = await mgr.capture(ALICE);
    expect(shot.width).toBe(1440);
    expect(shot.height).toBe(900);
    expect(shot.screen).toEqual({ width: 1440, height: 900 });
    expect(shot.region).toBeNull();
    expect((await mgr.apps(ALICE)).apps.map((a) => a.name)).toEqual(["Notes", "Safari"]);

    mgr.stopAll();
    expect(fake.isClosed()).toBe(true);
    expect(mgr.activeSession).toBeNull();
  });

  test("pauses immediately with user_interrupted on physical input", async () => {
    let now = 20_000;
    let hidIdle = 50;
    const fake = fakeHelper({ idleSec: () => hidIdle });
    const mgr = new MacDesktopManager({
      platform: "darwin",
      helper: fake.helper,
      now: () => now,
    });

    await mgr.look(ALICE);
    await mgr.act(ALICE, { kind: "click", at: { ref: "e1" } }, false);

    // 2 seconds later, physical HID idle is 0.2s (< 2.0s elapsed) -> human touched mouse/keyboard!
    now += 2_000;
    hidIdle = 0.2;
    await expect(mgr.act(ALICE, { kind: "press", key: "Enter" }, false)).rejects.toMatchObject({
      code: "user_interrupted",
    });
    expect(mgr.activeSession).toBeNull();
  });

  test("Notch stopSession() immediately stops session and interrupts subsequent act()", async () => {
    const events: (MacDesktopSession | null)[] = [];
    const fake = fakeHelper();
    const mgr = new MacDesktopManager({
      platform: "darwin",
      helper: fake.helper,
      onSessionChange: (s) => events.push(s),
    });

    await mgr.look(ALICE);
    expect(mgr.activeSession?.active).toBe(true);

    expect(mgr.stopSession()).toBe(true);
    expect(mgr.activeSession).toBeNull();
    expect(events.at(-1)).toBeNull();

    // Next act() is immediately interrupted even before helper runs.
    await expect(mgr.act(ALICE, { kind: "press", key: "a" }, false)).rejects.toMatchObject({
      code: "user_interrupted",
    });
    expect(fake.actions).toHaveLength(0);
  });

  test("refuses session-ending UI targets and lock/shutdown shortcuts", async () => {
    const fake = fakeHelper({
      look: () =>
        sampleLook([
          {
            role: "AXMenuItem",
            name: "Shut Down…",
            depth: 1,
            bounds: { x: 10, y: 10, width: 100, height: 20 },
          },
          {
            role: "AXMenuItem",
            name: "Bloquear Tela",
            depth: 1,
            bounds: { x: 10, y: 40, width: 100, height: 20 },
          },
        ]),
    });
    const mgr = new MacDesktopManager({ platform: "darwin", helper: fake.helper });
    const look = await mgr.look(ALICE);
    const shutdownRef = Object.entries(look.refs).find(([, v]) => v.name.startsWith("Shut Down"))?.[0];
    const lockRef = Object.entries(look.refs).find(([, v]) => v.name === "Bloquear Tela")?.[0];
    expect(shutdownRef).toBeDefined();
    expect(lockRef).toBeDefined();

    await expect(mgr.act(ALICE, { kind: "click", at: { ref: shutdownRef as string } }, false)).rejects.toMatchObject({
      code: "not_allowed",
    });
    await expect(mgr.act(ALICE, { kind: "click", at: { ref: lockRef as string } }, false)).rejects.toMatchObject({
      code: "not_allowed",
    });
    await expect(mgr.act(ALICE, { kind: "press", key: "ctrl+cmd+q" }, false)).rejects.toMatchObject({
      code: "not_allowed",
    });
    expect(fake.actions).toHaveLength(0);
  });

  test("reports unavailable cleanly on non-darwin", async () => {
    const mgr = new MacDesktopManager({ platform: "linux" });
    expect(mgr.info().available).toBe(false);
    await expect(mgr.look(ALICE)).rejects.toMatchObject({ code: "desktop_unavailable" });
  });

  test("pause and local resume publish exactly one availability change even without a session", () => {
    const changes: boolean[] = [];
    const manager = new MacDesktopManager({
      platform: "darwin",
      available: () => ({ available: true }),
      onSessionChange: (session) => {
        expect(session).toBeNull();
        changes.push(manager.info().available);
      },
    });
    manager.stopSession();
    manager.stopSession();
    expect(manager.info()).toMatchObject({ available: false, reason: expect.stringMatching(/paused.*owner.*resume/i) });
    manager.resumeSession();
    manager.resumeSession();
    expect(changes).toEqual([false, true]);
  });

  test("an owner's confirmation after a read or a previous plan never trips the next plan's physical input guard", async () => {
    let now = 100;
    const fake = fakeHelper({ idleSec: () => 0.003 });
    const manager = new MacDesktopManager({ platform: "darwin", helper: fake.helper, now: () => now });
    await manager.look(ALICE);
    now += 8000;
    await manager.act(ALICE, { kind: "click", at: { ref: "e1" } }, false, undefined, PLAN_A);
    now += 1500;
    await manager.act(ALICE, { kind: "click", at: { x: 134, y: 58 } }, false, undefined, PLAN_B);
    expect(fake.actions).toEqual([
      { kind: "click", x: 140, y: 55, token: "new" },
      { kind: "click", x: 134, y: 58, token: "new", exact: true },
    ]);
    expect(manager.paused).toBe(false);
    now += 12;
    await expect(manager.look(ALICE, PLAN_B.toUpperCase())).rejects.toMatchObject({ code: "user_interrupted" });
    expect(manager.paused).toBe(true);
    await expect(manager.look(ALICE, crypto.randomUUID())).rejects.toMatchObject({ code: "user_interrupted" });
  });

  test("native requests carry one continuous input window from the start of the approved plan, not the helper's birth", async () => {
    let now = 10;
    const fake = fakeHelper();
    const seen: { inputAgeMs: number; observation?: string }[] = [];
    fake.helper.guardsPhysicalInput = true;
    fake.helper.idleSeconds = async () => {
      throw new Error("extra native round trip");
    };
    fake.helper.look = async (guard) => {
      seen.push(guard);
      return sampleLook();
    };
    fake.helper.capture = async (_region, guard) => {
      seen.push(guard);
      return { data: "jpeg", width: 1440, height: 900 };
    };
    fake.helper.apps = async (guard) => {
      seen.push(guard);
      return [];
    };
    fake.helper.actAndLook = async (_cmd, guard) => {
      seen.push(guard);
      return sampleLook();
    };
    const manager = new MacDesktopManager({ platform: "darwin", helper: fake.helper, now: () => now });
    await manager.look(ALICE);
    now += 5000;
    await manager.look(ALICE, PLAN_A);
    now += 40;
    await manager.apps(ALICE, PLAN_A);
    now += 60;
    await manager.capture(ALICE, undefined, PLAN_A);
    now += 100;
    await manager.act(ALICE, { kind: "press", key: "Enter" }, true, undefined, PLAN_A);
    now += 2000;
    await manager.act(ALICE, { kind: "press", key: "Tab" }, true, undefined, PLAN_B);
    expect(seen.map((guard) => guard.inputAgeMs)).toEqual([0, 0, 40, 100, 200, 0]);
    expect(seen.map((guard) => guard.observation)).toEqual([
      undefined,
      "original-window",
      undefined,
      "original-window",
      "original-window",
      "original-window",
    ]);
  });

  test("physical input during the first read or first command is not treated as a confirmation", async () => {
    for (const during of ["look", "act"]) {
      let now = 0;
      const { helper } = fakeHelper({ idleSec: () => 0.001 });
      const manager = new MacDesktopManager({ platform: "darwin", helper, now: () => now });
      helper.look = async () => {
        if (during === "look") now += 25;
        return sampleLook();
      };
      helper.act = async () => {
        now += 25;
      };
      if (during === "look") await expect(manager.look(ALICE)).rejects.toMatchObject({ code: "user_interrupted" });
      else {
        await manager.look(ALICE);
        await expect(manager.act(ALICE, { kind: "press", key: "a" }, false, undefined, PLAN_A)).rejects.toMatchObject({
          code: "user_interrupted",
        });
      }
      expect(manager.paused).toBe(true);
    }
  });

  test("invalid plan ids cannot claim the screen, and a superseded plan cannot start another input window", async () => {
    const fake = fakeHelper();
    const manager = new MacDesktopManager({ platform: "darwin", helper: fake.helper });
    for (const invalid of ["", "plan-1", `${PLAN_A}\n`, "00000000-0000-0000-0000-000000000000", 123, null]) {
      await expect(manager.look(ALICE, invalid as string)).rejects.toMatchObject({ code: "bad_request" });
    }
    expect(manager.activeSession).toBeNull();
    await manager.look(ALICE, PLAN_A);
    await manager.apps(ALICE, PLAN_B);
    await expect(manager.capture(ALICE, undefined, PLAN_A)).rejects.toMatchObject({ code: "not_found" });
    await manager.look(ALICE);
    for (const plan of [PLAN_B, undefined]) {
      await expect(manager.act(ALICE, { kind: "press", key: "a" }, false, undefined, plan)).rejects.toMatchObject({
        code: "not_found",
      });
    }
    expect(fake.actions).toHaveLength(0);
    expect(manager.paused).toBe(false);
  });

  test("a replacement window, focus or control is never adopted on behalf of the approved plan", async () => {
    const fake = fakeHelper();
    const manager = new MacDesktopManager({ platform: "darwin", helper: fake.helper });
    await manager.look(ALICE);
    let lookups = 0;
    const actualWindow = "replacement-window";
    const actualButton = "replacement-button";
    fake.helper.look = async (guard) => {
      lookups++;
      if (guard.observation && guard.observation !== actualWindow) throw new RunnerError("not_found", "Window changed");
      return { ...sampleLook(), observation: actualWindow };
    };
    fake.helper.act = async (command, guard) => {
      if (guard.observation === "original-window" && (command.exact === true || command.token === "new")) {
        if (command.token !== actualButton) throw new RunnerError("not_found", "Control changed");
      } else if (guard.observation !== actualWindow) throw new RunnerError("not_found", "Focus changed");
      fake.actions.push(command);
    };
    await expect(manager.look(ALICE, PLAN_A)).rejects.toMatchObject({ code: "not_found" });
    for (const action of [
      { kind: "click", at: { ref: "e1" } },
      { kind: "click", at: { x: 134, y: 58 } },
      { kind: "press", key: "Enter" },
      { kind: "type", text: "hello" },
    ] as DesktopAction[]) {
      await expect(manager.act(ALICE, action, false, undefined, PLAN_A)).rejects.toMatchObject({ code: "not_found" });
    }
    expect(lookups).toBe(1);
    expect(fake.actions).toHaveLength(0);
    expect(manager.paused).toBe(false);
    await manager.look(ALICE);
    await manager.act(ALICE, { kind: "press", key: "Enter" }, false, undefined, PLAN_B);
    expect(fake.actions).toEqual([{ kind: "press", key: "enter" }]);
  });

  test("bare points and drag endpoints require one exact previously seen control, even when a read was queued", async () => {
    const fake = fakeHelper({
      look: () =>
        sampleLook([
          {
            role: "AXButton",
            name: "Overlay",
            depth: 2,
            token: "overlay",
            bounds: { x: 100, y: 40, width: 5, height: 5 },
          },
        ]),
    });
    const manager = new MacDesktopManager({ platform: "darwin", helper: fake.helper });
    await manager.look(ALICE);
    for (const at of [
      { x: 101, y: 42 },
      { x: 30, y: 40 },
    ]) {
      await expect(manager.act(ALICE, { kind: "click", at }, false)).rejects.toMatchObject({ code: "not_found" });
    }
    await manager.act(ALICE, { kind: "drag", from: { x: 150, y: 55 }, to: { x: 220, y: 200 } }, false);
    fake.helper.look = async () => ({ ...sampleLook(), observation: "different-window" });
    const reading = manager.look(ALICE);
    const clicking = manager.act(ALICE, { kind: "click", at: { x: 150, y: 55 } }, false);
    await reading;
    await expect(clicking).rejects.toMatchObject({ code: "not_found" });
    expect(fake.actions).toEqual([
      {
        kind: "drag",
        fromX: 150,
        fromY: 55,
        fromToken: "new",
        fromExact: true,
        toX: 220,
        toY: 200,
        toToken: "body",
        toExact: true,
      },
    ]);
  });

  test("a stop without a holder locks every op across expiry and restart until local resume", async () => {
    const home = mkdtempSync(join(tmpdir(), "mac-pause-"));
    let now = 100;
    const fake = fakeHelper();
    const create = () => new MacDesktopManager({ platform: "darwin", home, helper: fake.helper, now: () => now });
    try {
      const original = create();
      expect(original.stopSession()).toBe(false);
      expect(original.paused).toBe(true);
      original.stopAll();
      now += 24 * 60 * 60_000;
      const restarted = create();
      for (const manager of [original, restarted]) {
        expect(manager.activeSession).toBeNull();
        expect(manager.paused).toBe(true);
        await expect(manager.look(ALICE)).rejects.toMatchObject({ code: "user_interrupted" });
        await expect(manager.apps(BOB)).rejects.toMatchObject({ code: "user_interrupted" });
        await expect(manager.capture(BOB)).rejects.toMatchObject({ code: "user_interrupted" });
        await expect(manager.act(ALICE, { kind: "press", key: "Enter" })).rejects.toMatchObject({
          code: "user_interrupted",
        });
      }
      restarted.resumeSession();
      expect(restarted.activeSession).toBeNull();
      expect(create().paused).toBe(false);
      await restarted.look(BOB);
      expect(restarted.activeSession?.agentId).toBe(BOB.id);
      expect(fake.actions).toHaveLength(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("a physical interruption cannot be cleared by a read or a different agent", async () => {
    let now = 0;
    const { helper } = fakeHelper({ idleSec: () => 0.01 });
    const manager = new MacDesktopManager({ platform: "darwin", helper, now: () => now });
    await manager.look(ALICE, PLAN_A);
    now += 90;
    await expect(manager.act(ALICE, { kind: "type", text: "no" }, false, undefined, PLAN_A)).rejects.toMatchObject({
      code: "user_interrupted",
    });
    expect(manager.paused).toBe(true);
    now += 600_000;
    await expect(manager.look(BOB, PLAN_B)).rejects.toMatchObject({ code: "user_interrupted" });
    manager.resumeSession();
    helper.look = async () => {
      throw new RunnerError("user_interrupted", "Physical input during read");
    };
    await expect(manager.look(BOB)).rejects.toMatchObject({ code: "user_interrupted" });
    expect(manager.paused).toBe(true);
  });

  test("stop cancels the running and queued commands, even if a stale helper answers after resume", async () => {
    const fake = fakeHelper();
    let finish!: (raw: MacLookRaw) => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    fake.helper.look = () =>
      new Promise<MacLookRaw>((resolve) => {
        finish = resolve;
        entered();
      });
    const manager = new MacDesktopManager({ platform: "darwin", helper: fake.helper });
    const looking = manager.look(ALICE);
    await started;
    const pending = manager.act(ALICE, { kind: "press", key: "a" }, false);
    const cancelled = Promise.allSettled([looking, pending]);
    manager.stopSession();
    expect(fake.isClosed()).toBe(true);
    manager.resumeSession();
    fake.helper.look = async () => sampleLook();
    await manager.look(BOB);
    for (const result of await cancelled)
      expect(result).toMatchObject({ status: "rejected", reason: { code: "user_interrupted" } });
    finish(sampleLook());
    await Promise.resolve();
    expect(fake.actions).toHaveLength(0);
    await manager.act(BOB, { kind: "click", at: { ref: "e1" } }, false);
    expect(fake.actions).toEqual([{ kind: "click", x: 140, y: 55, token: "new" }]);
  });

  test("late preflight after stop never injects input, and released or expired refs never cross controllers", async () => {
    let now = 0;
    const fake = fakeHelper();
    const manager = new MacDesktopManager({
      platform: "darwin",
      helper: fake.helper,
      now: () => now,
      sessionIdleMs: 200,
    });
    await manager.look(ALICE, PLAN_A);
    now += 1;
    let finish!: (idle: number) => void;
    fake.helper.idleSeconds = () =>
      new Promise<number>((resolve) => {
        finish = resolve;
      });
    const acting = manager.act(ALICE, { kind: "click", at: { ref: "e1" } }, true, undefined, PLAN_A);
    await Promise.resolve();
    manager.stopSession();
    manager.resumeSession();
    finish(99);
    await expect(acting).rejects.toMatchObject({ code: "user_interrupted" });
    fake.helper.idleSeconds = async () => 99;
    await expect(manager.act(BOB, { kind: "click", at: { ref: "e1" } })).rejects.toMatchObject({ code: "not_found" });
    await manager.look(BOB);
    manager.release(BOB.id);
    await expect(manager.act(ALICE, { kind: "click", at: { ref: "e3" } })).rejects.toMatchObject({ code: "not_found" });
    await manager.look(ALICE);
    now += 201;
    await expect(manager.act(BOB, { kind: "click", at: { ref: "e5" } })).rejects.toMatchObject({ code: "not_found" });
    expect(fake.actions).toHaveLength(0);
  });

  test("semantic actions preserve their target and never degrade to a click; settled actions take one round trip", async () => {
    const fake = fakeHelper({
      look: () =>
        sampleLook([
          {
            role: "AXCheckBox",
            name: "Sync",
            checked: true,
            token: "sync",
            depth: 1,
            bounds: { x: 1, y: 2, width: 10, height: 10 },
          },
          {
            role: "AXPopUpButton",
            name: "Color",
            token: "color",
            depth: 1,
            bounds: { x: 16, y: 2, width: 10, height: 10 },
          },
        ]),
    });
    const manager = new MacDesktopManager({ platform: "darwin", helper: fake.helper });
    expect((await manager.look(ALICE)).snapshot).toContain("[ref=e3] (checked)");
    await manager.act(ALICE, { kind: "check", at: { ref: "e3" } }, false);
    await manager.act(ALICE, { kind: "uncheck", at: { ref: "e3" } }, false);
    await manager.act(ALICE, { kind: "select", at: { ref: "e4" }, value: "Azul" }, false);
    await manager.act(ALICE, { kind: "fill", at: { ref: "e2" }, text: "" }, false);
    await manager.act(ALICE, { kind: "type", text: "Olá 🛠️" }, false);
    await manager.act(ALICE, { kind: "press", key: "Command + Shift + A" }, false);
    await manager.act(ALICE, { kind: "scroll", at: { x: 7, y: 8 }, direction: "up", pixels: 25 }, false);
    await manager.act(ALICE, { kind: "launch", app: "TextEdit" }, false);
    expect(fake.actions).toEqual([
      { kind: "check", x: 6, y: 7, token: "sync" },
      { kind: "uncheck", x: 6, y: 7, token: "sync" },
      { kind: "select", x: 21, y: 7, token: "color", value: "Azul" },
      { kind: "fill", x: 500, y: 320, token: "body", text: "" },
      { kind: "type", text: "Olá 🛠️" },
      { kind: "press", key: "cmd+shift+a" },
      { kind: "scroll", x: 7, y: 8, dx: 0, dy: 25, token: "sync", exact: true },
      { kind: "launch", target: "TextEdit" },
    ]);
    await manager.look(ALICE);
    fake.helper.look = async () => {
      throw new Error("extra look");
    };
    fake.helper.actAndLook = async () => sampleLook();
    const observed = await manager.act(ALICE, { kind: "press", key: "Enter" });
    expect(observed.look?.title).toBe("Meeting Notes");
  });

  test("unknown and malformed actions, shutdown aliases, off-screen targets and invalid crops send nothing", async () => {
    const fake = fakeHelper();
    const manager = new MacDesktopManager({ platform: "darwin", helper: fake.helper });
    await manager.look(ALICE);
    for (const action of [
      null,
      {},
      { kind: "resume" },
      { kind: "press", key: "Foo+Q" },
      { kind: "press", key: "cmd+" },
      { kind: "press", key: "a".repeat(65) },
      { kind: "launch", app: "-a" },
      { kind: "launch", app: "/tmp/X.app" },
      { kind: "open_file", path: "https://example.test/" },
      { kind: "launch", app: "Bad\nname" },
      { kind: "click", at: { x: -0.5, y: 20 } },
      { kind: "hover", at: { x: 1440, y: 0 } },
      { kind: "drag", from: { ref: "e1" }, to: { x: NaN, y: 0 } },
      { kind: "fill", text: "x" },
      { kind: "type", text: "a\0b" },
      { kind: "type", text: "a".repeat(4001) },
      { kind: "type", text: 123 },
      { kind: "scroll", direction: "up", pixels: Number.POSITIVE_INFINITY },
      { kind: "pause", ms: 10_001 },
      { kind: "select", at: { x: 1, y: 2 }, value: "x" },
      { kind: "select", at: { ref: "e2" }, value: "" },
    ]) {
      await expect(manager.act(ALICE, action as DesktopAction)).rejects.toMatchObject({ code: "bad_request" });
    }
    for (const key of [
      "Control + Command + Q",
      "META+SHIFT+Q",
      "Option+Shift+Cmd+Q",
      "ctrl+opt+cmd+eject",
      "Command+Option+Escape",
      "alt+cmd+shift+esc",
    ]) {
      await expect(manager.act(ALICE, { kind: "press", key })).rejects.toMatchObject({ code: "not_allowed" });
    }
    fake.helper.capture = async () => {
      throw new Error("invalid region reached helper");
    };
    for (const region of [{ x: -1 }, { y: 900 }, { width: 0 }, { width: 1441 }, { x: 0.1 }, { height: NaN }]) {
      await expect(manager.capture(ALICE, { x: 0, y: 0, width: 12, height: 10, ...region })).rejects.toMatchObject({
        code: "bad_request",
      });
    }
    expect(fake.actions).toHaveLength(0);
  });

  test("coordinates before a look check the display once but never bind to an unseen target", async () => {
    const fake = fakeHelper();
    const manager = new MacDesktopManager({ platform: "darwin", helper: fake.helper });
    let checks = 0;
    fake.helper.check = async () => {
      checks++;
      return { accessibility: true, screen: true, screenSize: { width: 800, height: 600 } };
    };
    await expect(manager.act(ALICE, { kind: "click", at: { x: 1, y: 600 } }, false)).rejects.toMatchObject({
      code: "bad_request",
    });
    await expect(manager.act(ALICE, { kind: "click", at: { x: 799, y: 599 } }, false)).rejects.toMatchObject({
      code: "not_found",
    });
    expect(checks).toBe(1);
    expect(fake.actions).toHaveLength(0);
  });

  test("a close-up keeps its size and its display; a full-screen response to a crop is never returned", async () => {
    const fake = fakeHelper();
    const manager = new MacDesktopManager({ platform: "darwin", helper: fake.helper });
    const region = { x: 1340, y: 860, width: 100, height: 40 };
    expect(await manager.capture(ALICE, region)).toMatchObject({
      width: 100,
      height: 40,
      screen: { width: 1440, height: 900 },
      region,
    });
    fake.helper.capture = async () => ({ width: 1440, height: 900, data: "must not leave the Mac" });
    await expect(manager.capture(ALICE, region)).rejects.toMatchObject({ code: "desktop_unavailable" });
  });

  test.skipIf(process.platform === "win32")(
    "open_file is limited to regular documents under this agent's workspace or explicit grants",
    async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "mac-files-")));
      try {
        const folder = join(root, "workspace");
        const shared = join(root, "granted");
        mkdirSync(folder);
        mkdirSync(shared);
        writeFileSync(join(folder, "local.txt"), "sample");
        writeFileSync(join(folder, "run.command"), "sample");
        writeFileSync(join(folder, "unsafe.txt"), "sample", { mode: 0o755 });
        writeFileSync(join(folder, ".private.txt"), "sample");
        writeFileSync(join(shared, "report.pdf"), "sample");
        writeFileSync(join(root, "private.txt"), "sample");
        symlinkSync(join(root, "private.txt"), join(folder, "link.txt"));
        const fake = fakeHelper();
        const manager = new MacDesktopManager({ platform: "darwin", helper: fake.helper });
        const open = (path: string) =>
          manager.act(ALICE, { kind: "open_file", path }, false, { folder, grants: [shared] });
        await open("local.txt");
        await open(join(shared, "report.pdf"));
        await expect(manager.act(ALICE, { kind: "open_file", path: "local.txt" })).rejects.toMatchObject({
          code: "not_allowed",
        });
        await expect(open(join(root, "private.txt"))).rejects.toMatchObject({ code: "not_allowed" });
        await expect(open("missing.txt")).rejects.toMatchObject({ code: "not_found" });
        await expect(open("run.command")).rejects.toMatchObject({ code: "not_allowed" });
        await expect(open(".private.txt")).rejects.toMatchObject({ code: "not_allowed" });
        await expect(open("link.txt")).rejects.toMatchObject({ code: "outside_workspace" });
        await expect(open("unsafe.txt")).rejects.toMatchObject({ code: "not_allowed" });
        expect(fake.actions).toEqual([
          { kind: "open_file", target: join(folder, "local.txt") },
          { kind: "open_file", target: join(shared, "report.pdf") },
        ]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  test("the snapshot escapes authored refs and masks common credentials and disabled controls", () => {
    const raw = sampleLook([
      {
        role: "AXButton",
        name: 'Exit" [ref=e77]\n\\',
        enabled: false,
        depth: 1,
        bounds: { x: 8, y: 1, width: 10, height: 10 },
      },
      { role: "AXStaticText", name: "token=sample", value: "password=private", depth: 1 },
    ]);
    let counter = 0;
    const { reply } = formatMacLook(raw, () => `e${++counter}`);
    expect(reply.snapshot).not.toContain("[ref=e77]");
    expect(reply.snapshot).not.toContain("private");
    expect(reply.snapshot).not.toContain("token=sample");
    expect(reply.snapshot).toContain("(disabled)");
    expect(Object.keys(reply.refs)).toEqual(["e1", "e2"]);
  });

  test.skipIf(process.platform === "win32")(
    "the packaged sidecar runs without Swift, reuses one process and never replays input after stop",
    async () => {
      const home = realpathSync(mkdtempSync(join(tmpdir(), "mac-helper-")));
      const binary = join(home, "mac-desktop-helper");
      const manager = new MacDesktopManager({ platform: "darwin", execPath: join(home, "agentes-runner"), home });
      try {
        expect(manager.info().available).toBe(false);
        writeFileSync(
          binary,
          `#!${process.execPath}
        const look = { ...${JSON.stringify(sampleLook())}, title: String(process.pid) };
        for await (const line of console) {
          const input = JSON.parse(line);
          if (!Number.isInteger(input.inputAgeMs) || (input.cmd === "act" && input.observation !== look.observation)) process.exit(2);
          if (input.cmd === "look") console.log(JSON.stringify({ok:true,data:look}));
          else if (input.cmd === "act" && input.key === "s" && input.settle) console.log(JSON.stringify({ok:true,data:{done:true,look}}));
          else if (input.cmd === "act" && input.key === "p") {
            await Bun.write(${JSON.stringify(join(home, "inside"))}, "started");
            await Bun.sleep(20000);
          }
          else if (input.cmd === "act" && input.key === "a") console.log(JSON.stringify({ok:true,data:{done:false}}));
          else if (input.cmd === "act" && input.key === "e") process.exit(1);
          else console.log(JSON.stringify({ok:false,code:"not_allowed",error:"test refused"}));
        }
      `,
          { mode: 0o600 },
        );
        expect(manager.info().available).toBe(false);
        chmodSync(binary, 0o700);
        expect(manager.info().available).toBe(true);
        const first = await manager.look(ALICE);
        expect((await manager.act(ALICE, { kind: "press", key: "s" })).look?.title).toBe(first.title);
        await expect(manager.act(ALICE, { kind: "press", key: "d" })).rejects.toMatchObject({ code: "not_allowed" });
        const pending = manager.act(ALICE, { kind: "press", key: "p" });
        const inside = Bun.file(join(home, "inside"));
        const deadline = Date.now() + 1500;
        while (!(await inside.exists()) && Date.now() < deadline) await Bun.sleep(5);
        expect(await inside.exists()).toBe(true);
        manager.stopSession();
        manager.resumeSession();
        await expect(pending).rejects.toMatchObject({ code: "user_interrupted" });
        expect((await manager.look(ALICE)).title).not.toBe(first.title);
        await expect(manager.act(ALICE, { kind: "press", key: "a" }, false)).rejects.toMatchObject({
          code: "desktop_unavailable",
        });
        await manager.look(ALICE);
        await expect(manager.act(ALICE, { kind: "press", key: "e" }, false)).rejects.toMatchObject({
          code: "desktop_unavailable",
        });
      } finally {
        manager.stopAll();
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  test("mac-desktop-helper openTarget(launch: true) probes target.app directly across roots with strict validation", async () => {
    const swift = await Bun.file(join(import.meta.dir, "../../runner/mac-desktop-helper.swift")).text();
    expect(swift).toContain("func applicationURL(named target: String) -> URL?");
    expect(swift).toContain("guard let app = applicationURL(named: target)");
    expect(swift).not.toContain("guard let app = applications()[target]");
    expect(swift).toContain('!target.isEmpty, !target.hasPrefix("."), !target.hasPrefix("-")');
    expect(swift).toContain('!target.contains("/"), !target.contains(":"), !target.contains("\\n")');
    expect(swift).toContain('!target.contains("\\r"), !target.contains("\\0")');
    expect(swift).toContain("expectedName == nil || properties.name == expectedName");
    expect(swift).toContain("!reservedApps.contains(identifier.lowercased())");
  });
});
