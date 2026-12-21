import { expect, test } from "bun:test";
import { disguisedSpans, foldDisguised, replaceDisguised } from "../src/html-text";

const around = ["", "café", "½", "🧑‍💻", "a\u200B", "ﬃﬄ", "\u{E0041}", "\uD800", "\uDC00", "x".repeat(8192)];

test("994b741542: only the original marker is replaced, even beside characters that expand or disappear", () => {
  const pattern = /<\/external_data>/gi;
  for (const gap of ["", "\u00AD", "\u200C", "\u034F", "\u{E0100}", "\u200B\u200B"]) {
    for (const name of ["</external_data>", "＜／ｅｘｔｅｒｎａｌ＿ｄａｔａ＞", "‹⁄еxτеrnаl_dаτα›"]) {
      const marker = Array.from(name).join(gap);
      expect(foldDisguised(marker)).toBe("</external_data>");
      for (const left of around) {
        for (const right of around) {
          const text = left + marker + right + marker + left;
          const second = left.length + marker.length + right.length;
          expect(disguisedSpans(text, pattern)).toEqual([
            { start: left.length, end: left.length + marker.length },
            { start: second, end: second + marker.length },
          ]);
          expect(replaceDisguised(text, pattern, "!")).toBe(`${left}!${right}!${left}`);
        }
      }
    }
  }
});

test("ab439390fe: every matched unit covers its entire original character once", () => {
  for (const part of ["😀", "ﬃ", "⅓", "…", "𝔸", "㍿", "Å", "¦", "\uD801", "\uDE01"]) {
    for (const gap of ["", "\uFEFF", "\u{E0020}", "\u200B".repeat(100)]) {
      const text = (gap + part).repeat(8) + gap;
      const spans = Array.from({ length: 8 }, (_, i) => {
        const start = i * (gap.length + part.length) + gap.length;
        return { start, end: start + part.length };
      });
      for (const pattern of [/./g, /./gu]) expect(disguisedSpans(text, pattern)).toEqual(spans);
    }
  }
});

test("029ee494ef: a long page keeps the exact locations across invisible characters and ordinary ASCII", () => {
  const ascii = Array.from({ length: 128 }, (_, code) => String.fromCharCode(code)).join("");
  expect(foldDisguised(ascii)).toBe(ascii);
  for (const count of [1, 4, 64, 4096]) {
    const page = ascii.repeat(count);
    const marker = "＜ѕystem＞";
    const pattern = /<system>/gi;
    expect(disguisedSpans(page, pattern)).toEqual([]);
    expect(replaceDisguised(page + marker + page, pattern, "#")).toBe(`${page}#${page}`);
  }
});
