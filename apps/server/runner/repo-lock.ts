import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { RunnerError } from "./errors";

/**
 * Per-checkout write mutex for parallel computer turns (docs/adr/doug-0196-delegation-threads.md).
 *
 * When multiple parallel delegations invoke the same executor agent (e.g. `@swe`), distinct repositories and distinct
 * Git worktrees have different checkout roots and run concurrently. Two write-capable turns targeting the same physical
 * Git checkout serialize on its canonical root directory so concurrent edits never corrupt the working tree.
 * Read-only turns (`chat` / `plan`) never block or wait on the write mutex.
 */

/** True when a brain turn's permission profile allows mutating files in its working folder. */
export function isWriteCapableTurn(permissions: { mode?: string } | null | undefined): boolean {
  const mode = permissions?.mode;
  return mode !== "chat" && mode !== "plan";
}

/**
 * Walks up from `dir` to find the nearest Git checkout root (a directory containing `.git`, either a directory for a
 * primary clone or a file for a linked worktree). Returns the canonical real path of that checkout root, or `null`
 * when `dir` is not inside any Git checkout.
 */
export async function findGitCheckoutRoot(dir: string): Promise<string | null> {
  let current: string;
  try {
    current = await realpath(dir);
  } catch {
    current = path.resolve(dir);
  }
  for (;;) {
    try {
      const st = await lstat(path.join(current, ".git"));
      if (st.isDirectory() || st.isFile()) return current;
    } catch {
      // Not a git checkout root at this level; walk up.
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

interface LockState {
  locked: boolean;
  waiters: {
    resolve: () => void;
    reject: (err: Error) => void;
    signal?: AbortSignal;
    onAbort?: () => void;
  }[];
}

/**
 * In-process FIFO mutex pool keyed by canonical Git checkout root.
 * Waiters respect `AbortSignal`, and every holder releases in `finally` so crashes or errors never wedge the checkout.
 */
export class CheckoutLockPool {
  private readonly locks = new Map<string, LockState>();

  /** Acquires exclusive write ownership of `checkoutRoot`, returning an idempotent release callback. */
  async acquire(checkoutRoot: string, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      throw new RunnerError("dropped", "Canceled while waiting for repository checkout lock");
    }
    let state = this.locks.get(checkoutRoot);
    if (!state) {
      state = { locked: false, waiters: [] };
      this.locks.set(checkoutRoot, state);
    }
    if (!state.locked) {
      state.locked = true;
      return this.makeReleaser(checkoutRoot, state);
    }
    await new Promise<void>((resolve, reject) => {
      const waiter: LockState["waiters"][number] = { resolve, reject, ...(signal ? { signal } : {}) };
      if (signal) {
        const onAbort = () => {
          const idx = state.waiters.indexOf(waiter);
          if (idx !== -1) state.waiters.splice(idx, 1);
          reject(new RunnerError("dropped", "Canceled while waiting for repository checkout lock"));
        };
        waiter.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }
      state.waiters.push(waiter);
    });
    return this.makeReleaser(checkoutRoot, state);
  }

  /** Runs `fn` under the checkout mutex when `writeCapable` is true and `cwd` is inside a Git checkout. */
  async withCheckoutLock<T>(
    cwd: string,
    options: { writeCapable: boolean; signal?: AbortSignal },
    fn: () => Promise<T>,
  ): Promise<T> {
    if (!options.writeCapable) return fn();
    const root = await findGitCheckoutRoot(cwd);
    if (!root) return fn();
    const release = await this.acquire(root, options.signal);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /** Number of checkouts currently tracked (for diagnostics/tests). */
  get size(): number {
    return this.locks.size;
  }

  private makeReleaser(checkoutRoot: string, state: LockState): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      while (state.waiters.length > 0) {
        const next = state.waiters.shift();
        if (!next) break;
        if (next.signal && next.onAbort) next.signal.removeEventListener("abort", next.onAbort);
        if (next.signal?.aborted) continue;
        next.resolve();
        return;
      }
      state.locked = false;
      if (this.locks.get(checkoutRoot) === state) this.locks.delete(checkoutRoot);
    };
  }
}

export const defaultCheckoutLocks = new CheckoutLockPool();
