import { spawn } from "node:child_process";
import type { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { AGENT_DESKTOP_VERSION } from "@dougbot/adapters/machine-protocol";
import { observeSnapshot, type ScreenAction } from "../../src/screen";
import { type Task, tasks, type Workbench } from "./workbench";

interface NativeElement {
  role: string;
  name?: string;
  value?: string;
  states?: string[];
  ref_id?: string;
  children?: NativeElement[];
}

interface NativeLook {
  tree: NativeElement;
  receipt: string;
}

export function linuxSnapshot(task: Task, { tree, receipt }: NativeLook) {
  const refs = new Map<string, string>();
  const lines: string[] = [];
  let visible = false;
  function walk(node: NativeElement, depth: number) {
    const role = node.role === "textfield" ? "textbox" : node.role === "radiobutton" ? "radio" : node.role;
    if (role === "statictext" && node.name === receipt) visible = true;
    const attributes = [...(node.states ?? [])];
    if (node.ref_id) {
      const ref = /^@[a-z0-9]+:(e\d+)$/.exec(node.ref_id)?.[1];
      if (!ref || refs.has(ref)) throw new Error("invalid_native_ref");
      refs.set(ref, node.ref_id);
      attributes.push(`ref=${ref}`);
    }
    const name = node.name ? ` ${JSON.stringify(node.name)}` : "";
    const suffix = attributes.length ? ` [${attributes.join(", ")}]` : "";
    const value = node.value ? `: ${JSON.stringify(node.value)}` : "";
    lines.push(`${"  ".repeat(depth)}- ${role}${name}${suffix}${value}`);
    for (const child of node.children ?? []) walk(child, depth + 1);
  }
  walk(tree, 0);
  return {
    observation: observeSnapshot({ text: lines.join("\n"), title: tree.name }),
    verified: visible && receipt === tasks[task].receipt,
    refs,
  };
}

export function linuxAction(action: ScreenAction, refs: Map<string, string>) {
  if (!("at" in action) || !("ref" in action.at)) return null;
  const ref = refs.get(action.at.ref);
  if (!ref) return null;
  switch (action.kind) {
    case "click":
    case "focus":
    case "check":
    case "uncheck":
      return { op: "act", command: action.kind, ref };
    case "fill":
    case "type":
      return { op: "act", command: action.kind === "fill" ? "set-value" : "type", ref, text: action.text };
    default:
      return null;
  }
}

export function linuxEnvironment(home: string) {
  return {
    PATH: "/usr/bin:/bin",
    LANG: "C.UTF-8",
    HOME: home,
    TMPDIR: home,
    XDG_RUNTIME_DIR: home,
    GDK_BACKEND: "x11",
    NO_AT_BRIDGE: "0",
  };
}

export async function openLinux(task: Task): Promise<Workbench> {
  const binary = Bun.which("agent-desktop");
  if (process.platform !== "linux" || !binary) throw new Error("linux_unavailable");
  const worker = join(import.meta.dir, "../../../../apps/desktop/scripts/benchmark-native/linux.ts");
  const home = mkdtempSync("/tmp/desktop-benchmark-");
  const args = ["-a", "/usr/bin/dbus-run-session", "--", process.execPath, "--no-env-file", "--install=disable"];
  const child = spawn("/usr/bin/xvfb-run", [...args, worker, binary, task], {
    cwd: home,
    env: linuxEnvironment(home),
    stdio: ["pipe", "ignore", "ignore", "pipe"],
    detached: true,
  });
  const input = child.stdin;
  if (!input) throw new Error("linux_stdin");
  const lines = createInterface({ input: child.stdio[3] as Readable });
  const responses = lines[Symbol.asyncIterator]();
  const exited = new Promise<void>((resolve) => {
    const finish = () => {
      lines.close();
      resolve();
    };
    const events = child as unknown as EventEmitter;
    events.once("exit", finish);
    events.once("error", finish);
  });
  input.on("error", () => lines.close());
  const terminate = () => {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }
    lines.close();
  };
  const close = async () => {
    input.end();
    const timer = setTimeout(terminate, 2000);
    await exited;
    clearTimeout(timer);
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  };
  const read = async <Result>(request?: object): Promise<Result> => {
    const timer = setTimeout(terminate, request ? 6500 : 15000);
    try {
      if (request) input.write(`${JSON.stringify(request)}\n`);
      const line = await responses.next();
      if (line.done) throw new Error("linux_closed");
      return JSON.parse(line.value);
    } finally {
      clearTimeout(timer);
    }
  };
  const version = `agent-desktop ${AGENT_DESKTOP_VERSION}`;
  try {
    if ((await read<{ version: string }>()).version !== version) throw new Error("linux_version");
  } catch (error) {
    await close();
    throw error;
  }
  let current: ReturnType<typeof linuxSnapshot> | undefined;
  async function snapshot(command: object) {
    const response = await read<NativeLook | { error: string }>(command);
    if ("error" in response) return null;
    current = linuxSnapshot(task, response);
    return current.observation;
  }
  return {
    kind: "desktop",
    version,
    close,
    verified: () => current?.verified ?? false,
    async observe() {
      const observation = await snapshot({ op: "observe" });
      if (!observation) throw new Error("linux_observation");
      return observation;
    },
    async perform(action) {
      if (action.kind === "pause") {
        await Bun.sleep(action.ms);
        return { ok: true, observation: null };
      }
      const command = current && linuxAction(action, current.refs);
      const observation = command ? await snapshot(command) : null;
      return observation
        ? { ok: true, observation }
        : { ok: false, error: "Use a current native control ref for click, check, uncheck or fill." };
    },
  };
}
