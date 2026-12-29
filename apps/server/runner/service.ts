import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { boxLine } from "./box";
import { DEFAULT_AGENT_UID_RANGE, pairedConfig, runnerHome, updateConfig } from "./config";
import { thisRunner } from "./launch";
import { DOUGBOT_NAMES, desktopLaunchdPrefix, LEGACY_NAMES, RUNNER_PRODUCT, type RunnerNames } from "./names";
import type { ScopeKind } from "./scope-gate";
import {
  homeBusy,
  homeConfigs,
  inside,
  launcherText,
  legacyHomes,
  moveHome,
  renameRunnerFiles,
  repointAlternates,
  swapRoot,
} from "./service-move";
import { spawnSync } from "./spawn";
import { xmlEscape } from "./xml";

/** What `service install` installs, on every computer (docs/adr/doug-0211-runner-names.md). */
export const SERVICE_NAME: string = DOUGBOT_NAMES.command;
export const LAUNCHD_LABEL: string = DOUGBOT_NAMES.launchdLabel;
export const WINDOWS_TASK: string = DOUGBOT_NAMES.windowsTask;
export const SYSTEM_UNIT_PATH = `/etc/systemd/system/${SERVICE_NAME}.service`;
/**
 * The service a runner installed before DougBot's names has, which is also the agentes.chat runner's: read to keep
 * that runner working and to move it to DougBot's names, and taken off only when it runs this runner (`runsThisRunner`).
 */
export const LEGACY_SERVICE_NAME: string = LEGACY_NAMES.command;
export const LEGACY_LAUNCHD_LABEL: string = LEGACY_NAMES.launchdLabel;
export const LEGACY_WINDOWS_TASK: string = LEGACY_NAMES.windowsTask;
export const LEGACY_SYSTEM_UNIT_PATH = `/etc/systemd/system/${LEGACY_SERVICE_NAME}.service`;
/** The service's names: its systemd unit and its launchd label. */
const serviceNames = (names: RunnerNames) => ({ unit: names.command, label: names.launchdLabel });
/** The root service's PATH: only folders root owns, never the installing shell's. */
const SYSTEM_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

let bootedSystemd: boolean | undefined;
/** Whether systemd runs this computer (PID 1), checked once. */
export function systemdBooted(): boolean {
  bootedSystemd ??= existsSync("/run/systemd/system");
  return bootedSystemd;
}

/** System mode: each agent's processes run in its own slice, `agents-<uid>.slice` (inside `agents.slice`). */
const AGENT_SLICE_PREFIX = "agents-";
export const agentSlice = (uid: number) => `${AGENT_SLICE_PREFIX}${uid}.slice`;
/**
 * Inside it, the agent's Chrome and its AI CLIs each in a slice of their own (`scope-gate.ts`):
 * `agents-<uid>-browser.slice`, `agents-<uid>-cli.slice`. These names are a contract: an operator's network guard may read them.
 */
export const agentCategorySlice = (uid: number, kind: ScopeKind) => `${AGENT_SLICE_PREFIX}${uid}-${kind}.slice`;
/**
 * What the agents may use, as two drop-ins: `each` for the slice prefix, which every agent's slice and its
 * sub-slices get, and `all` for `agents.slice`, all of them together. The agents share the computer: no agent has
 * memory or CPUs of its own, so one busy agent may use all the agents have, and each sees what the others use
 * (`agentes-runner computer`). `each` gives every agent the same CPU weight, which keeps the CPU controller on
 * below `agents.slice` (with no CPU setting systemd turns it off there): busy agents then get an equal share each,
 * however many threads one runs. It also keeps one agent's runaway processes from taking every task. `all` keeps
 * the rest of the computer for the system: half its tasks, so it can still start a process when the agents run
 * away, and a share of its RAM, which systemd works out each time it loads the units (every boot and
 * `daemon-reload`), so the file fits any computer. At `MemoryMax` the kernel takes back the agents' cache and swaps
 * their idle memory out where it can, then stops the process its OOM score ranks first (the biggest, Chrome's pages
 * before anything else). No `MemoryHigh`: past it, agents with
 * nothing left to give back (no swap) only crawl until their commands time out, where one should fail. Their swap
 * holds a third of their memory at most (`MemorySwapMax`, in bytes from the RAM at install: systemd's share there
 * is of the swap, and only in recent versions). Swap in RAM (the Cloud's zram) holds it outside the slices,
 * compressed: the share counts it at half its size. A Chrome page whose allocation or thread start fails dies
 * (SIGTRAP, the sad tab's "error code 5"): with a few tabs, the desktop and a CLI's tools, an agent passes 1,000
 * threads.
 */
export function agentLimits(memoryBytes: number, host: boolean): { each: string; all: string } {
  const share = host ? HOST_AGENTS_SHARE : AGENTS_SHARE;
  const swapMiB = Math.floor((memoryBytes * share) / 100 / 3 / 2 ** 20);
  return {
    each: "[Slice]\nCPUWeight=100\nTasksMax=4096\n",
    all: `[Slice]\nMemoryMax=${share}%\nMemorySwapMax=${swapMiB}M\nTasksMax=50%\n`,
  };
}
/**
 * The agents' share of the RAM, all of them together. With their swap in RAM at half its size, they take 87.5% at
 * most, about 1 GiB of 8 GB left to the system, the runner and any operator's guard beside it. On the server's own computer
 * (`host`) they take 58% at most, about 1.6 GiB of 4 GB left to Docker, Postgres and the server too.
 */
const AGENTS_SHARE = 75;
const HOST_AGENTS_SHARE = 50;
/** The drop-ins sit next to the unit (`/etc/systemd/system`). */
export const agentSliceLimitsPath = (unitPath = SYSTEM_UNIT_PATH) =>
  path.join(path.dirname(unitPath), `${AGENT_SLICE_PREFIX}.slice.d`, "limits.conf");
export const allAgentsLimitsPath = (unitPath = SYSTEM_UNIT_PATH) =>
  path.join(path.dirname(unitPath), "agents.slice.d", "limits.conf");
