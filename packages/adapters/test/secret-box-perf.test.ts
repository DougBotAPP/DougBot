import { describe, expect, test } from "bun:test";
import { createSecretRedactor, redactSecrets, type SecretEntry } from "../src/secret-box";

/** Reference sequential implementation (exact contract of `redactSecrets`). */
function referenceRedactSecrets(text: string, secrets: readonly SecretEntry[]): string {
  let out = text;
  for (const s of [...secrets].sort((a, b) => b.value.length - a.value.length)) {
    if (s.value.length < 4) continue;
    out = out.split(s.value).join(`[secret:${s.name}]`);
  }
  return out;
}

describe("createSecretRedactor and redactSecrets parity", () => {
  test("handles empty, short (<4), single, regex-metachar, and $-named secrets identically", () => {
    expect(createSecretRedactor([])("hello")).toBe("hello");
    expect(redactSecrets("abc 123", [{ name: "TINY", value: "abc" }])).toBe("abc 123");

    const tricky: SecretEntry[] = [
      { name: "REGEX_KEY", value: "a+b*(c)?[d]^$|\\." },
      { name: "DOLLAR_$1_$&_$$", value: "tok_dollar_9999" },
      { name: "SHORT", value: "xyz" },
    ];
    const sample = "before a+b*(c)?[d]^$|\\. middle tok_dollar_9999 and xyz end";
    const expected = referenceRedactSecrets(sample, tricky);
    expect(createSecretRedactor(tricky)(sample)).toBe(expected);
    expect(redactSecrets(sample, tricky)).toBe(expected);
    expect(expected).toBe("before [secret:REGEX_KEY] middle [secret:DOLLAR_$1_$&_$$] and xyz end");
  });

  test("preserves exact semantics on containment, partial overlaps, chains, self-overlaps, and replacement collisions", () => {
    const cases: Array<{ label: string; secrets: SecretEntry[]; texts: string[] }> = [
      {
        label: "containment (prefix, suffix, inner)",
        secrets: [
          { name: "INNER", value: "secret123" },
          { name: "OUTER", value: "xx_secret123_yy" },
          { name: "PREFIX", value: "xx_secret" },
          { name: "SUFFIX", value: "123_yy" },
        ],
        texts: [
          "xx_secret123_yy",
          "secret123 and xx_secret123_yy and xx_secret and 123_yy",
          "xx_secret123_yyxx_secret123_yy",
        ],
      },
      {
        label: "partial overlap: equal length, both orders",
        secrets: [
          { name: "A", value: "abcdef" },
          { name: "B", value: "defghi" },
        ],
        texts: ["abcdefghi", "defghiabcdef", "xx abcdef yy defghi zz", "abcdefdefghi"],
      },
      {
        label: "partial overlap: longer starts AFTER shorter",
        secrets: [
          { name: "SHORT", value: "abcd" },
          { name: "LONG", value: "cdefgh" },
        ],
        texts: ["abcdefgh", "xx abcd yy cdefgh", "abcdcdefgh", "cdefghabcd"],
      },
      {
        label: "partial overlap: 1-char overlap with longer starting second",
        secrets: [
          { name: "FIRST", value: "abcd" },
          { name: "SECOND", value: "defgh" },
        ],
        texts: ["abcdefgh", "abcd efgh"],
      },
      {
        label: "transitive chain overlap",
        secrets: [
          { name: "A", value: "abcde" },
          { name: "B", value: "defgh" },
          { name: "C", value: "ghijkl" },
        ],
        texts: ["abcdefghijkl", "abcdefgh", "defghijkl"],
      },
      {
        label: "self-overlapping and symmetric equal-length overlaps",
        secrets: [
          { name: "RUN", value: "aaaa" },
          { name: "ALT1", value: "abab" },
          { name: "ALT2", value: "baba" },
        ],
        texts: ["aaaaaa", "aaaaaaaa", "ababab", "bababa", "bababab"],
      },
      {
        label: "replacement string contains or straddles another secret",
        secrets: [
          { name: "LONG_TOKEN", value: "xxxxxxxxxx" },
          { name: "WORD", value: "secret" },
          { name: "EDGE_R", value: "N]tail" },
          { name: "EDGE_L", value: "head[sec" },
        ],
        texts: ["xxxxxxxxxx", "headxxxxxxxxxxtail", "head[secret:LONG_TOKEN]tail"],
      },
      {
        label: "duplicate secret values (including name matching value)",
        secrets: [
          { name: "FIRST", value: "dup_value_1" },
          { name: "SECOND", value: "dup_value_1" },
          { name: "self_match", value: "self_match" },
          { name: "OTHER", value: "self_match" },
        ],
        texts: ["dup_value_1 and self_match"],
      },
    ];

    for (const c of cases) {
      const redact = createSecretRedactor(c.secrets);
      for (const text of c.texts) {
        const expected = referenceRedactSecrets(text, c.secrets);
        expect(redact(text)).toBe(expected);
        expect(redactSecrets(text, c.secrets)).toBe(expected);
      }
    }
  });

  test("deterministic fuzz: 600 adversarial secret-set & text combinations match reference byte-for-byte", () => {
    let seed = 0x1337c0de;
    const next = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };
    const alphabet = "abcde[]$";
    const randStr = (min: number, max: number) => {
      const len = min + (next() % (max - min + 1));
      let s = "";
      for (let i = 0; i < len; i++) s += alphabet[next() % alphabet.length];
      return s;
    };

    for (let trial = 0; trial < 200; trial++) {
      const count = 1 + (next() % 6);
      const secrets: SecretEntry[] = [];
      for (let i = 0; i < count; i++) {
        secrets.push({
          name: i % 4 === 0 ? `S_${i}$` : `K${i}`,
          value: randStr(3, 8),
        });
      }
      const redact = createSecretRedactor(secrets);
      for (let t = 0; t < 3; t++) {
        // Mix random fragments with embedded secret values so overlaps happen constantly.
        let text = randStr(0, 10);
        for (let k = 0; k < 4; k++) {
          const pick = secrets[next() % secrets.length] as SecretEntry;
          const cut = next() % 3;
          text += cut === 0 ? pick.value : cut === 1 ? pick.value.slice(0, 3) : randStr(1, 5);
        }
        const expected = referenceRedactSecrets(text, secrets);
        expect(redact(text)).toBe(expected);
        expect(redactSecrets(text, secrets)).toBe(expected);
      }
    }
  });

  test("redactSecrets WeakMap cache invalidates on in-place array or entry mutation", () => {
    const secrets: SecretEntry[] = [{ name: "ONE", value: "secret_one_1111" }];
    expect(redactSecrets("a secret_one_1111 b secret_two_2222", secrets)).toBe("a [secret:ONE] b secret_two_2222");

    secrets.push({ name: "TWO", value: "secret_two_2222" });
    expect(redactSecrets("a secret_one_1111 b secret_two_2222", secrets)).toBe("a [secret:ONE] b [secret:TWO]");

    (secrets[0] as SecretEntry).name = "RENAMED";
    expect(redactSecrets("a secret_one_1111", secrets)).toBe("a [secret:RENAMED]");

    (secrets[1] as SecretEntry).value = "secret_three_3333";
    expect(redactSecrets("secret_two_2222 secret_three_3333", secrets)).toBe("secret_two_2222 [secret:TWO]");
  });

  test("large snapshot (4,000 strings x 25 secrets) matches reference exactly", () => {
    const secrets: SecretEntry[] = Array.from({ length: 25 }, (_, i) => ({
      name: `SECRET_${i}`,
      value: `ghp_${String(i).padStart(2, "0")}_${"k".repeat(12 + (i % 10))}_${i}`,
    }));
    const redact = createSecretRedactor(secrets);
    for (let i = 0; i < 4000; i++) {
      const s = i % 200 === 0 ? `header=${secrets[i % 25]?.value} ok` : `Ordinary accessibility node label #${i}`;
      expect(redact(s)).toBe(referenceRedactSecrets(s, secrets));
    }
  });
});
