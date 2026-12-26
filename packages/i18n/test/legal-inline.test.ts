import { describe, expect, test } from "bun:test";
import { legalInline } from "../src/legal/inline";

describe("legalInline parity and ReDoS immunity", () => {
  test("splits bold, emails, https links, and edge combinations accurately", () => {
    expect(legalInline("See **Terms** at https://dougbot.app/terms, or legal@dougbot.app.")).toEqual([
      { kind: "text", text: "See " },
      { kind: "bold", text: "Terms" },
      { kind: "text", text: " at " },
      { kind: "link", text: "https://dougbot.app/terms", href: "https://dougbot.app/terms" },
      { kind: "text", text: ", or " },
      { kind: "link", text: "legal@dougbot.app", href: "mailto:legal@dougbot.app" },
      { kind: "text", text: "." },
    ]);

    expect(legalInline("foo@bad bar@good.com https://a.com")).toEqual([
      { kind: "text", text: "foo@bad " },
      { kind: "link", text: "bar@good.com", href: "mailto:bar@good.com" },
      { kind: "text", text: " " },
      { kind: "link", text: "https://a.com", href: "https://a.com" },
    ]);

    expect(legalInline("https://user@example.com")).toEqual([
      { kind: "link", text: "https://user@example.com", href: "https://user@example.com" },
    ]);

    expect(legalInline("foo@bar@baz.com")).toEqual([
      { kind: "text", text: "foo@" },
      { kind: "link", text: "bar@baz.com", href: "mailto:bar@baz.com" },
    ]);

    expect(legalInline("(https://a.b...) https://a https://)user@example.com")).toEqual([
      { kind: "text", text: "(" },
      { kind: "link", text: "https://a.b", href: "https://a.b" },
      { kind: "text", text: "...) https://a https://)" },
      { kind: "link", text: "user@example.com", href: "mailto:user@example.com" },
    ]);
  });

  test("handles adversarial long tokens without ReDoS", () => {
    const t0 = performance.now();
    expect(legalInline(`${"a".repeat(30_000)}!`)).toEqual([{ kind: "text", text: `${"a".repeat(30_000)}!` }]);
    expect(legalInline("a@".repeat(10_000))).toEqual([{ kind: "text", text: "a@".repeat(10_000) }]);
    expect(legalInline("https://) ".repeat(10_000))).toEqual([{ kind: "text", text: "https://) ".repeat(10_000) }]);
    expect(performance.now() - t0).toBeLessThan(150);
  });
});
