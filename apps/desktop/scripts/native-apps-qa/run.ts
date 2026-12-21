import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { AGENT_DESKTOP_VERSION, type AppsCommand } from "../../../../packages/adapters/src/machine-protocol";
import { appsText } from "../../../../packages/engine/src";
import { AppControl } from "../../../server/runner/apps";
import { createWindowsHitWorker, WINDOWS_WORKER_SCRIPT } from "../../electron/main/windows-hit";

interface Element {
  name?: string;
  role?: string;
  ref_id?: string;
  children?: Element[];
}

interface Snapshot {
  app: string;
  complete: boolean;
  window?: { title: string };
  tree: Element;
  snapshot_id: string;
}

export type Marker = { x: number; y: number; width?: number; height?: number };

export function verifyMarker(target: Marker | undefined, position: string) {
  assert(/^-?\d+(?:\.\d+)? -?\d+(?:\.\d+)?$/.test(position), "Invalid native pointer position");
  const [x, y] = position.split(" ").map(Number);
  assert(
    target && x !== undefined && y !== undefined && Math.hypot(target.x - x, target.y - y) < 2,
    `Expected the marker at ${position}, got ${JSON.stringify(target)}`,
  );
}

export function eventTime(nanos: string, origin: number, dispatched: number, end: number) {
  assert(/^\d{19}$/.test(nanos), "Invalid native event timestamp");
  const observed = Number(nanos) / 1e6 - origin;
  assert(observed >= dispatched && observed <= end + 2, "Native receipt outside this round");
  return observed;
}

function elements(node: Element): Element[] {
  return [node, ...(node.children ?? []).flatMap(elements)];
}

export function controls(snapshot: Snapshot, app: string, title: string, expected?: string) {
  assert.equal(snapshot.app, app, "Unexpected app");
  assert.equal(snapshot.window?.title ?? snapshot.tree.name, title, "Unexpected window");
  const nodes = elements(snapshot.tree);
  if (expected !== undefined) {
    assert(
      nodes.some((node) => node.name === expected),
      `Missing receipt: ${expected}`,
    );
  }
  const ref = (name: string) => {
    const matches = nodes.filter((node) => node.name === name);
    assert.equal(matches.length, 1, `Expected one ${name} control`);
    const id = matches[0]?.ref_id;
    assert(id, `Missing ${name} ref`);
    assert(id.startsWith(`@${snapshot.snapshot_id}:e`), `Unexpected or stale ${name} ref`);
    return id;
  };
  const draft = ref("Draft");
  const apply = ref("Apply");
  assert.notEqual(draft, apply, "Duplicate control ref");
  assert.equal(appsText(snapshot).buttons.get("apply"), apply, "Voice cannot resolve one exact enabled Apply button");
  return { draft, apply };
}

export function latency(samples: number[]) {
  if (!samples.length) return null;
  const sorted = samples.toSorted((left, right) => left - right);
  const at = (fraction: number) => sorted[Math.ceil(sorted.length * fraction) - 1];
  return { p50: at(0.5), p95: at(0.95), max: sorted.at(-1) };
}

const home = process.cwd();
export const receipt = join(home, "receipt.txt");
const title = `NativeQa${process.pid}`;

