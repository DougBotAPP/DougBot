const DEFAULT_HIGH_WATER_MARK = 64 * 1024;
const MAX_HINT_HIGH_WATER_MARK = 4 * 1024 * 1024;

/** Reads at most `max` bytes of a response; null when the body is longer (the rest is never read). */
export async function readCapped(res: Response, max: number): Promise<Uint8Array | null> {
  const rawLength = res.headers.get("content-length");
  const contentLength = rawLength ? Number(rawLength) : 0;
  if (contentLength > max) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  const hintBytes = Number.isSafeInteger(contentLength) && contentLength > 0 ? contentLength : undefined;
  if (res.body) return readCappedStream(res.body, max, hintBytes);
  const bytes = new Uint8Array(await res.arrayBuffer());
  return bytes.length > max ? null : bytes;
}

/**
 * Copy each view before the next pull can reuse its backing buffer. Bounds the sink's initial reservation
 * using a validated `hintBytes` (capped at 4 MiB) or 64 KiB by default, avoiding multi-gigabyte VmPeak spikes
 * on concurrent small reads while still bounding untrusted headers.
 */
export async function readCappedStream(body: ReadableStream<Uint8Array> | null, max: number, hintBytes?: number) {
  if (!body) return new Uint8Array();
  const sink = new Bun.ArrayBufferSink();
  const validHint = hintBytes !== undefined && Number.isSafeInteger(hintBytes) && hintBytes > 0 ? hintBytes : undefined;
  const highWaterMark = Math.min(
    Math.max(0, max),
    validHint ? Math.min(validHint, MAX_HINT_HIGH_WATER_MARK) : DEFAULT_HIGH_WATER_MARK,
  );
  sink.start({ asUint8Array: true, highWaterMark });
  const reader = body.getReader();
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel().catch(() => {});
        return null;
      }
      sink.write(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = sink.end();
  return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
}
