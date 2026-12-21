import { expect, test } from "bun:test";
import { sseData } from "../src/sse";

async function read(chunks: string[]) {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    },
  });
  const events: string[] = [];
  for await (const event of sseData(body)) events.push(event);
  return events;
}

test("SSE accepts CR, LF and CRLF line endings, including CRLF split between chunks", async () => {
  expect(await read(["data: first\r\rdata: second\r\r"])).toEqual(["first", "second"]);
  expect(await read(["data: first\r", "\ndata: second\r", "\n\r", "\ndata: third\n\n"])).toEqual([
    "first\nsecond",
    "third",
  ]);
  expect(await read(["data: a\rdata: b\n\rdata: c\r\n\n"])).toEqual(["a\nb", "c"]);
});

test("SSE carries data across chunks and retains a provider's final unterminated event", async () => {
  expect(await read([": heartbeat\r\n", 'data: {"ok":', "true}\r\rdata: [DONE]"])).toEqual(['{"ok":true}', "[DONE]"]);
});

test("7f4a1334e2: every byte boundary preserves multiline UTF-8 data with every event line ending", async () => {
  const license = await Bun.file(new URL("../../../LICENSE", import.meta.url)).text();
  const credit = license.split("\n").find((s) => s.includes("—"));
  if (!credit) throw new Error("Missing copyright notice");
  const values = [credit, ` ${credit}`];
  for (const eol of ["\n", "\r", "\r\n"]) {
    const raw = ["", ...values.map((s) => `data: ${s}`), "", "data: [DONE]"].join(eol);
    const bytes = new TextEncoder().encode(raw);
    for (let cut = 0; cut <= bytes.length; cut++) {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes.subarray(0, cut));
          controller.enqueue(new Uint8Array());
          controller.enqueue(bytes.subarray(cut));
          controller.close();
        },
      });
      const events: string[] = [];
      for await (const event of sseData(body)) events.push(event);
      expect(events).toEqual([values.join("\n"), "[DONE]"]);
    }
  }
});

test("finishing early cancels exactly once and releases the body, even if cancellation rejects", async () => {
  for (const reject of [false, true]) {
    let count = 0;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
      },
      cancel() {
        count++;
        if (reject) throw new Error("already disconnected");
      },
    });
    for await (const event of sseData(body)) {
      expect(event).toBe("[DONE]");
      break;
    }
    expect(count).toBe(1);
    expect(body.locked).toBe(false);
  }
});
