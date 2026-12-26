/**
 * One language's strings checked against English, the source (ADR 0122): the same keys, every plural form the
 * language needs, the same placeholders, tags and `code`, nothing empty, nothing left in English, the glossary's names kept,
 * no semicolons. Shared by every surface's test (`@dougbot/i18n/testing`) and by `bun run i18n:apply`.
 */
import glossary from "../glossary.json";
import { type AppLocale, localeInfo } from "../src/locale";
import { fillPluralGaps, type LocaleStrings } from "../src/plurals";

const PLURAL = /_(zero|one|two|few|many|other)$/;
const CONTEXT = /_female$/;
const VARS_RE = /\{\{\s*([\w.]+)[^}]*\}\}/g;
const TAGS_RE = /<(\/?)(\w+)\s*(\/?)>/g;
const CODE_SPANS_RE = /`[^`\n]+`/g;
const PLACEHOLDER_STRIP_RE = /\{\{[^}]*\}\}/g;
const TAG_STRIP_RE = /<[^>]*>/g;
const LETTER_RE = /\p{L}/u;
const SEMI_RE = /[;；]/;
const TRAILING_NBSP_RE = /\u00a0\S+$/;

/** Every leaf key ("chat.work.steps_one") and its value. */
export function flatten(tree: LocaleStrings, prefix = ""): [string, string][] {
  const out: [string, string][] = [];
  const walk = (node: LocaleStrings, pfx: string) => {
    for (const [k, v] of Object.entries(node)) {
      const key = pfx ? `${pfx}.${k}` : k;
      if (typeof v === "string") out.push([key, v]);
      else walk(v, key);
    }
  };
  walk(tree, prefix);
  return out;
}

/** "a.b_female_one" → { base: "a.b", context: "female", plural: "one" }. */
export function splitKey(key: string) {
  const plural = key.match(PLURAL)?.[1];
  const noPlural = plural ? key.slice(0, -plural.length - 1) : key;
  const context = CONTEXT.test(noPlural) ? "female" : undefined;
  return { base: context ? noPlural.slice(0, -7) : noPlural, context, plural };
}

const vars = (s: string): string[] => {
  if (!s.includes("{{")) return [];
  const out: string[] = [];
  for (const m of s.matchAll(VARS_RE)) out.push(m[1] ?? "");
  return out;
};
/** `<b>…</b>`, `<1>…</1>`, `<who/>`: a lone `<folder>` is a word to translate, not a tag. */
const tags = (s: string): string[] => {
  if (!s.includes("<")) return [];
  const out: string[] = [];
  for (const m of s.matchAll(TAGS_RE)) {
    const [, close, name, self] = m;
    if (close || self || s.includes(`</${name}>`)) out.push(m[0].replace(/\s/g, ""));
  }
  return out;
};
const sameSet = (a: string[], b: string[]) => {
  if (a.length === 0 && b.length === 0) return true;
  if (a.length === 1 && b.length === 1) return a[0] === b[0];
  const x = [...new Set(a)].sort();
  const y = [...new Set(b)].sort();
  return x.length === y.length && x.every((v, i) => v === y[i]);
};
const shown = (list: string[]) => [...new Set(list)].map((v) => `{{${v}}}`).join(" ") || "none";
const sameBag = (a: string[], b: string[]) => {
  if (a.length !== b.length) return false;
  if (a.length === 0) return true;
  if (a.length === 1) return a[0] === b[0];
  return [...a].sort().join("\n") === [...b].sort().join("\n");
};
/** `code` spans: a command, a path or a setting's name, which a translation keeps as is. */
const codeSpans = (s: string): string[] => (s.includes("`") ? (s.match(CODE_SPANS_RE) ?? []) : []);

/** Values that may stay empty in every language: the custom role starts with no instructions. */
const EMPTY_OK = new Set(["newAgent.roles.custom.instructions"]);

