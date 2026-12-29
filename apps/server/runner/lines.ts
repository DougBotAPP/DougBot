import type { Readable } from "node:stream";

/**
 * Calls `onLine` with each line of a stream (UTF-8, without its newline). A
 * line longer than `max` bytes is never held whole: `onTooLong` is called
 * once and the rest of that line is skipped, so whoever writes to the stream
 * can't grow the reader's memory.
 */
export function readLines(stream: Readable, max: number, onLine: (line: string) => void, onTooLong: () => void) {
  let parts: Buffer[] = [];
  let size = 0;
  let skipping = false;
  stream.on("data", (data: Buffer | string) => {
    const chunk = typeof data === "string" ? Buffer.from(data) : data;
    let start = 0;
    for (let nl = chunk.indexOf(10, start); nl >= 0; nl = chunk.indexOf(10, start)) {
      const len = nl - start;
      if (!skipping) {
        if (size + len <= max) {
          if (parts.length === 0) {
            onLine(chunk.toString("utf8", start, nl));
          } else if (len === 0 && parts.length === 1) {
            onLine((parts[0] as Buffer).toString("utf8"));
          } else {
            if (len > 0) parts.push(chunk.subarray(start, nl));
            onLine(Buffer.concat(parts, size + len).toString("utf8"));
          }
        } else {
          onTooLong();
        }
      }
      if (parts.length > 0) parts = [];
      size = 0;
      skipping = false;
      start = nl + 1;
    }
    const rem = chunk.length - start;
    if (skipping || rem === 0) return;
    if (size + rem > max) {
      if (parts.length > 0) parts = [];
      size = 0;
      skipping = true;
      onTooLong();
      return;
    }
    parts.push(start === 0 ? chunk : chunk.subarray(start));
    size += rem;
  });
}

/** A text stream's lines as `cat -n`, `grep -n` and rg count them: only `\n` ends one, and one `\r` before it goes. */
export async function* fileLines(stream: AsyncIterable<string>): AsyncGenerator<string> {
  const line = (text: string) => (text.endsWith("\r") ? text.slice(0, -1) : text);
  let rest = "";
  for await (const chunk of stream) {
    const parts = chunk.split("\n");
    parts[0] = rest + parts[0];
    rest = parts.pop() ?? "";
    yield* parts.map(line);
  }
  if (rest) yield line(rest);
}