export function fixtureCommand(weston?: string) {
  assert(basename(home).startsWith("native-apps-qa-"), "Use native-apps-qa.ts to start a private session");
  if (process.platform === "linux") {
    if (weston) {
      assert(!process.env.DISPLAY && process.env.WAYLAND_DISPLAY === "doug-qa");
      assert(process.env.GDK_BACKEND === "wayland" && !process.env.WAYLAND_SOCKET);
    } else {
      assert(/^:(99|[1-9]\d{2,})$/.test(process.env.DISPLAY ?? ""), "Expected a new Xvfb display");
      assert(process.env.XAUTHORITY?.startsWith(join(home, "xvfb-run.")), "Expected private Xauthority");
    }
    assert(process.env.DBUS_SESSION_BUS_ADDRESS && process.env.XDG_RUNTIME_DIR === home, "Expected private D-Bus");
    // The AT-SPI verifier also runs Python. Give the fixture a unique executable identity.
    const exe = join(home, title);
    copyFileSync("/usr/bin/python3", exe);
    return [exe, "-I", join(import.meta.dir, "form.py"), title, receipt];
  }
  assert(
    (process.platform === "win32" || process.platform === "darwin") &&
      process.env.GITHUB_ACTIONS === "true" &&
      process.env.RUNNER_ENVIRONMENT === "github-hosted",
    "WinForms and AppKit QA require disposable GitHub-hosted runners",
  );
  if (process.platform === "darwin") {
    const contents = join(home, `${title}.app`, "Contents");
    mkdirSync(join(contents, "MacOS"), { recursive: true });
    const exe = join(contents, "MacOS", title);
    writeFileSync(
      join(contents, "Info.plist"),
      `<plist version="1.0"><dict>
      <key>CFBundleName</key><string>${title}</string>
      <key>CFBundlePackageType</key><string>APPL</string>
      <key>CFBundleIdentifier</key><string>org.example.${title}</string>
      <key>CFBundleExecutable</key><string>${title}</string>
    </dict></plist>`,
    );
    execFileSync("xcrun", ["swiftc", "-warnings-as-errors", "-O", join(import.meta.dir, "Form.swift"), "-o", exe], {
      stdio: "inherit",
    });
    execFileSync(exe, ["--self-test", join(home, "self-test.txt")], { stdio: "inherit", timeout: 15000 });
    const access = execFileSync(exe, ["--trusted"], { encoding: "utf8", timeout: 3000 }).trim();
    assert(access === "trusted" || access === "denied");
    if (access === "denied") return null;
    return [exe, title, receipt];
  }
  const compiler = join(process.env.SystemRoot ?? "C:\\Windows", "Microsoft.NET/Framework64/v4.0.30319/csc.exe");
  const exe = join(home, `${title}.exe`);
  const refs = ["/reference:System.Windows.Forms.dll", "/reference:System.Drawing.dll"];
  const args = ["/nologo", "/target:winexe", `/out:${exe}`, ...refs, join(import.meta.dir, "Form.cs")];
  execFileSync(compiler, args, { stdio: "inherit" });
  return [exe, title, receipt];
}

async function verifyWindowsHit(app: string) {
  const points = readFileSync(`${receipt}.probes`, "utf8").trim().split(/\r?\n/);
  assert.equal(points.length, 4);
  assert(points.every((point) => /^-?\d+ -?\d+$/.test(point)));
  const script = Buffer.from(WINDOWS_WORKER_SCRIPT, "utf16le").toString("base64");
  const lines = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", script], {
    input: points.map((point) => `${point} ${process.pid}\n`).join(""),
    timeout: 15000,
    encoding: "utf8",
  })
    .trim()
    .split(/\r?\n/);
  assert.equal(lines.length, points.length);
  assert.equal(lines[1], "null", "A password control must not return any screen context");
  for (const [index, label] of [
    [0, "Apply"],
    [2, "Cancel"],
    [3, "Ação"],
  ] as const) {
    const hit = JSON.parse(lines[index] ?? "null");
    assert.equal(hit?.label, label);
    assert.equal(hit?.app.toLowerCase(), app.replace(/\.exe$/i, "").toLowerCase());
  }
  const worker = createWindowsHitWorker();
  const samples: number[] = [];
  const probe = (index: number) => {
    const point = points[index];
    assert(point);
    const [left, top] = point.split(" ");
    return worker.hit(Number(left), Number(top), process.pid);
  };
  try {
    await waitFor("Windows pointer worker did not start", async () => (await probe(0))?.label === "Apply", 15000);
    for (let round = 0; round < 5; round++) {
      for (const [index, label] of ["Apply", null, "Cancel", "Ação"].entries()) {
        const start = performance.now();
        const hit = await probe(index);
        samples.push(performance.now() - start);
        if (label === null) assert.equal(hit, null, "The pointer worker returned a password field");
        else {
          assert.equal(hit?.label, label);
          assert.equal(hit.app.toLowerCase(), app.replace(/\.exe$/i, "").toLowerCase());
        }
      }
    }
    console.log(JSON.stringify({ windowsPointer: samples.length, latencyMs: latency(samples) }));
  } finally {
    worker.dispose();
  }
}

