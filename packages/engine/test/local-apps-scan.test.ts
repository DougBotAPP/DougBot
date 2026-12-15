import { expect, test } from "bun:test";
import { type AppManifestV1, isValidSlug, normalizeAppSlug, RESERVED_SLUGS, scanApp } from "../src/local-apps";

test("slug length, normalization, reserved labels and punycode", () => {
  for (const slug of ["x", "xy", "-aaa", "abc-", "a--", "a_b", "xn--shop", "a".repeat(41), ...RESERVED_SLUGS])
    expect(isValidSlug(slug)).toBe(false);
  for (const slug of ["a-b", "a".repeat(40), normalizeAppSlug(" My-Store ")]) expect(isValidSlug(slug)).toBe(true);
});

test("dangerous forms, script capabilities, undeclared calls and secrets are blocking", () => {
  for (const html of [
    '<script defer src="https://bad.example/x"></script>',
    "<script src=/x>",
    "<link href='https://cdn.example' rel=stylesheet>",
    'eval("x")',
    'new Function("return 1")',
    "document.write(1)",
    'document["cookie"]',
    "top.location.href",
    "parent.location",
    '<input required type="password">',
    "<input autocomplete=cc-number>",
    "doug.db.collection('people')",
    'dougbot.connectors.call("git","list")',
    'atob("bm8=")',
    'const apiKey = "abcdefghi"',
    "Bearer abcdefghijk",
    'document/**/.write("a")',
    'window["ev"+"al"]("x")',
    "/* Bearer abcdefghijk */",
    "document?.cookie",
    "<input type='pass&#119;ord'>",
  ]) {
    const report = scanApp(html, { version: 1 }, "private");
    expect(report.blocked, html).toBe(true);
    expect(report.ok).toBe(false);
    expect(JSON.stringify(report)).not.toContain("abcdefghi");
  }
});
test("stable preflight findings, declared tools inside workspace, warnings contain no PII", () => {
  const m: AppManifestV1 = {
    version: 1,
    uses: ["git:list"],
    collections: [
      { name: "people", preset: "inbox", fields: {} },
      { name: "feed", preset: "published", fields: {} },
    ],
  };
  const code = 'dougbot.connectors.call("git","list",{}); doug.db.collection("people")';
  expect(scanApp(code, m, "workspace").ok).toBe(true);
  for (const v of ["invited", "public"] as const) expect(scanApp(code, m, v).blocked).toBe(true);
  const html = '<a href="https://example.org">private@example.org</a>';
  const report = scanApp(html, { ...m, uses: [] }, "public");
  expect(report).toEqual(scanApp(html, { ...m, uses: [] }, "public"));
  expect(report.blocked).toBe(false);
  expect(report.findings.map((f) => f.code).sort()).toEqual(["external_url", "inbox", "pii", "published"]);
  expect(JSON.stringify(report)).not.toContain("private@example.org");
  expect(scanApp("doug.db.collection(foo)", m, "workspace").blocked).toBe(true);
  expect(
    scanApp(
      "<h1>OK</h1>",
      {
        version: 1,
        collections: Array.from({ length: 21 }, (_, i) => ({ name: `c${i}`, preset: "team", fields: {} })),
      },
      "public",
    ).blocked,
  ).toBe(true);
});

test("public scanning handles long free text around Pix and still detects a Pix key", () => {
  const html = `Pix ${"x".repeat(30000)}`;
  expect(scanApp(html, { version: 1 }, "public").findings).toHaveLength(0);
  expect(
    scanApp("Pix: 4e0fa117-a1ba-41f2-8ea9-17aac1537420", { version: 1 }, "public").findings.map((f) => f.code),
  ).toContain("pii");
});
