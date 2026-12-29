import { describe, expect, test } from "bun:test";
import { lineChanges } from "../src/lib/agent-edit";

/** Reference O(n*m) LCS DP implementation to assert 100% exact parity. */
function referenceLineChanges(before: string, after: string) {
  const a = before.split("\n");
  const b = after.split("\n");
  const n = a.length;
  const m = b.length;
  const w = m + 1;
  const lcs = new Int32Array((n + 1) * w);
  const at = (i: number, j: number) => lcs[i * w + j] ?? 0;
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      lcs[i * w + j] = a[i] === b[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
  const same = at(0, 0);
  return { added: m - same, removed: n - same };
}

function makeRng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

describe("lineChanges (Myers SES)", () => {
  test("edge cases match reference LCS DP exactly", () => {
    const cases: [string, string][] = [
      ["", ""],
      ["", "a"],
      ["a", ""],
      ["a", "a"],
      ["a", "b"],
      ["a\nb\nc", "a\nb\nc"],
      ["a\nb\nc", "a\nx\nc"],
      ["a\nb\nc", "x\ny\nz"],
      ["a\nb\nc", "b"],
      ["b", "a\nb\nc"],
      ["\n\n", "\n"],
      ["a\na\na", "a\na"],
      ["a\nb\na\nb\na", "b\na\nb\na\nb"],
      ["1\n2\n3\n4\n5", "5\n4\n3\n2\n1"],
    ];
    for (const [before, after] of cases) {
      expect(lineChanges(before, after)).toEqual(referenceLineChanges(before, after));
    }
  });

  test("fuzz parity: 1,000 random line sequences match reference DP 100%", () => {
    const rand = makeRng(0x10_00_00_08);
    const vocab = ["alpha", "beta", "gamma", "delta", "eps", ""];
    for (let trial = 0; trial < 1000; trial++) {
      const n = Math.floor(rand() * 35);
      const m = Math.floor(rand() * 35);
      const alphabetSize = 2 + Math.floor(rand() * (vocab.length - 1));
      const beforeLines = Array.from({ length: n }, () => vocab[Math.floor(rand() * alphabetSize)] as string);
      const afterLines =
        trial % 3 === 0
          ? beforeLines.flatMap((line) => {
              const r = rand();
              if (r < 0.12) return [];
              if (r < 0.24) return [line, vocab[Math.floor(rand() * alphabetSize)] as string];
              if (r < 0.34) return [vocab[Math.floor(rand() * alphabetSize)] as string];
              return [line];
            })
          : Array.from({ length: m }, () => vocab[Math.floor(rand() * alphabetSize)] as string);
      const before = beforeLines.join("\n");
      const after = afterLines.join("\n");
      expect(lineChanges(before, after)).toEqual(referenceLineChanges(before, after));
    }
  });

  test("large prompt edit handles 2,000 lines accurately without huge allocation", () => {
    const base = Array.from({ length: 2000 }, (_, i) => `rule-${i}`);
    const edited = [...base.slice(0, 50), "new-1", "new-2", ...base.slice(51, 1500), ...base.slice(1503)];
    expect(lineChanges(base.join("\n"), edited.join("\n"))).toEqual({ added: 2, removed: 4 });
  });
});
