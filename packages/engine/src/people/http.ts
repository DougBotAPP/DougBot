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
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < max || !cut) {
      const { done, value } = await untilStopped(reader.read(), signal);
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
      if (size > max && !cut) throw new Error("too long an answer");
    }
  } finally {
    // Nothing more is wanted of it; a body already over has nothing to cancel.
    reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).subarray(0, max);
}

export const jsonOf = async (res: Response, max: number): Promise<unknown> =>
  JSON.parse((await bodyOf(res, max)).toString("utf8"));

/** The work under way for a key is everyone's who asks for it meanwhile; each still stops waiting by itself. */
export function createShared<T>() {
  const going = new Map<string, Promise<T>>();
  return (key: string, work: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
    let job = going.get(key);
    if (!job) {
      job = work().finally(() => going.delete(key));
      going.set(key, job);
      // Whoever asked may have left by the time it fails.
      job.catch(() => {});
    }
    return untilStopped(job, signal);
  };
}

function untilStopped<T>(job: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return job;
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    job.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/** At most `max` at once; the rest wait their turn. */
export function createTurns(max: number) {
  let busy = 0;
  const waiting: (() => void)[] = [];
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (busy >= max) await new Promise<void>((go) => waiting.push(go));
    else busy++;
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else busy--;
    }
  };
}
