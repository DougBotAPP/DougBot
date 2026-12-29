/**
 * One language's strings checked against English, the source (ADR 0122): the same keys, every plural form the
 * language needs, the same placeholders, tags and `code`, nothing empty, nothing left in English, the glossary's names kept,
 * no semicolons. Shared by every surface's test (`@dougbot/i18n/testing`) and by `bun run i18n:apply`.
 */
import glossary from "../glossary.json";
import { type AppLocale, localeInfo } from "../src/locale";
import { fillPluralGaps, type LocaleStrings } from "../src/plurals";
import allowances from "./identical.json";
import { leaves as flatten } from "./leaves";

const PLURAL = /_(zero|one|two|few|many|other)$/;
const CONTEXT = /_female$/;

export { flatten };

/** "a.b_female_one" → { base: "a.b", context: "female", plural: "one" }. */
export function splitKey(key: string) {
  const plural = key.match(PLURAL)?.[1];
  const noPlural = plural ? key.slice(0, -plural.length - 1) : key;
  const context = CONTEXT.test(noPlural) ? "female" : undefined;
  return { base: context ? noPlural.replace(CONTEXT, "") : noPlural, context, plural };
}

const vars = (s: string) => [...s.matchAll(/\{\{\s*([\w.]+)[^}]*\}\}/g)].map((m) => m[1] ?? "");
/** `<b>…</b>`, `<1>…</1>`, `<who/>`: a lone `<folder>` is a word to translate, not a tag. */
const tags = (s: string) =>
  [...s.matchAll(/<(\/?)(\w+)\s*(\/?)>/g)]
    .filter(([, close, name, self]) => close || self || s.includes(`</${name}>`))
    .map((m) => m[0].replace(/\s/g, ""));
