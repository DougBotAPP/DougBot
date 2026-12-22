/** Reads at most `max` bytes of a response; null when the body is longer (the rest is never read). */
export async function readCapped(res: Response, max: number): Promise<Uint8Array | null> {
  if (Number(res.headers.get("content-length") ?? 0) > max) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  if (res.body) return readCappedStream(res.body, max);
  const bytes = new Uint8Array(await res.arrayBuffer());
  return bytes.length > max ? null : bytes;
}

/** Copy each view before the next pull can reuse its backing buffer. The sink grows as bytes arrive,
 * without keeping all the original chunks for a second, contiguous copy at the end. */
export async function readCappedStream(body: ReadableStream<Uint8Array> | null, max: number) {
  if (!body) return new Uint8Array();
  const sink = new Bun.ArrayBufferSink();
  sink.start({ asUint8Array: true });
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
