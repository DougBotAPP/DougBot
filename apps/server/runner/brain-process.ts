import type { EventEmitter } from "node:events";
import { createInterface } from "node:readline";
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

/** One CLI process per attempt. Wait for close, since its last event can arrive after exit. */
export async function readBrainProcess(child: ChildProcess, opts: BrainProcessOptions): Promise<BrainExit> {
  const { signal, stderrLimit = 2000 } = opts;
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString("utf8")).slice(-stderrLimit);
  });
  let breach: string | undefined;
  const lines = createInterface({ input: child.stdout as NonNullable<ChildProcess["stdout"]> });
  (lines as unknown as EventEmitter).on("line", (line: string) => {
    if (breach) return;
    const reason = opts.onLine(line);
    if (reason) {
      breach = reason;
      killTree(child, "SIGKILL");
    }
  });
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
  const exit = await new Promise<Pick<BrainExit, "code" | "error">>((resolve) => {
    // A spawn error can also be followed by close. The first event settles the promise.
    const proc = child as unknown as EventEmitter;
    proc.on("error", (error: NodeJS.ErrnoException) => resolve({ code: null, error }));
    proc.once("close", (code: number | null) => resolve({ code }));
  });
  signal.removeEventListener("abort", abort);
  if (killTimer) clearTimeout(killTimer);
  lines.close();
  return { ...exit, stderr, breach };
}

export function brainJsonLine(line: string): Record<string, unknown> | null {
  try {
    const event = JSON.parse(line) as unknown;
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
    const at = text === undefined ? out.length : Math.max(0, out.length - this.hold);
    this.tail = out.slice(at);
    if (at > 0) {
      this.streamed = true;
      this.emit({ type: "text_delta", text: out.slice(0, at) });
    }
  }
}