const sameSet = (a: string[], b: string[]) => {
  const x = [...new Set(a)].sort();
  const y = [...new Set(b)].sort();
  return x.length === y.length && x.every((v, i) => v === y[i]);
};
const shown = (list: string[]) => [...new Set(list)].map((v) => `{{${v}}}`).join(" ") || "none";
const sameBag = (a: string[], b: string[]) => [...a].sort().join("\n") === [...b].sort().join("\n");
/** `code` spans: a command, a path or a setting's name, which a translation keeps as is. */
const codeSpans = (s: string) => s.match(/`[^`\n]+`/g) ?? [];

/** Values that may stay empty in every language: the custom role starts with no instructions. */
const EMPTY_OK = new Set(["newAgent.roles.custom.instructions"]);

export const KEEP: readonly string[] = glossary.keep;
const keepRe = (term: string) =>
  new RegExp(`(^|[^\\p{L}\\p{N}])${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\p{L}\\p{N}])`, "u");
const KEEP_RES = KEEP.map((term) => [term, keepRe(term)] as const);

/** No letters left once placeholders, tags and the glossary's keep-as-is names are gone. */
function nothingToTranslate(s: string) {
  let rest = s.replace(/\{\{[^}]*\}\}/g, " ").replace(/<[^>]*>/g, " ");
  for (const term of KEEP) if (rest.includes(term)) rest = rest.split(term).join(" ");
  return !/\p{L}/u.test(rest);
}

export interface CheckInput {
  source: LocaleStrings;
  target: LocaleStrings;
  code: AppLocale;
  /** Missing keys are problems only for a language people can pick: the others fall back to English. */
  ready: boolean;
  /** Keys whose value may read exactly like English (a word both languages share). */
  identical?: readonly string[];
  surface?: keyof typeof allowances;
  /** Check unused exemptions only against a complete catalog, never a partial translation update. */
  auditExemptions?: boolean;
}

/** The source keys (no plural suffix) the target has no translation of. */
export function missingKeys(source: LocaleStrings, target: LocaleStrings): string[] {
  const have = new Set<string>();
  for (const [k] of flatten(target)) {
    const { base, context } = splitKey(k);
    if (!context) have.add(base);
  }
  return [...new Set(flatten(source).map(([k]) => splitKey(k).base))].filter((k) => !have.has(k));
}

function formProblems(group: string, code: AppLocale, categories: string[], forms: (string | undefined)[]) {
  const problems: string[] = [];
  for (const c of categories) if (!forms.includes(c)) problems.push(`${group}: no _${c} form`);
  for (const f of forms)
    if (!f) problems.push(`${group}: plural in English, so needs ${categories.map((c) => `_${c}`).join(" ")}`);
    else if (f !== "zero" && !categories.includes(f)) problems.push(`${group}_${f}: ${code} has no ${f} form`);
  return problems;
}

/** Status only needs the translated base keys and plural diagnostics. Index English once for all languages. */
export function translationCoverage(source: LocaleStrings) {
  const pluralKeys = new Set<string>();
  for (const [key] of flatten(source)) {
    const { base, plural } = splitKey(key);
    if (plural) pluralKeys.add(base);
  }
  return (code: AppLocale, target: LocaleStrings) => {
    const keys = new Set<string>();
    const groups = new Map<string, (string | undefined)[]>();
    for (const [key] of flatten(fillPluralGaps(code, target))) {
      const { base, context, plural } = splitKey(key);
      if (!context) keys.add(base);
      if (!pluralKeys.has(base)) continue;
      const group = context ? `${base}_${context}` : base;
      const forms = groups.get(group) ?? [];
      forms.push(plural);
      groups.set(group, forms);
    }
    const categories = new Intl.PluralRules(localeInfo(code).intl).resolvedOptions().pluralCategories;
    let plurals = 0;
    for (const [group, forms] of groups)
      for (const issue of formProblems(group, code, categories, forms)) if (issue.endsWith(" form")) plurals++;
    return { keys, plurals };
  };
}

function pluralRules(code: AppLocale) {
  const rules = new Intl.PluralRules(localeInfo(code).intl);
  // Russian _one includes 21, 31… so it must show the number.
  const repeats = Array.from({ length: 199 }, (_, i) => i + 2).some((n) => rules.select(n) === "one");
  return { categories: rules.resolvedOptions().pluralCategories, repeats };
}
const rulesByCode = new Map<AppLocale, ReturnType<typeof pluralRules>>();

type Entry = { key: string; value: string; plural?: string };
type Group = { base: string; entries: Entry[] };

/** Snapshot English once for a batch of languages. A new snapshot sees edits to the source. */
export function localeChecker(source: LocaleStrings) {
  const enValue = new Map(flatten(source));
  const srcByBase = new Map<string, boolean>();
  for (const key of enValue.keys()) {
    const { base, plural } = splitKey(key);
    srcByBase.set(base, !!plural || !!srcByBase.get(base));
  }
  const terms = new Map<string, string[]>();
  return ({ target, code, ready, identical, surface, auditExemptions }: Omit<CheckInput, "source">): string[] => {
    const problems: string[] = [];
    const complete = fillPluralGaps(code, target);
    const written = complete === target ? undefined : new Map(flatten(target));
    const groups = new Map<string, Group>();
    for (const [key, value] of flatten(complete)) {
      const { base, context, plural } = splitKey(key);
      const group = context ? `${base}_${context}` : base;
      const entry = { key, value, plural };
      const previous = groups.get(group);
      if (previous) previous.entries.push(entry);
      else groups.set(group, { base, entries: [entry] });
    }
    const rules = rulesByCode.get(code) ?? pluralRules(code);
    rulesByCode.set(code, rules);
    const isCjk = code === "ja" || code === "zh-Hans";
    const sameAsEn = identical && new Set(identical);
    const listed: Record<string, string[]> | undefined = surface && allowances[surface];

    const unused =
      auditExemptions && listed ? new Set(Object.keys(listed).filter((k) => listed[k]?.includes(code))) : undefined;
    if (ready)
      for (const base of srcByBase.keys()) if (groups.get(base)?.base !== base) problems.push(`${base}: missing`);

    for (const [group, { base, entries }] of groups) {
      const srcPlural = srcByBase.get(base);
      if (srcPlural === undefined) {
        problems.push(`${group}: not in English`);
        continue;
      }
      if (srcPlural)
        problems.push(
          ...formProblems(
            group,
            code,
            rules.categories,
            entries.map((e) => e.plural),
          ),
        );
      else if (entries.some((e) => e.plural)) problems.push(`${group}: not plural in English`);

      for (const { key, value, plural } of entries) {
        if (written && !written.has(key)) continue;
        const other = () => enValue.get(`${group}_other`) ?? enValue.get(`${base}_other`);
        const en =
          enValue.get(key) ?? enValue.get(plural ? `${base}_${plural}` : base) ?? other() ?? enValue.get(base) ?? "";
        const repeat = plural === "one" && rules.repeats;
        if (en.includes("{{") || value.includes("{{") || repeat) {
          const optional = plural === "zero" || (plural === "one" && !repeat);
          const names = vars(en);
          const needCount = names.includes("count") || (repeat && vars(other() ?? "").includes("count"));
          const want = names.filter((v) => v !== "count");
          if (needCount) want.push("count");
          const got = vars(value);
          const drop = (list: string[]) => (optional ? list.filter((v) => v !== "count") : list);
          if (!sameSet(drop(got), drop(want)))
            problems.push(`${key}: placeholders ${shown(got)} ≠ English ${shown(want)}`);
        }
        if ((en.includes("<") || value.includes("<")) && !sameBag(tags(value), tags(en)))
          problems.push(`${key}: tags differ from English`);
        if ((en.includes("`") || value.includes("`")) && !sameBag(codeSpans(value), codeSpans(en)))
          problems.push(`${key}: \`code\` differs from English`);
        if (!value.trim() && !EMPTY_OK.has(base)) problems.push(`${key}: empty`);
        if (code !== "en" && value === en && !sameAsEn?.has(base) && !nothingToTranslate(value)) {
          if (listed && Object.hasOwn(listed, base) && listed[base]?.includes(code)) unused?.delete(base);
          else problems.push(`${key}: same as English`);
        }
        let keep = terms.get(en);
        if (!keep) {
          keep = KEEP_RES.filter(([term, re]) => en.includes(term) && re.test(en)).map(([term]) => term);
          terms.set(en, keep);
        }
        for (const term of keep)
          if (!value.toLowerCase().includes(term.toLowerCase())) problems.push(`${key}: "${term}" must stay as is`);
        if (/[;；]/.test(value) && !/;/.test(en)) problems.push(`${key}: semicolon`);
        if (!isCjk && en.includes(" › ") && value.includes("›") && value.split(" › ").join("").includes("›"))
          problems.push(`${key}: a menu path's › needs no-break spaces`);
        if (!isCjk && / \S+$/.test(en) && !/ \S+$/.test(value))
          problems.push(`${key}: the last two words need a no-break space`);
      }
    }
    if (unused) for (const key of unused) problems.push(`${key}: unused English exemption`);
    return problems;
  };
}

export function checkLocale({ source, ...input }: CheckInput): string[] {
  return localeChecker(source)(input);
}
