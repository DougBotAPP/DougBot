import { expect, test } from "bun:test";
import { readCapped, readCappedStream } from "../src/read-capped";

test("25041d1dc4: only the written bytes are exposed, independently of reserved space", async () => {
  for (const size of [0, 1, 257, 65_537]) {
    const data = new Uint8Array(size).fill(127);
    for (const max of [size, size + 1, 50 * 1024 ** 2, Number.MAX_SAFE_INTEGER]) {
      const bytes = await readCappedStream(new Response(data).body, max);
      expect(bytes).toEqual(data);
      expect(bytes?.byteOffset).toBe(0);
      expect(bytes?.buffer.byteLength).toBe(size);
    }
  }
});

test("19428a8728: read bytes survive reuse of the producer's buffer at every split and cap", async () => {
  const expected = new TextEncoder().encode("a\0🍅Áz");
  for (let split = 1; split < expected.length; split++) {
    for (const limit of [0, split, expected.length - 1, expected.length, expected.length + 1]) {
      const buffer = new Uint8Array(expected.length + 2).fill(255);
      let next = 0;
      let cancelled = 0;
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            buffer.fill(255);
            if (next === expected.length) return controller.close();
            const chunk = expected.subarray(next, next === 0 ? split : expected.length);
            buffer.set(chunk, 1);
            next += chunk.length;
            controller.enqueue(buffer.subarray(1, chunk.length + 1));
          },
          cancel() {
            cancelled++;
          },
        },
        { highWaterMark: 0 },
      );
      const bytes = await readCapped(new Response(stream, { headers: { "content-length": "0" } }), limit);
      expect(stream.locked).toBe(false);
      expect(cancelled).toBe(Number(limit < expected.length));
      expect(next).toBe(limit < split ? split : expected.length);
      expect(bytes).toEqual(limit < expected.length ? null : expected);
      if (bytes) expect(bytes.buffer.byteLength).toBe(expected.length);
    }
  }
});

test("a response rejected from Content-Length closes its body without reading it", async () => {
  let canceled = false;
  let pulled = false;
  const body = new ReadableStream<Uint8Array>(
    {
      pull() {
        pulled = true;
      },
      cancel() {
        canceled = true;
      },
    },
    { highWaterMark: 0 },
  );
  expect(await readCapped(new Response(body, { headers: { "content-length": "100" } }), 10)).toBeNull();
  expect(canceled).toBe(true);
  expect(pulled).toBe(false);
  expect(body.locked).toBe(false);
});

test("readCapped releases its reader after success, overflow and a failed read", async () => {
  for (const limit of [1, 5]) {
    const res = new Response("hello");
    const result = await readCapped(res, limit);
    expect(result === null).toBe(limit < 5);
    expect(res.body?.locked).toBe(false);
  }
  const error = new Error("connection lost");
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.error(error);
    },
  });
  await expect(readCapped(new Response(body), 10)).rejects.toBe(error);
  expect(body.locked).toBe(false);
});

test("a failed cancellation keeps the size-limit result", async () => {
  const body = new ReadableStream<Uint8Array>({
    cancel() {
      throw new Error("already closed");
    },
  });
  expect(await readCapped(new Response(body, { headers: { "content-length": "100" } }), 10)).toBeNull();
});
