import { describe, expect, test } from "bun:test";
import { allowedBy, globMatch, ruleMatches } from "../src/machine-protocol";
import { foldText, outboundUrlReview, urlCopiesPrivateText } from "../src/outbound-url";

/** Reference RegExp-based glob matcher that `globMatch` replaced. */
const referenceGlob = (pattern: string, text: string) =>
  new RegExp(
    `^${pattern
      .split("*")
      .map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*")}$`,
  ).test(text);

/** Reference O(N) Set-of-windows implementation that pigeonhole anchors replaced. */
function referenceCopiesPrivateText(url: string, privateText: string[]): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  const decode = (s: string) => {
    try {
      return decodeURIComponent(s.replace(/\+/g, " "));
    } catch {
      return s;
    }
  };
  const fold = (s: string) => s.replace(/\s+/g, " ").toLowerCase();
  const query = fold([...u.searchParams.values(), decode(u.hash.slice(1))].filter(Boolean).join(" "));
  if (query.length < 24) return false;
  const windows = new Set<string>();
  for (let i = 0; i + 24 <= query.length; i++) windows.add(query.slice(i, i + 24));
  for (const raw of privateText) {
    const text = fold(raw);
    for (let i = 0; i + 24 <= text.length; i++) {
      if (windows.has(text.slice(i, i + 24))) return true;
    }
  }
  return false;
}

