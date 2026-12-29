import { describe, expect, test } from "bun:test";
import { keyFailureWords } from "../src/key-check";

function refKeyFailureWords(message: string): string {
  return /\): (.+)$/.exec(message)?.[1] ?? "";
}

describe("keyFailureWords parity and linear-time ReDoS safety", () => {
  test("matches legacy regex semantics across all LineTerminators and edge cases", () => {
    const cases = [
      "",
      "invalid provider API key",
      "provider rejected the request (400 x): Add credit.",
      "line1 (400): first\nline2 (500): second",
      "line1 (400): first\nno match on last line",
      "line1 (400): first\n",
      "line1 (400): first\r\n",
      "line1 (400): first\r",
      "line1 (400): first\rsecond (500): tail",
      "a): b): c",
      "a): ",
      "a): \n",
      "a): b\u2028c): d",
      "a): b\u2028no match",
      "a): b\u2029",
      "a): b\u2029x): ok",
      // Non-LineTerminator control/Unicode chars matched by `.`
      "x (400): a\u0085b",
      "x (400): a\u000bb\u000cc",
      "x (400): \ud800",
      "x\ud800 (400): ok\udfff",
      `${"): ".repeat(100)}\n`,
      `${"): ".repeat(100)}ok`,
    ];

    for (const msg of cases) {
      expect(keyFailureWords(msg)).toBe(refKeyFailureWords(msg));
    }
  });

  test("stays linear on adversarial repeated `): ` bodies ending in a newline", () => {
    const evil60k = `${"): ".repeat(20_000)}\n`;
    const evil120k = `${"): ".repeat(40_000)}\n`;
    const evilMatch = `${"): ".repeat(40_000)}ok`;

    const started = performance.now();
    expect(keyFailureWords(evil60k)).toBe("");
    expect(keyFailureWords(evil120k)).toBe("");
    expect(keyFailureWords(evilMatch)).toBe(`${"): ".repeat(39_999)}ok`);
    expect(performance.now() - started).toBeLessThan(100);
  });
});
