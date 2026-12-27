import { describe, expect, test } from "bun:test";
import { CHANNEL_REF, channelQuery } from "../src/channel-refs";
import { pgSafeText, pgTextPrefix } from "../src/text";

const REF_LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const REF_CHANNEL_REF = /(^|[^\w#&/])#(?=[\w-]*[a-zA-Z])([a-zA-Z0-9][a-zA-Z0-9_-]{0,79})(?![\w-])/g;

function refPgSafeText(text: string): string {
  return text.replaceAll("\0", "").replace(REF_LONE_SURROGATE, "");
}

function refPgTextPrefix(text: string, max: number): string {
  const safe = refPgSafeText(text).trimStart();
  const limit = Math.max(0, max);
  const cut = safe.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "");
  return cut.trimEnd();
}

function refChannelQuery(text: string, caret: number): { start: number; query: string } | null {
  const m = text.slice(0, caret).match(/(^|[\s(])#([a-zA-Z0-9_-]{0,80})$/);
  if (!m) return null;
  const query = m[2] ?? "";
  return { start: caret - query.length - 1, query };
}

describe("pgSafeText & pgTextPrefix edge cases", () => {
  test("pgSafeText preserves valid surrogate pairs, strips NULs, and pairs surrogates separated by NUL", () => {
    const cases = [
      "",
      "plain ascii text",
      "hello 😀 world",
      "hello\0world",
      "😀\0😁\0😂",
      "\uD83D\0\uDE00",
      "\uD83D\0\0\0\uDE00",
      "\uD800\0\uD800\0\uDC00",
      "\uDE00\uD83D",
      "\uD83Dabc\uDE00",
      "\0".repeat(100),
      `${"hello world ".repeat(100_000)}\0tail`,
    ];
    for (const s of cases) {
      expect(pgSafeText(s)).toBe(refPgSafeText(s));
    }
    expect(pgSafeText("\uD83D\0\uDE00")).toBe("😀");
    expect(pgSafeText("\uD800\0\uD800\0\uDC00")).toBe("\uD800\uDC00");
  });

  test("pgTextPrefix matches reference on surrogates, NUL between surrogates, mid-emoji cuts, and Unicode whitespace", () => {
    const cases = [
      "",
      "   ",
      "hello world",
      "   hello world   ",
      "\0\0   hello\0world   ",
      "\uD83D   hello",
      "\uD83D\0\uDE00 hello",
      "\uD83D\0\0\uDE00 hello",
      "a\uD83D\uDE00b",
      "a\uD83D\0\uDE00b",
      "\uFEFF\u00A0\u2003\u2028\u3000\v\f\r\n\t\0\uD800\u2029abc\0def\u00A0\u2003",
      "\x01abc\x01",
      "😀😁😂😃😄😅",
      `${"\0".repeat(50)}   ${"a".repeat(300)}`,
      `${"a".repeat(9)}\uD83D\uDE00${"b".repeat(10)}`,
      `${"a".repeat(10)}\uD83D\uDE00`,
      "\uD800\uD800\uDC00",
      "\uD800\0\uD800\0\uDC00",
      "a \0c",
      " \uD83D\uDE00 ",
    ];
    for (const s of cases) {
      for (const max of [-5, 0, 1, 2, 2.7, 3, 5, 10, 11, 12, 50, 500, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(pgTextPrefix(s, max)).toBe(refPgTextPrefix(s, max));
      }
    }
  });

  test("pgTextPrefix matches JS trimStart/trimEnd for every UTF-16 BMP code unit", () => {
    for (let code = 0; code <= 0xffff; code++) {
      if (code === 0 || (code >= 0xd800 && code <= 0xdfff)) continue;
      const ch = String.fromCharCode(code);
      const lead = `${ch}x`;
      const trail = `x${ch}`;
      expect(pgTextPrefix(lead, 5)).toBe(lead.trimStart().slice(0, 5).trimEnd());
      expect(pgTextPrefix(trail, 5)).toBe(trail.trimStart().slice(0, 5).trimEnd());
    }
  });

  test("pgTextPrefix handles 2MB inputs with NUL, lone surrogates, and adversarial NUL runs cleanly", () => {
    const bigClean = `   ${"a".repeat(2_000_000)}`;
    const bigNul = `reason: ok\0${"x".repeat(2_000_000)}`;
    const bigLone = `reason: ok\uD83D${"x".repeat(2_000_000)}`;
    const advSurrNuls = `${`\uD800${"\0".repeat(200)}`.repeat(200)}ok`;
    expect(pgTextPrefix(bigClean, 500)).toBe("a".repeat(500));
    expect(pgTextPrefix(bigNul, 500)).toBe(`reason: ok${"x".repeat(490)}`);
    expect(pgTextPrefix(bigLone, 500)).toBe(`reason: ok${"x".repeat(490)}`);
    expect(pgTextPrefix(advSurrNuls, 10)).toBe("ok");
  });
});

describe("channelQuery & CHANNEL_REF edge cases", () => {
  test("channelQuery matches regex oracle for all carets, whitespace, boundaries, and out-of-range carets", () => {
    const cases = [
      "",
      "#",
      "#gen",
      "hello #gen",
      "(#gen",
      "foo#gen",
      "##gen",
      "]#gen",
      "\x01#gen",
      `${"a".repeat(200)} #abc_123-x`,
      ` #${"a".repeat(80)}`,
      ` #${"a".repeat(81)}`,
      `#${"a".repeat(80)}`,
      `#${"a".repeat(81)}`,
      "\u00A0#test",
      "\u2003#test",
      "hello\n#chan",
      "hello\t#chan",
      "hello #chan world",
    ];
    for (const s of cases) {
      for (let caret = -3; caret <= s.length + 3; caret++) {
        expect(channelQuery(s, caret)).toEqual(refChannelQuery(s, caret));
      }
      expect(channelQuery(s, Number.NaN)).toEqual(refChannelQuery(s, Number.NaN));
      if (s.length > 2) expect(channelQuery(s, 2.7)).toEqual(refChannelQuery(s, 2.7));
    }
    const bigHit = `${"The quick brown fox jumps over the lazy dog. ".repeat(1200)} #gen`;
    const bigMiss = `${"The quick brown fox jumps over the lazy dog. ".repeat(1200)} hello`;
    expect(channelQuery(bigHit, bigHit.length)).toEqual({ start: bigHit.length - 4, query: "gen" });
    expect(channelQuery(bigMiss, bigMiss.length)).toBeNull();
  });

  test("CHANNEL_REF matches reference regex across boundaries and resists backtracking on long digit runs", () => {
    const cases = [
      "hello #general and #dev-ops and #123 and #123a and #a123 and a#b and &#39; and ##foo",
      `#${"0".repeat(79)}a`,
      `#${"0".repeat(80)}a`,
      `#${"0".repeat(78)}ab`,
      `#${"a".repeat(80)}`,
      `#${"a".repeat(81)}`,
      `#${"-".repeat(50)}a`,
      "#_a #0a #-a #a- #a_ #123-456 #123-a",
      "/#path /#general (#ops) [#ops] .#ops",
      `#${"0".repeat(5000)} #${"1".repeat(5000)}a`,
    ];
    for (const s of cases) {
      const got = [...s.matchAll(CHANNEL_REF)].map((m) => [m.index, m[0], m[1], m[2]]);
      const expected = [...s.matchAll(REF_CHANNEL_REF)].map((m) => [m.index, m[0], m[1], m[2]]);
      expect(got).toEqual(expected);
    }
    const adversarial = `#${"0".repeat(10_000)} `.repeat(20);
    expect([...adversarial.matchAll(CHANNEL_REF)]).toEqual([]);
  });
});
