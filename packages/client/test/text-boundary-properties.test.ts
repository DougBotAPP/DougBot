import { expect, test } from "bun:test";
import { addressesIn, emailsFrom, holdsText, splitAtNames, visibleText, wordIndex } from "../src/lib/text";

const names = ["Ana", "李", "𐐀", "Á É", "João", "A.B"];
test("3c88622be0 cea9264af2: both faces and short stream pieces require a whole word, including supplementary letters and numbers", () => {
  const edges = ["", "a", "李", "𐐭", "𝟠", "1", "🙂", ".", " "];
  for (const name of names)
    for (const left of edges)
      for (const right of edges) {
        const sample = left + name + right;
        const valid = !/[\p{L}\p{N}]/u.test(left + right);
        const extended = `${sample} / ${name}!`;
        const index = valid ? left.length : sample.length + 3;
        expect(wordIndex(extended, name)).toBe(index);
        expect(holdsText(sample, name)).toBe(valid);
        const parts = splitAtNames(extended, [name, name]);
        expect(parts.filter((x) => typeof x === "number")).toEqual([0]);
        expect(parts.map((x) => (typeof x === "number" ? name : x)).join("")).toBe(extended);
        expect(parts[0]).toBe(index ? extended.slice(0, index) : 0);
      }
});

test("7d8fbfaa78: a lead already on a posted card disappears, even across whitespace and tool breaks", () => {
  for (const name of names)
    for (const sep of [" ", "\n\n", "\t", " \r\n\u00a0"]) {
      expect(holdsText(`Start. ${name}${sep}asks for help. End.`, `${sep}${name} asks for help.`)).toBe(true);
      expect(holdsText(`${name} asks for help.`, `${name} asks for help again.`)).toBe(false);
    }
});

test("a blank lead is already covered even when the reply ends in a word", () => {
  for (const text of ["", ...names, "123", "word word", "done."])
    for (const blank of ["", "\r\n", "\t  ", "\u00a0"]) {
      expect(wordIndex(text, "")).toBe(-1);
      expect(holdsText(text, blank)).toBe(true);
    }
});

test("b094eb0c7a: pasted mailboxes keep the first spelling in lower case, without display names or duplicates", () => {
  for (const sep of ["\n", ", ", "; ", "\t"])
    for (const user of ["a", "ana.silva", "me+sales"]) {
      const email = `${user}@example.org`;
      const second = "other@example.org";
      for (const first of [email, `"${email}"`, `mailto:${email}`, `"Silva, Ana" <${email}>`]) {
        const raw = [first, `Ana <${email.toUpperCase()}>`, second, "bad@address", email].join(sep);
        expect(addressesIn(raw)).toEqual([
          { email, valid: true },
          { email: second, valid: true },
          { email: "bad@address", valid: false },
        ]);
        expect(emailsFrom(raw, [email.toUpperCase()])).toEqual({ valid: [second], invalid: ["bad@address"] });
      }
    }
});

test("visibleText escapes the exact control, direction, zero-width and tag ranges, including adjacent code points", () => {
  const ranges = [
    [0, 31],
    [127, 159],
    [173, 173],
    [1564, 1564],
    [6158, 6158],
    [8203, 8207],
    [8234, 8238],
    [8288, 8303],
    [65279, 65279],
    [917504, 917631],
  ] as const;
  const escaped = new Map<number, string>();
  for (const [first, last] of ranges) for (let n = first; n <= last; n++) escaped.set(n, `\\u{${n.toString(16)}}`);
  for (let base = 0; base <= 0x10ffff; base += 4096) {
    let text = "",
      expected = "";
    for (let n = base; n < base + 4096; n++) {
      const c = String.fromCodePoint(n);
      text += c;
      expected += escaped.get(n) ?? c;
    }
    expect(visibleText(text)).toBe(expected);
    expect(visibleText(expected)).toBe(expected);
  }
});
