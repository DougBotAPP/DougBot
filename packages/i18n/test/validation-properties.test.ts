import { expect, test } from "bun:test";
import { LOCALES } from "../src/locale";
import { checkLocale, localeChecker, splitKey } from "./check-locale";
import identical from "./identical.json";
import { at, leaves } from "./leaves";

// 59c3ef909a. A placeholder in a sibling form cannot supply a missing one.
test("every written plural keeps its names and every non-singular number, including context variants", () => {
  for (const { code, intl } of LOCALES) {
    const rules = new Intl.PluralRules(intl);
    const forms = [...new Set(["zero", ...rules.resolvedOptions().pluralCategories])];
    const repeats = Array.from({ length: 1000 }, (_, i) => i + 2).some((n) => rules.select(n) === "one");
    for (const base of ["items", "items_one", "items_other", "items_few", "items_many", "items_zero", "items_two"]) {
      const source = { [`${base}_one`]: "One for {{who}}", [`${base}_other`]: "{{count}} for {{who}}" };
      const target = Object.fromEntries(
        ["", "_female"].flatMap((ctx) => forms.map((form) => [`${base}${ctx}_${form}`, "{{who}} · {{count}}"])),
      );
      const validate = () => checkLocale({ source, target, code, ready: true });
      expect(validate()).toEqual([]);
      for (const key of Object.keys(target)) {
        const optional = key.endsWith("_zero") || (key.endsWith("_one") && !repeats);
        target[key] = "{{who}}";
        expect(validate().map((issue) => issue.split(":")[0])).toEqual(optional ? [] : [key]);
        target[key] = "{{count}}";
        expect(validate().map((issue) => issue.split(":")[0])).toEqual([key]);
        target[key] = "{{who}} · {{count}}";
      }
    }
  }
});

// 8cf88b77c0. Device instructions keep the commands exactly, even when reordered.
test("code spans and tags retain multiplicity while repeated placeholders may collapse", () => {
  for (const part of ["`--help`", "`~/.config/DougBot`", "`a b`", "<who />", "<b>x</b>", "<1>x</1>"]) {
    for (let count = 0; count <= 4; count++) {
      const source = { line: `Run {{who}} ${part} {{who}} ${part} \`cmd\`` };
      const target = { line: `\`cmd\` ${part.repeat(count)} {{who}}` };
      const kind = part.startsWith("<") ? "tags differ" : "`code` differs";
      expect(checkLocale({ source, target, code: "de", ready: true })).toEqual(
        count === 2 ? [] : [`line: ${kind} from English`],
      );
    }
  }
});

test("English exemptions apply only to the listed language, surface and base key", () => {
  const keys = new Set([
    ...Object.values(identical).flatMap(Object.keys),
    ...Object.getOwnPropertyNames(Object.prototype),
  ]);
  const target = Object.fromEntries([...keys].filter((k) => splitKey(k).base === k).map((k) => [k, "Shared word"]));
  const check = localeChecker(target);
  for (const surface of Object.keys(identical) as (keyof typeof identical)[]) {
    const rows: Record<string, string[]> = identical[surface];
    for (const codes of Object.values(rows)) {
      expect(codes.length).toBeGreaterThan(0);
      expect(codes).toEqual(LOCALES.map((l) => l.code).filter((c) => c !== "en" && codes.includes(c)));
    }
    for (const { code, ready } of LOCALES) {
      if (code === "en") continue;
      const allowed = Object.entries(rows)
        .filter(([, codes]) => codes.includes(code))
        .map(([key]) => key);
      expect(check({ target, code, ready, surface })).toEqual(
        checkLocale({ source: target, target, code, ready, identical: allowed }),
      );
    }
  }
});

test("prepared checks keep one English snapshot and re-read the target after every edit", () => {
  const source = { msg: "GitHub for {{user}}" };
  const input = { code: "fr", ready: true, target: { msg: "GitHub pour {{user}}" } } as const;
  const check = localeChecker(source);
  source.msg = "Slack for {{user}}";
  expect(check(input)).toEqual([]);
  expect(checkLocale({ source, ...input })).toEqual(['msg: "Slack" must stay as is']);
  const edited = { ...input, target: { msg: "Slack pour {{user}}" } };
  expect(check(edited)).toEqual(['msg: "GitHub" must stay as is']);
  edited.target.msg = input.target.msg;
  expect(check(edited)).toEqual([]);
});

test("dotted lookups return only the translations present in the tree", () => {
  for (const name of Object.getOwnPropertyNames(Object.prototype)) {
    const tree = { group: { [name]: "word", lines: [null, 3, "text"] } };
    for (const [key, value] of leaves(tree)) expect(at(tree, key)).toBe(value);
    expect(at({ group: {} }, `group.${name}`)).toBeUndefined();
  }
});
