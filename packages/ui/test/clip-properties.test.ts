import { expect, test } from "bun:test";
import { clipWhole, cutWhole } from "../src/clip";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

test("58e5ee893a 687497144c: CRLF is the only Latin-1 pair without a break, for previews and rewrites", () => {
  for (let left = 0; left < 256; left++) {
    for (let right = 0; right < 256; right++) {
      const pair = String.fromCharCode(left, right);
      const first = [...graphemes.segment(pair)][0]?.segment;
      expect(first === pair).toBe(left === 13 && right === 10);
      expect(cutWhole(pair, 1)).toBe(first === pair ? "" : pair.charAt(0));
    }
  }
});

test("58e5ee893a: every possible cut is the longest complete prefix, including the unit reserved for an ellipsis", () => {
  const edges = [
    "A",
    "\r\n",
    "a\u0301",
    "\u0600x",
    "🇧🇷🇵🇹🇦",
    "👩🏿‍💻",
    "1️⃣",
    "क्ष",
    "家",
    "한",
    "  ",
    "☕️",
    "\u0308",
    "\u200d",
  ];
  for (const left of edges) {
    for (const right of edges) {
      const text = `x${left}${right}x`;
      const prefixes = [
        "",
        ...Array.from(graphemes.segment(text), ({ index, segment }) => text.slice(0, index + segment.length)),
      ];
      const at = (n: number) => prefixes.filter((p) => p.length <= n).at(-1) ?? "";
      for (let n = 1; n <= text.length + 1; n++) {
        expect(cutWhole(text, n)).toBe(at(n));
        expect(clipWhole(text, n)).toBe(n >= text.length ? text : `${at(n - 1).trimEnd()}…`);
      }
    }
  }
});
