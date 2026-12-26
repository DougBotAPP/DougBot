import { describe, expect, test } from "bun:test";
import { redactCredentials } from "../src/tool-detail";

describe("redactCredentials parity and linear-time ReDoS safety", () => {
  test("masks URL userinfo with exact scheme boundary semantics", () => {
    const cases: [string, string][] = [
      ["postgres://user:pass@localhost:5432/db", "postgres://***@localhost:5432/db"],
      ["https://user:p@ss@host/path", "https://***@ss@host/path"],
      ["HTTP+UNIX://u:p@h", "HTTP+UNIX://***@h"],
      ["foo-bar://user:pass@host", "foo-bar://***@host"],
      ["123-https://user:pass@host", "123-https://***@host"],
      ["123.https://user:pass@host", "123.https://***@host"],
      ["1a-b://u@h", "1a-b://***@h"],
      ["foo://a@b://c@d", "foo://***@b://***@d"],
      ["foo://a@@host", "foo://***@@host"],
      ["éhttps://u:p@h", "éhttps://***@h"],
      // Invalid scheme boundaries or empty userinfo must remain untouched.
      ["foo_https://user:pass@host", "foo_https://user:pass@host"],
      ["123https://user:pass@host", "123https://user:pass@host"],
      ["foo://@host", "foo://@host"],
      ["://user@host", "://user@host"],
    ];
    for (const [input, want] of cases) {
      expect(redactCredentials(input)).toBe(want);
    }
  });

  test("masks secret CLI option values including nested quoted shell commands", () => {
    const cases: [string, string][] = [
      ["curl --password hunter2 https://x", "curl --password *** https://x"],
      ["curl --api-key \"my key\" --api_key 'my2'", "curl --api-key *** --api_key ***"],
      ["curl --password --secret foo", "curl --password --secret ***"],
      ['bash -c "curl --token mysecret"', 'bash -c "curl --token ***'],
      ["bash -c 'curl --password hunter2'", "bash -c 'curl --password ***"],
      ["cmd --foo bar --passwd baz", "cmd --foo bar --passwd ***"],
      ["cmd ---password foo", "cmd ---password ***"],
      ["cmd -password foo", "cmd -password ***"],
      ['cmd --password\t\n  "secret val"', "cmd --password\t\n  ***"],
      ["cmd foo--password bar", "cmd foo--password bar"],
      ['cmd --password "foo --secret bar" baz', "cmd --password *** baz"],
      ['cmd --password "unclosed --token val', 'cmd --password "unclosed --token ***'],
      ['cmd --password "" next', "cmd --password *** next"],
      ["cmd --db-token-v2 abc123", "cmd --db-token-v2 ***"],
    ];
    for (const [input, want] of cases) {
      expect(redactCredentials(input)).toBe(want);
    }
  });

  test("handles adversarial repeated option names and scheme prefixes in linear time", () => {
    const started = performance.now();
    const badOption = `--${"password".repeat(5000)} -x`;
    expect(redactCredentials(badOption)).toBe(badOption);
    const badSchemeNoAt = `${"a-".repeat(25_000)}://host`;
    expect(redactCredentials(badSchemeNoAt)).toBe(badSchemeNoAt);
    const badSchemeWithAt = `${"a-".repeat(25_000)}://u:p@host`;
    expect(redactCredentials(badSchemeWithAt)).toBe(`${"a-".repeat(25_000)}://***@host`);
    expect(performance.now() - started).toBeLessThan(500);
  });
});
