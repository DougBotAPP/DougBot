/** pg_dump reuses its WASM buffer and can split a long LOCK TABLE at 8 KiB.
 * PGlite needs the whole simple query (Q, four-byte length including itself, SQL).
 * Once libpq supplies the length, copy fragments directly into their final positions. */
export function dumpQueries() {
  let header: Buffer | undefined;
  let pending: Buffer | undefined;
  let size = 0;
  return (chunk: Uint8Array): Uint8Array | undefined => {
    if (!pending) {
      if (header) {
        chunk = Buffer.concat([header, chunk]);
        header = undefined;
      }
      if (chunk[0] !== 0x51) return chunk;
      if (chunk.length < 5) {
        header = Buffer.from(chunk);
        return;
      }
      const expected = 1 + new DataView(chunk.buffer, chunk.byteOffset, 5).getUint32(1);
      if (chunk.length >= expected) return chunk;
      pending = Buffer.alloc(expected);
    }
    const end = size + chunk.length;
    if (end > pending.length) pending = Buffer.concat([pending.subarray(0, size), chunk]);
    else pending.set(chunk, size);
    size = end;
    if (size < pending.length) return;
    const message = pending;
    pending = undefined;
    size = 0;
    return message;
  };
}
