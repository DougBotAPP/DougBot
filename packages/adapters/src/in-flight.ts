/**
 * What this process is busy with (its jobs and tool calls), in memory another thread can read while this one is
 * stuck in synchronous work: the server's freeze watch (`apps/server/src/freeze-watch.ts`). One line per operation,
 * written again on every change, so the list is whole whenever the event loop stops.
 */

/** Bytes of the list: operations past them are left out. */
const LIST_BYTES = 16 * 1024;

export interface InFlight {
  /** `job agent.run`, `tool browser_do`. */
  what: string;
  runId?: string;
  /** When it started (epoch ms). */
  since: number;
}

interface InFlightEntry {
  encoded: Uint8Array;
  /** Byte offset in `bytes`, or -1 when past `LIST_BYTES`. */
  offset: number;
}

/** A beat (`beatInFlight`) and the list's length in bytes, as two Int32s, then the list: hand it to the reader. */
export const inFlightMemory = new SharedArrayBuffer(8 + LIST_BYTES);
const head = new Int32Array(inFlightMemory, 0, 2);
const bytes = new Uint8Array(inFlightMemory, 8);
const decoder = new TextDecoder();
const running = new Map<number, InFlightEntry>();
let next = 0;
let used = 0;
let inBuffer = 0;
let firstOverflowId = -1;

function encodeLine(since: number, what: string, runId?: string | null): Uint8Array {
  const line = `${since}\t${what.replace(/\s+/g, " ")}\t${runId ?? ""}\n`;
  const buf = new Uint8Array(line.length);
  for (let i = 0; i < line.length; i++) {
    const c = line.charCodeAt(i);
    buf[i] = c < 128 ? c : 63;
  }
  return buf;
}

function repack() {
  let n = 0;
  let count = 0;
  firstOverflowId = -1;
  for (const [id, entry] of running) {
    if (firstOverflowId === -1 && n + entry.encoded.length <= LIST_BYTES) {
      entry.offset = n;
      bytes.set(entry.encoded, n);
      n += entry.encoded.length;
      count++;
    } else {
      if (firstOverflowId === -1) firstOverflowId = id;
      entry.offset = -1;
    }
  }
  used = n;
  inBuffer = count;
  Atomics.store(head, 1, n);
}

/** `what` runs from now until the returned function is called. */
export function startInFlight(what: string, runId?: string | null): () => void {
  const id = next++;
  const encoded = encodeLine(Date.now(), what, runId);
  const wasOverflowed = inBuffer < running.size;
  const entry: InFlightEntry = { encoded, offset: -1 };
  running.set(id, entry);
  if (!wasOverflowed && used + encoded.length <= LIST_BYTES) {
    entry.offset = used;
    bytes.set(encoded, used);
    used += encoded.length;
    inBuffer++;
    Atomics.store(head, 1, used);
  } else if (firstOverflowId === -1) {
    firstOverflowId = id;
  }
  return () => {
    const gone = running.get(id);
    if (!gone) return;
    const overflowed = inBuffer < running.size;
    running.delete(id);
    if (gone.offset === -1) {
      if (id === firstOverflowId) repack();
      return;
    }
    inBuffer--;
    if (overflowed) {
      repack();
      return;
    }
    const len = gone.encoded.length;
    if (gone.offset + len === used) {
      used -= len;
      Atomics.store(head, 1, used);
      return;
    }
    bytes.copyWithin(gone.offset, gone.offset + len, used);
    used -= len;
    Atomics.store(head, 1, used);
    for (const other of running.values()) {
      if (other.offset > gone.offset) other.offset -= len;
    }
  };
}

/** One beat of this thread's event loop: a reader that sees the beats stop knows the loop is stuck. */
export function beatInFlight() {
  Atomics.add(head, 0, 1);
}

/** The beat and the list in `memory`, from any thread. */
export function readInFlight(memory: SharedArrayBuffer): { beat: number; running: InFlight[] } {
  const h = new Int32Array(memory, 0, 2);
  const text = decoder.decode(new Uint8Array(memory, 8, Atomics.load(h, 1)).slice());
  const ops = text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [since = "", what = "", runId = ""] = line.split("\t");
      return { what, since: Number(since), ...(runId ? { runId } : {}) };
    });
  return { beat: Atomics.load(h, 0), running: ops };
}
