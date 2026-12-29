import { describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { fileLines, readLines } from "../../runner/lines";

/** Reference implementation matching the original framing contract byte-for-byte. */
function referenceReadLines(chunks: readonly (Buffer | string)[], max: number) {
  const lines: string[] = [];
  let tooLong = 0;
  let parts: Buffer[] = [];
  let size = 0;
  let skipping = false;
  for (const data of chunks) {
    let chunk = typeof data === "string" ? Buffer.from(data) : data;
    for (let nl = chunk.indexOf(10); nl >= 0; nl = chunk.indexOf(10)) {
      const head = chunk.subarray(0, nl);
      if (!skipping && size + head.length <= max) lines.push(Buffer.concat([...parts, head]).toString("utf8"));
      else if (!skipping) tooLong++;
      parts = [];
      size = 0;
      skipping = false;
      chunk = chunk.subarray(nl + 1);
    }
    if (skipping || chunk.length === 0) continue;
    if (size + chunk.length > max) {
      parts = [];
      size = 0;
      skipping = true;
      tooLong++;
      continue;
    }
    parts.push(chunk);
    size += chunk.length;
  }
  return { lines, tooLong };
}

function runReadLines(chunks: readonly (Buffer | string)[], max: number) {
  const s = new PassThrough();
  const lines: string[] = [];
  let tooLong = 0;
  readLines(
    s,
    max,
    (line) => lines.push(line),
    () => {
      tooLong++;
    },
  );
  for (const c of chunks) s.emit("data", c);
  return { lines, tooLong };
}

describe("readLines", () => {
  test("single-chunk, multi-chunk, empty lines, CRLF, and trailing unterminated data", () => {
    const chunks = [
      Buffer.from("first\n\nsecond\r\n"),
      Buffer.from("part1"),
      Buffer.from("part2\n"),
      Buffer.from("exact-boundary"),
      Buffer.from("\nnext\ntrailing-no-newline"),
    ];
    expect(runReadLines(chunks, 64)).toEqual({
      lines: ["first", "", "second\r", "part1part2", "exact-boundary", "next"],
      tooLong: 0,
    });
  });

  test("preserves multi-byte UTF-8 sequences split across arbitrary chunk boundaries", () => {
    const text = "olá 🚀 mundo — ação 日本語\nsecond café line\n";
    const full = Buffer.from(text, "utf8");
    // Feed 1 byte at a time so every multi-byte codepoint is split across chunks.
    const oneByte = Array.from({ length: full.length }, (_, i) => full.subarray(i, i + 1));
    expect(runReadLines(oneByte, 1024)).toEqual({
      lines: ["olá 🚀 mundo — ação 日本語", "second café line"],
      tooLong: 0,
    });
  });

  test("enforces exact max byte limit, fires onTooLong once per overlong line, and recovers on the next line", () => {
    // Exact max = 5 passes; 6 fails; split overlong line fires onTooLong only once even across many chunks.
    const chunks = [
      Buffer.from("12345\n"),
      Buffer.from("123456\n"),
      Buffer.from("123"),
      Buffer.from("45\n"),
      Buffer.from("123"),
      Buffer.from("456"),
      Buffer.from("789"),
      Buffer.from("0\n"),
      Buffer.from("ok\n"),
      Buffer.from("12345"),
      Buffer.from("6\n"),
      Buffer.from("after\n"),
    ];
    const got = runReadLines(chunks, 5);
    expect(got).toEqual(referenceReadLines(chunks, 5));
    expect(got).toEqual({ lines: ["12345", "12345", "ok", "after"], tooLong: 3 });
  });

  test("handles max = 0 and string chunks with exact reference parity", () => {
    const chunks: (Buffer | string)[] = ["\n", "a\n", "", "\n", "bc", "d\n", "\n"];
    expect(runReadLines(chunks, 0)).toEqual(referenceReadLines(chunks, 0));
    expect(runReadLines(chunks, 0)).toEqual({ lines: ["", "", ""], tooLong: 2 });
  });

  test("matches reference implementation across deterministic varied chunk sizes", () => {
    const payload = Buffer.from(
      ["short", "", "a".repeat(12), "é".repeat(5), "x".repeat(25), "ok\r", "last-ok", "tail"].join("\n"),
      "utf8",
    );
    for (const max of [0, 4, 10, 12, 20]) {
      for (const step of [1, 2, 3, 7, 13, 31, payload.length]) {
        const chunks: Buffer[] = [];
        for (let i = 0; i < payload.length; i += step) chunks.push(payload.subarray(i, i + step));
        expect(runReadLines(chunks, max)).toEqual(referenceReadLines(chunks, max));
      }
    }
  });
});

describe("fileLines", () => {
  test("splits on \\n, trims a single trailing \\r, and yields a final unterminated line", async () => {
    async function* gen() {
      yield "a\r\nb\nc";
      yield "\r\nd";
    }
    const out: string[] = [];
    for await (const l of fileLines(gen())) out.push(l);
    expect(out).toEqual(["a", "b", "c", "d"]);
  });
});
