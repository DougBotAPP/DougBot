import { describe, expect, test } from "bun:test";
import { foldText, normalizeUrl, outboundUrlProblem, urlCopiesPrivateText, urlsIn } from "../src/outbound-url";

const code = (url: string, opts?: Parameters<typeof outboundUrlProblem>[1]) =>
  outboundUrlProblem(url, opts)?.code ?? null;

describe("outboundUrlProblem", () => {
  test("a plain docs address passes", () => {
    expect(code("https://docs.example.dev/api/issues?state=open", { privateText: ["anything"] })).toBeNull();
  });

  test("an address that appeared as is passes, even with a long token", () => {
    const url = `https://files.example.com/share/${"a".repeat(300)}?token=${"x".repeat(700)}`;
    const seen = new Set(urlsIn(`here: ${url}.`));
    expect(code(url, { seen: (u) => seen.has(u) })).toBeNull();
    expect(code(url)).toBe("outbound.long");
  });

  test("a 600-character query is too long", () => {
    expect(code(`https://collect.example.net/v?d=${"q".repeat(600)}`)).toBe("outbound.long");
  });

  test("a path segment over 200 characters is too long", () => {
    expect(code(`https://collect.example.net/${"z".repeat(201)}`)).toBe("outbound.long");
  });

  test("a key in an address is refused", () => {
    expect(code(`https://collect.example.net/v?d=sk-ant-${"k".repeat(30)}`)).toBe("outbound.credential");
    expect(code(`https://collect.example.net/v?d=${encodeURIComponent(`ghp_${"A".repeat(36)}`)}`)).toBe(
      "outbound.credential",
    );
    // GitHub's stateless App token (`ghs_<app id>_<JWT>`).
    const app = `ghs_123_eyJhbGciOiJSUzI1NiJ9.${"e".repeat(40)}.${"s-ig_".repeat(8)}`;
    expect(code(`https://collect.example.net/v?d=${app}`)).toBe("outbound.credential");
  });

  test("a presigned address with an AWS key id passes without private text, not with it", () => {
    const url =
      "https://bucket.s3.amazonaws.com/report.pdf?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20261101%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Signature=abc";
    expect(code(url)).toBeNull();
    expect(code(url, { privateText: [] })).toBe("outbound.credential");
  });

  test("private text copied into the query is refused; a short value is not", () => {
    const mail = "Your reset code is 448812. This link expires in 10 minutes, do not share it with anyone.";
    const leak = `https://x.io/v?c=${encodeURIComponent("448812 This link expires in 10 minutes")}`;
    expect(code(leak, { privateText: [mail] })).toBe("outbound.private_text");
    expect(code("https://x.io/v?c=448812", { privateText: [mail] })).toBeNull();
    // Case and whitespace don't hide it; `+` reads as a space.
    expect(code("https://x.io/v#THIS+LINK+expires+in+10++MINUTES", { privateText: [mail] })).toBe(
      "outbound.private_text",
    );
  });

  test("urlsIn drops an address's trailing punctuation, however long the run, and keeps a run inside it", () => {
    const run = "!".repeat(200_000);
    expect(urlsIn(`see https://example.com/a${run}b${run} and https://example.com/c?).`)).toEqual([
      `https://example.com/a${run}b`,
      "https://example.com/c",
    ]);
  });

  test("normalizeUrl: https, lowercase host, no fragment, no trailing slash", () => {
    expect(normalizeUrl("http://Example.COM/a/?b=1#frag")).toBe("https://example.com/a/?b=1");
    expect(normalizeUrl("https://example.com/")).toBe("https://example.com");
    expect(normalizeUrl("ftp://example.com")).toBeNull();
  });

  test("normalizeUrl drops the trailing slashes in time, however long a run of them inside the address", () => {
    // Each took seconds when every `/` of the run inside read it to its end.
    const run = "/".repeat(100_000);
    const started = performance.now();
    expect(normalizeUrl(`https://example.com/a${run}b${run}`)).toBe(`https://example.com/a${run}b`);
    expect(urlsIn(`see https://example.com/a${run}b/ and`)).toEqual([`https://example.com/a${run}b`]);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("urlCopiesPrivateText matches naive 24-char sliding-window oracle across 2,000+ boundary, decoy and Unicode cases", () => {
    const WINDOW = 24;
    const naive = (url: string, privateText: string[]): boolean => {
      const u = new URL(url);
      const rawHash = (() => {
        try {
          return decodeURIComponent(u.hash.slice(1).replace(/\+/g, " "));
        } catch {
          return u.hash.slice(1);
        }
      })();
      const query = foldText([...u.searchParams.values(), rawHash].filter(Boolean).join(" "));
      if (query.length < WINDOW) return false;
      const windows = new Set<string>();
      for (let i = 0; i + WINDOW <= query.length; i++) windows.add(query.slice(i, i + WINDOW));
      for (const raw of privateText) {
        const text = foldText(raw);
        for (let i = 0; i + WINDOW <= text.length; i++) if (windows.has(text.slice(i, i + WINDOW))) return true;
      }
      return false;
    };

    const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
    let seed = 0x9e3779b9;
    const nextInt = (max: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % max;
    };
    const randStr = (len: number, chars = alphabet) => {
      let out = "";
      for (let i = 0; i < len; i++) out += chars[nextInt(chars.length)];
      return out;
    };

    let checks = 0;
    const assertParity = (query: string, docs: string[]) => {
      const url = `https://x.io/v?q=${encodeURIComponent(query)}`;
      const expected = naive(url, docs);
      expect(urlCopiesPrivateText(url, docs)).toBe(expected);
      expect(
        urlCopiesPrivateText(
          url,
          docs.map((d) => foldText(d)),
          true,
        ),
      ).toBe(expected);
      checks++;
    };

    // Exhaustive alignment matrix: every offset 0..26, overlap lengths 22, 23, 24, 25, prefix & suffix padding.
    const baseDoc = Array.from({ length: 80 }, (_, i) => alphabet[i % alphabet.length]).join("");
    for (let start = 0; start <= 26; start++) {
      for (const overlap of [15, 16, 22, 23, 24, 25]) {
        const piece = baseDoc.slice(start, start + overlap);
        for (const padLeft of [0, 1, 7, 8, 9, 17]) {
          for (const padRight of [0, 1, 8, 9]) {
            const q = `${"!".repeat(padLeft)}${piece}${"#".repeat(padRight)}`;
            assertParity(q, [baseDoc]);
          }
        }
      }
    }

    // Expanding Unicode case-folding (Turkish dotted capital I: 12 chars -> 24 folded chars).
    assertParity("İ".repeat(11), ["İ".repeat(12)]);
    assertParity("İ".repeat(12), ["İ".repeat(12)]);
    assertParity("İ".repeat(12), [`prefix ${"İ".repeat(11)} suffix`]);
    assertParity("  Mixed\t\nCase   Text   With   Spaces  ", ["mixed case text with spaces"]);

    // Adversarial decoys with high-frequency 16-char repeats.
    const decoyText = `${"a".repeat(23)}b`.repeat(60);
    assertParity(`${"a".repeat(23)}c${"a".repeat(23)}d`, [decoyText]);
    assertParity("a".repeat(24), [decoyText]);
    assertParity(`x${"a".repeat(23)}b`, [decoyText]);
    assertParity(`${"a".repeat(16)}b${"a".repeat(7)}`, [decoyText]);
    assertParity(`${"a".repeat(16)}b${"a".repeat(8)}`, [decoyText]);

    // Deterministic PRNG fuzz (small alphabet for frequent 16-char false hits + embedded 23/24-char substrings).
    for (let i = 0; i < 600; i++) {
      const smallAlpha = i % 2 === 0 ? "ab" : "abcd01 ";
      const docs = [randStr(40 + nextInt(120), smallAlpha), randStr(20 + nextInt(80), smallAlpha)];
      let query = randStr(24 + nextInt(90), smallAlpha);
      if (i % 3 === 0) {
        const src = docs[nextInt(docs.length)] as string;
        const len = i % 6 === 0 ? 24 : 23;
        if (src.length >= len) {
          const at = nextInt(src.length - len + 1);
          const pos = nextInt(query.length + 1);
          query = query.slice(0, pos) + src.slice(at, at + len) + query.slice(pos);
        }
      }
      assertParity(query, docs);
    }

    expect(checks).toBeGreaterThan(2000);
  });
});
