/**
 * The translation tools (ADR 0122):
 *   bun run i18n:missing <code> [--file app|mobile-base|mobile-features|desktop] [--group <top-level key>]
 *       writes i18n-work/<code>.todo.json: every English string the language has no translation of, or whose English
 *       changed since it was translated (`outdated`: the English then and the translation to redo), with its pt-BR
 *       text, the note written above it, its placeholders and tags, the plural forms the language needs and whether
 *       it has a feminine variant.
 *   bun run i18n:apply <code> <file.json>
 *       merges translated items ({ file, key, value, female? }) into the language's JSON files, in English's key
 *       order, after `checkLocale` passes for every key they touch, and keeps the English each was translated from in
 *       `shared.source.json` and the language's changes in `<code>.source.json` beside them.
 *   bun run i18n:status
 *       a table per language and surface: the share of keys done, the plural forms missing and the outdated keys.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { desktopEn } from "../apps/desktop/src/i18n/keys.en";
import { desktopPtBR } from "../apps/desktop/src/i18n/keys.pt-BR";
import { featureKeysEn } from "../apps/mobile/src/features/i18n/keys.en";
import { featureKeysPtBR } from "../apps/mobile/src/features/i18n/keys.pt-BR";
import { mobileEn } from "../apps/mobile/src/i18n/keys.en";
import { mobilePtBR } from "../apps/mobile/src/i18n/keys.pt-BR";
import { WORDS } from "../packages/engine/src/email/words";
import { PUSH } from "../packages/engine/src/push/messages";
import { en } from "../packages/i18n/src/en";
import { HELP } from "../packages/i18n/src/help";
import { legalDocuments } from "../packages/i18n/src/legal";
import { type AppLocale, isAppLocale, LOCALES, localeInfo } from "../packages/i18n/src/locale";
import { fillPluralGaps, type LocaleStrings, manyFollowsOther } from "../packages/i18n/src/plurals";
import { ptBR } from "../packages/i18n/src/pt-BR";
import {
  type CheckInput,
  checkLocale,
  flatten,
  splitKey,
  translationCoverage,
} from "../packages/i18n/test/check-locale";

const ROOT = join(import.meta.dir, "..");

interface Surface {
  /** The source files containing translator notes for English and pt-BR. */
  enFiles: string[];
  ptFiles: string[];
  en: LocaleStrings;
  ptBR: LocaleStrings;
  /** Where a language's translation lives. */
  target: (code: AppLocale) => string;
}

export const SURFACES: Record<string, Surface> = {
  app: {
    enFiles: ["packages/i18n/src/en-boot.ts", "packages/i18n/src/en-rest.ts"],
    ptFiles: ["packages/i18n/src/pt-BR-boot.ts", "packages/i18n/src/pt-BR-rest.ts"],
    en,
    ptBR,
    target: (c) => `packages/i18n/src/locales/${c}.json`,
  },
  "mobile-base": {
    enFiles: ["apps/mobile/src/i18n/keys.en.ts"],
    ptFiles: ["apps/mobile/src/i18n/keys.pt-BR.ts"],
    en: mobileEn,
    ptBR: mobilePtBR,
    target: (c) => `apps/mobile/src/i18n/locales/${c}.json`,
  },
  "mobile-features": {
    enFiles: ["apps/mobile/src/features/i18n/keys.en.ts"],
    ptFiles: ["apps/mobile/src/features/i18n/keys.pt-BR.ts"],
    en: featureKeysEn,
    ptBR: featureKeysPtBR,
    target: (c) => `apps/mobile/src/features/i18n/locales/${c}.json`,
  },
  desktop: {
    enFiles: ["apps/desktop/src/i18n/keys.en.ts"],
    ptFiles: ["apps/desktop/src/i18n/keys.pt-BR.ts"],
    en: desktopEn,
    ptBR: desktopPtBR,
    target: (c) => `apps/desktop/src/i18n/locales/${c}.json`,
  },
};

/** Keys whose text must fit a narrow place: at most this many characters. */
const MAX_CHARS: Record<string, number> = { "database.urlPlaceholder": 36 };

/**
 * The notes above each key of a Biome-formatted strings file (`/** … *\/` on the lines before `key:`), by key path.
 * One property per line; an object opens with `key: {` and closes with `},`.
 */
