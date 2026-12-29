/**
 * This computer as the server here's own computer for agents, with no code: the server knows `HOST_COMPUTER_TOKEN`
 * (`local-server.ts` wrote it), and `agentes-runner host --once` trades it for one connection per organization the
 * server serves here, written as homes in `~/.dougbot-runner/orgs/<orgId>` (`managedBy: "host"`, pointing at the
 * loopback address) without starting anything. The app then runs each home's runner itself, as it runs every home
 * (`Runners.rescan`). It syncs when the server answers, every minute, at once when the site reports a new
 * organization, and with `--rotate` for a home whose token the server refused. A new home gets the app's first
 * tools from the popover (`host://new`).
 */
import { execFile } from "node:child_process";
import { api } from "./api";
import { validHomeId } from "./ids";
import { cancelled, checkTailnet, ensureServed, folder, isRunning, loopback } from "./local-server";
import { isMac, runnerBinary, runnerRoot } from "./paths";
import { runProgram } from "./process";
import { runners } from "./runners";
import { emitTo } from "./windows";

/** Steady-state polling cadence: starts at 60 s and backs off to 10 min until woken or a home changes. */
export const BACKOFF_MS = [60_000, 120_000, 300_000, 600_000] as const;
/** `host --once` answers in a second or two: past this it is stuck (it holds the sync's lock meanwhile), and the next sync tries again. */
const SYNC_WAIT_MS = 60_000;
export const NEW_HOME_EVENT = "host://new";

/** Next backoff step: advances while steady-state, resets to 0 on any change. */
export function nextBackoffStep(step: number, steady: boolean): number {
  if (!steady) return 0;
  return Math.min(step + 1, BACKOFF_MS.length - 1);
}

/** Delay in milliseconds for a given backoff step. */
export function backoffDelayMs(step: number, schedule: readonly number[] = BACKOFF_MS): number {
  const index = Math.max(0, Math.min(step, schedule.length - 1));
  return schedule[index] ?? BACKOFF_MS[0];
}

/** This computer's name for the server (Settings › Computers): the Mac's own, else its host name (null: the runner takes the host's). */
export function computerName(): Promise<string | null> {
  if (!isMac()) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile("scutil", ["--get", "ComputerName"], { encoding: "utf8" }, (error, stdout) => {
      const name = error ? "" : stdout.trim();
      resolve(name && Array.from(name).length <= 64 ? name : null);
    });
  });
}

/** The one JSON line of `host --once`: the homes written (`fresh`: made now) and the organizations gone. */
export function parse(stdout: string): { homes: Array<[string, boolean]>; gone: string[] } | null {
  const line = stdout
    .split(/\r?\n/)
    .reverse()
    .find((l) => l.startsWith("{"));
  if (!line) return null;
  let value: { status?: unknown; homes?: unknown; gone?: unknown };
  try {
    value = JSON.parse(line) as typeof value;
  } catch {
    return null;
  }
  if (value.status !== "on" || !Array.isArray(value.homes)) return null;
  const id = (v: unknown): string | null => (typeof v === "string" && validHomeId(v) ? v : null);
  const homes: Array<[string, boolean]> = [];
  for (const home of value.homes as Array<{ orgId?: unknown; new?: unknown }>) {
    const orgId = id(home?.orgId);
    if (orgId) homes.push([orgId, home.new === true]);
  }
  const gone = Array.isArray(value.gone)
    ? (value.gone as unknown[]).map(id).filter((v): v is string => v !== null)
    : [];
  return { homes, gone };
}

/** Injectable host-sync dependencies for deterministic unit tests. */
export interface HostSyncDeps {
  isRunning(): boolean;
  runnerBinary(): string | null;
  loopback(): string | null;
  computerName(): Promise<string | null>;
  runProgram: typeof runProgram;
  checkTailnet(): Promise<unknown>;
  ensureServed(): Promise<unknown>;
  runners: Pick<typeof runners, "moveOwnHomes" | "remove" | "rescan" | "restart" | "has" | "isQuitting">;
  emitNewHome(org: string): void;
  backoffMs?: readonly number[];
}

let depsOverride: HostSyncDeps | null = null;

/** For tests: overrides runtime collaborators; null restores defaults. */
export function setHostSyncDeps(next: HostSyncDeps | null): void {
  depsOverride = next;
}

/** One sync at a time (the runner takes no lock of its own for `--once`). */
let running: Promise<void> = Promise.resolve();
let lastSteady = false;
let backoffStep = 0;

/** One sync now, then the homes it wrote run and the gone ones stop. Nothing while the server here isn't up. */
export function syncNow(rotate: readonly string[] = []): Promise<void> {
  const next = running
    .then(async () => {
      lastSteady = await sync(rotate);
    })
    .catch(() => {
      lastSteady = false;
    });
  running = next;
  return next;
}

