/**
 * An upload this conversation already has goes again as the file that is there: before a file is sent, its bytes are
 * hashed on the device (SHA-256, what the server keeps of every version) and the server is asked whether this
 * conversation holds the same bytes (`POST …/channels/{channelId}/files/same`, only for someone who reads the
 * conversation, only files that live in it). A renamed copy is still the same file. Anything that fails on the way (no
 * hashing here, a server without the route, the network) uploads as before: reusing is a shortcut, never a gate.
 *
 * Runs after the privacy review of screenshots: what is hashed is what the person approved (blurred or not), so a
 * blurred print never matches its unblurred original.
 */

export interface SameUploadRef {
  id: string;
  version: number;
  title: string;
}

/** Files up to this size hash with native Web Crypto (off main thread, hardware-accelerated). */
const STREAM_ABOVE = 32 * 1024 * 1024;
/** Slice size when streaming larger files, keeping memory use independent of video length. */
const CHUNK_BYTES = 1024 * 1024;

/** Hash large browser files one slice at a time, keeping memory use independent of video length. */
export async function fileDigest(file: Pick<Blob, "size" | "slice" | "arrayBuffer">): Promise<string | null> {
  if (file.size <= STREAM_ABOVE && globalThis.crypto?.subtle) return sha256Hex(await file.arrayBuffer());
  const { sha256 } = await import("@noble/hashes/sha2.js");
  const hash = sha256.create();
  for (let at = 0; at < file.size; at += CHUNK_BYTES) {
    const bytes = await file.slice(at, at + CHUNK_BYTES).arrayBuffer();
    if (bytes.byteLength !== Math.min(CHUNK_BYTES, file.size - at)) return null;
    hash.update(new Uint8Array(bytes));
  }
  return hexOf(hash.digest());
}

const HEX = /^[0-9a-f]{64}$/;

/** Lower-case hex of a digest. */
export function hexOf(digest: ArrayBuffer | Uint8Array): string {
  const bytes = digest instanceof Uint8Array ? digest : new Uint8Array(digest);
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

/** SHA-256 of bytes with the platform's Web Crypto (browsers, Bun); null where there is none. */
export async function sha256Hex(bytes: ArrayBuffer): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  return hexOf(await subtle.digest("SHA-256", bytes));
}

/** In flight per conversation and hash: the same file added twice at once uploads once. */
const inFlight = new Map<string, Promise<{ ref: SameUploadRef; reused: boolean }>>();

export interface SameUploadInput {
  /** The conversation (channel) the file goes to. */
  conversation: string;
  size: number;
  /** Most bytes hashed on this device. */
  maxBytes?: number;
  /** The file's SHA-256 (lower-case hex), or null when it can't be read here. */
  hash: () => Promise<string | null>;
  /** The server's same file in this conversation, or null. */
  find?: (sha256: string, size: number) => Promise<SameUploadRef | null>;
  upload: () => Promise<SameUploadRef>;
}

/**
 * The file's place on the server: the conversation's same file when it has one (`reused`), else a new upload. A
 * failure to hash or to ask never stops the upload; a failed upload is the caller's to show.
 */
export async function reuseOrUpload(input: SameUploadInput): Promise<{ ref: SameUploadRef; reused: boolean }> {
  const { find, size, maxBytes = Number.MAX_SAFE_INTEGER } = input;
  if (!find || size <= 0 || size > maxBytes) return { ref: await input.upload(), reused: false };
  let sha: string | null = null;
  try {
    sha = await input.hash();
  } catch {
    sha = null;
  }
  if (!sha || !HEX.test(sha)) return { ref: await input.upload(), reused: false };
  const key = `${input.conversation}:${sha}`;
  const running = inFlight.get(key);
  if (running) {
    // The twin's upload failing is no answer for this one: it tries on its own.
    try {
      const { ref } = await running;
      return { ref, reused: true };
    } catch {
      return { ref: await input.upload(), reused: false };
    }
  }
  const job = (async () => {
    let found: SameUploadRef | null = null;
    try {
      found = await find(sha, size);
    } catch {
      found = null;
    }
    if (found) return { ref: found, reused: true };
    return { ref: await input.upload(), reused: false };
  })();
  inFlight.set(key, job);
  try {
    return await job;
  } finally {
    inFlight.delete(key);
  }
}

/** One picker gesture. Batch only files that passed review and were not already in the conversation.
 * A slow lookup or a pending screenshot must not hold up the other uploads. */
export function groupUploads(
  batch: (files: File[]) => Promise<SameUploadRef[]>,
  single: (file: File) => Promise<SameUploadRef>,
) {
  type Entry = { file: File; resolve: (ref: SameUploadRef) => void; reject: (error: unknown) => void };
  let queue: Entry[] = [];
  let bytes = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function flush() {
    clearTimeout(timer);
    timer = undefined;
    const pending = queue;
    queue = [];
    bytes = 0;
    try {
      const files = pending.map((entry) => entry.file);
      const saved = files.length === 1 && files[0] ? [await single(files[0])] : await batch(files);
      for (const [i, entry] of pending.entries()) {
        const ref = saved[i];
        if (ref) entry.resolve(ref);
        else entry.reject(new Error("Missing upload result"));
      }
    } catch (error) {
      for (const entry of pending) entry.reject(error);
    }
  }
  return (file: File) => {
    if (file.size > 4 * 1024 * 1024) return single(file);
    if (queue.length >= 10 || bytes + file.size > 16 * 1024 * 1024) void flush();
    return new Promise<SameUploadRef>((resolve, reject) => {
      queue.push({ file, resolve, reject });
      bytes += file.size;
      timer ??= setTimeout(flush, 40);
    });
  };
}