export function notesOf(source: string): Map<string, string> {
  const notes = new Map<string, string>();
  const path: string[] = [];
  let pending: string[] = [];
  let inComment = false;
  for (const raw of source.split("\n")) {
    const line = raw.trim();
    if (inComment || line.startsWith("/**") || line.startsWith("//")) {
      if (line.startsWith("//")) pending.push(line.slice(2).trim());
      else {
        pending.push(line.replace(/^\/\*\*?|\*\/$|^\*/g, "").trim());
        inComment = !line.endsWith("*/");
      }
      continue;
    }
    const key = line.match(/^"?([\w$-]+)"?:/)?.[1];
    if (key && path.length > 0) {
      const at = [...path.slice(1), key].join(".");
      const note = pending.filter(Boolean).join(" ");
      if (note) notes.set(at, note);
    }
    pending = [];
    if (/^(export const \w+(: \w+)? = |"?[\w$-]+"?: )\{$/.test(line)) path.push(key ?? "");
    else if (line.startsWith("}")) path.pop();
  }
  return notes;
}

type Forms = string | Record<string, string>;

/** Each source base key with its text (a string, or its plural forms) and its feminine variant. */
function grouped(tree: LocaleStrings) {
  const out = new Map<string, Source>();
  const contextOnly = new Set<string>();
  for (const [key, value] of flatten(tree)) {
    const { base, context, plural } = splitKey(key);
    if (!context) contextOnly.delete(base);
    else if (!out.has(base)) contextOnly.add(base);
    const entry = out.get(base) ?? { value: plural ? {} : "" };
    const slot = context ? "female" : "value";
    if (plural) {
      const forms = (typeof entry[slot] === "object" ? entry[slot] : {}) as Record<string, string>;
      forms[plural] = value;
      entry[slot] = forms;
    } else entry[slot] = value;
    out.set(base, entry);
  }
  for (const key of contextOnly) out.delete(key);
  return out;
}

const read = <T = LocaleStrings>(file: string): T => {
  try {
    return JSON.parse(readFileSync(join(ROOT, file), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return {} as T;
  }
};

/** Where a language's file keeps the English each key was translated from ("es.json" → "es.source.json"). */
export const sourcesPath = (target: string) => target.replace(/\.json$/, ".source.json");

type Source = { value: Forms; female?: Forms };
type Sources = Record<string, Source>;
type StoredSource = string | Source;
type History = Record<string, StoredSource>;
type Changes = { shared: true; changes: Record<string, StoredSource | null> };
const usesShared = (saved: History | Changes): saved is Changes => saved.shared === true;

const pack = (entry: Source): StoredSource =>
  entry.female === undefined && typeof entry.value === "string" ? entry.value : entry;
const unpack = (entry: StoredSource): Source => (typeof entry === "string" ? { value: entry } : entry);

function sameSource(a: Source | undefined, b: Source) {
  if (a === b) return true;
  if (!a) return false;
  if (typeof b.value === "string" && b.female === undefined) return a.value === b.value && a.female === undefined;
  return isDeepStrictEqual(a, b);
}

/** The shared English is historic, independent of today's English and of each language being updated. */
export function sharedSources(target: string): Sources {
  const file = join(ROOT, dirname(target), "shared.source.json");
  return restoreSources({}, { shared: true, changes: JSON.parse(readFileSync(file, "utf8")) });
}

export function sourceChanges(base: Sources, current: Sources): Changes {
  const changes: Changes["changes"] = Object.create(null);
  for (const [key, entry] of Object.entries(current)) {
    if (!sameSource(base[key], entry)) changes[key] = pack(entry);
  }
  // A removed translation must not inherit an obsolete source when the key is later reused.
  for (const key of Object.keys(base)) if (!Object.hasOwn(current, key)) changes[key] = null;
  return { shared: true, changes };
}

export function restoreSources(base: Sources, { changes }: Changes): Sources {
  const sources: Sources = Object.assign(Object.create(null), base);
  for (const [key, entry] of Object.entries(changes)) {
    if (entry === null) delete sources[key];
    else sources[key] = unpack(entry);
  }
  return sources;
}

export function readSources(target: string, shared?: Sources): Sources {
  const saved = read<Changes | History>(sourcesPath(target));
  // A language imported from an older checkout still has its whole history.
  if (!usesShared(saved)) return restoreSources({}, { shared: true, changes: saved });
  // Older writers can append full entries beside the delta. Never discard either version on a conflict.
  const { shared: marker, changes, ...appended } = saved;
  if (!changes || typeof changes !== "object" || Array.isArray(changes))
    throw new Error(`Invalid history for ${target}`);
  for (const [key, entry] of Object.entries(appended as History)) {
    if (!Object.hasOwn(changes, key)) continue;
    const prior = changes[key];
    if (prior == null || !sameSource(unpack(prior), unpack(entry)))
      throw new Error(`Conflicting history for ${target} ${key}`);
  }
  return restoreSources(shared ?? sharedSources(target), { shared: marker, changes: { ...appended, ...changes } });
}

/**
 * The keys `target` has whose English changed since they were translated (or whose English then is unknown), with
 * the English then.
 */
export function outdatedKeys(
  source: LocaleStrings,
  target: LocaleStrings,
  sources: Record<string, Source>,
): Map<string, Source | undefined> {
  return outdated(grouped(source), grouped(target).keys(), sources);
}

function outdated(now: Map<string, Source>, keys: Iterable<string>, sources: Sources) {
  const out = new Map<string, Source | undefined>();
  for (const key of keys) {
    const current = now.get(key);
    const before = Object.hasOwn(sources, key) ? sources[key] : undefined;
    if (current && !sameSource(before, current)) out.set(key, before);
  }
  return out;
}

const textsOf = (f: Forms | undefined) => (f === undefined ? [] : typeof f === "string" ? [f] : Object.values(f));

export function fileNotes(files: string[]) {
  return new Map(files.flatMap((file) => [...notesOf(readFileSync(join(ROOT, file), "utf8"))]));
}

const expandsPlurals = (name: string) => name === "app" || name === "mobile-features";

function missing(code: AppLocale, only: { file?: string; group?: string }) {
  const categories = new Intl.PluralRules(localeInfo(code).intl).resolvedOptions().pluralCategories;
  const items = [];
  for (const [name, s] of Object.entries(SURFACES)) {
    if (only.file && only.file !== name) continue;
    const target = read(s.target(code));
    const enNotes = fileNotes(s.enFiles);
    const ptNotes = fileNotes(s.ptFiles);
    const source = grouped(s.en);
    const pt = grouped(s.ptBR);
    const current = grouped(expandsPlurals(name) ? fillPluralGaps(code, target) : target);
    const stale = outdated(source, current.keys(), readSources(s.target(code)));
    const absent = [...source.keys()].filter((k) => !current.has(k));
    for (const key of [...absent, ...stale.keys()]) {
      if (only.group && !key.startsWith(`${only.group}.`)) continue;
      const entry = source.get(key);
      if (!entry) continue;
      const texts = [...textsOf(entry.value), ...textsOf(entry.female), ...textsOf(pt.get(key)?.value)];
      const vars = [...new Set(texts.flatMap((t) => [...t.matchAll(/\{\{\s*([\w.]+)/g)].map((m) => m[1] ?? "")))];
      const tags = [...new Set(texts.flatMap((t) => [...t.matchAll(/<\/?(\w+)\s*\/?>/g)].map((m) => m[1] ?? "")))];
      const note = [enNotes.get(key), ptNotes.get(key)].filter(Boolean).join(" ");
      const ptEntry = pt.get(key);
      items.push({
        file: name,
        key,
        en: entry.value,
        ...(entry.female ? { enFemale: entry.female } : {}),
        ...(ptEntry ? { ptBR: ptEntry.value, ...(ptEntry.female ? { ptBRFemale: ptEntry.female } : {}) } : {}),
        ...(note ? { note } : {}),
        ...(stale.has(key)
          ? { outdated: { enBefore: stale.get(key)?.value ?? null, translation: current.get(key) } }
          : {}),
        vars,
        tags,
        ...(typeof entry.value === "object" ? { plural: categories } : {}),
        ...(entry.female || ptEntry?.female ? { context: ["female"] } : {}),
        ...(MAX_CHARS[key] ? { maxChars: MAX_CHARS[key] } : {}),
      });
    }
  }
  return { locale: code, items };
}

/** `value` under the dotted `key` of `tree`, creating objects on the way. */
function setAt(tree: LocaleStrings, key: string, value: string) {
  const parts = key.split(".");
  let node = tree;
  for (const p of parts.slice(0, -1)) {
    const next = node[p];
    if (typeof next === "string") throw new Error(`Conflicting translation path: ${key}`);
    if (typeof next === "object") node = next;
    else {
      const fresh: LocaleStrings = Object.create(null);
      node[p] = fresh;
      node = fresh;
    }
  }
  const leaf = parts.at(-1) ?? "";
  if (typeof node[leaf] === "object") throw new Error(`Conflicting translation path: ${key}`);
  node[leaf] = value;
}

const ORDER = ["zero", "one", "two", "few", "many", "other"];

/** `target`'s keys in `source`'s order (each base key's plural forms and feminine variant together). */
function ordered(source: LocaleStrings, have: Map<string, string>, touched: Map<string, Translation>) {
  const next: LocaleStrings = Object.create(null);
  const english: LocaleStrings = Object.create(null);
  const byBase = new Map<string, string[]>();
  for (const k of have.keys()) {
    const { base } = splitKey(k);
    const group = byBase.get(base);
    if (group) group.push(k);
    else byBase.set(base, [k]);
  }
  const rank = (k: string) => {
    const { context, plural } = splitKey(k);
    return (context ? 10 : 0) + (plural ? ORDER.indexOf(plural) : -1);
  };
  const keys = new Set<string>();
  for (const [key, value] of flatten(source)) {
    const { base } = splitKey(key);
    if (touched.has(base)) english[key] = value;
    const group = byBase.get(base);
    if (!group || keys.has(base)) continue;
    keys.add(base);
    for (const k of group.sort((a, b) => rank(a) - rank(b))) setAt(next, k, have.get(k) ?? "");
  }
  // Retain obsolete keys in their original order for the full catalog check.
  if (keys.size < byBase.size) {
    for (const [k, v] of have) if (!keys.has(splitKey(k).base)) setAt(next, k, v);
    for (const base of byBase.keys()) keys.add(base);
  }
  return { next, english, keys };
}

const suffixed = (key: string, female: boolean, plural?: string) =>
  `${key}${female ? "_female" : ""}${plural ? `_${plural}` : ""}`;

type Translation = { key: string; value: Forms; female?: Forms };

/** A batch replaces every form of each touched key. As with separate writes, the last translation wins. */
export function translatedTree(
  target: LocaleStrings,
  items: Translation[],
  source: LocaleStrings = {},
  code?: AppLocale,
) {
  const touched = new Map(items.map((item) => [item.key, item]));
  const updates: Record<string, string> = Object.create(null);
  const have = new Map<string, string>();
  for (const [key, value] of flatten(target)) if (!touched.has(splitKey(key).base)) have.set(key, value);
  for (const item of touched.values()) {
    if (splitKey(item.key).base !== item.key) throw new Error(`Expected a base key, got ${item.key}`);
    for (const [female, forms] of [
      [false, item.value],
      [true, item.female],
    ] as const) {
      if (female && forms === undefined) continue;
      if (typeof forms === "string") {
        updates[suffixed(item.key, female)] = forms;
        continue;
      }
      const entries = forms && typeof forms === "object" ? Object.entries(forms) : [];
      if (!entries.length || entries.some(([p, v]) => !ORDER.includes(p) || typeof v !== "string"))
        throw new Error(`Invalid plural forms for ${suffixed(item.key, female)}`);
      for (const [p, v] of entries) updates[suffixed(item.key, female, p)] = v;
    }
  }
  for (const [key, value] of Object.entries(updates)) have.set(key, value);
  // Keep the translator's full input for validation. Only omit exact copies the loader restores.
  if (code && manyFollowsOther(code)) {
    for (const [key, value] of have)
      if (key.endsWith("_many") && have.get(`${key.slice(0, -5)}_other`) === value) have.delete(key);
  }
  return { ...ordered(source, have, touched), touched, updates };
}

function apply(code: AppLocale, file: string) {
  const { items } = JSON.parse(readFileSync(file, "utf8")) as {
    items: (Translation & { file: string })[];
  };
  for (const item of items)
    if (!Object.hasOwn(SURFACES, item.file)) throw new Error(`Unknown translation surface: ${item.file}`);
  const problems: string[] = [];
  const writes: [string, LocaleStrings | Changes][] = [];
  for (const [name, s] of Object.entries(SURFACES)) {
    const mine = items.filter((i) => i.file === name);
    if (mine.length === 0) continue;
    const { next, touched, english, updates, keys } = translatedTree(
      read(s.target(code)),
      mine,
      s.en,
      expandsPlurals(name) ? code : undefined,
    );
    // Each check reads only the forms of one base key. Include all contexts and plurals of the replacements.
    const found = checkLocale({
      source: english,
      target: updates,
      code,
      ready: false,
      surface: name as CheckInput["surface"],
    });
    const now = grouped(english);
    for (const item of touched.values()) {
      if (!now.has(item.key)) problems.push(`${name} ${item.key}: unknown translation key`);
      const max = MAX_CHARS[item.key];
      if (max && [...textsOf(item.value), ...textsOf(item.female)].some((t) => t.length > max))
        problems.push(`${item.key}: over ${max} characters`);
    }
    problems.push(...found.map((p) => `${name} ${p}`));
    writes.push([s.target(code), next]);
    // The English each key now stands for: its own when written here, else what it was translated from.
    const shared = sharedSources(s.target(code));
    const was = readSources(s.target(code), shared);
    const sources: Sources = Object.create(null);
    for (const key of keys) {
      const from = touched.has(key) ? now.get(key) : was[key];
      if (from) sources[key] = from;
    }
    writes.push([sourcesPath(s.target(code)), sourceChanges(shared, sources)]);
  }
  if (problems.length > 0) {
    console.error(problems.join("\n"));
    process.exit(1);
  }
  for (const [path, tree] of writes) writeFileSync(join(ROOT, path), `${JSON.stringify(tree, null, 2)}\n`);
  console.log(`${items.length} items written`);
}

/** The share of English's keys a language has, per surface, and its plural forms missing. */
function status() {
  const surfaces = Object.values(SURFACES).map((s) => ({
    s,
    source: grouped(s.en),
    shared: sharedSources(s.target("en")),
    coverage: translationCoverage(s.en),
  }));
  const rows = LOCALES.filter((l) => l.code !== "en").map(({ code }) => {
    const cells = surfaces.map(({ s, source, shared, coverage }) => {
      const target = code === "pt-BR" ? s.ptBR : read(s.target(code));
      const { keys, plurals } = coverage(code, target);
      const total = source.size;
      let done = 0;
      for (const key of keys) if (source.has(key)) done++;
      const stale = code === "pt-BR" ? 0 : outdated(source, keys, readSources(s.target(code), shared)).size;
      const notes = [plurals ? `${plurals} plural` : "", stale ? `${stale} outdated` : ""].filter(Boolean).join(", ");
      return `${Math.floor((done / total) * 100)}%${notes ? ` (${notes})` : ""}`;
    });
    const leaves = (o: object): number =>
      Object.values(o).reduce<number>(
        (n, v) => n + (v && typeof v === "object" && !Array.isArray(v) ? leaves(v) : 1),
        0,
      );
    const share = (have: number, all: number) => `${Math.floor((have / all) * 100)}%`;
    return [
      code,
      ...cells,
      share(leaves(WORDS[code]), leaves(WORDS.en)),
      share(Object.keys(PUSH[code]).length, Object.keys(PUSH.en).length),
      share(Object.keys(HELP[code]).length, Object.keys(HELP.en).length),
      share([legalDocuments.terms[code], legalDocuments.privacy[code]].filter(Boolean).length, 2),
    ];
  });
  const head = ["", ...Object.keys(SURFACES), "email", "push", "help", "legal"];
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  for (const r of [head, ...rows]) console.log(r.map((c, i) => (c ?? "").padEnd(widths[i] ?? 0)).join("  "));
}

if (import.meta.main) {
  const [command, code, ...rest] = process.argv.slice(2);
  const flag = (name: string) => {
    const i = rest.indexOf(`--${name}`);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  if (command === "status") status();
  else if (!isAppLocale(code) || code === "en" || code === "pt-BR") {
    console.error("Usage: bun run i18n:missing <code> | i18n:apply <code> <file> | i18n:status (code: es, fr, de, …)");
    process.exit(1);
  } else if (command === "missing") {
    const todo = missing(code, { file: flag("file"), group: flag("group") });
    mkdirSync(join(ROOT, "i18n-work"), { recursive: true });
    const out = join(ROOT, "i18n-work", `${code}.todo.json`);
    writeFileSync(out, `${JSON.stringify(todo, null, 2)}\n`);
    console.log(`${todo.items.length} items → ${out}`);
  } else if (command === "apply" && rest[0]) apply(code, rest[0]);
  else {
    console.error("Usage: bun run i18n:apply <code> <file>");
    process.exit(1);
  }
}
