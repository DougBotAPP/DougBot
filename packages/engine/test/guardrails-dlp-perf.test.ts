import { describe, expect, test } from "bun:test";
import {
  checkDomainPolicy,
  checkOutboundPolicy,
  type DlpConfig,
  domainMatchesPattern,
  normalizeDomainPattern,
  scanDlpInput,
  scanDlpText,
} from "../src/guardrails-dlp";

const ALL_ON = { cpf: true, cnpj: true, creditCard: true, email: true, phoneBr: true, pixKey: true };

function referenceCheckDomainPolicy(
  urls: string[],
  policy: { mode: "off" | "denylist" | "allowlist"; list: string[] },
) {
  if (policy.mode === "off" || urls.length === 0) return { allowed: true };
  const rules = policy.list.map(normalizeDomainPattern).filter((p): p is string => p !== null);
  for (const url of urls) {
    if (url.trim().toLowerCase() === "about:blank") continue;
    const s = url.trim();
    const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(s) && !/^[^/:]+:\d+(?:[/?#]|$)/.test(s) ? s : `https://${s}`;
    let host: string | null = null;
    try {
      host = new URL(withScheme).hostname.toLowerCase().replace(/\.$/, "") || null;
    } catch {
      host = null;
    }
    if (policy.mode === "denylist") {
      if (!host) continue;
      const rule = rules.find((r) => domainMatchesPattern(host, r));
      if (rule) return { allowed: false, blockedDomain: host, reason: `domain ${host} is blocked (rule ${rule})` };
      continue;
    }
    if (!host) return { allowed: false, blockedDomain: url, reason: "address without a readable domain" };
    if (!rules.some((r) => domainMatchesPattern(host, r))) {
      return {
        allowed: false,
        blockedDomain: host,
        reason: rules.length === 0 ? "no domain is allowed yet" : `domain ${host} is not on the allowed list`,
      };
    }
  }
  return { allowed: true };
}

describe("guardrails-dlp parity and performance regressions", () => {
  test("checkDomainPolicy matches reference rule-order and verdict semantics across edge cases", () => {
    const ruleSets: string[][] = [
      ["example.com", "sub.example.com"],
      ["sub.example.com", "example.com"],
      ["*.example.com", "sub.example.com"],
      ["sub.example.com", "*.example.com"],
      ["*.example.com", "example.com"],
      ["example.com", "*.example.com"],
      ["https://User:Pass@Example.COM:8080/path?q=1", "*.Example.com.", "not a domain", "[::1]", "localhost"],
      [],
      ["invalid rule", "*"],
    ];
    const urlGroups: string[][] = [
      ["https://example.com"],
      ["https://sub.example.com/a"],
      ["https://deep.sub.example.com/b"],
      ["https://other.example.com"],
      ["https://notexample.com"],
      ["about:blank", "https://sub.example.com"],
      ["http://[::1]/local"],
      ["localhost:3000/api"],
      ["file:///etc/passwd"],
      ["::::"],
      ["https://ok.org", "https://a.b.example.com"],
    ];
    for (const mode of ["off", "denylist", "allowlist"] as const) {
      for (const list of ruleSets) {
        for (const urls of urlGroups) {
          const got = checkDomainPolicy(urls, { mode, list });
          const want = referenceCheckDomainPolicy(urls, { mode, list });
          expect(got).toEqual(want);
        }
      }
    }
  });

  test("domain and custom-term caches immediately notice in-place array mutations", () => {
    const list = ["allowed.example.com"];
    expect(checkDomainPolicy(["https://other.example.com"], { mode: "allowlist", list }).allowed).toBe(false);
    list.push("other.example.com");
    expect(checkDomainPolicy(["https://other.example.com"], { mode: "allowlist", list }).allowed).toBe(true);
    list[1] = "third.example.com";
    expect(checkDomainPolicy(["https://other.example.com"], { mode: "allowlist", list }).allowed).toBe(false);

    const customTerms = ["AlphaTerm"];
    const cfg: DlpConfig = {
      mode: "redact",
      detectors: { cpf: false, cnpj: false, creditCard: false, email: false, phoneBr: false, pixKey: false },
      customTerms,
      scope: "all_tools",
    };
    expect(scanDlpText("BetaTerm here", cfg).matched).toBe(false);
    customTerms.push("BetaTerm");
    expect(scanDlpText("BetaTerm here", cfg).redacted).toBe("[REDACTED:TERMO] here");
    customTerms.length = 0;
    expect(scanDlpText("AlphaTerm BetaTerm", cfg).matched).toBe(false);
  });

  test("scanDlpText preserves exact detector priority on overlapping spans and handles 10k matches linearly", () => {
    const cfg: DlpConfig = {
      mode: "redact",
      detectors: { ...ALL_ON },
      customTerms: ["ana@empresa.com.br", "529.982.247-25", "Projeto Fênix"],
      scope: "all_tools",
    };
    // customTerm wins over pixKey/email/cpf; pixKey wins over email/cpf/cnpj/phoneBr; cnpj wins over phoneBr.
    const overlapText = [
      "PIX: ana@empresa.com.br",
      "PIX: bob@empresa.com.br",
      "PIX CPF 529.982.247-25",
      "PIX CPF 111.444.777-35",
      "PIX tel (11) 98765-4321",
      "CNPJ 11.222.333/0001-81 e cartão 4111 1111 1111 1111 e Projeto Fênix",
    ].join(" | ");
    const r = scanDlpText(overlapText, cfg);
    expect(r.redacted).toBe(
      [
        "PIX: [REDACTED:TERMO]",
        "PIX: [REDACTED:PIX]",
        "PIX CPF [REDACTED:TERMO]",
        "PIX CPF [REDACTED:PIX]",
        "PIX tel [REDACTED:PIX]",
        "CNPJ [REDACTED:CNPJ] e cartão [REDACTED:CARTAO] e [REDACTED:TERMO]",
      ].join(" | "),
    );
    expect(r.findings.map((f) => [f.detector, f.count])).toEqual([
      ["customTerm", 3],
      ["pixKey", 3],
      ["cnpj", 1],
      ["creditCard", 1],
    ]);

    // 10,000 matches across 4 detectors (was O(M²) ~95ms+ before two-pointer merge).
    const huge = Array.from(
      { length: 2500 },
      (_, i) => `R${i} 529.982.247-25 u${i}@ex.com (11) 98765-4321 Projeto Fênix`,
    ).join("\n");
    const hugeCfg: DlpConfig = {
      mode: "redact",
      detectors: { ...ALL_ON },
      customTerms: ["Projeto Fênix"],
      scope: "all_tools",
    };
    const hugeRes = scanDlpText(huge, hugeCfg);
    expect(hugeRes.matched).toBe(true);
    expect(hugeRes.findings.map((f) => [f.detector, f.count])).toEqual([
      ["customTerm", 2500],
      ["email", 2500],
      ["cpf", 2500],
      ["phoneBr", 2500],
    ]);
    expect(hugeRes.redacted).not.toContain("529.982.247-25");
    expect(hugeRes.redacted).not.toContain("Projeto Fênix");
  });

  test("scanDlpInput and checkOutboundPolicy handle large inputs accurately", () => {
    const terms = Array.from({ length: 25 }, (_, i) => `Projeto Secreto ${i}`);
    const cfg: DlpConfig = {
      mode: "redact",
      detectors: { ...ALL_ON },
      customTerms: terms,
      scope: "all_tools",
    };
    const input = {
      rows: Array.from({ length: 500 }, (_, i) => ({
        id: `row-${i}`,
        body: i % 100 === 0 ? `Projeto Secreto ${i % 25} / u${i}@ex.io` : `plain text ${i}`,
      })),
    };
    const res = scanDlpInput(input, cfg);
    expect(res.matched).toBe(true);
    expect(res.findings.map((f) => [f.detector, f.count])).toEqual([
      ["customTerm", 5],
      ["email", 5],
    ]);

    const rules = Array.from({ length: 200 }, (_, i) =>
      i >= 180 ? `domain${i}.example.org` : i % 2 === 0 ? `*.sub${i}.example.com` : `domain${i}.example.org`,
    );
    const emails = Array.from({ length: 20 }, (_, i) => `a${i}@mail.domain${180 + i}.example.org`);
    expect(
      checkOutboundPolicy(
        "mail_send",
        "mail:send",
        { to: emails },
        { emailDomainsMode: "allowlist", emailDomains: rules, whatsappMode: "off", whatsappNumbers: [] },
      ),
    ).toEqual({ allowed: true });
    expect(
      checkOutboundPolicy(
        "mail_send",
        "mail:send",
        { to: [...emails, "leak@blocked.invalid"] },
        { emailDomainsMode: "allowlist", emailDomains: rules, whatsappMode: "off", whatsappNumbers: [] },
      ),
    ).toEqual({
      allowed: false,
      kind: "email",
      target: "leak@blocked.invalid",
      reason: "email domain blocked.invalid is not allowed",
    });
  });
});
