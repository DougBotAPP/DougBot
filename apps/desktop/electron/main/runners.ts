/**
 * One runner child process per organization home, and none without homes: nothing of this computer runs for a
 * workspace until it is paired here, on DougBot Cloud as on a self-hosted server. The server here's own homes
 * (`host-sync.ts`) run the same way.
 *
 * Each home lives in `~/.dougbot-runner/orgs/<localId>/` and runs the bundled `agentes-runner app --home <dir>`. Its
 * stdout carries one JSON line per message of the control protocol; every line goes to the windows as the
 * `runner://line` event, tagged with the home id, and the window's requests are written to its stdin. Product logic
 * stays in the runner and in TypeScript: this file only spawns, relays, restarts with backoff and stops.
 */
import { type ChildProcess, execFile, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { PageLabel } from "../shared/commands";
import type { RunnerInfo } from "../shared/types";
import { type ComputerUseRow, RunnerAsks, rowsOf, speaksComputerUse, stopHomes } from "./computer-use";
import { validHomeId } from "./ids";
import { appDataDir, homeDir, isMac, orgsRoot, runnerBinary, sharedOrgsRoot } from "./paths";
import { aimClick, showPointCue } from "./point-cue";
import { sleep } from "./process";
import { heldNow, moveDougBotHomes, PLAN_FILE } from "./runner-move";
import { emit, emitTo, hasPage } from "./windows";

const execFileAsync = promisify(execFile);

/** Largest line either side accepts (`CONTROL_MAX_LINE`). */
export const MAX_LINE = 1024 * 1024;
/** How long a runner may take to finish after `shutdown` before it is killed. */
const STOP_GRACE_MS = 4000;
/** How soon homes that wait for another process's runner to stop are tried again (`runner-move.ts`). */
const MOVE_AGAIN_MS = 30_000;
/** Desktop-managed LaunchAgent preference file in the app's data folder. */
const BACKGROUND_SERVICE_FILE = "background-service.json";
/**
 * Label prefix of the app's per-home LaunchAgents, matching the runner's own (`desktopLaunchdPrefix` in
 * `apps/server/runner/names.ts`, docs/adr/doug-0211-runner-names.md, continuing doug-0206).
 */
export const DESKTOP_LAUNCHD_PREFIX = "app.dougbot.runner.desktop.";
/**
 * The prefix before DougBot's names, which the agentes.chat app writes too: an agent under it is the app's own only
 * when it runs one of the app's homes (`ownLegacyAgent`), and only then is it taken off; any other is the other app's.
 */
export const LEGACY_DESKTOP_LAUNCHD_PREFIX = "chat.agentes.runner.desktop.";

export const LINE_EVENT = "runner://line";
export const STATE_EVENT = "runner://state";

const SHUTDOWN_LINE = '{"id":"app-shutdown","type":"shutdown"}\n';

/** 1, 2, 4, 8, 16, 32, then 60 seconds. */
export function backoff(failures: number): number {
  return Math.min(2 ** Math.min(failures, 6), 60) * 1000;
}

export { validHomeId as validId };

/** A new home's id: 8 random bytes in hex. */
export const newId = (): string => randomBytes(8).toString("hex");

// ───────────────────────────── the runner's lines ─────────────────────────────

/** A whole protocol line: every message is one JSON object (a bare number or string could be the tail of a line cut in two). */
function isJson(bytes: Buffer): boolean {
  const first = bytes.find((b) => !(b === 0x20 || (b >= 0x09 && b <= 0x0d)));
  if (first !== 0x7b) return false;
  try {
    const value: unknown = JSON.parse(bytes.toString("utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value);
  } catch {
    return false;
  }
}

/**
 * Cuts the runner's stdout into lines. A chunk may be part of a line or several lines: a newline ends a line, and so
 * does a left-over that is a complete JSON object. A left-over that never became JSON (stray output on stdout) is
 * dropped as soon as a chunk arrives that is a whole JSON line on its own, so it never glues itself to the lines
 * after it.
 */
export class LineSplitter {
  private buf: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): Buffer[] {
    const out: Buffer[] = [];
    if (this.buf.length > 0) {
      const newline = chunk.indexOf(0x0a);
      const first = newline >= 0 ? chunk.subarray(0, newline) : chunk;
      if (isJson(first) && !isJson(Buffer.concat([this.buf, first]))) this.buf = Buffer.alloc(0);
    }
    this.buf = Buffer.concat([this.buf, chunk]);
    for (let pos = this.buf.indexOf(0x0a); pos >= 0; pos = this.buf.indexOf(0x0a)) {
      out.push(this.buf.subarray(0, pos + 1));
      this.buf = this.buf.subarray(pos + 1);
    }
    if (isJson(this.buf)) {
      out.push(this.buf);
      this.buf = Buffer.alloc(0);
    }
    if (this.buf.length > MAX_LINE) this.buf = Buffer.alloc(0);
    return out;
  }
}

// ───────────────────────────── the homes on disk ─────────────────────────────

const readConfig = (dir: string): Record<string, unknown> | null => {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

/** A home a host sync wrote, for a server the app runs here (a terminal install's host keeps its own). */
export function isHostHome(config: Record<string, unknown>, ownServer: string | null): boolean {
  return config.managedBy === "host" && ownServer !== null && config.server === ownServer;
}

/**
 * The homes on disk the app runs, by id: every signed-in home but the ones another program keeps (`managedBy:
 * "host"`, a terminal install's `agentes-runner host` shares this folder), unless they are the server here's own
 * (`ownServer`, its loopback address).
 */
export function appHomes(root: string, ownServer: string | null): Array<[string, string]> {
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: Array<[string, string]> = [];
  for (const entry of entries) {
    const dir = join(root, entry.name);
    if (!entry.isDirectory() || !validHomeId(entry.name) || !existsSync(join(dir, "config.json"))) continue;
    const config = readConfig(dir);
    const host = config?.managedBy === "host";
    if (!host || (config !== null && isHostHome(config, ownServer))) out.push([entry.name, dir]);
  }
  return out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

/**
 * The homes on disk that a server's own host wrote for `server` (its loopback address): what erasing the server here
 * leaves behind. Homes signed in by hand, Cloud workspaces' and those of a server at another address never match.
 */
export function hostHomesIn(root: string, server: string): Array<[string, string]> {
  return appHomes(root, server).filter(([, dir]) => {
    const config = readConfig(dir);
    return config !== null && isHostHome(config, server);
  });
}

export const hostHomes = (server: string): Array<[string, string]> => hostHomesIn(orgsRoot(), server);

/**
 * Homes without a config never finished signing in (the runner writes it on pairing): they go, so failed attempts
 * don't pile up. Only while no runner runs: a pairing in progress has none yet either.
 */
export function dropUnpaired(root: string): void {
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const dir = join(root, entry.name);
    if (entry.isDirectory() && validHomeId(entry.name) && !existsSync(join(dir, "config.json"))) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

/** The running homes that aren't among the app's homes any more; one still signing in (no config yet) stays. */
export function noLongerOurs(
  running: ReadonlyArray<[string, string]>,
  homes: ReadonlyArray<[string, string]>,
): string[] {
  return running
    .filter(([id, dir]) => existsSync(join(dir, "config.json")) && !homes.some(([h]) => h === id))
    .map(([id]) => id);
}

/** A home's `config.json` has a machine token: it is signed in (the token itself is never read further). */
function pairedHome(dir: string): boolean {
  const token = readConfig(dir)?.token;
  return typeof token === "string" && token.length > 0;
}

function makePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
  if (process.platform !== "win32") {
    try {
      chmodSync(dir, 0o700);
    } catch {
      // A folder that can't be restricted is still the person's own.
    }
  }
}

// ───────────────────────────── the runners ─────────────────────────────

interface Runner {
  dir: string;
  child: ChildProcess | null;
  running: boolean;
  hello: unknown | null;
  /** Stopped on purpose (removing the home, quitting): never restarted. */
  stopping: boolean;
  /** Bumped on every spawn, so a late exit of an old process can't touch the new one. */
  generation: number;
  /** Exits in a row without running a minute; drives the backoff. */
  failures: number;
  startedAt: number | null;
  /** The main process's own requests (the tray's Computer Use), answered off the windows' lines. */
  asks: RunnerAsks | null;
  /** Maps window-initiated RPC request ids to their originating window label so replies aren't broadcast to all windows. */
  pendingReplies: Map<string, PageLabel>;
}

/** The server here's loopback address while its own child answers there; set once, so this module never imports it. */
let ownServer: () => string | null = () => null;

export function setOwnServer(provider: () => string | null): void {
  ownServer = provider;
}

/** Optional Electron `powerSaveBlocker` hook: keeps macOS App Nap from suspending active paired runners. */
let keepAliveHook: (active: boolean) => void = () => {};

export function setKeepAliveHook(hook: (active: boolean) => void): void {
  keepAliveHook = hook;
}

function emitState(homeId: string, running: boolean, removed: boolean): void {
  emit(STATE_EVENT, { homeId, running, removed });
}

const log = (text: string) => process.stderr.write(`DougBot: ${text}\n`);

export class Runners {
  private readonly map = new Map<string, Runner>();
  private quitting = false;
  private shutDown = false;
  private moveAgain: ReturnType<typeof setTimeout> | null = null;

  isShutDown(): boolean {
    return this.shutDown;
  }

  isQuitting(): boolean {
    return this.quitting;
  }

  has(homeId: string): boolean {
    return this.map.has(homeId);
  }

  /** Whether any home is signed in to an organization (its config holds a token). */
  anyPaired(): boolean {
    return [...this.map.values()].some((r) => pairedHome(r.dir));
  }

  /** Whether any paired runner child is live right now (drives the app's App Nap suspension guard). */
  private anyRunningPaired(): boolean {
    if (this.quitting) return false;
    return [...this.map.values()].some((r) => r.running && r.child !== null && pairedHome(r.dir));
  }

  private syncKeepAlive(): void {
    try {
      keepAliveHook(this.anyRunningPaired());
    } catch {
      // Never let a power-blocker hook interrupt runner lifecycle.
    }
  }

  list(): RunnerInfo[] {
    return [...this.map.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([homeId, r]) => ({ homeId, dir: r.dir, running: r.running, hello: r.hello }));
  }

  /**
   * Finds the homes on disk and starts one runner for each of the app's own (before any runs, attempts that never
   * finished signing in go). On macOS, unloads any background LaunchAgents first so the app takes over.
   */
  async startAll(): Promise<void> {
    const unloaded = await unloadBackgroundLaunchAgents();
    if (unloaded.length > 0) await waitForReleasedLocks(unloaded);
    this.moveOwnHomes();
    // A LaunchAgent under the earlier prefix for a home the move only now found to be the app's (its first plan).
    const late = (await unloadBackgroundLaunchAgents()).filter((id) => !unloaded.includes(id));
    if (late.length > 0) {
      await waitForReleasedLocks(late);
      this.moveOwnHomes();
    }
    // Login starts only the app's own homes again, even after an app that never quit cleanly (`handoffToBackground`).
    if (backgroundServiceEnabled()) syncBackgroundPlists();
    dropUnpaired(orgsRoot());
    await this.rescan();
  }

  /**
   * DougBot's homes out of the folder it shared with the agentes.chat app (`runner-move.ts`); those whose runner another
   * process runs now are tried again in a while. Once they moved, background LaunchAgents point at their new folder.
   */
  moveOwnHomes(): { moved: number; waiting: number } {
    let moves: { moved: number; waiting: number };
    try {
      moves = moveDougBotHomes(ownServer());
    } catch (error) {
      log(`could not move the runners' homes: ${String(error)}`);
      return { moved: 0, waiting: 0 };
    }
    const { moved, waiting } = moves;
    if (moved > 0) log(`moved ${moved} runner home(s) to ${orgsRoot()}`);
    if (moved > 0 && backgroundServiceEnabled()) syncBackgroundPlists();
    if (waiting > 0 && !this.moveAgain && !this.quitting) {
      this.moveAgain = setTimeout(() => {
        this.moveAgain = null;
        void this.rescan();
      }, MOVE_AGAIN_MS);
      this.moveAgain.unref?.();
    }
    return moves;
  }

  /**
   * On macOS, when "Keep this Mac available in the background" is enabled, hand off paired homes to LaunchAgents so
   * the runner stays connected after the desktop app quits.
   */
  handoffToBackground(): void {
    if (!backgroundServiceEnabled()) return;
    startBackgroundLaunchAgents();
  }

  /**
   * Runs the homes of the app's on disk: the runner of each one that isn't running yet starts (new homes of the
   * server here), and those that stopped being the app's stop (the server here's, once it no longer runs here);
   * their homes stay on disk.
   */
  async rescan(): Promise<void> {
    if (this.quitting) return;
    this.moveOwnHomes();
    const homes = appHomes(orgsRoot(), ownServer());
    const running: Array<[string, string]> = [...this.map.entries()].map(([id, r]) => [id, r.dir]);
    for (const id of noLongerOurs(running, homes)) {
      await this.stop(id);
      this.map.delete(id);
      emitState(id, false, true);
    }
    const added: string[] = [];
    for (const [name, dir] of homes) {
      if (this.map.has(name)) continue;
      this.map.set(name, newRunner(dir));
      added.push(name);
    }
    for (const id of added) {
      try {
        this.spawn(id);
      } catch (error) {
        log(`could not start the runner for ${id}: ${String(error)}`);
        this.scheduleRestart(id);
      }
    }
  }

  /** Stops a home's runner and starts it again (its connection's token changed on disk). */
  async restart(homeId: string): Promise<void> {
    if (!this.has(homeId)) return;
    await this.stop(homeId);
    try {
      this.spawn(homeId);
    } catch (error) {
      log(`could not restart the runner for ${homeId}: ${String(error)}`);
      this.scheduleRestart(homeId);
    }
  }

  /** A new, empty home (the caller then sends `pair.start`). */
  add(): string {
    const root = orgsRoot();
    const id = newId();
    const dir = join(root, id);
    makePrivateDir(root);
    makePrivateDir(dir);
    this.map.set(id, newRunner(dir));
    this.spawn(id);
    return id;
  }

  spawn(homeId: string): void {
    const runner = this.map.get(homeId);
    if (!runner) throw "unknown home";
    if (runner.child) return;
    const binary = runnerBinary();
    if (!binary) throw "the runner isn't part of this build";
    const child = spawn(binary, ["app", "--home", runner.dir], {
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });
    runner.generation += 1;
    runner.child = child;
    runner.running = true;
    runner.hello = null;
    runner.asks?.forget();
    runner.asks = new RunnerAsks((line) => this.send(homeId, line));
    runner.pendingReplies.clear();
    runner.stopping = false;
    runner.startedAt = Date.now();
    const generation = runner.generation;
    const lines = new LineSplitter();
    child.stdout?.on("data", (chunk: Buffer) => {
      for (const line of lines.push(chunk)) this.handleLine(homeId, generation, line);
    });
    // A pipe that breaks (the runner is going) must not take the app down with it.
    child.stdin?.on("error", () => {});
    // A failed start emits `error` and may emit `close` too: the exit counts once.
    let ended = false;
    const end = (code: number | null) => {
      if (ended) return;
      ended = true;
      this.onExit(homeId, generation, code);
    };
    child.once("error", (error) => {
      log(`the runner for ${homeId} failed: ${error.message}`);
      end(null);
    });
    child.once("close", end);
    this.syncKeepAlive();
    emitState(homeId, true, false);
  }

  private handleLine(homeId: string, generation: number, raw: Buffer): void {
    const line = raw.toString("utf8").trim();
    if (!line || line.length > MAX_LINE) return;
    // A reply to the main process's own request is its alone.
    const runner = this.map.get(homeId);
    const asks = runner?.asks;
    if (asks && runner?.generation === generation && asks.take(line)) return;
    if (
      (line.includes('"apps.aim"') || line.includes('"apps.pointed"') || line.includes('"apps.acted"')) &&
      runner?.generation === generation
    ) {
      try {
        const message = JSON.parse(line);
        if (message?.type === "event" && message.event?.kind === "apps.aim") {
          const { id, ref, target, preview } = message.event;
          void aimClick(`${homeId}/${ref}`, target)
            .catch(() => false)
            .then((ok) => {
              if (preview || this.map.get(homeId)?.generation !== generation) return;
              try {
                this.send(homeId, JSON.stringify({ type: "apps.arrived", id, ok }));
              } catch {}
            });
          return;
        }
        if (
          message?.type === "event" &&
          message.event?.kind === "apps.acted" &&
          (message.event.action === "click" || message.event.action === "work")
        ) {
          void showPointCue(message.event.target, message.event.action).catch(() => {});
          return;
        }
        if (message?.type === "event" && message.event?.kind === "apps.pointed") {
          void showPointCue(message.event.target).catch(() => {});
          return;
        }
      } catch {}
    }
    if (line.includes('"hello"') || (line.includes('"reply"') && line.includes('"id"'))) {
      try {
        const value: unknown = JSON.parse(line);
        if (value && typeof value === "object") {
          const msg = value as { type?: unknown; id?: unknown };
          if (msg.type === "hello") {
            if (runner && runner.generation === generation) {
              runner.hello = value;
              // A freshly paired home writes config.json before hello arrives: turn on App Nap guard now.
              this.syncKeepAlive();
            }
          } else if (msg.type === "reply" && typeof msg.id === "string") {
            const target = runner?.pendingReplies.get(msg.id);
            if (target) {
              runner?.pendingReplies.delete(msg.id);
              if (hasPage(target)) {
                emitTo(target, LINE_EVENT, { homeId, line });
                return;
              }
            }
          }
        }
      } catch {
        // Ignore malformed optional routing hints and fall back to broadcast.
      }
    }
    emit(LINE_EVENT, { homeId, line });
  }

  private onExit(homeId: string, generation: number, code: number | null): void {
    const runner = this.map.get(homeId);
    if (!runner || runner.generation !== generation) return;
    runner.child = null;
    runner.running = false;
    runner.asks?.forget();
    runner.pendingReplies.clear();
    const restart = !(runner.stopping || this.quitting);
    if (restart) log(`the runner for ${homeId} exited (${code}); restarting`);
    this.syncKeepAlive();
    emitState(homeId, false, false);
    if (restart) this.scheduleRestart(homeId);
  }

  /** Starts the runner again after the backoff, unless it was stopped meanwhile. */
  private scheduleRestart(homeId: string): void {
    const runner = this.map.get(homeId);
    if (!runner) return;
    const ran = runner.startedAt === null ? 0 : Date.now() - runner.startedAt;
    if (ran > 60_000) runner.failures = 0;
    const delay = backoff(runner.failures);
    runner.failures += 1;
    setTimeout(() => {
      if (this.quitting) return;
      const wanted = this.map.get(homeId);
      if (!wanted || wanted.stopping || wanted.child) return;
      try {
        this.spawn(homeId);
      } catch (error) {
        log(`could not restart the runner for ${homeId}: ${String(error)}`);
        this.scheduleRestart(homeId);
      }
    }, delay);
  }

  /**
   * The agents using the screen or a browser through every running home whose runner speaks the per-agent Stop
   * (`COMPUTER_USE_STOP_PROTOCOL`); an older runner, or one that doesn't answer in time, adds none.
   */
  async computerUse(): Promise<ComputerUseRow[]> {
    const asked = [...this.map.entries()]
      .filter(([, r]) => r.child && r.asks && speaksComputerUse(r.hello))
      .map(async ([homeId, r]) => rowsOf(homeId, await r.asks?.ask({ type: "computerUse.list" })));
    return (await Promise.all(asked)).flat();
  }

  /** The tray's Stop on one agent's Computer Use; false when that runner can't be asked or didn't stop it. */
  async stopComputerUse(homeId: string, agentId: string): Promise<boolean> {
    const r = this.map.get(homeId);
    if (!r?.child || !r.asks || !speaksComputerUse(r.hello)) return false;
    const data = await r.asks.ask({ type: "computerUse.stop", agentId });
    return (data as { stopped?: unknown } | null)?.stopped === true;
  }

  // Never infer a different computer from the agent's default or the last-used home.
  voiceMachine(server: string, orgId: string) {
    const ids = new Set<string>();
    for (const runner of this.map.values()) {
      if (!runner.child || !runner.asks) continue;
      const config = readConfig(runner.dir);
      if (config?.server === server && config.orgId === orgId && typeof config.machineId === "string")
        ids.add(config.machineId);
    }
    return ids.size === 1 ? [...ids][0] : undefined;
  }

  voiceHome(server: string, org: string, machineId: string) {
    const matches = [...this.map.values()].filter((r) => {
      if (!r.child || !r.asks) return false;
      const config = readConfig(r.dir);
      return (
        config?.server === server &&
        config.orgId === org &&
        config.machineId === machineId &&
        config.personalApps === "on"
      );
    });
    return matches.length === 1 ? matches[0]?.asks : undefined;
  }

  async stopPersonalControl() {
    const homes = [...this.map.values()].filter((runner) => runner.child || pairedHome(runner.dir));
    return stopHomes(homes.map((runner) => (runner.child ? runner.asks : null)));
  }

  send(homeId: string, line: string, replyTo?: PageLabel): void {
    if (line.length > MAX_LINE || /[\r\n]/.test(line)) throw "bad line";
    if (replyTo) {
      const request = JSON.parse(line) as { type?: unknown };
      if (request.type === "apps.localVoice") throw "Only the desktop can authorize local voice input";
      if (request.type === "apps.arrived") throw "Only the desktop can confirm cursor arrival";
      if (request.type === "apps.configure" && replyTo !== "prefs") throw "Open preferences to change app control";
      if (request.type === "desktop.resume" && replyTo !== "prefs" && replyTo !== "popover")
        throw "Resume from the tray or preferences";
    }
    const runner = this.map.get(homeId);
    if (!runner) throw "unknown home";
    const stdin = runner.child?.stdin;
    if (!runner.child || !stdin || stdin.destroyed) throw "not running";
    if (replyTo && line.includes('"id"')) {
      try {
        const parsed = JSON.parse(line) as { id?: unknown };
        if (typeof parsed.id === "string" && parsed.id.length > 0) {
          if (runner.pendingReplies.size >= 512) {
            const oldest = runner.pendingReplies.keys().next().value;
            if (oldest !== undefined) runner.pendingReplies.delete(oldest);
          }
          runner.pendingReplies.set(parsed.id, replyTo);
        }
      } catch {
        // Leave unrouted if malformed.
      }
    }
    stdin.write(`${line}\n`);
  }

  /** Asks the runner to finish (`shutdown`) and waits; kills it after the grace period. */
  private async stop(homeId: string): Promise<void> {
    const runner = this.map.get(homeId);
    if (!runner) return;
    runner.stopping = true;
    runner.child?.stdin?.write(SHUTDOWN_LINE);
    await this.waitOrKill([homeId]);
  }

  private async waitOrKill(ids: readonly string[]): Promise<void> {
    const deadline = Date.now() + STOP_GRACE_MS;
    while (Date.now() < deadline) {
      if (!ids.some((id) => this.map.get(id)?.child)) return;
      await sleep(100);
    }
    for (const id of ids) {
      const runner = this.map.get(id);
      if (runner?.child) {
        runner.child.kill("SIGKILL");
        runner.child = null;
        runner.running = false;
      }
    }
  }

  /**
   * Leaving an organization: stop its runner and delete its home. The agents' workspace (`~/agentes/<org>`) lives
   * outside the home and stays on disk.
   */
  async remove(homeId: string): Promise<void> {
    if (!validHomeId(homeId)) throw "bad home id";
    await this.stop(homeId);
    const dir = this.map.get(homeId)?.dir;
    this.map.delete(homeId);
    if (dir) {
      const root = orgsRoot();
      if (dir.startsWith(root) && dir !== root) rmSync(dir, { recursive: true, force: true });
    }
    emitState(homeId, false, true);
  }

  /** Quitting the app: every runner gets `shutdown`, then a short wait, then a kill. */
  async shutdownAll(): Promise<void> {
    if (this.quitting) return;
    this.quitting = true;
    if (this.moveAgain) clearTimeout(this.moveAgain);
    this.moveAgain = null;
    for (const runner of this.map.values()) {
      runner.stopping = true;
      runner.child?.stdin?.write(SHUTDOWN_LINE);
    }
    await this.waitOrKill([...this.map.keys()]);
    this.syncKeepAlive();
    this.shutDown = true;
  }
}

function newRunner(dir: string): Runner {
  return {
    dir,
    child: null,
    running: false,
    hello: null,
    stopping: false,
    generation: 0,
    failures: 0,
    startedAt: null,
    asks: null,
    pendingReplies: new Map(),
  };
}

export const runners = new Runners();

// ───────────────────────────── the background service (macOS) ─────────────────────────────

const backgroundPrefFile = (): string => join(appDataDir(), BACKGROUND_SERVICE_FILE);

/** Whether the macOS background LaunchAgent mode is enabled (`background-service.json`). Always false off macOS. */
export function backgroundServiceEnabled(): boolean {
  if (!isMac()) return false;
  try {
    const value: unknown = JSON.parse(readFileSync(backgroundPrefFile(), "utf8"));
    return typeof value === "object" && value !== null && (value as { enabled?: unknown }).enabled === true;
  } catch {
    return false;
  }
}

/** Enables or disables keeping paired homes running in the background via LaunchAgents on macOS. */
export function setBackgroundService(on: boolean): void {
  if (!isMac()) return;
  mkdirSync(appDataDir(), { recursive: true });
  writeFileSync(backgroundPrefFile(), JSON.stringify({ enabled: on }));
  if (on) syncBackgroundPlists();
  else removeBackgroundLaunchAgents();
}

const xmlEscape = (s: string): string =>
  s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");

export function launchAgentLabel(homeId: string): string {
  const safe = homeId.replace(/[^A-Za-z0-9_-]/g, "");
  return `${DESKTOP_LAUNCHD_PREFIX}${safe || "default"}`;
}

export function buildLaunchAgentPlist(label: string, binary: string, homeDir: string, pathEnv: string): string {
  const logPath = `${homeDir.replace(/\/+$/, "")}/runner.log`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(binary)}</string>
    <string>start</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>DOUGBOT_RUNNER_HOME</key>
    <string>${xmlEscape(homeDir)}</string>
    <key>DOUGBOT_RUNNER_SERVICE</key>
    <string>launchd</string>
    <key>PATH</key>
    <string>${xmlEscape(pathEnv)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>AbandonProcessGroup</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${xmlEscape(logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(logPath)}</string>
</dict>
</plist>
`;
}

const launchAgentsDir = (): string => join(homeDir(), "Library", "LaunchAgents");

function syncBackgroundPlists(): Array<[string, string]> {
  const binary = runnerBinary();
  if (!binary) return [];
  const agentsDir = launchAgentsDir();
  mkdirSync(agentsDir, { recursive: true });
  const pathEnv = process.env.PATH ?? "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin";
  const written: Array<[string, string]> = [];
  for (const [homeId, dir] of appHomes(orgsRoot(), ownServer())) {
    if (!pairedHome(dir)) continue;
    const label = launchAgentLabel(homeId);
    const plistPath = join(agentsDir, `${label}.plist`);
    writeFileSync(plistPath, buildLaunchAgentPlist(label, binary, dir, pathEnv));
    written.push([label, plistPath]);
  }
  // One for a home that is no longer the app's (it moved, or it went) would start it at login.
  for (const name of readdirSync(agentsDir)) {
    if (!name.startsWith(DESKTOP_LAUNCHD_PREFIX) || !name.endsWith(".plist")) continue;
    if (!written.some(([, path]) => path === join(agentsDir, name))) rmSync(join(agentsDir, name), { force: true });
  }
  // The app's own under the earlier prefix give way to the ones just written, so no home runs twice; the agentes.chat
  // app's stay as they are.
  for (const [label, file] of ownLegacyAgents(agentsDir)) {
    spawnSync("launchctl", ["bootout", `gui/${uid()}/${label}`], { stdio: "ignore" });
    rmSync(file, { force: true });
  }
  return written;
}

/** The home a LaunchAgent's plist runs (its `DOUGBOT_RUNNER_HOME`, or `AGENTES_RUNNER_HOME` in one written before docs/adr/doug-0210-dougbot-env-names.md, else `--home`), or null. */
export function launchAgentHome(plist: string): string | null {
  const fromXml = (s: string) =>
    s
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&quot;", '"')
      .replaceAll("&apos;", "'")
      .replaceAll("&amp;", "&");
  const env = /<key>(?:DOUGBOT|AGENTES)_RUNNER_HOME<\/key>\s*<string>([^<]*)<\/string>/.exec(plist)?.[1];
  if (env) return fromXml(env);
  const arg = /<string>--home<\/string>\s*<string>([^<]*)<\/string>/.exec(plist)?.[1];
  return arg ? fromXml(arg) : null;
}

/** The homes in the shared folder the move found to be the app's and hasn't moved yet (`runner-move.ts`'s plan). */
function plannedMoves(): string[] {
  try {
    const plan: unknown = JSON.parse(readFileSync(join(appDataDir(), PLAN_FILE), "utf8"));
    const pending = (plan as { pending?: unknown } | null)?.pending;
    return Array.isArray(pending) ? pending.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Whether a LaunchAgent under the earlier prefix is the app's own: it runs one of the app's homes, in its own folder
 * (`orgsRoot`), or one of the shared folder's the move planned as the app's or already moved. The agentes.chat app writes the same
 * prefix for its homes, which are never these.
 */
export function ownLegacyAgent(plist: string): boolean {
  const home = launchAgentHome(plist);
  if (!home) return false;
  const dir = resolve(home);
  const id = basename(dir);
  if (!validHomeId(id)) return false;
  if (dirname(dir) === resolve(orgsRoot())) return true;
  // In the shared folder: one the move will take, or took already (its id is in the app's folder now).
  return (
    dirname(dir) === resolve(sharedOrgsRoot()) && (plannedMoves().includes(id) || existsSync(join(orgsRoot(), id)))
  );
}

/** The app's own LaunchAgents under the earlier prefix in `agentsDir`: label and file. */
export function ownLegacyAgents(agentsDir: string = launchAgentsDir()): Array<[string, string]> {
  let entries: string[];
  try {
    entries = readdirSync(agentsDir);
  } catch {
    return [];
  }
  const out: Array<[string, string]> = [];
  for (const name of entries.sort()) {
    if (!name.startsWith(LEGACY_DESKTOP_LAUNCHD_PREFIX) || !name.endsWith(".plist")) continue;
    const file = join(agentsDir, name);
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    if (ownLegacyAgent(text)) out.push([name.slice(0, -".plist".length), file]);
  }
  return out;
}

const uid = (): number => (typeof process.getuid === "function" ? process.getuid() : 0);

async function unloadBackgroundLaunchAgents(): Promise<string[]> {
  if (!isMac()) return [];
  let entries: string[];
  try {
    entries = readdirSync(launchAgentsDir());
  } catch {
    return [];
  }
  const tasks: Promise<unknown>[] = [];
  const unloaded: string[] = [];
  for (const name of entries) {
    const label = name.endsWith(".plist") ? name.slice(0, -".plist".length) : null;
    if (label?.startsWith(DESKTOP_LAUNCHD_PREFIX)) {
      tasks.push(execFileAsync("launchctl", ["bootout", `gui/${uid()}/${label}`]).catch(() => {}));
      unloaded.push(label.slice(DESKTOP_LAUNCHD_PREFIX.length));
    }
  }
  // Under the earlier prefix only the app's own: the agentes.chat app's keep running.
  for (const [label] of ownLegacyAgents()) {
    tasks.push(execFileAsync("launchctl", ["bootout", `gui/${uid()}/${label}`]).catch(() => {}));
    unloaded.push(label.slice(LEGACY_DESKTOP_LAUNCHD_PREFIX.length));
  }
  if (tasks.length > 0) await Promise.all(tasks);
  return unloaded;
}

/**
 * `launchctl bootout` asks background runners to exit asynchronously: give them up to `STOP_GRACE_MS` to release
 * `runner.lock` so `moveOwnHomes()` and `rescan()` do not race them into `EXIT_LOCKED` or a 30s deferred move.
 */
async function waitForReleasedLocks(homeIds: readonly string[], graceMs = STOP_GRACE_MS): Promise<void> {
  const dirs = homeIds
    .filter(validHomeId)
    .flatMap((id) => [join(orgsRoot(), id), join(sharedOrgsRoot(), id)])
    .filter((dir) => existsSync(dir));
  if (dirs.length === 0) return;
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!dirs.some((dir) => heldNow(dir))) return;
    await sleep(100);
  }
}

function removeBackgroundLaunchAgents(): void {
  if (!isMac()) return;
  void unloadBackgroundLaunchAgents().then(() => {
    let entries: string[];
    try {
      entries = readdirSync(launchAgentsDir());
    } catch {
      return;
    }
    for (const name of entries) {
      if (name.startsWith(DESKTOP_LAUNCHD_PREFIX) && name.endsWith(".plist")) {
        rmSync(join(launchAgentsDir(), name), { force: true });
      }
    }
    for (const [, file] of ownLegacyAgents()) rmSync(file, { force: true });
  });
}

function startBackgroundLaunchAgents(): void {
  if (!isMac()) return;
  let plists: Array<[string, string]>;
  try {
    plists = syncBackgroundPlists();
  } catch {
    return;
  }
  for (const [label, plistPath] of plists) {
    spawnSync("launchctl", ["bootout", `gui/${uid()}/${label}`], { stdio: "ignore" });
    const bootstrapped =
      spawnSync("launchctl", ["bootstrap", `gui/${uid()}`, plistPath], { stdio: "ignore" }).status === 0;
    if (!bootstrapped) spawnSync("launchctl", ["load", "-w", plistPath], { stdio: "ignore" });
  }
}