async function waitFor(message: string, probe: () => Promise<boolean>, timeoutMs = 3000) {
  const deadline = performance.now() + timeoutMs;
  do {
    if (await probe()) return;
    await Bun.sleep(20);
  } while (performance.now() < deadline);
  throw new Error(message);
}

async function benchmark(bin: string, rounds: number, weston?: string) {
  const command = fixtureCommand(weston);
  const suffix = process.platform === "win32" ? ".exe" : "";
  const binary = join(bin, `agent-desktop${suffix}`);
  const version = execFileSync(binary, ["--version"], { encoding: "utf8" }).trim();
  assert.equal(version, `agent-desktop ${AGENT_DESKTOP_VERSION}`);
  if (!command) {
    console.log(
      JSON.stringify({ platform: process.platform, version, rounds, attempts: 0, passed: 0, skipped: "AX permission" }),
    );
    console.log("::warning::AppKit self-test passed. External Mac control skipped because Accessibility is disabled.");
    return;
  }
  const targets: (Marker | undefined)[] = [];
  const control = new AppControl({
    home,
    execPath: join(bin, `agentes-runner${suffix}`),
    log: console.error,
    onPointed: (target) => targets.push(target),
  });
  const agent = { id: crypto.randomUUID(), handle: "native-qa" };
  async function run(command: AppsCommand, args: string[], text?: string) {
    const result = await control.run(agent, { command, args, text });
    if (!result.ok) throw new Error(`${command}: ${result.error.code}: ${result.error.message}`);
    if (command === "snapshot") assert(!JSON.stringify(result.data).includes('"bounds":'));
    return result.data;
  }

  const children: Bun.Subprocess[] = [];
  const steps = ["snapshot", "setValue", "click", "verify", "total"] as const;
  const samples: Record<(typeof steps)[number], number>[] = [];
  const points: number[] = [];
  let attempts = 0;
  let verified = false;
  try {
    if (weston) {
      const compositor = Bun.spawn(
        [
          weston,
          "--backend=headless-backend.so",
          "--shell=kiosk-shell.so",
          "--no-config",
          "--idle-time=0",
          "--socket=doug-qa",
        ],
        { stderr: "inherit" },
      );
      children.push(compositor);
      await waitFor("Weston failed to start", async () => {
        assert.equal(compositor.exitCode, null);
        return statSync(join(home, "doug-qa"), { throwIfNoEntry: false })?.isSocket() === true;
      });
      assert.equal(control.wayland, true);
    } else if (process.platform === "linux")
      children.push(Bun.spawn(["openbox", "--sm-disable"], { stderr: "inherit" }));
    if (process.platform === "win32") command.push("--probe");
    let form = Bun.spawn(command, { stderr: "inherit" });
    children.push(form);
    const shown = async (label: string) => {
      assert.equal(form.exitCode, null, "The test form exited early");
      try {
        return readFileSync(receipt, "utf8") === label;
      } catch {
        return false;
      }
    };
    let app = "";
    const listed = async () => {
      if (!(await shown("Ready"))) return false;
      const reply = await control.run(agent, { command: "list-apps", args: [] });
      if (!reply.ok) {
        if (reply.error.code === "ACTION_NOT_SUPPORTED") return false;
        throw new Error(`${reply.error.code}: ${reply.error.message}`);
      }
      const { apps } = reply.data as { apps: { pid: number; name: string }[] };
      app = apps.find((item) => item.pid === form.pid)?.name ?? "";
      return !!app && apps.filter((item) => item.name === app).length === 1;
    };
    await waitFor("The test form didn't appear in list-apps", listed, 10000);
    if (!weston) {
      await waitFor("Expected exactly one native test window belonging to the form", async () => {
        const { windows } = (await run("list-windows", ["--app", app])) as {
          windows: { title: string; pid: number; app: string }[];
        };
        return windows.filter((win) => win.pid === form.pid && win.title === title && win.app === app).length === 1;
      });
    }
    const snapshot = async (interactive = false) =>
      (await run("snapshot", ["--app", app, ...(interactive ? ["-i", "--compact"] : [])])) as Snapshot;
    if (process.platform === "win32") {
      const protectedRead = await control.run(agent, { command: "snapshot", args: ["--app", app] });
      assert(!protectedRead.ok && protectedRead.error.code === "NOT_ALLOWED");
      await verifyWindowsHit(app);
      writeFileSync(`${receipt}.done`, "");
      await waitFor("Password probe still present", async () => existsSync(`${receipt}.removed`));
    }
    controls(await snapshot(), app, title, "Ready");
    const elapsed = (start: number) => Math.round((performance.now() - start) * 10) / 10;
    const entered = async (label: string) => {
      try {
        return readFileSync(`${receipt}.hover`, "utf8") === label;
      } catch {
        return false;
      }
    };
    let next = (await entered("Draft")) ? "Apply" : "Draft";
    for (let move = 1; move <= rounds; move++) {
      const { draft, apply } = controls(await snapshot(true), app, title);
      if (weston) {
        const denied = await control.run(agent, { command: "hover", args: [draft] });
        assert(!denied.ok && denied.error.code === "ACTION_NOT_SUPPORTED" && denied.error.message.includes("Wayland"));
        assert(await shown("Ready"));
        break;
      }
      const start = performance.now();
      await run("hover", [next === "Draft" ? draft : apply]);
      await waitFor(`The native cursor did not reach ${next}`, () => entered(next));
      points.push(elapsed(start));
      const position = readFileSync(`${receipt}.position`, "utf8").trim();
      const target = targets[move - 1];
      verifyMarker(target, position);
      if (process.platform === "linux") assert(target?.width && target.height, "Missing local target size");
      assert(await shown("Ready"), "Pointing must not click the button");
      next = next === "Draft" ? "Apply" : "Draft";
    }
    for (let round = 1; round <= rounds; round++) {
      attempts++;
      const text = `Café ${round}`;
      const expected = `Applied ${round}: ${text}`;
      const start = performance.now();
      const before = await snapshot(true);
      const { draft, apply } = controls(before, app, title);
      const readMs = elapsed(start);
      if (round === 1) console.log(JSON.stringify({ snapshot: before.tree }));
      const edit = performance.now();
      await run("set-value", [draft], text);
      const editMs = elapsed(edit);
      const click = performance.now();
      await run("click", [apply]);
      const clickMs = elapsed(click);
      const verify = performance.now();
      await waitFor(`The form did not show ${expected}`, () => shown(expected));
      controls(await snapshot(), app, title, expected);
      const ms = { snapshot: readMs, setValue: editMs, click: clickMs, verify: elapsed(verify), total: elapsed(start) };
      samples.push(ms);
      console.log(JSON.stringify({ round, receipt: expected, ms }));
    }
    if (process.platform === "linux") {
      const { draft, apply: beforeDisable } = controls(await snapshot(true), app, title);
      const expected = `Café ${rounds}`;
      const lastReceipt = `Applied ${rounds}: ${expected}`;
      form.kill("SIGUSR2");
      await waitFor("Controls must be disabled", async () => existsSync(`${receipt}.disabled`));
      for (const request of [
        { command: "click", args: [beforeDisable] },
        { command: "set-value", args: [draft], text: "Unexpected" },
      ] as const) {
        const start = performance.now();
        const result = await control.run(agent, { ...request, args: [...request.args] });
        assert(!result.ok && result.error.code === "ACTION_FAILED", `Disabled control accepted ${request.command}`);
        assert(!existsSync(`${receipt}.restored`), "The action waited until the control was re-enabled");
        console.log(JSON.stringify({ disabled: request.command, ms: elapsed(start) }));
      }
      await waitFor("Controls must be re-enabled", async () => existsSync(`${receipt}.restored`));
      assert.equal(readFileSync(`${receipt}.restored`, "utf8"), expected);
      const { draft: previousDraft } = controls(await snapshot(true), app, title);
      const { apply: previousApply } = controls(await snapshot(true), app, title);
      const { apply: beforeRename } = controls(await snapshot(true), app, title);
      const { apply } = controls(await snapshot(true), app, title);
      assert.equal(readFileSync(`${receipt}.value`, "utf8"), expected);
      assert(await shown(lastReceipt), "Re-enabling controls must not release a delayed click");
      form.kill("SIGUSR1");
      await waitFor("Expected the target to change", () => shown("Replaced"));
      if (!weston) {
        const stale = await control.run(agent, { command: "hover", args: [apply] });
        assert(!stale.ok && stale.error.code === "STALE_REF", "An old target must not move the cursor");
      }
      const staleClick = await control.run(agent, { command: "click", args: [beforeRename] });
      assert(!staleClick.ok && staleClick.error.code === "STALE_REF", "An old target must not invoke a renamed button");
      assert(await shown("Replaced"));
      assert.equal(targets.length, weston ? 0 : rounds, "A stale target must not show a marker");
      const previousPid = form.pid;
      const previousApp = app;
      form.kill();
      await form.exited;
      form = Bun.spawn(command, { stderr: "inherit" });
      children.push(form);
      assert.notEqual(form.pid, previousPid);
      await waitFor("Replacement window did not appear", listed, 10000);
      assert.equal(app, previousApp);
      const oldClick = await control.run(agent, { command: "click", args: [previousApply] });
      const oldEdit = await control.run(agent, { command: "set-value", args: [previousDraft], text: "Unexpected" });
      assert(!oldClick.ok && !oldEdit.ok, "References must not carry over to another process");
      const original = controls(await snapshot(), app, title, "Ready");
      const beforeEdit = controls(await snapshot(), app, title, "Ready");
      const pointerTarget = weston ? null : controls(await snapshot(), app, title, "Ready");
      form.kill("SIGHUP");
      await waitFor("Button did not change", async () => existsSync(`${receipt}.recreated`));
      if (pointerTarget) {
        const pointed = await control.run(agent, { command: "hover", args: [pointerTarget.apply] });
        assert(!pointed.ok && pointed.error.code === "STALE_REF", "An old approval pointed to a replacement button");
        assert.equal(targets.length, rounds, "A replacement button must not receive the marker");
      }
      const recreated = await control.run(agent, { command: "click", args: [original.apply] });
      assert(!recreated.ok && recreated.error.code === "STALE_REF", "An old approval followed a replacement button");
      console.log("ok: replacing a button with an identical label invalidated the click");
      const staleEdit = await control.run(agent, {
        command: "set-value",
        args: [beforeEdit.draft],
        text: "Unexpected",
      });
      assert.equal(readFileSync(`${receipt}.value`, "utf8"), expected, "The new field was edited");
      assert(!staleEdit.ok && staleEdit.error.code === "STALE_REF", "An old approval followed a replacement field");
      console.log("ok: replacing a field with an identical label invalidated the edit");
      const fresh = controls(await snapshot(), app, title, "Ready");
      form.kill("SIGHUP");
      await waitFor("Window title did not change", async () => existsSync(`${receipt}.changed`));
      const switched = await control.run(agent, { command: "click", args: [fresh.apply] });
      assert(!switched.ok && switched.error.code === "STALE_REF", "An old approval followed a document change");
      console.log("ok: switching documents in the same window invalidated the click");
      assert(await shown("Ready"));
      assert.equal(readFileSync(`${receipt}.value`, "utf8"), expected);
      console.log("ok: disabled controls, renamed buttons and a replacement window refused old actions");
    }
    verified = true;
  } finally {
    control.stopAll();
    const latencyMs = Object.fromEntries(steps.map((step) => [step, latency(samples.map((sample) => sample[step]))]));
    const summary = {
      platform: process.platform,
      ...(weston ? { session: "wayland" } : {}),
      version,
      rounds,
      attempts,
      verified,
      passed: samples.length,
      latencyMs,
      cursor: { entered: points.length, pointMs: latency(points) },
    };
    console.log(JSON.stringify(summary));
    for (const child of children.reverse()) {
      if (child.exitCode === null) child.kill();
      await child.exited;
    }
  }
}

if (import.meta.main) {
  const [bin, rounds, weston] = process.argv.slice(2);
  assert(bin && rounds);
  await benchmark(bin, Number(rounds), weston);
}
