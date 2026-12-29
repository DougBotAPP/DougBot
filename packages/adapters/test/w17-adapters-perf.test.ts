import { describe, expect, test } from "bun:test";
import { getDomain } from "tldts";
import { isStartPage, LEGACY_START_FILE, NEW_TAB_URL, START_FILE } from "../src/browser-start";
import { contentWords, STOPWORDS } from "../src/stopwords";
import {
  formatVaultRule,
  parseVaultRule,
  type VaultMatch,
  type VaultOriginRule,
  vaultOrigin,
  vaultRule,
  vaultRuleLabel,
  vaultRuleMatches,
} from "../src/vault/site";

// Reference implementations used strictly to assert 100% behavioral parity.
function refContentWords(text: string, max = 30): string[] {
  if (!(max > 0)) return [];
  return [...new Set(text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])]
    .filter((w) => !STOPWORDS.has(w))
    .slice(0, max);
}

const PSL = { allowPrivateDomains: true } as const;

function refVaultOrigin(raw: string): string | null {
  const text = raw.trim();
  if (!text || text.length > 2048) return null;
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
    if (url.protocol !== "https:" || !url.hostname || url.username || url.password) return null;
    return url.origin;
  } catch {
    return null;
  }
}

function refVaultRule(website: string, match: VaultMatch): VaultOriginRule | null {
  const origin = refVaultOrigin(website);
  if (!origin) return null;
  if (match === "exact") return { kind: "exact", origin };
  const domain = getDomain(new URL(origin).hostname, PSL);
  return domain ? { kind: "site", domain } : { kind: "exact", origin };
}

function refParseVaultRule(text: string): VaultOriginRule | null {
  if (text.startsWith("exact:")) {
    const origin = refVaultOrigin(text.slice(6));
    return origin && origin === text.slice(6) ? { kind: "exact", origin } : null;
  }
  if (text.startsWith("site:")) {
    const domain = text.slice(5);
    return domain && getDomain(domain, PSL) === domain ? { kind: "site", domain } : null;
  }
  return null;
}

function refVaultRuleMatches(rule: VaultOriginRule, origin: string): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  if (rule.kind === "exact") return url.origin === rule.origin;
  return getDomain(url.hostname, PSL) === rule.domain;
}

function refVaultRuleLabel(rule: VaultOriginRule): string {
  return rule.kind === "exact" ? new URL(rule.origin).host : rule.domain;
}

function refIsStartPage(url: string): boolean {
  if (url === NEW_TAB_URL || url === "chrome://new-tab-page/") return true;
  try {
    const u = new URL(url);
    return u.protocol === "file:" && [START_FILE, LEGACY_START_FILE].some((name) => u.pathname.endsWith(`/${name}`));
  } catch {
    return false;
  }
}

