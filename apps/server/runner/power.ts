import type { EventEmitter } from "node:events";
import { type ChildProcess, execFile as runnerExecFile, spawn as runnerSpawn } from "./spawn";

/** True when `pmset -g batt` reports AC power ("Now drawing from 'AC Power'"). */
export function isOnAcPower(pmsetOutput: string): boolean {
  return /AC Power/i.test(pmsetOutput);
}

/**
 * Parses a single output line from `pmset -g pslog` or `pmset -g batt`.
 * Returns `true`/`false` only on power-source header lines ("Now drawing from '...'"),
 * and `null` on informational or battery-detail lines so they never trigger spurious transitions.
 */
export function parsePowerSourceLine(line: string): boolean | null {
  if (!/Now drawing from/i.test(line)) return null;
  return isOnAcPower(line);
}

export interface AcCaffeinateChild {
  killed?: boolean;
  kill(signal?: NodeJS.Signals | number): boolean;
  unref?: () => void;
  on?: (event: "exit" | "error", listener: (...args: unknown[]) => void) => unknown;
}

export interface AcPowerWatcher {
  kill(signal?: NodeJS.Signals | number): boolean;
  unref?: () => void;
}

export interface AcCaffeinateOptions {
  platform?: NodeJS.Platform;
  /** False (tests): never spawns `caffeinate`. */
  allowed?: boolean;
  /** Reads current power source (default: `pmset -g batt`). */
  readPower?: () => Promise<boolean>;
  /** Watches power source transitions (default on darwin when `readPower` is omitted: `pmset -g pslog`). */
  watchPower?: (onChange: (onAc: boolean) => void, onExit: () => void) => AcPowerWatcher | null;
  /** Spawns `caffeinate -i -w <pid>`. */
  spawn?: (pid: number) => AcCaffeinateChild | null;
  pollMs?: number;
  /** Fallback to polling if the watcher emits no initial power source within this window (ms). */
  watchReadyMs?: number;
  log?: (line: string) => void;
}

function defaultReadPower(): Promise<boolean> {
  return new Promise((resolve) => {
    runnerExecFile("pmset", ["-g", "batt"], { timeout: 3000 }, (err, stdout) => {
      if (err) return resolve(false);
      resolve(isOnAcPower(String(stdout)));
    });
  });
}

function defaultWatchPower(onChange: (onAc: boolean) => void, onExit: () => void): AcPowerWatcher | null {
  try {
    const child = runnerSpawn("pmset", ["-g", "pslog"], {
      stdio: ["ignore", "pipe", "ignore"],
      detached: false,
    });
    child.unref();
    (child.stdout as unknown as { unref?: () => void } | null)?.unref?.();
    const events = child as unknown as EventEmitter;
    let buf = "";
    let last: boolean | null = null;
    let done = false;

    const finish = () => {
      if (done) return;
      done = true;
      onExit();
    };

    child.stdout?.on("data", (chunk: Buffer | string) => {
      buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        const onAc = parsePowerSourceLine(line);
        if (onAc !== null && onAc !== last) {
          last = onAc;
          onChange(onAc);
        }
        nl = buf.indexOf("\n");
      }
      if (buf.length > 4096) buf = buf.slice(-256);
    });

    events.on("exit", finish);
    events.on("error", finish);
    return child;
  } catch {
    return null;
  }
}

function defaultSpawn(pid: number): ChildProcess | null {
  try {
    const child = runnerSpawn("caffeinate", ["-i", "-w", String(pid)], {
      stdio: "ignore",
      detached: false,
    });
    child.unref();
    return child;
  } catch {
    return null;
  }
}

/**
 * Optional macOS idle-sleep prevention while on AC power (docs/adr/doug-0100-vps-to-mac-direct-bridge.md).
 * Keeps `caffeinate -i -w <pid>` alive only while enabled and drawing from AC power; releases it
 * immediately when switched to battery or disabled, so battery life is never drained unexpectedly.
 */
export class AcCaffeinate {
  private readonly platform: NodeJS.Platform;
  private readonly allowed: boolean;
  private readonly readPower: () => Promise<boolean>;
  private readonly watchPower: (onChange: (onAc: boolean) => void, onExit: () => void) => AcPowerWatcher | null;
  private readonly useWatcher: boolean;
  private readonly spawnCaffeinate: (pid: number) => AcCaffeinateChild | null;
  private readonly pollMs: number;
  private readonly watchReadyMs: number;
  private readonly log: ((line: string) => void) | undefined;
  private enabled = false;
  private child: AcCaffeinateChild | null = null;
  private watcher: AcPowerWatcher | null = null;
  private watcherGen = 0;
  private watchReadyTimer: ReturnType<typeof setTimeout> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private inflight: Promise<boolean> | null = null;

