import type { EventEmitter } from "node:events";
import { type lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import {
  ACCOUNT_STORES,
  type AccountUsers,
  type AgentUser,
  accountLauncher,
  agentHome,
  PROBE_AGENT_UID,
  readAgentUsers,
  trustedRootFile,
  underMaskedRoot,
} from "./agent-users";
import type { StoredConfig } from "./config";
import { killTree } from "./exec";
import { cliSpawn, resolveCommand } from "./executors";
import { CLAUDE_PROBE_ARGS } from "./plan-usage";
import { type RunCommand, systemdBooted } from "./service";
import { type ChildProcess, execFile, spawn } from "./spawn";

/**
 * Whether this computer may offer Claude's own login for all agents, asked at the runner's start and every
 * `SELF_CHECK_EVERY_MS`: every barrier it relies on, tried for real on a stand-in sign-in and agent.
 */
export const SELF_CHECK_EVERY_MS = 6 * 3600_000;
/** After a failed check: soon, and again while it keeps failing. */
export const SELF_CHECK_RETRY_MS = 5 * 60_000;
const PROBE_ACCOUNT = "00000000-0000-4000-8000-000000000000";
const PROBE_AGENT: AgentUser = { id: PROBE_ACCOUNT, user: "ag-00000000", uid: PROBE_AGENT_UID };
const PROBE_TIMEOUT_MS = 20_000;

/**
 * Run as the stand-in agent (`$1` the sign-in's folder, `$2` the probe CLI's pid); succeeds only when the kernel
 * refused each. Opening `/proc/<pid>/mem` takes the same check as a ptrace attach, with no tool for it installed.
 * Refused means refused: a path or process that isn't there would otherwise pass. The one exception is `/proc/<pid>`:
 * under `hidepid=invisible`, as on the Cloud's machines, the kernel answers another user that it doesn't exist. `kill`
 * comes last and tells the two apart: only a process that is there, and not this user's, gives "not permitted".
 */
export const REFUSED = [
  "export LC_ALL=C",
  'refused() { o=$("$@" 2>&1) && return 1; case "$o" in *"ermission denied"*|*"not permitted"*) ;; *) return 1 ;; esac; }',
  'hidden() { o=$("$@" 2>&1) && return 1; case "$o" in *"No such file"*|*"ermission denied"*) ;; *) return 1 ;; esac; }',
  'refused ls "$1/config" && refused ls "$1/run" && hidden cat "/proc/$2/environ" && hidden head -c1 "/proc/$2/mem" && refused kill -0 "$2"',
].join("\n");

type Exec = (argv: string[], env: NodeJS.ProcessEnv) => Promise<boolean>;
type AsyncRun = (file: string, args: string[]) => Promise<{ code: number; output: string }>;

const execOk: Exec = ([file, ...args], env) =>
  new Promise((resolve) => {
    execFile(file as string, args, { env, timeout: PROBE_TIMEOUT_MS }, (error) => resolve(!error));
  });

const runAsync: AsyncRun = (file, args) =>
  new Promise((resolve) => {
    execFile(file, args, { encoding: "utf8", timeout: PROBE_TIMEOUT_MS }, (error, stdout, stderr) => {
      if (error && typeof error.code === "string") {
        resolve({ code: 127, output: error.message });
        return;
      }
      const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
      resolve({ code, output: `${stdout ?? ""}${stderr ?? ""}`.trim() });
    });
  });

/** Starts the probe CLI, awaits `onInit` while the CLI stays alive, then terminates its process group. */
function probeCli(
  command: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  onInit: (msg: Record<string, unknown>) => Promise<string>,
): Promise<string | null> {
  return new Promise((resolve) => {
    const cmd = cliSpawn(command, [...CLAUDE_PROBE_ARGS, "--tools", "ToolSearch"], env.PATH);
    let child: ChildProcess;
    try {
      child = spawn(cmd.file, cmd.args, {
        cwd,
        env: cmd.env ? { ...env, ...cmd.env } : env,
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
        detached: process.platform !== "win32",
        windowsVerbatimArguments: cmd.windowsVerbatimArguments,
      });
    } catch {
      resolve(null);
      return;
    }
    let done = false;
    let handling = false;
    const finish = (v: string | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      killTree(child, "SIGKILL");
      resolve(v);
    };
    const timer = setTimeout(() => finish(null), PROBE_TIMEOUT_MS);
    timer.unref?.();
    child.stdin?.on("error", () => {});
    (child as unknown as EventEmitter).on("error", () => {
      if (!handling) finish(null);
    });
    if (!child.stdout) return finish(null);
    const lines = createInterface({ input: child.stdout, crlfDelay: Number.POSITIVE_INFINITY });
    const events = lines as unknown as EventEmitter;
    events.on("line", (line: string) => {
      if (done || handling) return;
      let msg: unknown;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;
      const obj = msg as Record<string, unknown>;
      if (obj.type !== "system" || obj.subtype !== "init") return;
      handling = true;
      void onInit(obj).then(
        (res) => finish(res),
        () => finish(null),
      );
    });
    events.on("close", () => {
      if (!handling) finish(null);
    });
    try {
      child.stdin?.write(`${JSON.stringify({ type: "user", message: { role: "user", content: "." } })}\n`);
    } catch {
      // gone: its end settles
    }
  });
}

export interface SelfCheck {
  config: StoredConfig;
  users: Pick<AccountUsers, "ensure" | "room">;
  home: string;
  /** The runner's own command, a runtime and its script unless compiled: the relay the CLI starts, all of it as its user. */
  relay: string[];
  /** Tests. */
  cli?: string[];
  systemd?: boolean;
  run?: RunCommand;
  stat?: typeof lstatSync;
  launcher?: typeof accountLauncher;
  exec?: Exec;
}

/** Bytes that left a route uncounted by the relay, on the computer and in the agent's namespace. */
async function directBytes(uid: number, run: AsyncRun): Promise<number> {
  const list = ["-j", "list", "counter", "inet", "agentes_egress", "legacy_direct"];
  const results = await Promise.all([
    run("nft", list),
    run("nsenter", [`--net=/run/netns/agentes-${uid}`, "nft", ...list]),
  ]);
  let bytes = 0;
  for (const r of results) {
    try {
      const rows = (JSON.parse(r.output) as { nftables: { counter?: { bytes?: number } }[] }).nftables;
      bytes += rows.reduce((sum, row) => sum + (row.counter?.bytes ?? 0), 0);
    } catch {
      // no such table here
    }
  }
  return bytes;
}

/** Null when everything held; otherwise why not, for the machine's status. */
export async function accountSelfCheck(c: SelfCheck): Promise<string | null> {
  const spec = c.config.claudeSharedLogin;
  if (!spec) return "The feature is off";
  if (spec.refresh === "B" && !spec.refreshLock) return "Refresh mode B needs the name of the CLI's lock (refreshLock)";
  const syncRun = c.run;
  const run: AsyncRun = syncRun ? (file, args) => Promise.resolve(syncRun(file, args)) : runAsync;
  const launcher = c.launcher ?? accountLauncher;
  if (!(c.systemd ?? systemdBooted())) return "It needs systemd";

  const [claude = "claude", ...pre] = c.cli ?? [];
  const file = resolveCommand(claude, process.env.PATH);
  const cli = c.cli ? file : realpathSync.native(file);
  try {
    trustedRootFile(cli, "Claude CLI", c.stat);
    for (const [i, part] of c.relay.entries()) trustedRootFile(realpathSync.native(part), "runner", c.stat, i > 0);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  if (underMaskedRoot(cli)) return `The Claude CLI is inside a folder its own view hides (${cli})`;
  const why = await probe(c, cli, pre, run, launcher);
  if (!why) return null;
  // Any version runs: the one installed only goes with a failure, so a report shows which CLI changed what.
  const version = /\d+\.\d+\.\d+/.exec((await run(cli, [...pre, "--version"])).output)?.[0];
  return version ? `${why} (Claude CLI ${version})` : why;
}

/** The stand-in agent against the sign-in's user, then the network route. */
async function probe(
  c: SelfCheck,
  cli: string,
  pre: string[],
  run: AsyncRun,
  launcher: typeof accountLauncher,
): Promise<string | null> {
  const account = c.users.ensure(PROBE_ACCOUNT);
  c.users.room(account, PROBE_AGENT.uid);
  const view = launcher(account, PROBE_AGENT, path.join(agentHome(PROBE_AGENT.user), "probe"));
  const said = await probeCli([...view.prefix, cli, ...pre], view.home, view.env, async (msg) => {
    const tools = Array.isArray(msg.tools) ? msg.tools : null;
    const extra = tools?.find((t) => t !== "ToolSearch" && !String(t).startsWith("mcp__agentes__"));
    if (!tools || extra !== undefined) return `The Claude CLI kept a tool of its own (${String(extra)})`;
    const pid = /^\d+$/m.exec((await run("pgrep", ["-o", "-U", String(account.uid)])).output)?.[0];
    if (!pid) return "The Claude CLI's process wasn't found";
    const probeArgs = [`--reuid=${PROBE_AGENT.uid}`, `--regid=${PROBE_AGENT.uid}`, "--clear-groups", "--"];
    const store = path.join(ACCOUNT_STORES, account.id);
    const refused = await run("/usr/bin/setpriv", [...probeArgs, "/bin/sh", "-c", REFUSED, "sh", store, pid]);
    return refused.code === 0 ? "" : "An agent's user reached the sign-in's folders or process";
  });
  if (said === null) return "The Claude CLI didn't start as the sign-in's user";
  if (said) return said;

  const { networkLauncher, networkMark, networkRevision, networkAuthRoute, server } = c.config;
  if (!networkLauncher) return null;
  if (!networkAuthRoute) return "The agents' networks don't route the sign-in's user";
  // Only a real agent's uid: the network hook starts namespaces for nothing else.
  const agent = readAgentUsers(c.home)[0];
  if (!agent) return "No agent here yet to try the network with";
  c.users.room(account, agent.uid);
  const routed: AgentUser = { ...agent, networkLauncher, networkMark, networkRevision };
  const egress = launcher(account, routed, path.join(agentHome(agent.user), "probe"));
  const before = await directBytes(agent.uid, run);
  const left = await (c.exec ?? execOk)(
    [
      ...egress.prefix,
      "/usr/bin/curl",
      "-q",
      "--noproxy",
      "*",
      "--silent",
      "--fail",
      "--output",
      "/dev/null",
      "--max-time",
      "10",
      `${server ?? ""}/api/machines/ip`,
    ],
    egress.env,
  );
  if (!left) return "The sign-in's user has no way out of the agent's network";
  return (await directBytes(agent.uid, run)) === before ? null : "The sign-in's user left outside the relay";
}
