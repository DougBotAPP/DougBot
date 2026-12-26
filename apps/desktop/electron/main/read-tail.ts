import { closeSync, fstatSync, openSync, readSync } from "node:fs";

function readRange(fd: number, start: number, len: number): string {
  const buf = Buffer.allocUnsafe(len);
  let offset = 0;
  while (offset < len) {
    const n = readSync(fd, buf, offset, len - offset, start + offset);
    if (n <= 0) break;
    offset += n;
  }
  return buf.subarray(0, offset).toString("utf8");
}

/** Reads at most the last `maxBytes` bytes of a file as UTF-8, without loading unbounded logs into memory. */
export function readTail(filePath: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const fd = openSync(filePath, "r");
  try {
    const { size } = fstatSync(fd);
    if (size <= 0) return "";
    const len = Math.min(size, maxBytes);
    return readRange(fd, size - len, len);
  } finally {
    closeSync(fd);
  }
}

/**
 * Reads enough bytes from the end of a file to cover at least `maxLines` complete lines,
 * starting at `initialBytes` and doubling only when lines are unusually long.
 */
export function readTailLines(filePath: string, maxLines: number, initialBytes = 32 * 1024): string {
  if (maxLines <= 0) return "";
  const fd = openSync(filePath, "r");
  try {
    const { size } = fstatSync(fd);
    if (size <= 0) return "";
    let want = Math.min(size, Math.max(1024, initialBytes));
    for (;;) {
      const text = readRange(fd, size - want, want);
      if (want >= size) return text;
      // Require strictly more than `maxLines` newlines so dropping any truncated first line still keeps `maxLines` whole lines.
      let newlines = 0;
      for (let i = text.length - 1; i >= 0; i--) {
        if (text.charCodeAt(i) === 10 && ++newlines > maxLines) return text;
      }
      want = Math.min(size, want * 2);
    }
  } finally {
    closeSync(fd);
  }
}
