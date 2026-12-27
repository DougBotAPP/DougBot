import { describe, expect, test } from "bun:test";
import { MEETING_MEDIA_DEFAULTS } from "@dougbot/adapters";
import { jpegsOf, pcmOf } from "../src/meeting-media";

function streamOf(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(c);
      controller.close();
    },
  });
}

async function collect(gen: AsyncGenerator<Uint8Array>): Promise<Uint8Array[]> {
  const out: Uint8Array[] = [];
  for await (const item of gen) out.push(item);
  return out;
}

describe("meeting-media stream framing", () => {
  test("jpegsOf handles chunk-boundary SOI/EOI, false 0xff bytes, multiple frames per chunk and empty chunks", async () => {
    const f1 = new Uint8Array([0xff, 0xd8, 0x01, 0xff, 0x00, 0x02, 0xff, 0xd9]);
    const f2 = new Uint8Array([0xff, 0xd8, 0xaa, 0xbb, 0xff, 0xd9]);
    const f3 = new Uint8Array([0xff, 0xd8, 0xcc, 0xff, 0xd9]);
    const combined = Buffer.concat([
      Buffer.from([0x10, 0x20, 0xff, 0x00]), // garbage before first SOI (including stray 0xff)
      f1,
      f2,
      Buffer.from([0x99]), // inter-frame garbage
      f3,
      Buffer.from([0xff, 0xd8, 0x55, 0x66]), // incomplete trailing frame ignored
    ]);

    // 1. All in a single chunk.
    expect(await collect(jpegsOf(streamOf([combined])))).toEqual([f1, f2, f3]);

    // 2. 1-byte chunks: forces EVERY SOI, EOI and false 0xff across chunk boundaries.
    const oneByte: Uint8Array[] = [];
    for (let i = 0; i < combined.length; i++) {
      if (i % 4 === 0) oneByte.push(new Uint8Array(0));
      oneByte.push(combined.subarray(i, i + 1));
    }
    expect(await collect(jpegsOf(streamOf(oneByte)))).toEqual([f1, f2, f3]);

    // 3. Explicit split right between 0xff and 0xd8, and between 0xff and 0xd9.
    const splitBoundary = [
      new Uint8Array([0x00, 0xff]),
      new Uint8Array([0xd8, 0x01, 0xff]),
      new Uint8Array([0x00, 0x02, 0xff]),
      new Uint8Array([0xd9, 0xff]),
      new Uint8Array([0xd8, 0xaa, 0xbb, 0xff]),
      new Uint8Array([0xd9]),
    ];
    expect(await collect(jpegsOf(streamOf(splitBoundary)))).toEqual([f1, f2]);
  });

  test("pcmOf emits exact fixed chunks, aligns odd trailing bytes and preserves bytes identically", async () => {
    const chunk = MEETING_MEDIA_DEFAULTS.pcmChunkBytes;
    const raw = new Uint8Array(chunk * 3 + 1);
    for (let i = 0; i < raw.length; i++) raw[i] = (i * 13 + 5) & 0xff;
    // Feed in uneven chunks (small, empty, crossing boundaries, and a multi-chunk piece).
    const pieces = [
      raw.subarray(0, 17),
      new Uint8Array(0),
      raw.subarray(17, chunk + 111),
      raw.subarray(chunk + 111, chunk + 112),
      raw.subarray(chunk + 112),
    ];
    const emitted = await collect(pcmOf(streamOf(pieces)));
    // 3 * chunk + 1 bytes -> 3 full chunks; remaining 1 odd byte is dropped to stay 16-bit sample aligned.
    expect(emitted.map((c) => c.byteLength)).toEqual([chunk, chunk, chunk]);
    expect(new Uint8Array(Buffer.concat(emitted))).toEqual(raw.subarray(0, chunk * 3));

    // Even remainder (2 * chunk + 10 bytes) -> chunk, chunk, 10.
    const even = new Uint8Array(chunk * 2 + 10);
    for (let i = 0; i < even.length; i++) even[i] = (i * 7 + 3) & 0xff;
    const emittedEven = await collect(pcmOf(streamOf([even.subarray(0, chunk + 500), even.subarray(chunk + 500)])));
    expect(emittedEven.map((c) => c.byteLength)).toEqual([chunk, chunk, 10]);
    expect(new Uint8Array(Buffer.concat(emittedEven))).toEqual(even);
  });
});