async function sync(rotate: readonly string[]): Promise<boolean> {
  const d = depsOverride;
  const targetRunners = d?.runners ?? runners;
  if (!(d ? d.isRunning() : isRunning())) return true;
  const runner = d ? d.runnerBinary() : runnerBinary();
  const server = d ? d.loopback() : loopback();
  if (!runner || !server) return true;
  // A home this sync wrote in the folder shared with the agentes.chat app goes on in DougBot's own, never made anew.
  // If any home is still waiting for an exiting runner to release its lock, skip this tick rather than rotating tokens.
  if (d ? d.runners.moveOwnHomes().waiting > 0 : runners.moveOwnHomes().waiting > 0) return false;
  const args = ["host", "--once", "--server", server, "--token-file", folder().hostToken(), "--state", runnerRoot()];
  const name = await (d ? d.computerName() : computerName());
  if (name) args.push("--name", name);
  for (const org of rotate) args.push("--rotate", org);
  let ran: Awaited<ReturnType<typeof runProgram>>;
  try {
    ran = await (d ? d.runProgram : runProgram)(runner, args, SYNC_WAIT_MS, cancelled);
  } catch {
    return false;
  }
  const result = parse(ran.out);
  if (!result) return false;
  const hasFresh = result.homes.some(([, fresh]) => fresh);
  const allTracked = result.homes.every(([org]) => targetRunners.has(org));
  const steady = result.gone.length === 0 && !hasFresh;
  for (const org of result.gone) await targetRunners.remove(org).catch(() => {});
  if (!steady || !allTracked) await targetRunners.rescan();
  for (const org of rotate.filter((o) => result.homes.some(([id]) => id === o))) await targetRunners.restart(org);
  for (const [org, fresh] of result.homes) {
    if (fresh && targetRunners.has(org)) {
      if (d) d.emitNewHome(org);
      else emitTo("popover", NEW_HOME_EVENT, org);
    }
  }
  return steady && allTracked && rotate.length === 0;
}

let wake: (() => void) | null = null;
let woken = false;
let powerPaused = false;
let stopped = false;
let loopGen = 0;
let stopPowerWatch: (() => void) | null = null;

function getPowerMonitor(): NodeJS.EventEmitter | null {
  try {
    const pm = (api() as { powerMonitor?: Partial<NodeJS.EventEmitter> }).powerMonitor;
    return typeof pm?.on === "function" && typeof pm?.removeListener === "function"
      ? (pm as NodeJS.EventEmitter)
      : null;
  } catch {
    return null;
  }
}

/** Current scheduled wait interval (ms). */
export function currentBackoffMs(): number {
  return backoffDelayMs(backoffStep, depsOverride?.backoffMs ?? BACKOFF_MS);
}

/** A sync soon (the server answered, the site has a new organization): resets adaptive backoff to 60 s. */
export function trigger(): void {
  backoffStep = 0;
  woken = true;
  if (!powerPaused) wake?.();
}

/** Stops the background loop and detaches OS power listeners. */
export function stop(): void {
  stopped = true;
  powerPaused = false;
  stopPowerWatch?.();
  stopPowerWatch = null;
  wake?.();
}

/** For tests: stops the loop and resets backoff, wake, and dependency state. */
export function resetHostSync(): void {
  stop();
  woken = false;
  backoffStep = 0;
  lastSteady = false;
  depsOverride = null;
  running = Promise.resolve();
}

/**
 * Syncs with adaptive steady-state backoff (60 s → 120 s → 300 s → 600 s), or immediately when woken, pausing while
 * the OS screen is locked or suspended and resuming with an immediate trigger on unlock/resume.
 */
export function start(): void {
  stop();
  stopped = false;
  powerPaused = false;
  backoffStep = 0;
  const gen = ++loopGen;
  const pm = getPowerMonitor();
  if (pm) {
    const onPause = () => {
      powerPaused = true;
      wake?.();
    };
    const onResume = () => {
      powerPaused = false;
      trigger();
    };
    pm.on("lock-screen", onPause);
    pm.on("suspend", onPause);
    pm.on("unlock-screen", onResume);
    pm.on("resume", onResume);
    stopPowerWatch = () => {
      pm.removeListener("lock-screen", onPause);
      pm.removeListener("suspend", onPause);
      pm.removeListener("unlock-screen", onResume);
      pm.removeListener("resume", onResume);
    };
  }
  const targetRunners = depsOverride?.runners ?? runners;
  const schedule = depsOverride?.backoffMs ?? BACKOFF_MS;
  void (async () => {
    try {
      for (;;) {
        if (stopped || loopGen !== gen || targetRunners.isQuitting()) return;
        if (powerPaused) {
          await new Promise<void>((resolve) => {
            wake = () => {
              wake = null;
              resolve();
            };
          });
          continue;
        }
        const wasWoken = woken;
        if (!woken) {
          const delay = backoffDelayMs(backoffStep, schedule);
          await new Promise<void>((resolve) => {
            const timer = setTimeout(done, delay);
            timer.unref?.();
            function done() {
              clearTimeout(timer);
              wake = null;
              resolve();
            }
            wake = done;
          });
        }
        if (stopped || loopGen !== gen || targetRunners.isQuitting()) return;
        if (powerPaused) continue;
        const ranFromWake = wasWoken || woken;
        woken = false;
        // Tailscale turned off here since: its line says nobody else reaches it, until it is shared again.
        await (depsOverride ? depsOverride.checkTailnet() : checkTailnet()).catch(() => {});
        await (depsOverride ? depsOverride.ensureServed() : ensureServed()).catch(() => {});
        await syncNow([]);
        if (!woken) {
          backoffStep = ranFromWake ? 0 : nextBackoffStep(backoffStep, lastSteady);
        }
      }
    } finally {
      if (loopGen === gen) {
        stopPowerWatch?.();
        stopPowerWatch = null;
      }
    }
  })();
}
