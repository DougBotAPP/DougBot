/**
 * The one way the app runs a program and waits for it (Tailscale, the server's `migrate` and database moves,
 * `host --once`, `tar`): until it ends, a limit passes or the caller says stop, checked every 50 ms; a cut kills it.
 * Its output is read while it runs (a pipe holds 64 KB, and `tailscale status --json` on a large tailnet prints more).
 * No console window opens for it on Windows.
 */
import { type ChildProcess, spawn } from "node:child_process";

/** A program's output is kept up to this much each (stdout and stderr). */
const OUTPUT_MAX = 1024 * 1024;

export type Cut = "tooLong" | "stopped";

/** How a program the app waited on ended: its exit code (null when the app ended it), what it printed, and why the app ended it. */
export interface Ran {
  code: number | null;
  out: string;
  err: string;
  cut: Cut | null;
}

/** What `runWatched` does next, from what the program printed so far. */
export type Watch = { kind: "wait" } | { kind: "waitUpTo"; ms: number } | { kind: "stop" };

export const WAIT: Watch = { kind: "wait" };
export const STOP: Watch = { kind: "stop" };

export interface RunOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Runs `program` to its end, at most `waitMs` and until `stop` says so. */
export function runProgram(
  program: string,
  args: readonly string[],
  waitMs: number,
  stop: () => boolean,
  options: RunOptions = {},
): Promise<Ran> {
  return runWatched(program, args, waitMs, () => (stop() ? STOP : WAIT), options);
}

/**
 * `runProgram`, with `watch` asked every 50 ms, given what the program printed so far (both outputs, as they came),
 * whether to wait longer or end it: `tailscale serve` names the page for allowing HTTPS and then waits there until it
 * is allowed. Rejects when the program can't start.
 */
export function runWatched(
  program: string,
  args: readonly string[],
  waitMs: number,
  watch: (soFar: string) => Watch,
  options: RunOptions = {},
): Promise<Ran> {
  return new Promise<Ran>((resolve, reject) => {
    const child: ChildProcess = spawn(program, [...args], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env: options.env ?? process.env,
      cwd: options.cwd,
    });
    let out = "";
    let err = "";
    let soFar = "";
    const take = (which: "out" | "err") => (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      soFar += text;
      if (which === "out" && out.length < OUTPUT_MAX) out += text;
      if (which === "err" && err.length < OUTPUT_MAX) err += text;
    };
    child.stdout?.on("data", take("out"));
    child.stderr?.on("data", take("err"));
    const started = Date.now();
    let deadline = waitMs;
    let cut: Cut | null = null;
    let ended = false;
    let spawned = false;
    let timer: ReturnType<typeof setInterval> | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    const clearTimers = () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
      if (timeoutTimer !== null) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
    };
    const armDeadline = (ms: number) => {
      deadline = ms;
      if (timeoutTimer !== null) clearTimeout(timeoutTimer);
      const remaining = Math.max(0, started + deadline - Date.now());
      timeoutTimer = setTimeout(() => {
        if (!ended && !cut) kill("tooLong");
      }, remaining);
    };
    const checkWatch = () => {
      if (ended || cut) return;
      const next = watch(soFar);
      if (next.kind === "stop") return kill("stopped");
      if (next.kind === "waitUpTo") {
        const wanted = Math.max(waitMs, next.ms);
        if (wanted > deadline) armDeadline(wanted);
      }
    };
    const finish = (code: number | null) => {
      if (ended) return;
      ended = true;
      clearTimers();
      // Let the pipes drain: the last chunks arrive just after the exit.
      setImmediate(() => resolve({ code: cut ? null : code, out, err, cut }));
    };
    const kill = (why: Cut) => {
      cut = why;
      clearTimers();
      child.kill("SIGKILL");
    };
    const takeChunk = (which: "out" | "err") => (chunk: Buffer) => {
      take(which)(chunk);
      checkWatch();
    };
    child.stdout?.removeAllListeners("data");
    child.stderr?.removeAllListeners("data");
    child.stdout?.on("data", takeChunk("out"));
    child.stderr?.on("data", takeChunk("err"));
    armDeadline(waitMs);
    timer = setInterval(checkWatch, 200);
    child.once("spawn", () => {
      spawned = true;
    });
    child.once("error", (error) => {
      if (spawned) return finish(null);
      ended = true;
      clearTimers();
      reject(error);
    });
    child.once("close", (code) => finish(code));
  });
}