/** `agents.slice` in the cgroup tree (cgroup v2), where its counters are (`memory.events`). */
export const AGENTS_CGROUP = "/sys/fs/cgroup/agents.slice";
export const agentCgroup = (uid: number) => path.join(AGENTS_CGROUP, agentSlice(uid));
/**
 * Each agent's own /dev/shm and /run/lock (`<uid>/shm`, `lock`): in memory as the computer's are, on a tmpfs of the
 * agent's own at `<uid>`, in a folder only root can reach. Its /tmp is `<uid>/tmp` there too, in that tmpfs or
 * (`agentTmpOnDisk`) bound from `AGENT_DISK_TMP_ROOT`.
 */
export const AGENT_RAM_ROOT = `/run/${RUNNER_PRODUCT}-runner-tmp`;
/** Each agent's own /var/tmp (`<uid>/var-tmp`): on disk as the computer's is, in a folder only root can reach. */
export const AGENT_TMP_ROOT = `/var/lib/${RUNNER_PRODUCT}-runner-tmp`;
/**
 * The agents' /tmp on disk (`agentTmpOnDisk`), in a folder only root can reach: a filesystem of their own, `image`,
 * made anew at every boot and mounted at `fs`, each agent's /tmp `fs/<uid>`. On the system disk: never under the
 * workspace's paths, which the Cloud keeps on a data disk that moves and backups copy.
 */
export const AGENT_DISK_TMP_ROOT = `/var/cache/${RUNNER_PRODUCT}-runner-tmp`;
export const agentTmp = (uid: number) => path.join(AGENT_RAM_ROOT, String(uid), "tmp");
/**
 * systemd-tmpfiles' lines for them: what agents leave goes after 10 days, 30 in /var/tmp, as in a stock system (the
 * agents' /tmp on disk too, through its bind in the agent's tmpfs). The boot removes the image of the agents' /tmp on
 * disk (`r!`: never on a later `--remove`), so a computer switched back to memory doesn't keep its room. Each agent's
 * runtime dir (`run`, ADR 0169) never ages, as logind's don't: a container up for weeks keeps its state there.
 */
export const AGENT_TMP_CLEANUP = `# DougBot runner: each agent's own temporary folders\ne ${AGENT_RAM_ROOT}/*/* - - - 10d\nx ${AGENT_RAM_ROOT}/*/run\ne ${AGENT_TMP_ROOT}/*/* - - - 30d\nr! ${AGENT_DISK_TMP_ROOT}/image\n`;
/** In `/etc/tmpfiles.d`, two folders up from the unit's (`/etc/systemd/system`), named as the unit is. */
export const agentTmpCleanupPath = (unitPath = SYSTEM_UNIT_PATH) =>
  path.join(path.dirname(unitPath), "..", "..", "tmpfiles.d", `${path.basename(unitPath, ".service")}.conf`);

/**
 * How the service starts the runner: this runtime (node or bun) and this
 * script, absolute; or a compiled runner alone (`script` absent, ADR 0036).
 */
export interface Launch {
  runtime: string;
  script?: string;
  home: string;
  /** The PATH services get (default: the installing shell's). */
  path?: string;
}

export function currentLaunch(): Launch {
  const [runtime, script] = thisRunner();
  return { runtime: runtime as string, ...(script ? { script } : {}), home: runnerHome() };
}

/** The command line people can run themselves (shown when no service can be installed). */
const plainCommand = (launch: Launch) => [launch.runtime, ...(launch.script ? [launch.script] : [])].join(" ");

/** systemd's quoting: double quotes, backslash and `$`/`%` escaped. */
export function systemdQuote(s: string) {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\$/g, "$$$$").replace(/%/g, "%%")}"`;
}

/** `Environment=` takes no `$` expansion, only `%` specifiers. */
export function systemdEnv(name: string, value: string) {
  return `"${name}=${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;
}

export function systemdUnitPath(home = os.homedir(), unit = SERVICE_NAME) {
  return path.join(home, ".config", "systemd", "user", `${unit}.service`);
}

export function launchdPlistPath(home = os.homedir(), label = LAUNCHD_LABEL) {
  return path.join(home, "Library", "LaunchAgents", `${label}.plist`);
}

/** A program that runs in the background: the runner, or the server of a native install (`agentes-server`). */
export interface ServiceDefinition {
  /** The systemd unit's name. */
  unit: string;
  /** The launchd agent's label. */
  label: string;
  description: string;
  /** The program, absolute: a runtime and its script, or one executable. */
  program: string[];
  args: readonly string[];
  env: [name: string, value: string][];
  /** systemd: exit codes after which it isn't restarted, since retrying can't fix them. */
  finalExits: number[];
  /** Stopping or restarting it leaves the processes it started running (the runner's background tasks). */
  keepChildren?: boolean;
  /** launchd: the file its output goes to (none: discarded). */
  log?: string;
}

/** The systemd unit of a service. `KillMode=process` keeps its children, which are in the unit's cgroup. */
export function systemdUnitText(d: ServiceDefinition, wantedBy: string): string {
  // Plain words (a command, a URL, a path) as they are; anything else quoted.
  const args = d.args.map((a) => (/^[\w./:-]+$/.test(a) ? a : systemdQuote(a)));
  return [
    "[Unit]",
    `Description=${d.description}`,
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    `ExecStart=${[...d.program.map(systemdQuote), ...args].join(" ")}`,
    ...d.env.map(([name, value]) => `Environment=${systemdEnv(name, value)}`),
    "Restart=always",
    "RestartSec=5",
    `RestartPreventExitStatus=${d.finalExits.join(" ")}`,
    ...(d.keepChildren ? ["KillMode=process"] : []),
    "",
    "[Install]",
    `WantedBy=${wantedBy}`,
    "",
  ].join("\n");
}

/** The launchd agent of a service: started at login, and again whenever it exits with an error. */
export function launchdPlistText(d: ServiceDefinition): string {
  const s = (v: string) => `<string>${xmlEscape(v)}</string>`;
  const env = d.env.map(([name, value]) => `\n    <key>${xmlEscape(name)}</key>\n    ${s(value)}`).join("");
  const output = d.log
    ? ["StandardOutPath", "StandardErrorPath"].map((key) => `  <key>${key}</key>\n  ${s(d.log ?? "")}`)
    : [];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  ${s(d.label)}
  <key>ProgramArguments</key>
  <array>
    ${[...d.program, ...d.args].map(s).join("\n    ")}
  </array>${env ? `\n  <key>EnvironmentVariables</key>\n  <dict>${env}\n  </dict>` : ""}
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
${[...(d.keepChildren ? ["  <key>AbandonProcessGroup</key>\n  <true/>"] : []), "  <key>ThrottleInterval</key>\n  <integer>10</integer>", ...output].join("\n")}
</dict>
</plist>
`;
}

