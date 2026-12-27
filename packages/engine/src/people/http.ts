/** What the people search reads from outside is bounded, whoever answers (docs/adr/doug-0199-people-search.md §4). */

/**
 * A body of at most `max` bytes; a longer one is an error, or cut there when `cut`. One that stops coming ends with
 * `signal`, whoever carries it (a borrowed connection may not listen to it).
 */
export async function bodyOf(
  res: Response,
  max: number,
  { cut = false, signal }: { cut?: boolean; signal?: AbortSignal } = {},
): Promise<Buffer> {
  if (signal?.aborted) {
    res.body?.cancel(signal.reason).catch(() => {});
    throw signal.reason;
  }
  if (!cut) {
    const lenHeader = res.headers.get("content-length");
    if (lenHeader) {
      const declared = Number(lenHeader);
      if (Number.isFinite(declared) && declared > max) {
        res.body?.cancel().catch(() => {});
        throw new Error("too long an answer");
      }
    }
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let finished = false;
  const onAbort = signal
    ? () => {
        reader.cancel(signal.reason).catch(() => {});
      }
    : undefined;
  if (signal && onAbort) signal.addEventListener("abort", onAbort, { once: true });
  try {
    while (size < max || !cut) {
      const { done, value } = await reader.read();
      if (signal?.aborted) throw signal.reason;
      if (done) {
        finished = true;
        break;
      }
      chunks.push(value);
      size += value.byteLength;
      if (size > max && !cut) throw new Error("too long an answer");
    }
    if (signal?.aborted) throw signal.reason;
  } finally {
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    // Nothing more is wanted of it; a body already over has nothing to cancel.
    if (!finished) reader.cancel().catch(() => {});
  }
  if (chunks.length === 0) return Buffer.alloc(0);
  if (chunks.length === 1) {
    const only = chunks[0];
    if (only) return Buffer.from(only.buffer, only.byteOffset, Math.min(only.byteLength, max));
  }
  return Buffer.concat(chunks, Math.min(size, max));
}

export const jsonOf = async (res: Response, max: number, signal?: AbortSignal): Promise<unknown> =>
  JSON.parse((await bodyOf(res, max, { signal })).toString("utf8"));

/**
 * The work under way for a key is everyone's who asks for it meanwhile; each stops waiting by itself, and when every
 * waiter has aborted the shared signal aborts so underlying fetches and turn slots release at once.
 */
export function createShared<T>() {
  interface Entry {
    job: Promise<T>;
    controller: AbortController;
    waiters: number;
    done: boolean;
  }
  const going = new Map<string, Entry>();
  return (key: string, work: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> => {
    if (signal?.aborted) return Promise.reject(signal.reason);
    let entry = going.get(key);
    if (!entry) {
      const controller = new AbortController();
      const created: Entry = { job: null as unknown as Promise<T>, controller, waiters: 0, done: false };
      const job = work(controller.signal).finally(() => {
        created.done = true;
        if (going.get(key) === created) going.delete(key);
      });
      // Whoever asked may have left by the time it fails.
      job.catch(() => {});
      created.job = job;
      going.set(key, created);
      entry = created;
    }
    const active = entry;
    active.waiters++;
    if (!signal) {
      return active.job.finally(() => {
        active.waiters--;
      });
    }
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        active.waiters--;
        if (!active.done && active.waiters === 0) {
          if (going.get(key) === active) going.delete(key);
          active.controller.abort(signal.reason);
        }
        reject(signal.reason);
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      active.job.then(
        (value) => {
          if (settled) return;
          settled = true;
          active.waiters--;
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (error) => {
          if (settled) return;
          settled = true;
          active.waiters--;
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
    });
  };
}

/** At most `max` at once; the rest wait their turn in an O(1) ring/head-indexed queue. */
export function createTurns(max: number) {
  let busy = 0;
  const waiting: ((() => void) | undefined)[] = [];
  let head = 0;
  const release = () => {
    while (head < waiting.length) {
      const next = waiting[head];
      waiting[head++] = undefined;
      if (head === waiting.length) {
        waiting.length = 0;
        head = 0;
      } else if (head >= 64 && head * 2 >= waiting.length) {
        waiting.splice(0, head);
        head = 0;
      }
      if (next) {
        next();
        return;
      }
    }
    busy--;
  };
  return async <T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
    if (signal?.aborted) throw signal.reason;
    if (busy >= max) {
      await new Promise<void>((resolve, reject) => {
        const idx = waiting.length;
        let done = false;
        const onAbort = () => {
          if (done) return;
          done = true;
          waiting[idx] = undefined;
          reject(signal?.reason);
        };
        const go = () => {
          if (done) return;
          done = true;
          if (signal) signal.removeEventListener("abort", onAbort);
          resolve();
        };
        waiting.push(go);
        if (signal) signal.addEventListener("abort", onAbort, { once: true });
      });
    } else {
      busy++;
    }
    try {
      return await work();
    } finally {
      release();
    }
  };
}
