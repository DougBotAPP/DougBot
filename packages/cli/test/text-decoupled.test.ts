import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { localeLang, parseLang } from "@dougbot/setup/src/lang";
import { langOf } from "../src/text";

test("cli text.ts does not eagerly pull @dougbot/setup wizard dictionaries", () => {
  const src = readFileSync(join(import.meta.dir, "..", "src", "text.ts"), "utf8");
  expect(src).not.toMatch(/from\s+["']@dougbot\/setup/);
});

test("cli langOf matches @dougbot/setup language detection across flags and POSIX locales", () => {
  const cases: [string | undefined, Record<string, string | undefined>][] = [
    ["pt", {}],
    ["pt-BR", {}],
    ["pt_BR", {}],
    ["en", {}],
    ["en-US", {}],
    ["fr", { LANG: "en_US.UTF-8" }],
    [undefined, { DOUGBOT_LANG: "en" }],
    [undefined, { DOUGBOT_LANG: "pt-BR", LANG: "en_US.UTF-8" }],
    [undefined, { LC_ALL: "pt_BR.UTF-8", LANG: "en_US.UTF-8" }],
    [undefined, { LC_MESSAGES: "en_GB.UTF-8" }],
    [undefined, { LANG: "C.UTF-8" }],
    [undefined, { LANG: "POSIX" }],
    [undefined, {}],
    [undefined, { LANG: "de_DE.UTF-8" }],
  ];
  for (const [asked, env] of cases) {
    const expected = parseLang(asked ?? "") ?? parseLang(env.DOUGBOT_LANG ?? "") ?? localeLang(env);
    expect(langOf(asked, env)).toBe(expected);
  }
});
