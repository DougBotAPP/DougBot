import { expect, test } from "bun:test";
import { pgSafeText, pgTextPrefix } from "../src/text";

function* words(depth: number): Generator<string> {
  yield "";
  if (depth > 0)
    for (const prev of words(depth - 1)) {
      for (const c of ["a", "\0", "\ud800", "\udfff", "😀", " ", "\u00a0"]) yield prev + c;
    }
}

// Independent oracle: iterate code points after removing NUL and drop isolated halves.
function clean(text: string) {
  return [...text.split("\0").join("")].filter((c) => !/^[\ud800-\udfff]$/.test(c)).join("");
}

test("bfc2c4b195 687497144c a6c0c02a6c: a bounded Postgres preview keeps the longest whole prefix after trimming", () => {
  for (const word of words(4)) {
    const safe = clean(word);
    expect(pgSafeText(word)).toBe(safe);
    for (let n = -1; n <= word.length + 1; n++) {
      let expected = "";
      for (const c of safe.trimStart()) {
        if (expected.length + c.length > n) break;
        expected += c;
      }
      const result = pgTextPrefix(word, n);
      expect(result).toBe(expected.trimEnd());
      expect(pgTextPrefix(result, n)).toBe(result);
    }
  }
});

test("efe5bbfd22: removing invalid characters must not starve the prefix of valid trailing text", () => {
  for (const n of [1, 2, 64, 300, 1000, 1200, 4000, 30000]) {
    const body = "a".repeat(n);
    for (const junk of ["\0", "\udfff", "\ud800", "\udfff\0\ud800"]) {
      expect(pgTextPrefix(` ${junk}  ${body}`, n)).toBe(body);
      expect(pgTextPrefix(`${body.slice(1)}${junk}a`, n)).toBe(body);
      expect(pgTextPrefix(`${body}${junk}`, n)).toBe(body);
    }
  }
});
