import type { EventEmitter } from "node:events";
import { StringDecoder } from "node:string_decoder";
import { killTree } from "./exec";
import type { ChildProcess } from "./spawn";

const KILL_GRACE_MS = 5000;

interface BrainProcessOptions {
  signal: AbortSignal;
  stdin?: string;
  stderrLimit?: number;
  /** Return a chat guard's reason to kill the process and ignore even lines already in the pipe. */
  onLine: (line: string) => string | undefined;
}

interface BrainExit {
  code: number | null;
  error?: NodeJS.ErrnoException;
  stderr: string;
  breach?: string;
}

/** All six CLIs can finish with output still in the pipes. Wait for close, keeping a bounded diagnostic. */
export function brainExit(child: ChildProcess, limit = 2000) {
  const decoder = new StringDecoder("utf8");
  let stderr = "";
  const append = (text: string) => {
    stderr = (stderr + text).slice(-limit).replace(/^[\uDC00-\uDFFF]/, "");
  };
  child.stderr?.on("data", (chunk: Buffer) => append(decoder.write(chunk)));
  return new Promise<Omit<BrainExit, "breach">>((resolve) => {
    const proc = child as unknown as EventEmitter;
    proc.on("error", (error: NodeJS.ErrnoException) => resolve({ code: null, error, stderr }));
    proc.once("close", (code: number | null) => {
      append(decoder.end());
      resolve({ code, stderr });
    });
  });
}

/** `p`, or a rejection after `ms` (the timer cleared either way). */
export function within<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Whether the process has exited within `ms`. */
const goneWithin = (exited: Promise<unknown>, ms: number) =>
  within(
    exited.then(() => true),
    ms,
    "",
  ).catch(() => false);

/** An error that carries how the process ended (it closed the connection). */
export type ExitError = Error & { exit?: { code: number | null; error?: Error } };

/** Give ACP clients time to shut down their bridge before the turn's token expires (ADR 0032). */
export async function finishBrainProcess(child: ChildProcess, exited: Promise<unknown>, graceMs = 3000) {
  child.stdin?.end();
  if (await goneWithin(exited, graceMs)) return;
  killTree(child, "SIGTERM");
  if (await goneWithin(exited, 2000)) return;
  killTree(child, "SIGKILL");
  await goneWithin(exited, 2000);
}

/** One CLI process per attempt. Wait for close, since its last event can arrive after exit. */
export async function readBrainProcess(child: ChildProcess, opts: BrainProcessOptions): Promise<BrainExit> {
  const { signal } = opts;
  const exited = brainExit(child, opts.stderrLimit);
  let breach: string | undefined;
  const decoder = new StringDecoder("utf8");
  let pending = "";
  const emitLine = (line: string) => {
    if (breach) return;
    const reason = opts.onLine(line);
    if (reason) {
      breach = reason;
      killTree(child, "SIGKILL");
    }
  };
  const onData = (chunk: Buffer | string) => {
    if (breach) return;
    const text = pending + (typeof chunk === "string" ? chunk : decoder.write(chunk));
    let start = 0;
    let nl = text.indexOf("\n", start);
    while (nl !== -1) {
      const end = nl > start && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
      emitLine(text.slice(start, end));
      if (breach) {
        pending = "";
        return;
      }
      start = nl + 1;
      nl = text.indexOf("\n", start);
    }
    pending = start === 0 ? text : text.slice(start);
  };
  const onEnd = () => {
    if (breach) {
      pending = "";
      return;
    }
    const tail = pending + decoder.end();
    pending = "";
    if (tail.length > 0) {
      const end = tail.charCodeAt(tail.length - 1) === 13 ? tail.length - 1 : tail.length;
      emitLine(tail.slice(0, end));
    }
  };
  const stdout = child.stdout;
  stdout?.on("data", onData);
  stdout?.on("end", onEnd);
  if (opts.stdin !== undefined) {
    // A CLI that exits before reading the prompt closes the pipe. Its exit says why.
    child.stdin?.on("error", () => {});
    child.stdin?.end(opts.stdin);
  }
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const abort = () => {
    killTree(child, "SIGTERM");
    killTimer = setTimeout(() => killTree(child, "SIGKILL"), KILL_GRACE_MS);
  };
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  const exit = await exited;
  signal.removeEventListener("abort", abort);
  if (killTimer) clearTimeout(killTimer);
  stdout?.off("data", onData);
  stdout?.off("end", onEnd);
  return { ...exit, breach };
}

export function brainJsonLine(line: string): Record<string, unknown> | null {
  const text = line.trim();
  if (!text.startsWith("{")) return null;
  try {
    const event = JSON.parse(text) as unknown;
    return event && typeof event === "object" && !Array.isArray(event) ? (event as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Hold back the longest possible secret prefix until the next delta, a tool call or the end of the turn. */
export class BrainTextStream {
  private tail = "";
  streamed = false;

  constructor(
    private readonly clean: (text: string) => string,
    private readonly hold: number,
    private readonly emit: (event: { type: "text_delta"; text: string }) => void,
  ) {}

  flush(text?: string) {
    const out = this.clean(this.tail + (text ?? ""));
    let at = text === undefined ? out.length : Math.max(0, out.length - this.hold);
    if (text !== undefined && at && /[\uD800-\uDBFF]/.test(out[at - 1] ?? "")) at--;
    this.tail = out.slice(at);
    if (at > 0) {
      this.streamed = true;
      this.emit({ type: "text_delta", text: out.slice(0, at) });
    }
  }
}