/**
 * The runner's service. Exit codes 0 (another runner took over), 2 (token
 * revoked) and 3 (runner too old) don't restart: retrying can't fix them; under
 * launchd the runner exits 0 for them (see main.ts). Stopping or restarting the
 * runner (an update) leaves its background tasks running (ADR 0029). The PATH
 * is the install-time one: tasks find claude, codex, git, node, gh.
 */
function runnerService(
  launch: Launch,
  o: {
    description: string;
    path: string;
    args?: readonly string[];
    manager: "systemd" | "launchd";
    /** The service's names (default DougBot's; an earlier runner's only while it keeps them, `toDougbotNames`). */
    names?: RunnerNames;
  },
): ServiceDefinition {
  return {
    ...serviceNames(o.names ?? DOUGBOT_NAMES),
    description: o.description,
    program: [launch.runtime, ...(launch.script ? [launch.script] : [])],
    args: o.args ?? ["start"],
    env: [
      ["DOUGBOT_RUNNER_HOME", launch.home],
      ["DOUGBOT_RUNNER_SERVICE", o.manager],
      ["PATH", o.path],
    ],
    finalExits: [0, 2, 3],
    keepChildren: true,
    log: path.join(launch.home, "runner.log"),
  };
}

/** The user unit. `args`: the runner's command (default `start`; `host …` for the server's own computer). */
export function systemdUnit(launch: Launch, args?: readonly string[], names?: RunnerNames): string {
  return systemdUnitText(
    runnerService(launch, {
      ...(names ? { names } : {}),
      // `host …`: the server's own computer in simple mode (ADR 0153 §5).
      description: `DougBot runner (${args?.[0] === "host" ? "this server's computer" : "connected computer"})`,
      path: launch.path ?? process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      manager: "systemd",
      ...(args ? { args } : {}),
    }),
    "default.target",
  );
}

/** System mode's unit (`SYSTEM_UNIT_PATH`): root, for the whole computer, from boot. */
export function systemdSystemUnit(launch: Launch, args?: readonly string[], names?: RunnerNames): string {
  return systemdUnitText(
    runnerService(launch, {
      ...(names ? { names } : {}),
      description: "DougBot runner (each agent as its own user)",
      path: SYSTEM_PATH,
      manager: "systemd",
      ...(args ? { args } : {}),
    }),
    "multi-user.target",
  );
}

/** The launchd agent. */
export function launchdPlist(launch: Launch, args: readonly string[] = ["start"], names?: RunnerNames): string {
  return launchdPlistText(
    runnerService(launch, {
      ...(names ? { names } : {}),
      description: "DougBot runner (connected computer)",
      path: process.env.PATH || "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
      manager: "launchd",
      args,
    }),
  );
}

/** Label prefix for desktop-managed background LaunchAgents (one per paired home, ADR doug-0100). */
export const DESKTOP_LAUNCHD_PREFIX = desktopLaunchdPrefix();

/** Sanitized LaunchAgent label for a desktop home id. */
export function desktopLaunchAgentLabel(homeId: string): string {
  const safe = homeId.replace(/[^a-zA-Z0-9_-]/g, "");
  return `${DESKTOP_LAUNCHD_PREFIX}${safe || "default"}`;
}

/** LaunchAgent plist that keeps a desktop-paired home running in the background after the app closes. */
export function desktopLaunchAgentPlist(launch: Launch, homeId: string): string {
  const label = desktopLaunchAgentLabel(homeId);
  return launchdPlistText({
    ...runnerService(launch, {
      description: `DougBot runner (${homeId})`,
      path: launch.path ?? process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
      manager: "launchd",
      args: ["start"],
    }),
    label,
  });
}

/** cmd.exe quoting for one argument inside `/TR "…"`. */
export function windowsTaskCommand(
  launch: Launch,
  task: string = WINDOWS_TASK,
): { install: string; run: string; uninstall: string } {
  const tr = `${[launch.runtime, ...(launch.script ? [launch.script] : [])].map((a) => `\\"${a}\\"`).join(" ")} start`;
  return {
    install: `schtasks /Create /TN ${task} /SC ONLOGON /RL LIMITED /F /TR "${tr}"`,
    run: `schtasks /Run /TN ${task}`,
    uninstall: `schtasks /Delete /TN ${task} /F`,
  };
}

interface RunResult {
  code: number;
  output: string;
}

export type RunCommand = (file: string, args: string[]) => RunResult;