export const KEEP: readonly string[] = glossary.keep;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const keepRe = (term: string) => new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(term)}($|[^\\p{L}\\p{N}])`, "u");
const KEEP_RES = KEEP.map((term) => [term, term.toLowerCase(), keepRe(term)] as const);
/** Single-pass whole-string prefilter so strings with no glossary term skip all per-term Unicode regexes. */
const KEEP_ANY = KEEP.length > 0 ? new RegExp(KEEP.map(escapeRe).join("|")) : null;

/** No letters left once placeholders, tags and the glossary's keep-as-is names are gone. */
function nothingToTranslate(s: string) {
  let rest = s.replace(PLACEHOLDER_STRIP_RE, " ").replace(TAG_STRIP_RE, " ");
  if (KEEP_ANY?.test(rest)) {
    for (const term of KEEP) if (rest.includes(term)) rest = rest.split(term).join(" ");
  }
  return !LETTER_RE.test(rest);
}

export interface CheckInput {
  source: LocaleStrings;
  target: LocaleStrings;
  code: AppLocale;
  /** Missing keys are problems only for a language people can pick: the others fall back to English. */
  ready: boolean;
  /** Keys whose value may read exactly like English (a word both languages share). */
  identical?: readonly string[];
}

interface EnEntryMeta {
  vars: string[];
  varsNoCount: string[];
  hasCount: boolean;
  tags: string[];
  codeSpans: string[];
  keepTerms: readonly (readonly [string, string])[];
  hasSemicolon: boolean;
  hasMenuArrow: boolean;
  hasTrailingNbsp: boolean;
}

interface PreparedSource {
  src: [string, string][];
  baseKeys: string[];
  srcByBase: Map<string, [string, string][]>;
  srcPluralBases: Set<string>;
  enValue: Map<string, string>;
  enMeta: Map<string, EnEntryMeta>;
}

const preparedSourceCache = new WeakMap<LocaleStrings, PreparedSource>();

function prepareSource(source: LocaleStrings): PreparedSource {
  const cached = preparedSourceCache.get(source);
  if (cached) return cached;
  const src = flatten(source);
  const srcByBase = new Map<string, [string, string][]>();
  const srcPluralBases = new Set<string>();
  const enValue = new Map<string, string>();
  const baseKeys: string[] = [];
  for (const entry of src) {
    const [key, val] = entry;
    enValue.set(key, val);
    const { base, plural } = splitKey(key);
    let list = srcByBase.get(base);
    if (!list) {
      list = [];
      srcByBase.set(base, list);
      baseKeys.push(base);
    }
    list.push(entry);
    if (plural) srcPluralBases.add(base);
  }
  const prepared: PreparedSource = { src, baseKeys, srcByBase, srcPluralBases, enValue, enMeta: new Map() };
  preparedSourceCache.set(source, prepared);
  return prepared;
}

function enMetaOf(prepared: PreparedSource, key: string, en: string): EnEntryMeta {
  const cached = prepared.enMeta.get(key);
  if (cached) return cached;
  const v = vars(en);
  const hasCount = v.includes("count");
  const keepTerms: [string, string][] = [];
  if (KEEP_ANY?.test(en)) {
    for (const [term, lower, re] of KEEP_RES) {
      if (re.test(en)) keepTerms.push([term, lower]);
    }
  }
  const meta: EnEntryMeta = {
    vars: v,
    varsNoCount: hasCount ? v.filter((x) => x !== "count") : v,
    hasCount,
    tags: tags(en),
    codeSpans: codeSpans(en),
    keepTerms,
    hasSemicolon: en.includes(";"),
    hasMenuArrow: en.includes("\u00a0›\u00a0"),
    hasTrailingNbsp: TRAILING_NBSP_RE.test(en),
  };
  prepared.enMeta.set(key, meta);
  return meta;
}

const localePluralCache = new Map<AppLocale, { categories: string[]; oneIsOnlyOne: boolean }>();

function pluralMetaOf(code: AppLocale) {
  let cached = localePluralCache.get(code);
  if (!cached) {
    const rules = new Intl.PluralRules(localeInfo(code).intl);
    const categories = rules.resolvedOptions().pluralCategories as string[];
    // ru's `_one` is also 21, 31…: there the number must show. (pt's and fr's are also 0, which the app says apart.)
    let oneIsOnlyOne = true;
    for (let n = 2; n <= 200; n++) {
      if (rules.select(n) === "one") {
        oneIsOnlyOne = false;
        break;
      }
    }
    cached = { categories, oneIsOnlyOne };
    localePluralCache.set(code, cached);
  }
  return cached;
}

/** The source keys (no plural suffix) the target has no translation of. */
export function missingKeys(source: LocaleStrings, target: LocaleStrings): string[] {
  const { baseKeys } = prepareSource(source);
  const have = new Set<string>();
  for (const [k] of flatten(target)) have.add(splitKey(k).base);
  return baseKeys.filter((k) => !have.has(k));
}

/**
 * Counts plural-form mismatches for `target` against `source` (the exact count of `checkLocale` lines ending in
 * `" form"`), without running placeholder, tag, glossary or punctuation checks on values.
 */
export function countPluralGaps(source: LocaleStrings, target: LocaleStrings, code: AppLocale): number {
  const { srcByBase, srcPluralBases } = prepareSource(source);
  const filled = flatten(fillPluralGaps(code, target));
  const formsByGroup = new Map<string, (string | undefined)[]>();
  for (const [key] of filled) {
    const { base, context, plural } = splitKey(key);
    const group = context ? `${base}_${context}` : base;
    let list = formsByGroup.get(group);
    if (!list) {
      list = [];
      formsByGroup.set(group, list);
    }
    list.push(plural);
  }
  const { categories } = pluralMetaOf(code);
  let count = 0;
  for (const [group, forms] of formsByGroup) {
    const { base } = splitKey(group);
    if (!srcByBase.has(base) || !srcPluralBases.has(base)) continue;
    for (const c of categories) if (!forms.includes(c)) count++;
    for (const f of forms) if (f && f !== "zero" && !categories.includes(f)) count++;
  }
  return count;
}

/** Every problem, one line each ("chat.title: no {{name}}"); empty when the language is fine. */
export function checkLocale({ source, target, code, ready, identical = [] }: CheckInput): string[] {
  const problems: string[] = [];
  const prepared = prepareSource(source);
  const { srcByBase, srcPluralBases, enValue, baseKeys } = prepared;
  const rawTarget = flatten(target);
  const written = new Set<string>();
  const haveBases = ready ? new Set<string>() : null;
  for (const [k] of rawTarget) {
    written.add(k);
    if (haveBases) haveBases.add(splitKey(k).base);
  }
  const filled = flatten(fillPluralGaps(code, target));
  const tgtByBase = new Map<string, [string, string][]>();
  for (const entry of filled) {
    const { base, context } = splitKey(entry[0]);
    const group = context ? `${base}_${context}` : base;
    let list = tgtByBase.get(group);
    if (!list) {
      list = [];
      tgtByBase.set(group, list);
    }
    list.push(entry);
  }
  const { categories, oneIsOnlyOne } = pluralMetaOf(code);
  const isCjk = code === "ja" || code === "zh-Hans";
  const sameAsEn = new Set(identical);

  if (haveBases) {
    for (const base of baseKeys) if (!haveBases.has(base)) problems.push(`${base}: missing`);
  }

  for (const [group, entries] of tgtByBase) {
    const { base } = splitKey(group);
    if (!srcByBase.has(base)) {
      problems.push(`${group}: not in English`);
      continue;
    }
    const srcPlural = srcPluralBases.has(base);
    const forms = entries.map(([k]) => splitKey(k).plural);
    if (srcPlural) {
      for (const c of categories) if (!forms.includes(c)) problems.push(`${group}: no _${c} form`);
      for (const f of forms)
        if (!f) problems.push(`${group}: plural in English, so needs ${categories.map((c) => `_${c}`).join(" ")}`);
        else if (f !== "zero" && !categories.includes(f)) problems.push(`${group}_${f}: ${code} has no ${f} form`);
    } else if (forms.some(Boolean)) problems.push(`${group}: not plural in English`);

    for (const [key, value] of entries) {
      if (!written.has(key)) continue;
      const parts = splitKey(key);
      const plural = parts.plural;
      const ctx = parts.context ? "_female" : "";
      const pl = plural ? `_${plural}` : "";
      let enKey = "";
      let en = "";
      for (const candidate of [`${base}${ctx}${pl}`, `${base}${pl}`, `${base}${ctx}_other`, `${base}_other`, base]) {
        const hit = enValue.get(candidate);
        if (hit !== undefined) {
          enKey = candidate;
          en = hit;
          break;
        }
      }
      const meta = enMetaOf(prepared, enKey, en);
      // Each form its English one's placeholders, the number included: only `_zero`, and `_one` where it means 1
      // alone, may say it in words ("one file"). Where `_one` also means 21 (ru), it says the number when
      // English's `_other` does.
      const countOptional = plural === "zero" || (plural === "one" && oneIsOnlyOne);
      const enOtherKey = enValue.has(`${base}${ctx}_other`) ? `${base}${ctx}_other` : `${base}_other`;
      const enOther = enValue.get(enOtherKey);
      const needCount =
        meta.hasCount ||
        (plural === "one" &&
          !oneIsOnlyOne &&
          enOther !== undefined &&
          enMetaOf(prepared, enOtherKey, enOther).hasCount);
      const want = needCount ? [...meta.varsNoCount, "count"] : meta.varsNoCount;
      const valVars = vars(value);
      const valChecked = countOptional ? valVars.filter((v) => v !== "count") : valVars;
      const wantChecked = countOptional ? meta.varsNoCount : want;
      if (!sameSet(valChecked, wantChecked))
        problems.push(`${key}: placeholders ${shown(valVars)} ≠ English ${shown(want)}`);
      if (!sameBag(tags(value), meta.tags)) problems.push(`${key}: tags differ from English`);
      if (!sameBag(codeSpans(value), meta.codeSpans)) problems.push(`${key}: \`code\` differs from English`);
      if (!value.trim() && !EMPTY_OK.has(base)) problems.push(`${key}: empty`);
      if (code !== "en" && value === en && !nothingToTranslate(value) && !sameAsEn.has(base))
        problems.push(`${key}: same as English`);
      if (meta.keepTerms.length > 0) {
        const lowerValue = value.toLowerCase();
        for (const [term, lowerTerm] of meta.keepTerms)
          if (!lowerValue.includes(lowerTerm)) problems.push(`${key}: "${term}" must stay as is`);
      }
      if (!meta.hasSemicolon && SEMI_RE.test(value)) problems.push(`${key}: semicolon`);
      if (!isCjk && meta.hasMenuArrow && value.includes("›") && value.split("\u00a0›\u00a0").join("").includes("›"))
        problems.push(`${key}: a menu path's › needs no-break spaces`);
      if (!isCjk && meta.hasTrailingNbsp && !TRAILING_NBSP_RE.test(value))
        problems.push(`${key}: the last two words need a no-break space`);
    }
  }
  return problems;
}
