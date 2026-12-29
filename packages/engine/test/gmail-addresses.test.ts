import { describe, expect, test } from "bun:test";
import { performance } from "node:perf_hooks";
import { parseEmailAddresses } from "../src/connectors/native/google/gmail";

describe("parseEmailAddresses", () => {
  test("parses bare addresses, angle brackets, quoted display names with commas, and whitespace", () => {
    expect(parseEmailAddresses("")).toEqual([]);
    expect(parseEmailAddresses("   , ,  ")).toEqual([]);
    expect(parseEmailAddresses("ALICE@Example.COM")).toEqual([{ address: "alice@example.com" }]);
    expect(parseEmailAddresses("not-an-email, bob@acme.org")).toEqual([{ address: "bob@acme.org" }]);
    expect(
      parseEmailAddresses(
        "\"Doe, Jane\" <JANE@Example.com>, 'Bob Smith' <bob@acme.org>, <carol@test.io>, dave@company.co",
      ),
    ).toEqual([
      { name: "Doe, Jane", address: "jane@example.com" },
      { name: "Bob Smith", address: "bob@acme.org" },
      { address: "carol@test.io" },
      { address: "dave@company.co" },
    ]);
  });

  test("handles escaped quotes, escaped backslashes, empty brackets, and Unicode whitespace", () => {
    expect(parseEmailAddresses('"Jane \\"JJ\\", Doe" <jane@example.com>, bob@example.com')).toEqual([
      { name: 'Jane \\"JJ\\", Doe', address: "jane@example.com" },
      { address: "bob@example.com" },
    ]);
    expect(parseEmailAddresses('"Trail \\\\", bob@example.com')).toEqual([{ address: "bob@example.com" }]);
    expect(parseEmailAddresses('"" <empty@example.com>, <> , <   >, "a" <b@c.com>')).toEqual([
      { address: "empty@example.com" },
      { name: "a", address: "b@c.com" },
    ]);
    expect(parseEmailAddresses("foo <bar> <real@example.com>")).toEqual([
      { name: "foo <bar>", address: "real@example.com" },
    ]);
    expect(parseEmailAddresses("\u00A0Alice\u00A0<\u00A0alice@example.com\u00A0>\u00A0")).toEqual([
      { name: "Alice", address: "alice@example.com" },
    ]);
  });

  test("handles malformed unclosed quotes safely and runs linearly on adversarial ReDoS inputs", () => {
    expect(parseEmailAddresses('ok@example.com, "Unclosed, Name <broken@example.com>, tail@example.com')).toEqual([
      { address: "ok@example.com" },
      { address: '"unclosed, name <broken@example.com>, tail@example.com' },
    ]);

    const manyCommas = ",".repeat(25_000);
    const unclosedCommas = `"${"a,".repeat(25_000)}`;
    const t0 = performance.now();
    expect(parseEmailAddresses(manyCommas)).toEqual([]);
    expect(parseEmailAddresses(unclosedCommas)).toEqual([]);
    expect(performance.now() - t0).toBeLessThan(100);
  });
});