export const runSync: RunCommand = (file, args) => {
  const r = spawnSync(file, args, { encoding: "utf8" });
  if (r.error) return { code: 127, output: r.error.message };
  return { code: r.status ?? 1, output: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
};

export function systemdUserAvailable(run: RunCommand = runSync) {
  return process.platform === "linux" && run("systemctl", ["--user", "show-environment"]).code === 0;
}

/** systemd's version from `systemctl --version` ("systemd 257 (257.13-1~deb13u1)"); 0 when it isn't there. */
export const systemdVersion = (text: string) => Number(/^systemd (\d+)\b/m.exec(text)?.[1] ?? 0);

let systemdHere: number | undefined;
/** This computer's systemd version (`systemdVersion`), asked once. */
export function installedSystemd(run: RunCommand = runSync): number {
  systemdHere ??= systemdVersion(run("systemctl", ["--version"]).output);
  return systemdHere;
}

/**
 * Whether this systemd takes `OOMPolicy=` on a scope (253 and later). By default it then stops the whole scope
 * when the kernel stops one of its processes for memory; older ones refuse the setting, and leave the rest running.
 */
export function scopeOomPolicy(run: RunCommand = runSync): boolean {
  return installedSystemd(run) >= 253;
}

export interface ServiceIo {
  print: (line: string) => void;
  run?: RunCommand;
  launch?: Launch;
  sleep?: (ms: number) => void;
  /** The runner's command the service runs (default `start`; `host …`: the server's own computer). */
  args?: readonly string[];
  /**
   * `--when-idle` (systemd): a service already running isn't restarted now but asked to restart once nothing runs
   * there (SIGUSR2, ADR doug-0005), so the agents' turns aren't cut by an update. One not running starts as before.
   */
  whenIdle?: boolean;
}

/** systemd's command that asks a running runner to restart into its new version at a stopping point (ADR doug-0005). */
const askRestart = (unit: string, user: boolean) => [
  ...(user ? ["--user"] : []),
  "kill",
  "--signal=SIGUSR2",
  "--kill-who=main",
  unit,
];

let sleepBuf: Int32Array | undefined;
const sleepSync = (ms: number) => {
  sleepBuf ??= new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(sleepBuf, 0, 0, ms);
};

/**
 * Writes the user unit (`systemdUnitPath`) and enables and (re)starts it. Says what failed and returns
 * false when a step fails; the caller checks first that systemd's user manager answers.
 */
export function startUserUnit(
  unit: string,
  text: string,
  io: { print: (line: string) => void; run?: RunCommand; whenIdle?: boolean },
): "started" | "asked" | false {
  const run = io.run ?? runSync;
  const file = systemdUnitPath(os.homedir(), unit);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  const asks = io.whenIdle === true && run("systemctl", ["--user", "is-active", "--quiet", unit]).code === 0;
  for (const args of [
    ["--user", "daemon-reload"],
    ["--user", "enable", unit],
    asks ? askRestart(unit, true) : ["--user", "restart", unit],
  ]) {
    const r = run("systemctl", args);
    if (r.code !== 0) {
      io.print(`systemctl ${args.join(" ")} failed: ${r.output}`);
      return false;
    }
  }
  return asks ? "asked" : "started";
}

/** What an install says once its service started, or was asked to restart when idle. */
const startedLine = (_file: string, how: "started" | "asked") =>
  how === "asked"
    ? "The runner's service is installed. The runner restarts into it once nothing runs there."
    : "The runner's service is installed and running.";

/** Writes the launchd agent (`launchdPlistPath`) and loads it again. Says what failed and returns false. */
export function startLaunchAgent(
  d: ServiceDefinition,
  io: { print: (line: string) => void; run?: RunCommand; sleep?: (ms: number) => void },
) {
  const run = io.run ?? runSync;
  const file = launchdPlistPath(os.homedir(), d.label);
  mkdirSync(path.dirname(file), { recursive: true });
  const uid = process.getuid?.() ?? os.userInfo().uid;
  const sleep = io.sleep ?? sleepSync;
  const service = `gui/${uid}/${d.label}`;
  // `bootout` returns before the old service is gone; a `bootstrap` right
  // after fails ("Input/output error") and leaves nothing running.
  if (run("launchctl", ["bootout", service]).code === 0) {
    for (let waited = 0, delay = 50; waited < 5_000 && run("launchctl", ["print", service]).code === 0; ) {
      const step = Math.min(delay, 5_000 - waited);
      sleep(step);
      waited += step;
      delay = Math.min(delay * 2, 500);
    }
  }
  writeFileSync(file, launchdPlistText(d));
  let r = run("launchctl", ["bootstrap", `gui/${uid}`, file]);
  for (let i = 0, delay = 200; i < 5 && r.code !== 0; i++, delay = Math.min(delay * 2, 1_000)) {
    sleep(delay);
    r = run("launchctl", ["bootstrap", `gui/${uid}`, file]);
  }
  if (r.code !== 0) {
    const legacy = run("launchctl", ["load", "-w", file]);
    if (legacy.code !== 0) {
      io.print(`launchctl couldn't load ${file}: ${r.output || legacy.output}`);
      return false;
    }
  }
  return true;
}

/** Stops and removes the user unit or the launchd agent; returns the file it removed. */
export function removeUserService(d: Pick<ServiceDefinition, "unit" | "label">, run: RunCommand = runSync) {
  if (process.platform === "darwin") {
    const file = launchdPlistPath(os.homedir(), d.label);
    const uid = process.getuid?.() ?? os.userInfo().uid;
    const r = run("launchctl", ["bootout", `gui/${uid}/${d.label}`]);
    if (r.code !== 0 && existsSync(file)) run("launchctl", ["unload", "-w", file]);
    if (existsSync(file)) rmSync(file);
    return file;
  }
  const file = systemdUnitPath(os.homedir(), d.unit);
  run("systemctl", ["--user", "disable", "--now", d.unit]);
  if (existsSync(file)) rmSync(file);
  run("systemctl", ["--user", "daemon-reload"]);
  return file;
}

/**
 * A runner removed from its workspace (`revoked`) takes its own login service away before it exits: a leftover
 * launchd agent or systemd unit would start it at every login, only to be refused again. Not on `invalid_token`: a
 * server reset or restored from a backup would uninstall runners still wanted. No `launchctl bootout` (it would kill
 * this process mid-exit); the exit code already stops launchd and systemd from starting it again. Returns the file
 * removed, or null when this runner wasn't started by one.
 */
export function removeOwnService(
  o: { manager: string | undefined; home?: string; uid?: number; platform?: NodeJS.Platform; launch?: Launch },
  run: RunCommand = runSync,
): string | null {
  const platform = o.platform ?? process.platform;
  const home = o.home ?? os.homedir();
  // Its service has DougBot's names, or the earlier ones while it keeps them: never the other app's under those.
  const own = (file: string, legacy: boolean) => {
    if (!existsSync(file)) return false;
    if (!legacy) return true;
    const text = readText(file);
    return text !== null && runsThisRunner(text, o.launch ?? currentLaunch());
  };
  if (o.manager === "launchd" && platform === "darwin") {
    for (const [label, legacy] of [
      [LAUNCHD_LABEL, false],
      [LEGACY_LAUNCHD_LABEL, true],
    ] as const) {
      const file = launchdPlistPath(home, label);
      if (!own(file, legacy)) continue;
      rmSync(file, { force: true });
      return file;
    }
    return null;
  }
  if (o.manager !== "systemd" || platform !== "linux") return null;
  const system = (o.uid ?? process.getuid?.() ?? -1) === 0;
  for (const [unit, legacy] of [
    [SERVICE_NAME, false],
    [LEGACY_SERVICE_NAME, true],
  ] as const) {
    const file = system ? `/etc/systemd/system/${unit}.service` : systemdUnitPath(home, unit);
    if (!own(file, legacy)) continue;
    run("systemctl", [...(system ? [] : ["--user"]), "disable", unit]);
    rmSync(file, { force: true });
    run("systemctl", [...(system ? [] : ["--user"]), "daemon-reload"]);
    return file;
  }
  return null;
}

const readText = (file: string) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

/**
 * Whether a service file (a launchd plist or a systemd unit) runs this runner: its home is `launch.home`, and it runs
 * `launch`'s file, or the file under the other name in the same folder (an update that changed only its name, or the
 * installer's new file beside the earlier one). Two runners never share a home, so a service whose home differs is
 * another runner's, the agentes.chat app's among them, and stays as it is (the check `ownsFolder` in
 * `apps/server/src/native.ts` makes for the server's).
 */
export function runsThisRunner(text: string, launch: Launch): boolean {
  const files = launch.script
    ? [
        launch.script,
        ...[LEGACY_NAMES.bundle, DOUGBOT_NAMES.bundle].map((f) => path.join(path.dirname(launch.script ?? ""), f)),
      ]
    : [launch.runtime];
  if (text.includes("<plist")) {
    // Its home under either name: services written before docs/adr/doug-0210-dougbot-env-names.md carry the earlier one.
    const home = (name: string) => `<key>${name}</key>\n    <string>${xmlEscape(launch.home)}</string>`;
    return (
      (text.includes(home("DOUGBOT_RUNNER_HOME")) || text.includes(home("AGENTES_RUNNER_HOME"))) &&
      files.some((f) => text.includes(`\n    <string>${xmlEscape(f)}</string>\n`))
    );
  }
  const lines = text.split("\n");
  const exec = ` ${(lines.find((line) => line.startsWith("ExecStart=")) ?? "").slice("ExecStart=".length)} `;
  return (
    (lines.includes(`Environment=${systemdEnv("DOUGBOT_RUNNER_HOME", launch.home)}`) ||
      lines.includes(`Environment=${systemdEnv("AGENTES_RUNNER_HOME", launch.home)}`)) &&
    files.some((f) => exec.includes(` ${systemdQuote(f)} `))
  );
}

/** What a service install uses once `toDougbotNames` looked: the names, and the runner they run. */
export interface NamedLaunch {
  names: RunnerNames;
  launch: Launch;
  args?: readonly string[];
}

/**
 * Before a user service is installed (Linux and macOS): a runner installed under the earlier names moves to
 * DougBot's (docs/adr/doug-0211-runner-names.md). When the earlier service runs this runner (`runsThisRunner`) it is
 * stopped; the home `~/.agentes-runner` is renamed `~/.dougbot-runner` (`moveHome`) once nothing runs from it, with
 * the agents' checkouts that borrow its cache pointed there; the file and launcher get DougBot's names; and the
 * earlier service file goes. An earlier service that runs another runner, the agentes.chat app's, is never touched.
 * With `whenIdle` and the earlier service running, or when the home can't move now, the runner keeps its names this
 * time (and its service starts again): the next install moves it.
 */
export function toDougbotNames(o: {
  launch: Launch;
  args?: readonly string[];
  print: (line: string) => void;
  run?: RunCommand;
  sleep?: (ms: number) => void;
  whenIdle?: boolean;
  platform?: NodeJS.Platform;
  osHome?: string;
  uid?: number;
  /** The agents' folders, where checkouts borrowing the home's cache are (default: the home's config). */
  agentFolders?: string[];
  busy?: (home: string) => string | null;
}): NamedLaunch {
  const run = o.run ?? runSync;
  const sleep = o.sleep ?? sleepSync;
  const platform = o.platform ?? process.platform;
  const osHome = o.osHome ?? os.homedir();
  const mac = platform === "darwin";
  const uid = o.uid ?? process.getuid?.() ?? os.userInfo().uid;
  const keep: NamedLaunch = { names: LEGACY_NAMES, launch: o.launch, ...(o.args ? { args: o.args } : {}) };
  const legacyFile = mac
    ? launchdPlistPath(osHome, LEGACY_LAUNCHD_LABEL)
    : systemdUnitPath(osHome, LEGACY_SERVICE_NAME);
  const text = readText(legacyFile);
  const own = text !== null && runsThisRunner(text, o.launch);
  const service = `gui/${uid}/${LEGACY_LAUNCHD_LABEL}`;
  const running = () =>
    mac
      ? run("launchctl", ["print", service]).code === 0
      : run("systemctl", ["--user", "is-active", "--quiet", LEGACY_SERVICE_NAME]).code === 0;
  const wasRunning = own && running();
  const homes = legacyHomes(osHome);
  const moves = o.launch.home === homes.from && (!o.launch.script || inside(homes.from, o.launch.script));
  const busy = o.busy ?? homeBusy;
  const later = (why: string) => {
    o.print(
      `This runner keeps its earlier names for now (${why}): installing its service again moves it to DougBot's.`,
    );
    return keep;
  };
  if (o.whenIdle && wasRunning) return later("it is running, and --when-idle doesn't stop it");
  if (moves) {
    // What outlives the service (a background task) is checked before stopping it.
    const before = busy(homes.from);
    if (before && !before.startsWith("a runner still runs")) return later(before);
  }
  if (wasRunning) {
    if (mac) run("launchctl", ["bootout", service]);
    else run("systemctl", ["--user", "stop", LEGACY_SERVICE_NAME]);
  }
  const startAgain = () => {
    if (!wasRunning) return;
    if (mac) run("launchctl", ["bootstrap", `gui/${uid}`, legacyFile]);
    else run("systemctl", ["--user", "start", LEGACY_SERVICE_NAME]);
  };
  let home = o.launch.home;
  if (moves) {
    // The runner lets its lock go as it exits (the server's own computer stops its organizations' runners first,
    // within `host.ts`'s grace of 10 seconds).
    let why = busy(homes.from);
    for (let waited = 0, delay = 50; waited < 15_000 && why?.startsWith("a runner still runs"); ) {
      const step = Math.min(delay, 15_000 - waited);
      sleep(step);
      waited += step;
      delay = Math.min(delay * 2, 1_000);
      why = busy(homes.from);
    }
    // Read before the move: which organizations' homes go with it depends on what is in it.
    const folders = o.agentFolders ?? agentFoldersOf(homes.from);
    why ??= moveHome(homes.from, homes.to);
    if (why) {
      startAgain();
      return later(why);
    }
    home = homes.to;
    const repointed = repointAlternates(folders, homes.from, homes.to);
    o.print(
      `Moved ${homes.from} to ${homes.to}${repointed.length ? ` (${repointed.length} checkouts follow it)` : ""}.`,
    );
  }
  const script = o.launch.script ? swapRoot(o.launch.script, homes.from, home) : undefined;
  const bundle = renameRunnerFiles(home, o.launch.runtime, script);
  if (own) {
    if (mac) {
      if (!wasRunning) run("launchctl", ["bootout", service]);
      rmSync(legacyFile, { force: true });
    } else {
      run("systemctl", ["--user", "disable", LEGACY_SERVICE_NAME]);
      rmSync(legacyFile, { force: true });
      run("systemctl", ["--user", "daemon-reload"]);
    }
    o.print(`Removed the service under the earlier names (${legacyFile}).`);
  }
  return {
    names: DOUGBOT_NAMES,
    launch: { ...o.launch, home, ...(bundle ? { script: bundle } : {}) },
    ...(o.args ? { args: o.args.map((a) => swapRoot(a, homes.from, home)) } : {}),
  };
}

/**
 * The folders a home's agents work in: each config's workspace and the folders allowed on the computer, the home's
 * own and its organizations' (`homeConfigs`).
 */
function agentFoldersOf(home: string): string[] {
  return homeConfigs(home).flatMap((file) => {
    try {
      const stored = JSON.parse(readFileSync(file, "utf8")) as {
        workspace?: unknown;
        access?: { folders?: { path?: unknown }[] };
      };
      return [stored.workspace, ...(stored.access?.folders ?? []).map((f) => f?.path)].filter(
        (f): f is string => typeof f === "string" && path.isAbsolute(f),
      );
    } catch {
      return [];
    }
  });
}

/** Where the user unit or the launchd agent is installed (with systemd's state), or null. */
export function userServiceStatus(d: Pick<ServiceDefinition, "unit" | "label">, run: RunCommand = runSync) {
  if (process.platform === "darwin") {
    const file = launchdPlistPath(os.homedir(), d.label);
    return existsSync(file) ? `launchd agent ${file}` : null;
  }
  const file = systemdUnitPath(os.homedir(), d.unit);
  if (!existsSync(file)) return null;
  const active = run("systemctl", ["--user", "is-active", d.unit]).output || "unknown";
  return `systemd user unit ${file} (${active})`;
}

/** Whether systemd keeps `user`'s services running after they log out (loginctl's Linger); null: it can't say. */
export function lingerOn(user: string, run: RunCommand = runSync): boolean | null {
  const r = run("loginctl", ["show-user", user, "--property=Linger"]);
  const value = r.code === 0 ? /^Linger=(yes|no)$/m.exec(r.output)?.[1] : undefined;
  return value === undefined ? null : value === "yes";
}

/**
 * Turns linger on for `user` (most systems let people do it for themselves), so a user unit outlives their logout.
 * True when it is on.
 */
export function keepAfterLogout(user: string, run: RunCommand = runSync): boolean {
  if (lingerOn(user, run)) return true;
  run("loginctl", ["enable-linger", user]);
  return lingerOn(user, run) === true;
}

/** With the runner installed as this user's systemd unit: whether it outlives their logout. Null otherwise. */
export function userUnitLinger(
  o: { platform?: NodeJS.Platform; home?: string; user?: string } = {},
  run: RunCommand = runSync,
): boolean | null {
  if ((o.platform ?? process.platform) !== "linux") return null;
  // DougBot's unit, or the one under the earlier names a runner keeps until its service is installed again.
  if (![SERVICE_NAME, LEGACY_SERVICE_NAME].some((unit) => existsSync(systemdUnitPath(o.home, unit)))) return null;
  return lingerOn(o.user ?? os.userInfo().username, run);
}

/**
 * What system mode says about the box: each agent runs as an OS user of its own, with its own slice, its loopback
 * guard and its network; the box is for a runner that runs as the person, where it is the only wall.
 */
export const SYSTEM_NO_BOX = "Box: not used in system mode (each agent runs as an OS user of its own).";

/** Installs and starts the service. Returns the process exit code. */
export function installService(io: ServiceIo): number {
  const run = io.run ?? runSync;
  const current = io.launch ?? currentLaunch();
  const { print } = io;
  const named = () =>
    toDougbotNames({
      launch: current,
      print,
      run,
      ...(io.args ? { args: io.args } : {}),
      ...(io.sleep ? { sleep: io.sleep } : {}),
      ...(io.whenIdle ? { whenIdle: true } : {}),
    });
  if (process.platform === "linux") {
    if (!systemdUserAvailable(run)) {
      print("systemd (user session) isn't available here. Start the runner yourself, for example in tmux:");
      print(`  ${plainCommand(current)} start`);
      return 1;
    }
    const { names, launch, args } = named();
    const how = startUserUnit(names.command, systemdUnit(launch, args, names), {
      print,
      run,
      ...(io.whenIdle ? { whenIdle: true } : {}),
    });
    if (!how) return 1;
    print(startedLine(systemdUnitPath(os.homedir(), names.command), how));
    print(`Logs: journalctl --user -u ${names.command} -f`);
    // Whether the runner will run in its box (docs/adr/doug-0108-contained-runner-everywhere.md): the start decides.
    const box = boxLine(launch.home);
    if (box) print(box);
    const user = os.userInfo().username;
    if (keepAfterLogout(user, run)) print(`Linger is on for ${user}: it keeps running after you log out.`);
    else print(`It stops when you log out. To keep it running, run as root: loginctl enable-linger ${user}`);
    return 0;
  }
  if (process.platform === "darwin") {
    const { names, launch, args } = named();
    mkdirSync(launch.home, { recursive: true, mode: 0o700 });
    const agent = runnerService(launch, {
      description: "DougBot runner (connected computer)",
      path: process.env.PATH || "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
      manager: "launchd",
      names,
      ...(args ? { args } : {}),
    });
    if (!startLaunchAgent(agent, { print, run, ...(io.sleep ? { sleep: io.sleep } : {}) })) return 1;
    print(`Installed ${launchdPlistPath(os.homedir(), names.launchdLabel)} and started it.`);
    print(`Logs: ${path.join(launch.home, "runner.log")}`);
    return 0;
  }
  if (process.platform === "win32") {
    const cmd = windowsTaskCommand(current);
    print("On Windows, register the runner with Task Scheduler (run in a Command Prompt):");
    print(`  ${cmd.install}`);
    print(`  ${cmd.run}`);
    print(`To remove it: ${cmd.uninstall}`);
    // The task under the earlier name, when it runs this runner (never the agentes.chat app's).
    const before = run("schtasks", ["/Query", "/TN", LEGACY_WINDOWS_TASK, "/XML"]);
    if (before.code === 0 && current.script && before.output.includes(current.script)) {
      print(
        `Then remove the task under the earlier name: ${windowsTaskCommand(current, LEGACY_WINDOWS_TASK).uninstall}`,
      );
    }
    return 0;
  }
  print(`No service support on ${process.platform}. Run: ${plainCommand(current)} start`);
  return 1;
}

export interface SystemServiceIo extends ServiceIo {
  /** False (`--no-start`): install or update without starting or restarting anything. */
  start?: boolean;
  /** `--agent-uid-range`; absent keeps the home's range, or the default. */
  agentUidRange?: [number, number];
  uid?: number;
  platform?: NodeJS.Platform;
  unitPath?: string;
  /** Whether systemd runs this computer (default: `/run/systemd/system` exists). */
  booted?: boolean;
  /** The computer's RAM, which the agents' swap caps come from (default: `os.totalmem()`). */
  memoryBytes?: number;
  /** The command on the PATH under DougBot's names and under the earlier ones (default `/usr/local/bin/…`). */
  launchers?: { dougbot: string; legacy: string };
}

/**
 * System mode (`install.sh --system`): marks the home as a system home and
 * installs the root unit. It starts only once paired: an unpaired runner
 * would just restart in a loop. With `args` (`host …`, the server's own
 * computer) the unit runs that instead, which pairs nothing and starts at once.
 */
export function installSystemService(io: SystemServiceIo): number {
  const run = io.run ?? runSync;
  const current = io.launch ?? currentLaunch();
  const { print } = io;
  if ((io.platform ?? process.platform) !== "linux") {
    print("System mode is for Linux.");
    return 1;
  }
  if ((io.uid ?? process.getuid?.()) !== 0) {
    print("System mode installs the runner for the whole computer: run it as root.");
    return 1;
  }
  const file = io.unitPath ?? SYSTEM_UNIT_PATH;
  const booted = io.booted ?? systemdBooted();
  const { names, launch } = systemToDougbotNames(io, current, file, booted, run);
  const unit = names.command;
  const stored = io.args
    ? null
    : updateConfig(
        (c) => ({
          ...c,
          mode: "system",
          agentUidRange: io.agentUidRange ?? c.agentUidRange ?? DEFAULT_AGENT_UID_RANGE,
        }),
        launch.home,
      );
  const unitFile = names === LEGACY_NAMES ? path.join(path.dirname(file), `${unit}.service`) : file;
  mkdirSync(path.dirname(unitFile), { recursive: true });
  writeFileSync(unitFile, systemdSystemUnit(launch, io.args, names));
  const { each, all } = agentLimits(io.memoryBytes ?? os.totalmem(), io.args !== undefined);
  const limits: [file: string, text: string][] = [
    [agentSliceLimitsPath(file), each],
    [allAgentsLimitsPath(file), all],
    [agentTmpCleanupPath(unitFile), AGENT_TMP_CLEANUP],
  ];
  for (const [dropIn, text] of limits) {
    mkdirSync(path.dirname(dropIn), { recursive: true });
    writeFileSync(dropIn, text);
    // Readable by all whatever the umask (a provisioner's 077), also where an earlier one left them closed: PID 1
    // warns at every read of a unit or drop-in that isn't.
    chmodSync(path.dirname(dropIn), 0o755);
  }
  // Regular files only, as PID 1 checks: a masked one is a link to /dev/null, which chmod would follow.
  for (const f of [unitFile, ...limits.map(([dropIn]) => dropIn)]) if (statSync(f).isFile()) chmodSync(f, 0o644);
  const start = io.start !== false;
  if (!booted) {
    print(`Installed ${unitFile}, but systemd isn't running here.`);
    if (start) print(`Start the runner yourself: ${plainCommand(launch)} start`);
    return start ? 1 : 0;
  }
  // `host` pairs nothing itself: it starts at once.
  let paired = io.args !== undefined;
  try {
    if (stored) paired = pairedConfig(stored) !== null;
  } catch {
    // incomplete: same as not paired
  }
  // The reload gives the new limits to slices that start from now; an agent's running slice gets them as the runner
  // starts and sets its bind policy (`prepareAgents`). Nothing of the agents' restarts (`KillMode=process` keeps it
  // through the runner's restart too).
  const steps = [["daemon-reload"]];
  const asks = start && paired && io.whenIdle === true && run("systemctl", ["is-active", "--quiet", unit]).code === 0;
  if (start && paired) steps.push(["enable", unit], asks ? askRestart(unit, false) : ["restart", unit]);
  for (const args of steps) {
    const r = run("systemctl", args);
    if (r.code !== 0) {
      print(`systemctl ${args.join(" ")} failed: ${r.output}`);
      return 1;
    }
  }
  if (!start) print(`Installed ${unitFile} (not started).`);
  else if (!paired) {
    print(`Installed ${unitFile}. Connect this computer first (${names.command} pair --server <url>), then start it:`);
    print(`  systemctl enable --now ${unit}`);
  } else {
    print(startedLine(unitFile, asks ? "asked" : "started"));
    print(`Logs: journalctl -u ${unit} -f`);
    print(SYSTEM_NO_BOX);
  }
  return 0;
}

export function uninstallService(io: ServiceIo & { system?: boolean }): number {
  const run = io.run ?? runSync;
  const { print } = io;
  const launch = io.launch ?? currentLaunch();
  if (io.system) {
    // This runner's unit: DougBot's, or the earlier one while it keeps that name (never another runner's).
    const unitPath = ownSystemUnit(launch) ?? SYSTEM_UNIT_PATH;
    const unit = path.basename(unitPath, ".service");
    run("systemctl", ["disable", "--now", unit]);
    if (existsSync(unitPath)) rmSync(unitPath);
    rmSync(agentSliceLimitsPath(), { force: true });
    rmSync(allAgentsLimitsPath(), { force: true });
    rmSync(agentTmpCleanupPath(unitPath), { force: true });
    run("systemctl", ["daemon-reload"]);
    print(`Removed ${unitPath}.`);
    return 0;
  }
  if (process.platform === "linux" || process.platform === "darwin") {
    print(`Removed ${removeUserService(ownUserService(launch), run)}.`);
    return 0;
  }
  if (process.platform === "win32") {
    print(`Run in a Command Prompt: ${windowsTaskCommand(io.launch ?? currentLaunch()).uninstall}`);
    return 0;
  }
  print(`No service support on ${process.platform}.`);
  return 0;
}

/** Where the service is installed, or null. */
export function serviceStatus(run: RunCommand = runSync, system = false, launch?: Launch): string | null {
  if (system) {
    const unitPath = ownSystemUnit(launch ?? currentLaunch());
    if (!unitPath) return null;
    const active = run("systemctl", ["is-active", path.basename(unitPath, ".service")]).output || "unknown";
    return `systemd unit ${unitPath} (${active})`;
  }
  if (process.platform === "linux" || process.platform === "darwin") {
    return userServiceStatus(ownUserService(launch ?? currentLaunch()), run);
  }
  if (process.platform === "win32") {
    if (run("schtasks", ["/Query", "/TN", WINDOWS_TASK]).code === 0) return `scheduled task ${WINDOWS_TASK}`;
    // The task under the earlier name only when it runs this runner, never the agentes.chat app's.
    const script = (launch ?? currentLaunch()).script;
    const before = run("schtasks", ["/Query", "/TN", LEGACY_WINDOWS_TASK, "/XML"]);
    if (script && before.code === 0 && before.output.includes(script)) return `scheduled task ${LEGACY_WINDOWS_TASK}`;
    return null;
  }
  return null;
}

/** This runner's root unit: DougBot's, or the earlier one when it runs this runner; null with neither. */
export function ownSystemUnit(launch: Launch, unitPath = SYSTEM_UNIT_PATH): string | null {
  if (existsSync(unitPath)) return unitPath;
  const legacy = path.join(path.dirname(unitPath), `${LEGACY_SERVICE_NAME}.service`);
  const text = readText(legacy);
  return text !== null && runsThisRunner(text, launch) ? legacy : null;
}

/** This runner's user service: the earlier one only while DougBot's isn't there and the earlier one runs it. */
export function ownUserService(launch: Launch, osHome: string = os.homedir()): { unit: string; label: string } {
  const legacy =
    process.platform === "darwin"
      ? launchdPlistPath(osHome, LEGACY_LAUNCHD_LABEL)
      : systemdUnitPath(osHome, LEGACY_SERVICE_NAME);
  const mine = process.platform === "darwin" ? launchdPlistPath(osHome) : systemdUnitPath(osHome);
  const text = existsSync(mine) ? null : readText(legacy);
  return serviceNames(text !== null && runsThisRunner(text, launch) ? LEGACY_NAMES : DOUGBOT_NAMES);
}

/**
 * System mode's move to DougBot's names (docs/adr/doug-0211-runner-names.md): when the earlier unit runs this runner,
 * it is stopped and removed with its tmpfiles line, the runner's file becomes `dougbot-runner.mjs` beside it, and the
 * command on the PATH `dougbot-runner`. The runner's folders (`/opt/agentes-runner`, `/var/lib/agentes-runner`) stay
 * where they are on a computer installed before: the agents' users, their launchers and their slices reach them by
 * those paths. With the earlier unit running and nothing to restart it now (`--no-start`, `--when-idle`), it keeps
 * its names this time.
 */
function systemToDougbotNames(
  io: SystemServiceIo,
  launch: Launch,
  unitPath: string,
  booted: boolean,
  run: RunCommand,
): { names: RunnerNames; launch: Launch } {
  const legacyUnit = path.join(path.dirname(unitPath), `${LEGACY_SERVICE_NAME}.service`);
  const text = readText(legacyUnit);
  if (text === null || !runsThisRunner(text, launch)) return { names: DOUGBOT_NAMES, launch };
  const active = booted && run("systemctl", ["is-active", "--quiet", LEGACY_SERVICE_NAME]).code === 0;
  if (active && (io.start === false || io.whenIdle === true)) {
    io.print(
      "This runner keeps its earlier names for now: installing its service again, started, moves it to DougBot's.",
    );
    return { names: LEGACY_NAMES, launch };
  }
  if (booted) run("systemctl", ["disable", ...(active ? ["--now"] : []), LEGACY_SERVICE_NAME]);
  rmSync(legacyUnit, { force: true });
  rmSync(agentTmpCleanupPath(legacyUnit), { force: true });
  let script = launch.script;
  if (script && path.basename(script) === LEGACY_NAMES.bundle && existsSync(script)) {
    const next = path.join(path.dirname(script), DOUGBOT_NAMES.bundle);
    if (existsSync(next)) rmSync(script, { force: true });
    else renameSync(script, next);
    script = next;
  } else if (script && path.basename(script) === DOUGBOT_NAMES.bundle) {
    rmSync(path.join(path.dirname(script), LEGACY_NAMES.bundle), { force: true });
  }
  // The installer's launcher under the earlier name, when it runs this runner: DougBot's takes its place (the
  // installer made that a link to it), a file of its own.
  const launchers = io.launchers ?? { dougbot: DOUGBOT_NAMES.systemLauncher, legacy: LEGACY_NAMES.systemLauncher };
  const before = readText(launchers.legacy);
  if (script && before?.startsWith("#!") && before.includes(path.dirname(script))) {
    rmSync(launchers.dougbot, { force: true });
    writeFileSync(`${launchers.dougbot}.new`, launcherText(launch.home, launch.runtime, script), { mode: 0o755 });
    renameSync(`${launchers.dougbot}.new`, launchers.dougbot);
    rmSync(launchers.legacy, { force: true });
  }
  io.print(`Removed the service under the earlier names (${legacyUnit}).`);
  return { names: DOUGBOT_NAMES, launch: { ...launch, ...(script ? { script } : {}) } };
}
