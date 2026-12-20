import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { AGENT_DESKTOP_VERSION } from "@dougbot/adapters/machine-protocol";
import { AppControl } from "../../../server/runner/apps";

const home = process.cwd();
const title = `Workbench${process.pid}`;
const receipt = join(home, "receipt");
const send = (data: object) => writeSync(3, `${JSON.stringify(data)}\n`);

async function serve() {
  const [binary, task] = process.argv.slice(2);
  assert(process.platform === "linux" && binary && isAbsolute(binary));
  assert(task && ["filter", "settings", "ticket"].includes(task));
  assert(basename(home).startsWith("desktop-benchmark-") && process.env.HOME === home);
  assert(process.env.XDG_RUNTIME_DIR === home && process.env.TMPDIR === home);
  assert(/^:(99|[1-9]\d{2,})$/.test(process.env.DISPLAY ?? ""));
  assert(process.env.XAUTHORITY?.startsWith(join(home, "xvfb-run.")));
  assert(process.env.DBUS_SESSION_BUS_ADDRESS?.startsWith("unix:path=/tmp/dbus-"));
  assert(!process.env.WAYLAND_DISPLAY && !process.env.AT_SPI_BUS_ADDRESS);
  const version = execFileSync(binary, ["--version"], { encoding: "utf8", timeout: 2000 }).trim();
  assert.equal(version, `agent-desktop ${AGENT_DESKTOP_VERSION}`);
  const control = new AppControl({ home, command: [binary], log: () => {} });
  const agent = { id: crypto.randomUUID(), handle: "benchmark" };
  const fixture = join(import.meta.dir, "../../../../packages/engine/eval/desktop/fixtures/workbench.py");
  const children: Bun.Subprocess[] = [];
  const start = (command: string[]) => {
    const child = Bun.spawn(command, { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    children.push(child);
    return child;
  };
  const run = (command: string, args: string[], text?: string) =>
    control.run(agent, { command, args, text }, AbortSignal.timeout(3000));
  try {
    const wm = start(["/usr/bin/openbox", "--sm-disable"]);
    const form = start(["/usr/bin/python3", "-I", fixture, title, task]);
    let app: string | undefined;
    const deadline = performance.now() + 9000;
    while (!app && performance.now() < deadline) {
      await Bun.sleep(25);
      assert(form.exitCode === null && wm.exitCode === null);
      if (!existsSync(receipt)) continue;
      const listed = await run("list-apps", []);
      if (!listed.ok) continue;
      const { apps } = listed.data as { apps: { pid: number; name: string }[] };
      app = apps.find((entry) => entry.pid === form.pid)?.name;
      if (app) assert.equal(apps.filter((entry) => entry.name === app).length, 1);
    }
    assert(app);
    send({ version });
    let snapshotId = "";
    for await (const line of createInterface({ input: process.stdin })) {
      assert(form.exitCode === null && wm.exitCode === null);
      const { op, command, ref, text } = JSON.parse(line);
      if (op === "act") {
        assert(["click", "check", "uncheck", "set-value", "type", "focus"].includes(command));
        assert(snapshotId && typeof ref === "string" && ref.startsWith(`@${snapshotId}:`));
        const action = await run(command, [ref], text);
        if (!action.ok) {
          send({ error: "action_failed" });
          continue;
        }
      } else assert.equal(op, "observe");
      const look = await run("snapshot", ["--app", app]);
      assert(look.ok);
      const data = look.data as {
        app: string;
        snapshot_id: string;
        window?: { title?: string };
        tree: { name?: string };
      };
      assert.equal(data.app, app);
      assert.equal(data.window?.title ?? data.tree.name, title);
      snapshotId = data.snapshot_id;
      send({ tree: data.tree, receipt: readFileSync(receipt, "utf8") });
    }
  } finally {
    control.stopAll();
    for (const child of children.reverse()) {
      if (child.exitCode === null) child.kill();
      await child.exited;
    }
  }
}

if (import.meta.main) await serve();