describe("contentWords parity and chunk boundary safety", () => {
  test("matches reference implementation across Unicode scripts, chunk boundaries, and max limits", () => {
    const astralPair = "\uD801\uDC00"; // U+10400 Deseret capital letter (astral \p{L})
    const cases = [
      "",
      "a",
      "ab",
      "abc",
      "que para com uma dos das the and for with",
      "İstanbul İZMİR AİB İİİ ΟΔΟΣ ΣΟΣ ß ẞ café naïve résumé 東京2026 🚀rocket123",
      // Turkish dotted capital I straddling a chunk boundary
      `${"A".repeat(718)}İ${"B".repeat(2000)}`,
      // Greek final sigma followed by Case_Ignorable apostrophe + cased letter at chunk boundary
      `${"Α".repeat(511)}Σ'Α palavra1 palavra2`,
      `${"a".repeat(719)}Σ palavra1 palavra2`,
      // Emojis straddling chunk boundary (surrogate pairs)
      `${"x".repeat(510)}😀😀abc def ghi`,
      `${"x".repeat(511)}😀😀abc def ghi`,
      // Astral letter straddling chunk boundary (low surrogate right at index 512)
      `${"a".repeat(511)}${astralPair}${astralPair} palavra3 palavra4`,
      `${"a".repeat(510)}${astralPair} ${astralPair}${astralPair}${astralPair}`,
      // Large document with many stopwords before content words
      `${"que para com the and for ".repeat(400)} pagamento webhook stripe faturamento`,
      // Large diverse document forcing multiple chunks
      Array.from({ length: 1200 }, (_, i) => `token${i} Serviço${i % 17} 東京${i % 9}`).join(" "),
    ];

    for (const tc of cases) {
      for (const max of [0, -1, 0.5, 1, 5, 8, 30, 100, Number.POSITIVE_INFINITY, Number.NaN]) {
        expect(contentWords(tc, max)).toEqual(refContentWords(tc, max));
      }
    }
  });

  test("bounded scan exits quickly on huge documents with finite max", () => {
    const huge = `${"Deploy payment webhook retries Stripe invoice checkout ".repeat(5000)} tailword`;
    const started = performance.now();
    for (let i = 0; i < 50; i++) {
      expect(contentWords(huge, 30)).toEqual([
        "deploy",
        "payment",
        "webhook",
        "retries",
        "stripe",
        "invoice",
        "checkout",
        "tailword",
      ]);
    }
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe("vault/site parity across 40+ tricky URLs", () => {
  const trickyUrls = [
    "https://github.com",
    "https://gist.github.com",
    "https://github.com:443",
    "https://github.com:8443",
    "https://github.com:0",
    "https://github.com:0443",
    "https://github.com:00",
    "https://github.com:65535",
    "https://github.com:65536",
    "https://github.com:99999",
    "https://github.com:",
    "https://GITHUB.COM/login",
    "https://github.com/login?a=1#h",
    "https://github.com.",
    "https://-bad.com",
    "https://bad-.com",
    "https://a-b.c-d",
    "https://a..b.com",
    "https://a.123",
    "https://a.b",
    "https://a.0b",
    "https://a.0x1",
    "github.com/login",
    "https://alice.github.io",
    "https://bob.github.io",
    "https://localhost:3000",
    "https://localhost",
    "https://127.0.0.1:8443",
    "https://127.0.0.1",
    "https://0177.0.0.1",
    "https://2130706433",
    "https://0x7f000001",
    "https://[::1]:8443",
    "https://[2001:db8::1]",
    "https://münchen.de",
    "https://xn--mnchen-3ya.de",
    "https://xn--.com",
    "https://xn--invalid---.com",
    "https://xn--a-b.com",
    "https://ab--cd.com",
    "http://github.com",
    "https://user:pass@github.com",
    "https://github.com@evil.com",
    "javascript:alert(1)",
    "https://sub.app.example.co.uk",
    "  https://github.com  ",
    "not a url",
    "",
    `https://${"a".repeat(2050)}.com`,
  ];

  test("vaultOrigin, vaultRule, vaultRuleLabel, parseVaultRule, and vaultRuleMatches match reference on all tricky URLs", () => {
    expect(trickyUrls.length).toBeGreaterThanOrEqual(40);
    for (const u of trickyUrls) {
      expect(vaultOrigin(u)).toBe(refVaultOrigin(u));
      for (const match of ["exact", "site"] as const) {
        const actual = vaultRule(u, match);
        const expected = refVaultRule(u, match);
        expect(actual).toEqual(expected);
        if (actual && expected) {
          expect(vaultRuleLabel(actual)).toBe(refVaultRuleLabel(expected));
          const formatted = formatVaultRule(actual);
          expect(parseVaultRule(formatted)).toEqual(refParseVaultRule(formatted));
          for (const page of trickyUrls) {
            expect(vaultRuleMatches(actual, page)).toBe(refVaultRuleMatches(expected, page));
          }
        }
      }
    }
  });

  test("parseVaultRule rejects non-canonical exact and site rules identically to reference", () => {
    const rawRules = [
      "exact:https://github.com:443",
      "exact: https://github.com ",
      "exact:https://GITHUB.COM",
      "exact:http://github.com",
      "exact:https://github.com/login",
      "exact:https://github.com",
      "site:github.com",
      "site:gist.github.com",
      "site:github.io",
      "site:alice.github.io",
      "site:localhost",
      "site:127.0.0.1",
      "site:",
      `site:${"a".repeat(300)}.com`,
      "other:https://github.com",
      "",
    ];
    for (const raw of rawRules) {
      expect(parseVaultRule(raw)).toEqual(refParseVaultRule(raw));
    }
  });

  test("vaultRuleLabel handles non-canonical :443 exact rules safely", () => {
    const rule: VaultOriginRule = { kind: "exact", origin: "https://github.com:443" };
    expect(vaultRuleLabel(rule)).toBe(refVaultRuleLabel(rule));
  });

  test("domain cache handles >4096 distinct hostnames without losing accuracy", () => {
    for (let i = 0; i < 4200; i++) {
      const host = `https://tenant-${i}.sub.example.com`;
      expect(vaultRule(host, "site")).toEqual({ kind: "site", domain: "example.com" });
    }
    expect(vaultRule("https://alice.github.io", "site")).toEqual({ kind: "site", domain: "alice.github.io" });
    expect(vaultRule("https://bob.github.io", "site")).toEqual({ kind: "site", domain: "bob.github.io" });
  });
});

describe("isStartPage parity and edge cases", () => {
  test("matches reference across schemes, C0 prefixes, embedded tabs/newlines, case, query/hash, and invalid URLs", () => {
    const cases = [
      "",
      "not-a-url",
      "https://github.com/org/repo",
      "https://example.com/dougbot-start.html",
      "http://localhost:3000/dougbot-start.html",
      "ftp://example.com/dougbot-start.html",
      "about:blank",
      NEW_TAB_URL,
      "chrome://new-tab-page/",
      "chrome://newtab",
      `file:///home/user/.dougbot/${START_FILE}`,
      `file:///home/user/.dougbot/${LEGACY_START_FILE}`,
      `FILE:///home/user/.dougbot/${START_FILE}?a=1#b`,
      `FiLe:///tmp/${LEGACY_START_FILE}`,
      `   file:///tmp/${START_FILE}`,
      `\x00\t\n\r file:///tmp/${START_FILE}`,
      `\x1ffile:///tmp/${LEGACY_START_FILE}`,
      `\x7ffile:///tmp/${START_FILE}`,
      `f\ti\nl\re:///tmp/${START_FILE}`,
      `fi\tle:///tmp/${LEGACY_START_FILE}`,
      "f\t",
      "file:",
      "file:///tmp/other.html",
      `file:///tmp/prefix-${START_FILE}`,
      `file:///tmp/${START_FILE}/extra`,
    ];

    for (const u of cases) {
      expect(isStartPage(u)).toBe(refIsStartPage(u));
    }
  });
});
