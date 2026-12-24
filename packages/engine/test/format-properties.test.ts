import { expect, test } from "bun:test";
import {
  cutMarked,
  cutText,
  cutTextEnd,
  decodeXmlEntities,
  firstOf,
  getOrMake,
  pgSafeJson,
  pgSafeStringify,
  pgSafeText,
  shareTextBudget,
  textOfBytes,
} from "../src/format";
import { oneLine } from "../src/mail/text";
import { cleanXmlChars, xmlAttr, xmlText } from "../src/office/xml";

function* words(alphabet: string[], depth: number): Generator<string> {
  yield "";
  if (depth > 0)
    for (const shorter of words(alphabet, depth - 1)) for (const symbol of alphabet) yield shorter + symbol;
}

// 687497144c, adec5267eb, 781dd5d5bd. Head, tail and marked previews all have to survive a JSONB write.
test("every cut keeps whole code points within the available space, including an exhausted budget", () => {
  for (const s of words(["a", "漢", "🗂", "😀"], 4)) {
    for (let n = -1; n <= s.length + 1; n++) {
      const cap = Math.max(n, 0);
      const prefixes = [...s].map((_, i) => [...s].slice(0, i + 1).join(""));
      const suffixes = [...s].map((_, i) => [...s].slice(-i - 1).join(""));
      const prefix = (size: number) => prefixes.filter((p) => p.length <= size).at(-1) ?? "";
      const head = prefix(cap);
      const tail = suffixes.filter((p) => p.length <= cap).at(-1) ?? "";
      const preview = cap === 0 ? "" : s.length <= cap ? s : `${prefix(cap - 1)}…`;
      expect(cutText(s, n)).toBe(head);
      expect(cutTextEnd(s, n)).toBe(tail);
      expect(cutMarked(s, n)).toBe(preview);
      expect(oneLine(s, n)).toBe(preview);
    }
  }
});

// a6c0c02a6c, bfc2c4b195. Check keys too, including a code unit orphaned at either end of a tool result.
test("Postgres JSON normalization is idempotent on text, keys, arrays and nested records", () => {
  for (const word of words(["\0", "a", "\ud800", "\udfff", "🗂"], 4)) {
    const value = [{ [word]: [word] }];
    const clean = pgSafeText(word);
    expect(clean).not.toMatch(/[\0\uD800-\uDFFF]/u);
    expect(pgSafeJson(value)).toEqual([{ [clean]: [clean] }]);
    expect(pgSafeStringify(pgSafeJson(value))).toBe(pgSafeStringify(value));
  }
});

// a6c0c02a6c. A partial UTF-8 character at the edge of a read must not change its encoding.
test("every partial UTF-8 read returns the longest sequence of complete characters", () => {
  const utf8 = new TextEncoder();
  for (const s of words(["a", "é", "字", "🗂"], 3)) {
    const bytes = utf8.encode(s);
    for (let end = 0; end <= bytes.length; end++) {
      const decoded = textOfBytes(bytes.slice(0, end));
      expect(decoded).not.toBeNull();
      expect(s.startsWith(decoded ?? "")).toBe(true);
      const used = utf8.encode(decoded ?? "").length;
      expect(used).toBeLessThanOrEqual(end);
      if (used < end) expect((bytes[end] ?? 0) & 0xc0).toBe(0x80);
    }
  }
});

// 995a56c202, a060298583. The uploaded file reader and the editable Office parts share an XML alphabet.
test("attributes and text round trip overlapping surrogate boundaries and escaped punctuation", () => {
  for (const word of words(["\0", "\ud800", "\udfff", "🗂", "\t", "\n", "&", "<", '"', "'"], 3)) {
    const clean = cleanXmlChars(word);
    for (const encode of [xmlAttr, xmlText]) expect(decodeXmlEntities(encode(word))).toBe(clean);
  }
  for (const key of Object.getOwnPropertyNames(Object.prototype)) {
    const ref = `&${key};`;
    expect(decodeXmlEntities(ref)).toBe(ref);
  }
});

// 6e1872cad0. The number of items shown and the remaining count always account for the original list.
test("a list preview never starts with a separator or overcounts the remaining items", () => {
  const all = ["doug", "junin", "sony", "kiara"];
  for (let n = 0; n <= all.length; n++)
    for (let max = 0; max <= all.length; max++) {
      const expected = all.slice(0, Math.min(n, max));
      if (n > max) expected.push(`+${n - max} more`);
      expect(firstOf(all.slice(0, n), max)).toBe(expected.join(", "));
    }
});

test("a map entry is made once even when its value is absent", () => {
  for (const value of [0, null, false, "", undefined]) {
    const map = new Map<string, typeof value>();
    let made = 0;
    for (let i = 0; i < 5; i++)
      expect(
        getOrMake(map, "key", () => {
          made++;
          return value;
        }),
      ).toBe(value);
    expect(made).toBe(1);
  }
});

test("2378254117: short sources keep their space and the long ones split what remains in any order", () => {
  for (const short of ["", "Oi", "📌"]) {
    for (const cut of [cutText, cutMarked]) {
      for (let budget = 0; budget <= 60; budget++) {
        const first = "a".repeat(12);
        const second = "b".repeat(20);
        for (const texts of [
          [short, first, second],
          [first, second, short],
          [second, short, first],
        ]) {
          const parts = shareTextBudget(texts, budget, cut);
          expect(parts.join("").length).toBeLessThanOrEqual(budget);
          if (budget >= texts.join("").length) expect(parts).toEqual(texts);
          const small = parts[texts.indexOf(short)];
          if (budget >= 3 * short.length) expect(small).toBe(short);
          const a = parts[texts.indexOf(first)] ?? "";
          const b = parts[texts.indexOf(second)] ?? "";
          expect(a).toEqual(cut(first, a.length));
          expect(b).toEqual(cut(second, b.length));
          if (a.length < first.length) expect(Math.abs(a.length - b.length)).toBeLessThanOrEqual(1);
        }
      }
    }
  }
});