  constructor(opts: AcCaffeinateOptions = {}) {
    this.platform = opts.platform ?? process.platform;
    this.allowed = opts.allowed !== false;
    this.readPower = opts.readPower ?? defaultReadPower;
    this.watchPower = opts.watchPower ?? defaultWatchPower;
    this.useWatcher = opts.watchPower !== undefined || opts.readPower === undefined;
    this.spawnCaffeinate = opts.spawn ?? defaultSpawn;
    this.pollMs = opts.pollMs ?? 30_000;
    this.watchReadyMs = opts.watchReadyMs ?? 3_000;
    this.log = opts.log;
  }

  get active(): boolean {
    return this.child !== null;
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(on: boolean): void {
    if (this.enabled === on) return;
    this.enabled = on;
    if (!on) {
      this.clearWatcher();
      this.clearTimer();
      this.release();
      return;
    }
    if (this.platform !== "darwin" || !this.allowed) return;
    if (this.useWatcher) {
      this.startWatcher();
      return;
    }
    void this.checkNow();
    this.startPolling();
  }

  async checkNow(): Promise<boolean> {
    if (!this.enabled || this.platform !== "darwin" || !this.allowed) {
      this.release();
      return false;
    }
    if (this.inflight) return this.inflight;
    const run = (async () => {
      try {
        const onAc = await this.readPower().catch(() => false);
        if (!this.enabled) {
          this.release();
          return false;
        }
        if (onAc) this.hold();
        else this.release();
        return this.active;
      } finally {
        this.inflight = null;
      }
    })();
    this.inflight = run;
    return run;
  }

  stop(): void {
    this.enabled = false;
    this.clearWatcher();
    this.clearTimer();
    this.release();
  }

  private startPolling(): void {
    if (!this.timer) {
      this.timer = setInterval(() => void this.checkNow(), this.pollMs);
      this.timer.unref?.();
    }
  }

  private startWatcher(): void {
    this.clearWatcher();
    this.clearTimer();
    const gen = ++this.watcherGen;
    let sawInitial = false;

    const fallback = () => {
      if (this.watcherGen !== gen || !this.enabled) return;
      this.clearWatcher();
      void this.checkNow();
      this.startPolling();
    };

    const proc = this.watchPower((onAc) => {
      if (this.watcherGen !== gen || !this.enabled) return;
      if (!sawInitial) {
        sawInitial = true;
        this.clearWatchReadyTimer();
      }
      if (onAc) this.hold();
      else this.release();
    }, fallback);

    if (this.watcherGen !== gen) {
      if (proc) {
        try {
          proc.kill("SIGTERM");
        } catch {
          // already exited
        }
      }
      return;
    }

    if (!proc) {
      fallback();
      return;
    }

    this.watcher = proc;
    if (!sawInitial) {
      this.watchReadyTimer = setTimeout(fallback, this.watchReadyMs);
      this.watchReadyTimer.unref?.();
    }
  }

  private clearWatchReadyTimer(): void {
    if (this.watchReadyTimer) {
      clearTimeout(this.watchReadyTimer);
      this.watchReadyTimer = null;
    }
  }

  private clearWatcher(): void {
    this.watcherGen++;
    this.clearWatchReadyTimer();
    const proc = this.watcher;
    this.watcher = null;
    if (!proc) return;
    try {
      proc.kill("SIGTERM");
    } catch {
      // already exited
    }
  }

  private clearTimer(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private hold(): void {
    if (this.child) return;
    const proc = this.spawnCaffeinate(process.pid);
    if (!proc) return;
    this.child = proc;
    proc.on?.("exit", () => {
      if (this.child === proc) this.child = null;
    });
    proc.on?.("error", () => {
      if (this.child === proc) this.child = null;
    });
    this.log?.("keep-awake on AC power active (caffeinate -i)");
  }

  private release(): void {
    const proc = this.child;
    if (!proc) return;
    this.child = null;
    try {
      proc.kill("SIGTERM");
    } catch {
      // already exited
    }
    this.log?.("keep-awake on AC power released");
  }
}