/** Deterministic PRNG (Mulberry32) for reproducible fuzz tests. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("machine-protocol linear glob matcher", () => {
  test("exact parity with RegExp glob across 1,000 randomized and edge-case inputs", () => {
    const edges: Array<[string, string]> = [
      ["", ""],
      ["*", ""],
      ["***", ""],
      ["*", "abc"],
      ["*a", "a\na"],
      ["*\n*", "a\nb"],
      ["*\r*", "a\rb"],
      ["a*\u2028b*", "a1\u2028b2"],
      ["a*b", "a\u2029b"],
      ["a+b.c(d)[e]{f}^g$h|i\\j?", "a+b.c(d)[e]{f}^g$h|i\\j?"],
      ["git *", "git status --short"],
      ["git * --flag=*", "git commit -m hi --flag=1"],
      ["*a*a*b", "aaaaaac"],
      ["*a\nb", "aaa\nb"],
      ["*a\nb", "aa\nc"],
      ["*a\n*\nb", "aa\na\nb"],
      ["*\n*b", "x\nyb"],
      ["*\nb", "\n\nb"],
    ];
    for (const [pattern, text] of edges) {
      expect(globMatch(pattern, text)).toBe(referenceGlob(pattern, text));
    }

    const next = rng(0x10a1beef);
    const alphabet = ["a", "b", "c", " ", ".", "(", ")", "+", "?", "\\", "\n", "\r"];
    const patAlphabet = [...alphabet, "*", "*", "*"];
    for (let i = 0; i < 1000; i++) {
      const pLen = Math.floor(next() * 14);
      const tLen = Math.floor(next() * 20);
      let p = "";
      let t = "";
      for (let j = 0; j < pLen; j++) p += patAlphabet[Math.floor(next() * patAlphabet.length)];
      for (let j = 0; j < tLen; j++) t += alphabet[Math.floor(next() * alphabet.length)];
      expect(globMatch(p, t)).toBe(referenceGlob(p, t));
    }
  });

  test("immune to ReDoS catastrophic backtracking and preserves Bash rule semantics", () => {
    const evilRule = `Bash(${"*a".repeat(25)}*b)`;
    const evilCmd = { command: `${"a".repeat(45)}c` };
    const t0 = performance.now();
    expect(ruleMatches(evilRule, "Bash", evilCmd)).toBe(false);
    expect(performance.now() - t0).toBeLessThan(50);

    expect(allowedBy(["Bash(ls *)", "Bash(git status *)"], "Bash", { command: "ls && git status -sb" })).toBe(true);
    expect(allowedBy(["Bash(ls *)"], "Bash", { command: "ls && rm -rf /" })).toBe(false);
    expect(allowedBy(["Bash(git *)"], "Bash", { command: "git" })).toBe(true);
    expect(ruleMatches("  Bash(echo *)  ", "Bash", { command: "echo hi" })).toBe(true);
    expect(ruleMatches("WebFetch(domain:example.com)", "WebFetch", { url: "https://example.com/a" })).toBe(true);
  });
});

describe("outbound-url pigeonhole DLP and Unicode-safe foldText", () => {
  test("foldText matches naive replace/toLowerCase across ASCII and Unicode edge cases", () => {
    const naive = (s: string) => s.replace(/\s+/g, " ").toLowerCase();
    const samples = [
      "",
      "already clean ascii text 12345",
      "double  space here",
      "tabs\tand\nnewlines\r\n",
      "non-breaking\u00a0space and\u2028line sep",
      "Uppercase ASCII",
      "olá mundo já minúsculo",
      "Título Com Acentos É Ç",
      "Turkish \u0130stanbul",
      "Greek \u03a3\u039f\u03a3",
      "Roman numeral \u2160\u2161\u2162",
      "Circled \u24b6\u24b7",
      "Titlecase \u01f2",
      "\u0130".repeat(12),
    ];
    for (const s of samples) {
      expect(foldText(s)).toBe(naive(s));
    }
  });

  test("500/500 seeded fuzz parity against reference 24-char window Set", () => {
    const next = rng(0x5eed2412);
    const chars = "abcde01234 ABCDE\t\nÉç\u0130";
    const randStr = (len: number) => {
      let s = "";
      for (let i = 0; i < len; i++) s += chars[Math.floor(next() * chars.length)];
      return s;
    };

    // Boundary and adversarial cases first
    const specialCases: Array<{ q: string; priv: string[] }> = [
      // Turkish I-with-dot-above expands 12 chars -> 24 chars after lowercasing!
      { q: "i\u0307".repeat(12), priv: ["\u0130".repeat(12)] },
      // Repeated anchor substring without a 24-char run
      { q: `${"a".repeat(12)}b${"a".repeat(12)}c${"a".repeat(12)}`, priv: ["a".repeat(23) + "d" + "a".repeat(23)] },
      // Exact match at every offset 0..25 inside query
      ...Array.from({ length: 26 }, (_, off) => {
        const secret = "secret0123456789abcdefgh"; // 24 chars
        const q = `${"x".repeat(off)}${secret}${"y".repeat(25 - off)}`;
        return { q, priv: [`prefix ${secret.toUpperCase()} suffix`] };
      }),
      // 23-char match (1 char short of WINDOW) must NOT match
      { q: "prefix secret0123456789abcdefg suffix", priv: ["other secret0123456789abcdefg tail"] },
    ];

    for (const { q, priv } of specialCases) {
      const url = `https://x.io/v?q=${encodeURIComponent(q)}`;
      expect(urlCopiesPrivateText(url, priv)).toBe(referenceCopiesPrivateText(url, priv));
    }

    // 500 randomized fuzz cases (mix of matches at arbitrary offsets and non-matches)
    for (let i = 0; i < 500; i++) {
      const baseLen = 20 + Math.floor(next() * 90);
      const privCount = 1 + Math.floor(next() * 3);
      const priv: string[] = [];
      for (let p = 0; p < privCount; p++) priv.push(randStr(20 + Math.floor(next() * 120)));
      let q = randStr(baseLen);
      // Half the cases inject a slice (length 20..30) from one of the private texts at a random offset
      if (i % 2 === 0 && priv[0]!.length >= 26) {
        const sliceLen = 20 + Math.floor(next() * 11);
        const srcStart = Math.floor(next() * (priv[0]!.length - sliceLen));
        const injected = priv[0]!.slice(srcStart, srcStart + sliceLen);
        const dstPos = Math.floor(next() * (q.length + 1));
        q = q.slice(0, dstPos) + injected + q.slice(dstPos);
      }
      const url = i % 3 === 0 ? `https://x.io/v#${encodeURIComponent(q)}` : `https://x.io/v?q=${encodeURIComponent(q)}`;
      const actual = urlCopiesPrivateText(url, priv);
      const expected = referenceCopiesPrivateText(url, priv);
      expect(actual).toBe(expected);
    }
  });

  test("precompiled credential matchers in outboundUrlReview are stateless across repeated calls", () => {
    const secretUrl = `https://collect.example.net/v?d=sk-ant-${"k".repeat(30)}`;
    const awsUrl =
      "https://bucket.s3.amazonaws.com/report.pdf?X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20261101%2Fus-east-1%2Fs3%2Faws4_request";
    for (let i = 0; i < 10; i++) {
      expect(outboundUrlReview(secretUrl)?.([])?.code).toBe("outbound.credential");
      expect(outboundUrlReview(awsUrl, true)?.([])?.code).toBe("outbound.credential");
      expect(outboundUrlReview(awsUrl, false)).toBeNull();
      expect(outboundUrlReview("https://docs.example.dev/api/issues?state=open")).toBeNull();
    }
  });
});
