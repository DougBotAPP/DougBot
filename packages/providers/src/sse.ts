/**
 * The `data` of each server-sent event in a response body, its `data:` lines joined, for an API spoken over plain
 * `fetch` (the SDKs read their own streams). Lines may end in LF, CR or CRLF, and an event may span chunks.
 */
export async function* sseData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const parts: string[] = [];
  const data: string[] = [];
  let afterCr = false;
  try {
    for (let done = false; !done; ) {
      const chunk = await reader.read();
      done = chunk.done;
      let text = decoder.decode(chunk.value, { stream: !done });
      if (text) {
        // A CR already ended its line; a following LF is its second byte, even in another chunk.
        if (afterCr && text.startsWith("\n")) text = text.slice(1);
        afterCr = text.endsWith("\r");
        text = text.replace(/\r\n?/g, "\n");
      }
      // Flush a provider's final event even without the blank line. Scan only newly decoded text.
      if (done) text += "\n\n";
      let from = 0;
      for (let to = text.indexOf("\n"); to >= 0; to = text.indexOf("\n", from)) {
        const tail = text.slice(from, to);
        const line = parts.length ? parts.join("") + tail : tail;
        parts.length = 0;
        from = to + 1;
        if (line.startsWith("data:")) data.push(line.slice(line[5] === " " ? 6 : 5));
        if (!line && data.length) {
          const message = data.join("\n");
          data.length = 0;
          if (message) yield message;
        }
      }
      if (from < text.length) parts.push(text.slice(from));
    }
  } finally {
    // A reader that stops early (an error event, a reply it can't read) closes the connection.
    reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** A server-sent event frame with its optional `event:` type and joined `data:` payload. */
export interface SseEvent {
  event: string | null;
  data: string;
}

/**
 * Server-sent events with their `event:` name preserved (needed where error frames carry `event: error` without a
 * nested error envelope). Shares the line-ending, chunk-boundary, and early-cancel guarantees of `sseData`.
 */
export async function* sseEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const parts: string[] = [];
  const data: string[] = [];
  let eventName: string | null = null;
  let afterCr = false;
  try {
    for (let done = false; !done; ) {
      const chunk = await reader.read();
      done = chunk.done;
      let text = decoder.decode(chunk.value, { stream: !done });
      if (text) {
        if (afterCr && text.startsWith("\n")) text = text.slice(1);
        afterCr = text.endsWith("\r");
        text = text.replace(/\r\n?/g, "\n");
      }
      if (done) text += "\n\n";
      let from = 0;
      for (let to = text.indexOf("\n"); to >= 0; to = text.indexOf("\n", from)) {
        const tail = text.slice(from, to);
        const line = parts.length ? parts.join("") + tail : tail;
        parts.length = 0;
        from = to + 1;
        if (line.startsWith("event:")) eventName = line.slice(line[6] === " " ? 7 : 6);
        else if (line.startsWith("data:")) data.push(line.slice(line[5] === " " ? 6 : 5));
        else if (!line) {
          const event = eventName;
          eventName = null;
          if (data.length) {
            const message = data.join("\n");
            data.length = 0;
            if (message) yield { event, data: message };
          }
        }
      }
      if (from < text.length) parts.push(text.slice(from));
    }
  } finally {
    reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Default pre-stream retries for brief transient failures (503 blips, TCP resets). */
export const DEFAULT_MAX_RETRIES = 2;

/**
 * Maximum cumulative in-process retry sleep (ms). Longer `Retry-After` waits bail immediately so engine failover
 * switches keys/models or schedules the outbox instead of holding a worker slot for tens of seconds.
 */
export const MAX_RETRY_SLEEP_MS = 1500;

/** Initial backoff before retry 1 (retry 2 doubles this, staying well within `MAX_RETRY_SLEEP_MS`). */
const RETRY_BASE_DELAY_MS = 200;

/** Whether `error` represents an aborted request or sleep. */
export function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException || error instanceof Error) &&
    (error.name === "AbortError" || error.name === "APIUserAbortError")
  );
}

/**
 * Parses `retry-after-ms` or `retry-after` (seconds or HTTP-date) into milliseconds from `now`.
 * Returns `undefined` when absent or unparseable.
 */
export function parseRetryAfterMs(headers: Headers | null | undefined, now = Date.now()): number | undefined {
  if (!headers) return undefined;
  const msHeader = headers.get("retry-after-ms")?.trim();
  if (msHeader && /^\d+(?:\.\d+)?$/.test(msHeader)) {
    const ms = Number(msHeader);
    if (Number.isFinite(ms) && ms >= 0) return Math.ceil(ms);
  }
  const afterHeader = headers.get("retry-after")?.trim();
  if (!afterHeader) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(afterHeader)) {
    const seconds = Number(afterHeader);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
  }
  // Date.parse alone accepts bare years like "2030 GMT".
  if (/\d{2}:\d{2}:\d{2} GMT$/.test(afterHeader)) {
    const until = Date.parse(afterHeader);
    if (Number.isFinite(until)) return Math.max(0, until - now);
  }
  return undefined;
}

/** Exponential backoff with bounded jitter: 150-200ms on retry 1, 300-400ms on retry 2. */
export function transientBackoffMs(attempt: number, random = Math.random()): number {
  const base = Math.min(MAX_RETRY_SLEEP_MS, RETRY_BASE_DELAY_MS * 2 ** Math.max(0, attempt));
  const jitter = 0.75 + Math.min(1, Math.max(0, random)) * 0.25;
  return Math.round(base * jitter);
}

/**
 * Computes the bounded sleep before the next pre-stream retry, or `null` when we must bail immediately so engine
 * failover or the outbox handles the retry.
 */
export function retrySleepDelayMs(
  attempt: number,
  sleptMs: number,
  advertisedMs: number | undefined,
  maxSleepMs = MAX_RETRY_SLEEP_MS,
): number | null {
  if (advertisedMs !== undefined && advertisedMs > maxSleepMs) return null;
  const delayMs = advertisedMs !== undefined && advertisedMs > 0 ? advertisedMs : transientBackoffMs(attempt);
  if (delayMs > maxSleepMs || sleptMs + delayMs > maxSleepMs) return null;
  return delayMs;
}

function abortErrorOf(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  return new DOMException("The operation was aborted.", "AbortError");
}

/** Sleeps `ms` milliseconds, rejecting immediately and clearing the timer if `signal` aborts. */
export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortErrorOf(signal));
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortErrorOf(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
