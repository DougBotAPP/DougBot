import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statfsSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  AGENT_DESKTOP_SHA256,
  type AppsRunReply,
  agentDesktopUrl,
  MACHINE_OPS,
  parseRunnerFrame,
} from "@dougbot/adapters/machine-protocol";
import {
  APPS_STOP_MS,
  AppControl,
  type AppControlOptions,
  agentDesktopTarget,
  parseEnvelope,
  unpackTarGzCommand,
} from "../../runner/apps";
import { controlFrame, LinuxAppIdentity, nativeControls } from "../../runner/linux-app-identity";
import { errorCode, loggedCalls, removeDirs, tempDir, waitFor } from "./helpers";

const dirs: string[] = [];
afterEach(() => removeDirs(dirs));

const FAKE = path.join(import.meta.dir, "fake-agent-desktop.mjs");
const dev = { id: "01a142cb-489d-7000-87a3-efb5adb382ca", handle: "dev" };
const ops = { id: "9f00aa11-0000-7000-8000-000000000000", handle: "ops" };

interface Logged {
  pid: number;
  args: string[];
  stdin: string;
  home: string | null;
}

function exited(pid: number) {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

function setup(state: Record<string, unknown> = {}, opts: Partial<AppControlOptions> = {}) {
  const home = tempDir("apps-");
  dirs.push(home);
  const log = path.join(home, "log.jsonl");
  const stateFile = path.join(home, "state.json");
  writeFileSync(stateFile, JSON.stringify(state));
  const needs: string[] = [];
  let changes = 0;
  let now = 1_000_000;
  const apps = new AppControl({
    home,
    log: () => {},
    command: [process.execPath, FAKE],
    platform: "darwin",
    needs: (p, trigger, agentId) => needs.push(`${p} ${trigger} ${agentId}`),
    onChange: () => changes++,
    now: () => now,
    ...opts,
    env: { ...(opts.env ?? process.env), FAKE_AD_LOG: log, FAKE_AD_STATE: stateFile },
  });
  const calls = () => loggedCalls<Logged>(log);
  return {
    apps,
    home,
    needs,
    calls,
    changes: () => changes,
    later: (ms: number) => {
      now += ms;
    },
    setState: (s: Record<string, unknown>) => writeFileSync(stateFile, JSON.stringify(s)),
  };
}

const ok = (r: AppsRunReply) => {
  if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r.data as Record<string, unknown>;
};

describe("the person's apps through agent-desktop (ADR 0258)", () => {
  test.skipIf(process.platform !== "linux")(
    "shared and redirected runtime directories use the runner home",
    async () => {
      const root = tempDir("runtime-");
      dirs.push(root);
      const link = path.join(root, "redirect");
      symlinkSync(root, link);
      for (const runtime of [link, root]) {
        if (runtime === root) chmodSync(root, 0o755);
        const fixture = setup({}, { platform: "linux", env: { DISPLAY: ":99", XDG_RUNTIME_DIR: runtime } });
        ok(await fixture.apps.run(dev, { command: "list-apps", args: [] }));
        expect(fixture.calls()[0]?.home).toBe(path.join(fixture.home, "apps", dev.id));
        fixture.apps.stopAll();
      }
    },
  );

  test.skipIf(
    process.platform !== "linux" ||
      !existsSync("/dev/shm") ||
      statfsSync("/dev/shm").type !== 0x01021994 ||
      statfsSync("/dev/shm").bavail * statfsSync("/dev/shm").bsize < 80 * 1024 * 1024,
  )("private runtime references survive concurrent commands, stay per agent and are cleaned on Stop", async () => {
    const root = mkdtempSync("/dev/shm/doug-test-");
    dirs.push(root);
    const fixture = setup({}, { platform: "linux", env: { DISPLAY: ":99", XDG_RUNTIME_DIR: root } });
    const list = { command: "list-apps", args: [] };
    await Promise.all([fixture.apps.run(dev, list), fixture.apps.run(dev, list)]);
    ok(await fixture.apps.run(ops, list));
    const [first, again, other] = fixture.calls().map((call) => call.home);
    if (!first || !other) throw new Error("Missing driver state");
    expect(path.dirname(first)).toBe(root);
    expect(statSync(first).mode & 0o777).toBe(0o700);
    expect(again).toBe(first);
    expect(other).not.toBe(first);
    fixture.apps.stop(dev.id);
    await waitFor(() => !existsSync(first));
    expect(existsSync(other)).toBe(true);
    fixture.apps.stopAll();
    await waitFor(() => !existsSync(other));
    ok(await fixture.apps.run(ops, list));
    const fresh = fixture.calls().at(-1)?.home;
    if (!fresh) throw new Error("Missing resumed driver state");
    expect(fresh).not.toBe(other);
    fixture.setState({ delay: 10000 });
    const pending = errorCode(() => fixture.apps.run(ops, list));
    await waitFor(() => fixture.calls().length === 5);
    fixture.apps.stopAll();
    expect(await pending).toBe("not_allowed");
    await waitFor(() => !existsSync(fresh));
  });
  test("native controls retain only bounded paths, roles, label digests and driver references", () => {
    const button = { role: "button", name: "Confidential", ref_id: "@s1:e1", value: "Private" };
    const tree = {
      children: [{ role: "textfield", name: "Subject", value: "Draft", ref_id: "@s1:e2" }, { children: [button] }],
    };
    const controls = nativeControls(tree);
    expect(controls).toEqual([
      {
        path: [1, 0],
        role: "button",
        digest: createHash("sha256").update(button.name).digest("hex"),
        ref: button.ref_id,
      },
      { path: [0], role: "textfield", digest: createHash("sha256").update("Subject").digest("hex"), ref: "@s1:e2" },
    ]);
    const crowded = nativeControls({ children: [...Array(24).fill(tree.children[0]), button] });
    expect(crowded).toHaveLength(24);
    expect(crowded[0]?.ref).toBe(button.ref_id);
    expect(nativeControls({ ...button, role: "password" })).toEqual([]);
    expect(nativeControls({ children: Array(150).fill(button) })).toHaveLength(24);
    expect(nativeControls({ children: [...Array(140).fill({}), button] })).toEqual([]);
    expect(nativeControls({ children: [{ ...button, name: "x".repeat(121) }] })).toEqual([]);
    const withExact = nativeControls(
      tree,
      new Map([
        ["@s1:e1", [0, 6]],
        ["@s1:e2", Array(11).fill(0)],
      ]),
    );
    expect(withExact.map((control) => [control.ref, control.path])).toEqual([
      ["@s1:e1", [0, 6]],
      ["@s1:e2", [0]],
    ]);
  });

  test("native navigation needs an exact driver path and an actionable navigation button", () => {
    const button = { role: "button", name: "Pesquisar", ref_id: "@s1:e1", available_actions: ["Click"] };
    const paths = new Map([[button.ref_id, [0, 3]]]);
    expect(nativeControls(button, paths, true)[0]?.navigation).toBe(true);
    expect(nativeControls(button, paths)[0]?.navigation).toBeUndefined();
    expect(nativeControls(button, undefined, true)[0]?.navigation).toBeUndefined();
    for (const change of [{ name: "Publish" }, { role: "textfield" }, { available_actions: ["Focus"] }])
      expect(nativeControls({ ...button, ...change }, paths, true)[0]?.navigation).toBeUndefined();
  });

  test("a named button can animate during review but the click waits for arrival", async () => {
    const order: string[] = [];
    let signalWaiting!: () => void;
    const waiting = new Promise<void>((resolve) => {
      signalWaiting = resolve;
    });
    let release!: (ok: boolean) => void;
    const arrived = new Promise<boolean>((resolve) => {
      release = resolve;
    });
    const fixture = setup(
      {},
      {
        aim: async (ref, target, preview) => {
          expect(ref).toBe("@s1:e1");
          expect(target).toMatchObject({ x: 101, y: 54 });
          order.push(preview ? "preview" : "waiting");
          if (!preview) signalWaiting();
          return preview || arrived;
        },
        onActed: () => order.push("click"),
      },
    );
    const tree = {
      role: "button",
      name: "Pesquisar",
      ref_id: "@s1:e1",
      bounds: { x: 50, y: 34, width: 101, height: 40 },
    };
    fixture.setState({ reply: { ok: true, data: { app: "Mail", snapshot_id: "s1", tree, complete: true } } });
    ok(
      await fixture.apps.run(dev, {
        command: "snapshot",
        args: ["--app", "Mail"],
        buttonLookup: true,
        buttonName: "pesquisar",
      }),
    );
    expect(order).toEqual(["preview"]);
    fixture.setState({ reply: { ok: true, data: { action: "click", ref: "@s1:e1" } } });
    const result = fixture.apps.run(dev, { command: "click", args: ["@s1:e1"] });
    await waiting;
    expect(order).toEqual(["preview", "waiting"]);
    expect(fixture.calls().map((call) => call.args[0])).toEqual(["snapshot"]);
    release(true);
    ok(await result);
    expect(order).toEqual(["preview", "waiting", "click"]);
  });

  test("no speculative cursor on duplicate names and no click on missing arrival", async () => {
    const previews: string[] = [];
    const fixture = setup(
      {},
      {
        aim: async (ref, _target, preview) => {
          if (preview) previews.push(ref);
          return false;
        },
      },
    );
    const tree = {
      role: "window",
      children: [1, 2].map((n) => ({
        role: "button",
        name: "Search",
        ref_id: `@s1:e${n}`,
        bounds: { x: n * 100, y: 10, width: 60, height: 30 },
      })),
    };
    fixture.setState({ reply: { ok: true, data: { app: "Mail", snapshot_id: "s1", tree, complete: true } } });
    ok(
      await fixture.apps.run(dev, {
        command: "snapshot",
        args: ["--app", "Mail"],
        buttonLookup: true,
        buttonName: "Search",
      }),
    );
    expect(previews).toEqual([]);
    expect(await errorCode(() => fixture.apps.run(dev, { command: "click", args: ["@s1:e1"] }))).toBe("not_allowed");
    expect(fixture.calls()).toHaveLength(1);
  });

  test("desktop clicks without a usable destination require a fresh read", async () => {
    let attempted = false;
    const fixture = setup(
      {},
      {
        platform: "linux",
        env: { DISPLAY: ":99" },
        aim: async () => {
          attempted = true;
          return true;
        },
      },
    );
    ok(await fixture.apps.run(dev, { command: "snapshot", args: ["--app", "Mail"] }));
    expect(await errorCode(() => fixture.apps.run(dev, { command: "click", args: ["@s1abc:e1"] }))).toBe("not_allowed");
    expect(attempted).toBe(false);
    expect(fixture.calls()).toHaveLength(1);
  });

  test("local click feedback uses the rounded center and never fires for a read", async () => {
    const events: unknown[] = [];
    const fixture = setup(
      {},
      {
        onActed: (action, target) => {
          events.push({ action, target });
          throw new Error("overlay unavailable");
        },
      },
    );
    const bounds = { x: -180, y: 50, width: 121, height: 33 };
    const tree = { role: "button", ref_id: "@s1:e1", bounds };
    fixture.setState({ reply: { ok: true, data: { app: "Mail", snapshot_id: "s1", tree } } });
    ok(await fixture.apps.run(dev, { command: "snapshot", args: ["--app", "Mail"] }));
    expect(events).toHaveLength(0);
    fixture.setState({ reply: { ok: true, data: { action: "click", ref: "@s1:e1" } } });
    ok(await fixture.apps.run(dev, { command: "click", args: ["@s1:e1"] }));
    const target = controlFrame([-180, 50, 121, 33]);
    expect(target).toEqual({ x: -119, y: 67, width: 121, height: 33 });
    expect(events).toEqual([{ action: "click", target }]);
    expect(controlFrame([0, 0, -1, 33])).toBeUndefined();
    expect(controlFrame([NaN, 0, 1, 1])).toBeUndefined();
  });

  test("a failed native navigation cannot fall through to a second click", async () => {
    let acted = 0;
    const fixture = setup({}, { platform: "linux", env: { DISPLAY: ":99" }, onActed: () => acted++ });
    const window = { id: "w-1.0-org-a11y-atspi-accessible-14", title: "Search" };
    const tree = { role: "button", name: "Pesquisar", ref_id: "@s1:e1", available_actions: ["Click"] };
    const stateDir = path.join(fixture.home, "apps", dev.id, "snapshots", "s1");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(path.join(stateDir, "refmap.json"), JSON.stringify({ inner: { "@e1": { path: [0, 6] } } }));
    const ids = (fixture.apps as unknown as { identities: LinuxAppIdentity }).identities;
    ids.probe = async (_app, _win, controls) => ({
      controls: new Map(controls.map((c) => [c.ref, { ...c, key: "test" }])),
    });
    let calls = 0;
    ids.clickNavigation = async (_app, _win, identity, ref, _signal, current) => {
      expect(current()).toBe(true);
      expect(identity.path).toEqual([0, 6]);
      expect(ref).toBe(tree.ref_id);
      calls++;
      return false;
    };
    fixture.setState({ reply: { ok: true, data: { app: "Mail", snapshot_id: "s1", window, tree } } });
    ok(await fixture.apps.run(dev, { command: "snapshot", args: ["--app", "Mail"], buttonLookup: true }));
    const click = { command: "click", args: [tree.ref_id] };
    expect(await fixture.apps.run(dev, click)).toMatchObject({ ok: false, error: { retry: "unsafe" } });
    expect(await errorCode(() => fixture.apps.run(dev, click))).toBe("not_allowed");
    expect(calls).toBe(1);
    expect(acted).toBe(0);
    expect(fixture.calls().map((call) => call.args[0])).toEqual(["snapshot"]);
  });

  test("Linux refmap paths and window identity verify hover without spawning list-windows", async () => {
    const fixture = setup({}, { platform: "linux", env: { DISPLAY: ":99" } });
    const window = { id: "w-1.0-org-a11y-atspi-accessible-14", title: "Settings" };
    const tree = {
      role: "window",
      children: [
        { role: "button", name: "Save", ref_id: "@s1:e1" },
        { role: "checkbox", name: "Email", ref_id: "@s1:e2" },
      ],
    };
    const stateDir = path.join(fixture.home, "apps", dev.id, "snapshots", "s1");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "refmap.json"),
      JSON.stringify({ inner: { "@e1": { path: [0, 6] }, "@e2": { path: [0, 4] } } }),
    );
    const seen: { controls: { ref: string; path: number[] }[] }[] = [];
    let windowKey: string | undefined = JSON.stringify(["bus-1", 42, "/org/a11y/atspi/accessible/14"]);
    const identities = (fixture.apps as unknown as { identities: LinuxAppIdentity }).identities;
    identities.probe = async (_app, _win, controls) => {
      seen.push({ controls: controls.map((c) => ({ ref: c.ref, path: c.path })) });
      if (!windowKey) return { controls: new Map() };
      const map = new Map(
        controls.map((c) => [
          c.ref,
          { role: c.role, path: c.path, digest: c.digest, key: JSON.stringify(["bus-1", 42, c.path]) },
        ]),
      );
      return { windowKey, controls: map };
    };
    fixture.setState({ reply: { ok: true, data: { app: "Mail", snapshot_id: "s1", window, tree } } });
    ok(await fixture.apps.run(dev, { command: "snapshot", args: ["--app", "Mail", "-i", "--compact"] }));
    expect(seen[0]?.controls).toEqual([{ ref: "@s1:e1", path: [0, 6] }]);
    fixture.setState({ reply: { ok: true, data: { action: "mouse-move", x: 100, y: 200 } } });
    ok(await fixture.apps.run(dev, { command: "hover", args: ["@s1:e2"] }));
    expect(seen[1]?.controls).toEqual([]);
    expect(fixture.calls().map((call) => call.args[0])).toEqual(["snapshot", "hover"]);
    fixture.setState({ reply: { ok: true, data: { app: "Mail", snapshot_id: "s1", window, tree } } });
    ok(await fixture.apps.run(dev, { command: "snapshot", args: ["--app", "Mail", "-i", "--compact"] }));
    windowKey = undefined;
    expect(await fixture.apps.run(dev, { command: "hover", args: ["@s1:e2"] })).toMatchObject({
      ok: false,
      error: { code: "STALE_REF" },
    });
    expect(fixture.calls().map((call) => call.args[0])).toEqual(["snapshot", "hover", "snapshot"]);
  });

  test("Linux without a session bus verifies the window through the local driver", async () => {
    const fixture = setup({ window: "Inbox" }, { platform: "linux", env: { DISPLAY: ":99" } });
    const window = { id: "w-1.0-org-a11y-atspi-accessible-1", title: "Inbox" };
    const tree = { role: "window", children: [{ role: "button", name: "Send", ref_id: "@s1:e1" }] };
    fixture.setState({ reply: { ok: true, data: { app: "Mail", snapshot_id: "s1", window, tree } } });
    ok(await fixture.apps.run(dev, { command: "snapshot", args: ["--app", "Mail"] }));
    fixture.setState({ reply: { ok: true, data: [{ ...window, app_name: "Mail", title: "Other" }] } });
    expect(await fixture.apps.run(dev, { command: "click", args: ["@s1:e1"] })).toMatchObject({
      ok: false,
      error: { code: "STALE_REF" },
    });
    expect(fixture.calls().map((call) => call.args[0])).toEqual(["snapshot", "list-windows"]);
    const identity = new LinuxAppIdentity({});
    expect((await identity.read("Mail", window, nativeControls(tree), new AbortController().signal)).size).toBe(0);
    identity.dispose();
  });
  test("Windows confirms the original control again after approval, even under the same title", async () => {
    const window = { id: "w-1", title: "Inbox" };
    const button = {
      role: "button",
      name: "Send",
      ref_id: "@s1:e1",
      native_id: { kind: "automation_id", value: "submit" },
      bounds: { x: 20, y: 40, width: 80, height: 20 },
    };
    for (const change of [
      {},
      { bounds: { ...button.bounds, x: 90 } },
      { enabled: false },
      { name: "Delete" },
      { native_id: { ...button.native_id, value: "other" } },
    ]) {
      const fixture = setup({}, { platform: "win32" });
      const data = { app: "Mail", window, snapshot_id: "s1", complete: true, tree: button };
      fixture.setState({ reply: { ok: true, data } });
      ok(await fixture.apps.run(dev, { command: "snapshot", args: ["--app", "Mail"] }));
      fixture.setState({ snapshot: "s1", recheck: { ...data, tree: { ...button, ref_id: "@s1:e9", ...change } } });
      const result = await fixture.apps.run(dev, { command: "click", args: ["@s1:e1"] });
      const same = Object.keys(change).length === 0;
      expect(result.ok).toBe(same);
      expect(fixture.calls().filter((c) => c.args[0] === "click")).toHaveLength(same ? 1 : 0);
    }
  });
  test("the protocol carries apps.run and hello.apps", () => {
    expect(MACHINE_OPS).toContain("apps.run");
    const hello = parseRunnerFrame(
      JSON.stringify({
        type: "hello",
        token: "t",
        protocol: 77,
        version: "1",
        hostname: "h",
        os: "darwin",
        arch: "arm64",
        workspace: "/w",
        exec: true,
        apps: { available: false, code: "apps_own_users", reason: "own users" },
      }),
    );
    expect(hello && "apps" in hello ? hello.apps : null).toEqual({
      available: false,
      code: "apps_own_users",
      reason: "own users",
    });
  });

  test("a snapshot names its app, runs headless with the agent's own state root, and its refs then act", async () => {
    const t = setup();
    const snap = ok(await t.apps.run(dev, { command: "snapshot", args: ["--app", "Mail", "-i", "--compact"] }));
    expect(snap.snapshot_id).toBe("s1abc");
    ok(await t.apps.run(dev, { command: "click", args: ["@s1abc:e1"] }));
    ok(await t.apps.run(dev, { command: "type", args: ["@s1abc:e2"], text: "Hello -- --headed" }));
    const [first, click, type] = t.calls();
    expect(first?.args).toEqual(["snapshot", "--app", "Mail", "-i", "--compact"]);
    expect(click?.args).toEqual(["click", "@s1abc:e1", "--timeout-ms", "0"]);
    // The text goes on stdin, never among the arguments.
    expect(type?.args).toEqual(["type", "@s1abc:e2", "--stdin", "--timeout-ms", "0"]);
    expect(type?.stdin).toBe("Hello -- --headed");
    expect(first?.home).toBe(path.join(t.home, "apps", dev.id));
    for (const c of t.calls()) expect(c.args).not.toContain("--headed");
  });

  test("only the local cue receives a frame when the approved control still matches the destination", async () => {
    const events: unknown[] = [];
    const fixture = setup(
      {},
      { platform: "linux", env: { DISPLAY: ":99" }, onPointed: (target) => events.push(target) },
    );
    const bounds = { x: -180, y: 50, width: 120, height: 32 };
    const tree = { role: "window", bounds, children: [{ role: "button", ref_id: "@s1:e1", bounds }] };
    fixture.setState({ reply: { ok: true, data: { app: "Mail", snapshot_id: "s1", tree } } });
    ok(await fixture.apps.run(dev, { command: "snapshot", args: ["--app", "Mail"], buttonLookup: true }));
    expect(fixture.calls().at(-1)?.args).not.toContain("--include-bounds");
    for (const x of [-120, -90]) {
      fixture.setState({ reply: { ok: true, data: { app: "Mail", snapshot_id: "s1", tree } } });
      const result = await fixture.apps.run(dev, { command: "snapshot", args: ["--app", "Mail"] });
      ok(result);
      expect(JSON.stringify(result)).not.toContain("bounds");
      expect(fixture.calls().at(-1)?.args).toContain("--include-bounds");
      fixture.setState({ reply: { ok: true, data: { action: "mouse-move", x, y: 66 } } });
      ok(await fixture.apps.run(dev, { command: "hover", args: ["@s1:e1"] }));
    }
    expect(events).toEqual([
      { x: -120, y: 66, width: 120, height: 32 },
      { x: -90, y: 66 },
    ]);
  });

  test("X11 resolves the exact target once and reports only the returned destination", async () => {
    const events: unknown[] = [];
    const fixture = setup(
      {},
      { platform: "linux", env: { DISPLAY: ":99" }, onPointed: (target) => events.push(target) },
    );
    ok(await fixture.apps.run(dev, { command: "snapshot", args: ["--app", "Mail"] }));
    fixture.setState({ reply: { ok: true, data: { action: "mouse-move", x: -120.5, y: 332.25 } } });
    ok(await fixture.apps.run(dev, { command: "hover", args: ["@s1abc:e1"] }));
    expect(fixture.calls().at(-1)?.args).toEqual(["hover", "@s1abc:e1", "--headed", "--timeout-ms", "0"]);
    expect(events).toEqual([{ x: -120, y: 332 }]);
    expect(await errorCode(() => fixture.apps.run(dev, { command: "hover", args: ["@s1abc:e1"] }))).toBe("not_allowed");
  });

  test("point moves once to a fresh ref, never accepts coordinates or falls back to clicking", async () => {
    let cues = 0;
    const fixture = setup(
      {},
      {
        onPointed: () => {
          cues++;
        },
      },
    );
    const read = () => fixture.apps.run(dev, { command: "snapshot", args: ["--app", "Mail"] });
    const point = (args = ["@s1abc:e1"]) => fixture.apps.run(dev, { command: "hover", args });
    expect(await errorCode(() => point())).toBe("not_allowed");
    ok(await read());
    for (const extra of [["--xy", "12,20"], ["--headed"], ["--duration", "1"]]) {
      expect(await errorCode(() => point(["@s1abc:e1", ...extra]))).toBe("not_allowed");
    }
    expect(cues).toBe(0);
    ok(await point());
    expect(cues).toBe(1);
    expect(await errorCode(() => point(["@s1abc:e2"]))).toBe("not_allowed");
    ok(await read());
    fixture.later(120_000);
    expect(await errorCode(() => point())).toBe("not_allowed");
    ok(await read());
    fixture.setState({ snapshot: "s2" });
    ok(await read());
    expect(await errorCode(() => point())).toBe("not_allowed");
    expect(
      fixture
        .calls()
        .filter((call) => call.args[0] !== "snapshot")
        .map((call) => call.args),
    ).toEqual([["hover", "@s1abc:e1", "--headed", "--timeout-ms", "1000"]]);
    expect(cues).toBe(1);
  });

  test("Wayland also wins over a simultaneous X display", () => {
    expect(setup({}, { platform: "linux", env: { DISPLAY: ":99", WAYLAND_DISPLAY: "wayland-0" } }).apps.wayland).toBe(
      true,
    );
    expect(setup({}, { platform: "linux", env: { DISPLAY: ":99", XDG_SESSION_TYPE: "wayland" } }).apps.wayland).toBe(
      true,
    );
    expect(setup({}, { platform: "linux", env: { DISPLAY: ":99" } }).apps.wayland).toBe(false);
    expect(setup({}, { platform: "darwin", env: { WAYLAND_DISPLAY: "wayland-0" } }).apps.wayland).toBe(false);
  });

  test("real input, coordinates, forcing and other windows are refused before anything runs", async () => {
    const t = setup();
    await t.apps.run(dev, { command: "snapshot", args: ["--app", "Mail"] });
    for (const args of [
      ["@s1abc:e1", "--headed"],
      ["@s1abc:e1", "--xy", "10,10"],
      ["@s1abc:e1", "--window-id", "w-1"],
      ["@s1abc:e1", "--session", "x"],
      ["@s1abc:e1", "--timeout-ms", "5000"],
    ]) {
      expect(await errorCode(() => t.apps.run(dev, { command: "click", args }))).toBe("not_allowed");
    }
    expect(await errorCode(() => t.apps.run(dev, { command: "mouse-click", args: [] }))).toBe("bad_request");
    expect(await errorCode(() => t.apps.run(dev, { command: "clipboard-get", args: [] }))).toBe("bad_request");
    expect(
      await errorCode(() => t.apps.run(dev, { command: "press", args: ["cmd+q", "--force", "--app", "Mail"] })),
    ).toBe("not_allowed");
    // Without --app the CLI would read whatever is in front, DougBot included.
    expect(await errorCode(() => t.apps.run(dev, { command: "snapshot", args: [] }))).toBe("bad_request");
    expect(await errorCode(() => t.apps.run(dev, { command: "launch", args: ["/bin/sh"] }))).toBe("not_allowed");
    expect(t.calls()).toHaveLength(1);
  });

  test("a superseded point never starts, and the stop switch kills an in-flight hover", async () => {
    const fixture = setup();
    const read = { command: "snapshot", args: ["--app", "Mail"] };
    const hover = { command: "hover", args: ["@s1abc:e1"] };
    ok(await fixture.apps.run(dev, read));
    const old = errorCode(() => fixture.apps.run(dev, hover));
    ok(await fixture.apps.run(dev, read));
    expect(await old).toBe("not_allowed");
    expect(fixture.calls().map((entry) => entry.args[0])).toEqual(["snapshot", "snapshot"]);
    fixture.setState({ delay: 10_000 });
    const pending = errorCode(() => fixture.apps.run(dev, hover));
    await waitFor(() => fixture.calls().length === 3);
    const child = fixture.calls()[2] as Logged;
    fixture.apps.stopAll();
    expect(await pending).toBe("not_allowed");
    await waitFor(() => exited(child.pid));
    expect(await errorCode(() => fixture.apps.run(dev, hover))).toBe("not_allowed");
    expect(fixture.calls()[2]?.args[0]).toBe("hover");
  });

  test("flags are unique, specific to each command and never interpreted as values", async () => {
    const fixture = setup();
    ok(await fixture.apps.run(dev, { command: "snapshot", args: ["--app", "Mail"] }));
    for (const request of [
      { command: "snapshot", args: ["--app", "--headed"] },
      { command: "snapshot", args: ["--app", "Mail", "--app", "Notes"] },
      { command: "snapshot", args: ["--app", "Mail", "--surface", "desktop"] },
      { command: "snapshot", args: ["--app", "Mail", "--surface", "window", "--root", "@s1abc:e2"] },
      { command: "find", args: ["--text", "--app"] },
      { command: "find", args: ["--app", "Mail", "--text", "--session=x"] },
      { command: "find", args: ["--app", "Mail", "--text", "-i"] },
      { command: "find", args: ["--app", "Mail", "__proto__", "--headed"] },
      { command: "list-apps", args: ["constructor", "--trace"] },
      { command: "click", args: ["@s1abc:e1", "--app", "Notes"] },
      { command: "click", args: ["@s1abc:e1", "--root", "@s1abc:e2"] },
      { command: "press", args: ["enter", "--app", "  --force"] },
      { command: "scroll", args: ["@s1abc:e1", "--amount", "--headed"] },
      { command: "launch", args: ["file:app"] },
    ]) {
      expect(await errorCode(() => fixture.apps.run(dev, request))).toBe("not_allowed");
    }
    expect(await errorCode(() => fixture.apps.run(dev, { command: "snapshot", args: ["--app", " "] }))).toBe(
      "bad_request",
    );
    const alias = { ...dev, id: `../${dev.id}` };
    expect(await errorCode(() => fixture.apps.run(alias, { command: "list-apps", args: [] }))).toBe("bad_request");
    expect(fixture.calls()).toHaveLength(1);
  });

  test("only exact refs returned in the tree or matches are usable, in their own app", async () => {
    const fixture = setup();
    ok(await fixture.apps.run(dev, { command: "snapshot", args: ["--app", "Mail"] }));
    for (const args of [
      ["--app", "Notes", "--root", "@s1abc:e1"],
      ["--root", "@s1abc:e1", "--app", "Notes"],
      ["--app", "Mail", "--root", "@s1abc:e9"],
    ]) {
      expect(await errorCode(() => fixture.apps.run(dev, { command: "snapshot", args }))).toBe("not_allowed");
      expect(await errorCode(() => fixture.apps.run(dev, { command: "find", args }))).toBe("not_allowed");
    }
    expect(await errorCode(() => fixture.apps.run(dev, { command: "click", args: ["@s1abc:e9"] }))).toBe("not_allowed");
    expect(fixture.calls()).toHaveLength(1);
    const data = {
      snapshot_id: "sf",
      match: { role: "button", name: "@sf:e9", ref_id: "@sf:e1", path: ["window:Inbox"] },
      metadata: { ref_id: "@sf:e8" },
    };
    fixture.setState({ reply: { ok: true, data } });
    ok(await fixture.apps.run(dev, { command: "find", args: ["--app", "Mail", "--first", "--role", "button"] }));
    fixture.setState({});
    ok(await fixture.apps.run(dev, { command: "click", args: ["@sf:e1"] }));
    for (const ref of ["@sf:e8", "@sf:e9", "@sf:e01"]) {
      expect(await errorCode(() => fixture.apps.run(dev, { command: "get", args: [ref] }))).toBe("not_allowed");
    }
  });

  test("a --root drill keeps the root and siblings but replaces the subtree's old refs", async () => {
    const button = (number: number) => ({ role: "button", ref_id: `@s1:e${number}` });
    const region = { role: "group", ref_id: "@s1:e1" };
    const snapshot = (tree: unknown) => ({ reply: { ok: true, data: { app: "Mail", snapshot_id: "s1", tree } } });
    const fixture = setup(snapshot({ role: "window", children: [{ ...region, children: [button(2)] }, button(3)] }));
    ok(await fixture.apps.run(dev, { command: "snapshot", args: ["--app", "Mail"] }));
    fixture.setState(snapshot({ ...region, children: [button(4)] }));
    ok(await fixture.apps.run(dev, { command: "snapshot", args: ["--root", "@s1:e1", "--app", "mail"] }));
    fixture.setState({});
    expect(await errorCode(() => fixture.apps.run(dev, { command: "click", args: ["@s1:e2"] }))).toBe("not_allowed");
    for (const ref of ["@s1:e1", "@s1:e3", "@s1:e4"]) {
      ok(await fixture.apps.run(dev, { command: "click", args: [ref] }));
    }
  });

  test("an inconsistent envelope, app, window or ref never grants access, even if a snapshot id is reused", async () => {
    const tree = { role: "button", ref_id: "@s1:e1" };
    const data = { app: "Mail", snapshot_id: "s1", tree };
    const fixture = setup();
    const shot = { command: "snapshot", args: ["--app", "Mail"] };
    const click = { command: "click", args: ["@s1:e1"] };
    for (const reply of [
      { ok: true, command: "find", data },
      { ok: true, version: "0", data },
      { ok: true, data, error: { code: "PERM_DENIED" } },
      { ok: false, error: { code: "PERM_DENIED" } },
      { ok: true, data: { ...data, app: "Notes" } },
      { ok: true, data: { ...data, window: { app_name: "Safari" } } },
      { ok: true, data: { ...data, tree: { ...tree, ref_id: "@other:e1" } } },
      { ok: true, data: { ...data, tree: { ...tree, role: "password text", value: "private" } } },
      { ok: true, data: { ...data, tree: { ...tree, subrole: "AXSecureTextField" } } },
      { ok: true, data: { ...data, tree: { ...tree, children: [{ role: "edit", is_password: true }] } } },
      { ok: true, data: { ...data, tree: { role: "group", children: [{ role: "window", name: "DougBot" }] } } },
    ]) {
      fixture.setState({ reply });
      expect((await fixture.apps.run(dev, shot)).ok).toBe(false);
      expect(await errorCode(() => fixture.apps.run(dev, click))).toBe("not_allowed");
    }
    fixture.setState({ reply: { ok: true, data }, exit: 1 });
    expect((await fixture.apps.run(dev, shot)).ok).toBe(false);
    expect(await errorCode(() => fixture.apps.run(dev, click))).toBe("not_allowed");
    expect(fixture.needs).toEqual([]);
    fixture.setState({ reply: { ok: true, data } });
    ok(await fixture.apps.run(dev, shot));
    fixture.setState({ reply: { ok: true, data: { target: { ref: "@s1:e2" } } } });
    expect((await fixture.apps.run(dev, click)).ok).toBe(false);
    fixture.setState({ reply: { ok: true, data: { ...data, app: "DougBot" } } });
    expect((await fixture.apps.run(dev, shot)).ok).toBe(false);
    expect(await errorCode(() => fixture.apps.run(dev, click))).toBe("not_allowed");
  });

  test("Linux window arrays and app lists omit DougBot, browsers and unidentified entries", async () => {
    const row = { app_name: "python3.12", title: "NativeQa123", id: "w-1.0-org-a11y-atspi-accessible-4", pid: 24 };
    const data = [
      row,
      { ...row, app_name: "DougBot" },
      { ...row, app_name: "firefox" },
      { ...row, app_name: "Mail", title: "Settings · agentes.chat" },
      { ...row, app: "Mail", app_name: "MicrosoftEdge.exe" },
      { title: "No app" },
      null,
    ];
    const fixture = setup({ reply: { ok: true, data } });
    const windows = ok(await fixture.apps.run(dev, { command: "list-windows", args: [] }));
    expect(windows.windows).toEqual([{ ...row, app: "python3.12" }]);
    const apps = [{ name: "Mail" }, { name: "Ok", bundle_id: "com.google.Chrome" }, { name: "Firefox" }];
    fixture.setState({ reply: { ok: true, data: { apps } } });
    expect(ok(await fixture.apps.run(dev, { command: "list-apps", args: [] })).apps).toEqual([{ name: "Mail" }]);
  });

  test("DougBot (and agentes.chat) is never read or acted on, by name or as a window in a browser", async () => {
    const t = setup();
    for (const app of ["DougBot", "app.dougbot.desktop", "agentes.chat", "chat.agentes.desktop", "agentes-runner"]) {
      expect(await errorCode(() => t.apps.run(dev, { command: "snapshot", args: ["--app", app] }))).toBe("not_allowed");
      expect(await errorCode(() => t.apps.run(dev, { command: "launch", args: [app] }))).toBe("not_allowed");
      expect(await errorCode(() => t.apps.run(dev, { command: "close-app", args: [app] }))).toBe("not_allowed");
    }
    // Defense in depth: list-apps and list-windows omit DougBot / agentes.chat before leaving the runner.
    const listed = ok(await t.apps.run(dev, { command: "list-apps", args: [] }));
    expect(listed.apps).toEqual([{ name: "Mail" }, { name: "Finder" }]);
    const windows = ok(await t.apps.run(dev, { command: "list-windows", args: [] }));
    expect(windows.windows).toEqual([{ id: "w-1", title: "Inbox", app: "Mail" }]);

    // Our web app runs in the person's browser signed in as them, under titles that don't name us.
    for (const app of [
      "Google Chrome",
      "Safari",
      "Firefox",
      "Microsoft Edge",
      "msedge.exe",
      "Arc",
      "com.google.Chrome",
    ]) {
      expect(await errorCode(() => t.apps.run(dev, { command: "snapshot", args: ["--app", app] }))).toBe("not_allowed");
      expect(await errorCode(() => t.apps.run(dev, { command: "launch", args: [app] }))).toBe("not_allowed");
    }
    expect(
      await errorCode(() => t.apps.run(dev, { command: "press", args: ["return", "--app", "Google Chrome"] })),
    ).toBe("not_allowed");
    expect(t.calls()).toHaveLength(2);
    // A browser we don't know, showing a page of ours that names us: dropped, by its window, its tree or a find's path.
    for (const state of [
      { window: "Settings · DougBot", snapshot: "s2abc" },
      { window: "Settings · agentes.chat", snapshot: "s3abc", noWindowField: true },
    ]) {
      t.setState(state);
      const shot = await t.apps.run(dev, { command: "snapshot", args: ["--app", "Some Browser"] });
      expect(shot.ok).toBe(false);
      // Its refs never act.
      const ref = `@${state.snapshot}:e1`;
      expect(await errorCode(() => t.apps.run(dev, { command: "click", args: [ref] }))).toBe("not_allowed");
    }
    t.setState({ window: "Settings · DougBot", snapshot: "s4abc" });
    const found = await t.apps.run(dev, { command: "find", args: ["--app", "Some Browser", "--text", "Approve"] });
    expect(found.ok).toBe(false);
    expect(await errorCode(() => t.apps.run(dev, { command: "click", args: ["@s4abc:e1"] }))).toBe("not_allowed");
    // A find in another app's window keeps its refs.
    t.setState({ window: "Inbox", snapshot: "s5abc" });
    expect((await t.apps.run(dev, { command: "find", args: ["--app", "Mail", "--text", "Send"] })).ok).toBe(true);
    expect((await t.apps.run(dev, { command: "click", args: ["@s5abc:e1"] })).ok).toBe(true);
  });

  test("a changed document invalidates every ref in the approved window before any action", async () => {
    const fixture = setup();
    fixture.setState({ window: "Draft" });
    ok(await fixture.apps.run(dev, { command: "snapshot", args: ["--app", "Mail"] }));
    fixture.setState({ window: "Inbox" });
    expect(await fixture.apps.run(dev, { command: "click", args: ["@s1abc:e1"] })).toMatchObject({
      ok: false,
      error: { code: "STALE_REF", retry: "unsafe" },
    });
    expect(
      await errorCode(() => fixture.apps.run(dev, { command: "set-value", args: ["@s1abc:e2"], text: "unexpected" })),
    ).toBe("not_allowed");
  });

  test("Stop interrupts the window verification before the approved click starts", async () => {
    const fixture = setup({ window: "Inbox" });
    ok(await fixture.apps.run(dev, { command: "snapshot", args: ["--app", "Mail"] }));
    fixture.setState({ delay: 10000 });
    const click = errorCode(() => fixture.apps.run(dev, { command: "click", args: ["@s1abc:e1"] }));
    await waitFor(() => fixture.calls().length === 2);
    expect(fixture.apps.using()).toHaveLength(1);
    fixture.apps.stop(dev.id);
    expect(await click).toBe("not_allowed");
    expect(fixture.calls().map((call) => call.args[0])).toEqual(["snapshot", "list-windows"]);
    expect(fixture.apps.using()).toEqual([]);
  });

  test("the CLI never inherits variables of its own from the runner's environment", async () => {
    const t = setup({}, {});
    const env = { ...process.env, AGENT_DESKTOP_SESSION: "other", AGENT_DESKTOP_HOME: "/tmp/elsewhere" };
    const log = path.join(t.home, "env.jsonl");
    const probe = new AppControl({
      home: t.home,
      log: () => {},
      command: [
        process.execPath,
        "-e",
        `require("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.env) + "\\n"); console.log(JSON.stringify({ version: "2.6", command: "list-apps", ok: true, data: { apps: [] } }))`,
      ],
      platform: "darwin",
      env,
    });
    ok(await probe.run(dev, { command: "list-apps", args: [] }));
    const seen = JSON.parse(readFileSync(log, "utf8").trim()) as Record<string, string>;
    expect(seen.AGENT_DESKTOP_SESSION).toBeUndefined();
    expect(seen.AGENT_DESKTOP_HOME).toBe(path.join(t.home, "apps", dev.id));
  });

  test("Windows lets the driver create a private leaf per agent and leaves existing files alone", async () => {
    const fixture = setup({}, { platform: "win32" });
    const legacy = path.join(fixture.home, "apps", dev.id);
    mkdirSync(legacy, { recursive: true });
    writeFileSync(path.join(legacy, "keep"), "unchanged");
    for (const agent of [dev, dev, { ...dev, id: "another" }])
      ok(await fixture.apps.run(agent, { command: "snapshot", args: ["--app", "Mail"] }));
    const homes = fixture.calls().map((c) => c.home);
    const leaf = path.join(legacy, "private-refs-v1");
    expect(homes).toEqual([leaf, leaf, path.join(fixture.home, "apps", "another", "private-refs-v1")]);
    // The fake driver does not create directories. A pre-created leaf would inherit the parent ACL.
    expect(existsSync(leaf)).toBe(false);
    expect(readFileSync(path.join(legacy, "keep"), "utf8")).toBe("unchanged");
  });
  test("a ref acts only from the same agent's snapshot", async () => {
    const t = setup();
    expect(await errorCode(() => t.apps.run(dev, { command: "click", args: ["@s1abc:e1"] }))).toBe("not_allowed");
    await t.apps.run(ops, { command: "snapshot", args: ["--app", "Mail"] });
    expect(await errorCode(() => t.apps.run(dev, { command: "click", args: ["@s1abc:e1"] }))).toBe("not_allowed");
    expect((await t.apps.run(ops, { command: "click", args: ["@s1abc:e1"] })).ok).toBe(true);
  });

  test("the menu bar hears who uses which app, and Stop refuses that agent for a while", async () => {
    const t = setup();
    await t.apps.run(dev, { command: "snapshot", args: ["--app", "Mail"] });
    expect(t.apps.using()).toEqual([]);
    await t.apps.run(dev, { command: "click", args: ["@s1abc:e1"] });
    expect(t.apps.using()).toEqual([{ agentId: dev.id, app: "Mail", actedAt: new Date(1_000_000).toISOString() }]);
    expect(t.changes()).toBe(1);
    t.apps.stop(dev.id);
    expect(t.apps.using()).toEqual([]);
    expect(await errorCode(() => t.apps.run(dev, { command: "click", args: ["@s1abc:e1"] }))).toBe("not_allowed");
    expect((await t.apps.run(ops, { command: "list-apps", args: [] })).ok).toBe(true);
    t.later(APPS_STOP_MS);
    expect(await errorCode(() => t.apps.run(dev, { command: "click", args: ["@s1abc:e1"] }))).toBe("not_allowed");
    await t.apps.run(dev, { command: "snapshot", args: ["--app", "Mail"] });
    expect((await t.apps.run(dev, { command: "click", args: ["@s1abc:e1"] })).ok).toBe(true);
  });

  test("Stop kills the agent's live process and cancels work before spawn, leaving other agents alone", async () => {
    const fixture = setup({ delay: 10_000 });
    const shot = { command: "snapshot", args: ["--app", "Mail"] };
    const current = errorCode(() => fixture.apps.run(dev, shot, new AbortController().signal));
    await waitFor(() => fixture.calls().length === 1);
    const child = fixture.calls()[0] as Logged;
    const queued = errorCode(() => fixture.apps.run(dev, { command: "launch", args: ["Mail"] }));
    fixture.apps.stop(dev.id);
    expect(await current).toBe("not_allowed");
    expect(await queued).toBe("not_allowed");
    await waitFor(() => exited(child.pid));
    expect(fixture.calls()).toHaveLength(1);
    expect(fixture.apps.using()).toEqual([]);
    fixture.setState({});
    ok(await fixture.apps.run(ops, shot));
    fixture.later(APPS_STOP_MS);
    expect(await errorCode(() => fixture.apps.run(dev, { command: "click", args: ["@s1abc:e1"] }))).toBe("not_allowed");
  });

  test("stopAll interrupts every agent, drops refs, and keeps only individual stops on resume", async () => {
    const fixture = setup();
    const shot = { command: "snapshot", args: ["--app", "Mail"] };
    const click = { command: "click", args: ["@s1abc:e1"] };
    await Promise.all([fixture.apps.run(dev, shot), fixture.apps.run(ops, shot)]);
    fixture.setState({ delay: 10_000 });
    const pending = [dev, ops].map((agent) => errorCode(() => fixture.apps.run(agent, click)));
    await waitFor(() => fixture.calls().length === 4);
    expect(fixture.apps.using()).toHaveLength(2);
    const children = fixture.calls().slice(2);
    fixture.apps.stopAll();
    expect(fixture.apps.using()).toEqual([]);
    expect(await Promise.all(pending)).toEqual(["not_allowed", "not_allowed"]);
    await waitFor(() => children.every((child) => exited(child.pid)));
    fixture.setState({});
    expect(await errorCode(() => fixture.apps.run(ops, click))).toBe("not_allowed");
    expect(await errorCode(() => fixture.apps.run(dev, click))).toBe("not_allowed");
    fixture.apps.stop(dev.id);
    fixture.later(100);
    fixture.apps.stopAll();
    ok(await fixture.apps.run(ops, shot));
    expect(await errorCode(() => fixture.apps.run(dev, shot))).toBe("not_allowed");
    fixture.later(APPS_STOP_MS - 100);
    ok(await fixture.apps.run(dev, shot));
  });

  test("a canceled request never starts or publishes a permission wait", async () => {
    let checking = false;
    const fixture = setup(
      { fail: { snapshot: { code: "PERM_DENIED" } } },
      {
        accessibility: () => {
          checking = true;
          return new Promise(() => {});
        },
      },
    );
    const shot = { command: "snapshot", args: ["--app", "Mail"] };
    expect(await errorCode(() => fixture.apps.run(dev, shot, AbortSignal.abort()))).toBe("internal");
    expect(fixture.calls()).toHaveLength(0);
    const controller = new AbortController();
    const pending = errorCode(() => fixture.apps.run(dev, shot, controller.signal));
    await waitFor(() => checking);
    controller.abort();
    expect(await pending).toBe("internal");
    expect(fixture.needs).toEqual([]);
    fixture.setState({});
    ok(await fixture.apps.run(dev, shot));
  });

  test("polling a newly created log waits for complete calls and still rejects broken records", () => {
    const { home, calls } = setup();
    const log = path.join(home, "log.jsonl");
    writeFileSync(log, "");
    expect(calls()).toEqual([]);
    const first: Logged = { pid: 1, args: ["list-apps"], home, stdin: "" };
    const partial = `${JSON.stringify(first)}\n{"pi`;
    writeFileSync(log, partial);
    expect(calls()).toEqual([first]);
    writeFileSync(log, `${partial}\n`);
    expect(calls).toThrow(SyntaxError);
  });

  test("a request signal kills a running process without stopping the agent", async () => {
    const fixture = setup({ delay: 10_000 });
    const controller = new AbortController();
    const list = { command: "list-apps", args: [] };
    const pending = errorCode(() => fixture.apps.run(dev, list, controller.signal));
    await waitFor(() => fixture.calls().length === 1);
    const child = fixture.calls()[0] as Logged;
    controller.abort();
    expect(await pending).toBe("internal");
    await waitFor(() => exited(child.pid));
    fixture.setState({});
    ok(await fixture.apps.run(dev, list));
  });

  test("an install is shared until the last waiter stops, and cancellation never blocks a retry", async () => {
    const requests: AbortSignal[] = [];
    const fixture = setup(
      {},
      {
        command: undefined,
        execPath: "/nowhere/agentes-runner",
        fetch: ((_url: string, options: { signal: AbortSignal }) => {
          requests.push(options.signal);
          return new Promise((_resolve, reject) => {
            options.signal.addEventListener("abort", () => reject(new Error("aborted")));
          });
        }) as unknown as typeof fetch,
      },
    );
    const list = { command: "list-apps", args: [] };
    const first = errorCode(() => fixture.apps.run(dev, list));
    const second = errorCode(() => fixture.apps.run(ops, list));
    fixture.apps.stop(dev.id);
    expect(await first).toBe("not_allowed");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.aborted).toBe(false);
    fixture.apps.stopAll();
    const resumed = errorCode(() => fixture.apps.run(ops, list));
    expect(requests[0]?.aborted).toBe(true);
    expect(requests).toHaveLength(2);
    expect(await second).toBe("not_allowed");
    fixture.apps.stopAll();
    expect(await resumed).toBe("not_allowed");
    expect(fixture.apps.info()).toEqual({ available: true });
  });

  test("a missing Accessibility permission becomes a wait the app asks for (unless already granted)", async () => {
    const t = setup({ fail: { snapshot: { code: "PERM_DENIED" } } });
    const r = await t.apps.run(dev, { command: "snapshot", args: ["--app", "Mail"] });
    expect(r).toEqual({ ok: false, error: { code: "PERM_DENIED", message: "snapshot failed", retry: "safe" } });
    expect(t.needs).toEqual([`accessibility agent-desktop snapshot ${dev.id}`]);

    const tOn = setup({ fail: { snapshot: { code: "PERM_DENIED" } } }, { accessibility: async () => true });
    await tOn.apps.run(dev, { command: "snapshot", args: ["--app", "Mail"] });
    expect(tOn.needs).toEqual([]);
  });

  test("hello.apps: never in system mode, nor on Linux without a graphical session", () => {
    expect(setup({}, { systemMode: true }).apps.info()).toMatchObject({ available: false, code: "apps_own_users" });
    expect(setup({}, { platform: "linux", env: {} }).apps.info()).toMatchObject({
      available: false,
      code: "apps_no_display",
    });
    expect(setup().apps.info()).toEqual({ available: true });
  });

  test("the pinned release: a target per system, refused when its checksum is wrong, and Windows unpack uses System32 tar", async () => {
    expect(agentDesktopTarget("darwin", "arm64")).toBe("aarch64-apple-darwin");
    expect(agentDesktopTarget("win32", "x64")).toBe("x86_64-pc-windows-msvc");
    expect(agentDesktopTarget("linux", "arm64")).toBe("aarch64-unknown-linux-gnu");
    expect(agentDesktopTarget("freebsd", "x64")).toBeNull();
    expect(
      unpackTarGzCommand("C:\\tmp\\agent-desktop.tar.gz", "C:\\tmp\\stage", "win32", { SystemRoot: "D:\\Win" }),
    ).toEqual({
      file: "D:\\Win\\System32\\tar.exe",
      args: ["-xzf", "agent-desktop.tar.gz"],
      cwd: "C:\\tmp\\stage",
    });
    const asked: string[] = [];
    const t = setup(
      {},
      {
        command: undefined,
        execPath: "/nowhere/agentes-runner",
        arch: "arm64",
        fetch: (async (url: string) => {
          asked.push(url);
          return new Response("not the archive");
        }) as unknown as typeof fetch,
      },
    );
    expect(await errorCode(() => t.apps.run(dev, { command: "list-apps", args: [] }))).toBe("unsupported");
    expect(asked).toEqual([agentDesktopUrl("aarch64-apple-darwin")]);
    expect(createHash("sha256").update("not the archive").digest("hex")).not.toBe(
      AGENT_DESKTOP_SHA256["aarch64-apple-darwin"],
    );
    expect(existsSync(path.join(t.home, "bin", "agent-desktop-1.3.1"))).toBe(false);
    // The failure is said in hello for a while, not downloaded again on every command.
    expect(t.apps.info()).toMatchObject({ available: false, code: "apps_download" });
  });

  test("parseEnvelope reads the last line, and a crash is a failure", () => {
    expect(parseEnvelope('log\n{"ok":true,"data":{"a":1}}\n', 0)).toEqual({ ok: true, data: { a: 1 } });
    expect(parseEnvelope("", 139)).toMatchObject({ ok: false, error: { code: "INTERNAL" } });
    const line = JSON.stringify({ version: "2.6", ok: true, command: "list-apps", data: { apps: [] } });
    expect(parseEnvelope(line, null).ok).toBe(false);
    expect(parseEnvelope(line, 1).ok).toBe(false);
    expect(parseEnvelope(`${line}\n${line}`, 0, "list-apps").ok).toBe(false);
    expect(parseEnvelope(line, 0, "snapshot").ok).toBe(false);
  });
});
