import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Glob } from "bun";
import { en } from "../src/index";
import type { LocaleStrings } from "../src/plurals";
import { splitKey } from "./check-locale";

const ROOT = resolve(import.meta.dir, "../../..");
const SOURCE_DIRS = ["apps/web/src", "packages/client/src", "packages/ui/src"] as const;
const PLURAL_SUFFIX = /_(zero|one|two|few|many|other)$/;
const T_CALL = /(?:(?<![.\w$])|\b(?:i18n|instance)\.)t\(\s*(["'])([^"'`\\\n]+)\1\s*([,)])/g;
const TRANS_KEY = /\bi18nKey\s*=\s*(?:\{\s*)?(["'])([^"'`\\\n]+)\1/g;

export interface KeyIndex {
  leaves: Set<string>;
  objects: Set<string>;
}

/** Collects valid leaf keys (with plural/context bases) and object sub-trees from the English source. */
export function buildKeyIndex(tree: LocaleStrings): KeyIndex {
  const leaves = new Set<string>();
  const objects = new Set<string>();
  const walk = (node: unknown, prefix: string) => {
    if (typeof node === "string") {
      leaves.add(prefix);
      leaves.add(prefix.replace(PLURAL_SUFFIX, ""));
      leaves.add(splitKey(prefix).base);
      return;
    }
    if (node && typeof node === "object") {
      if (prefix) objects.add(prefix);
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        walk(v, prefix ? `${prefix}.${k}` : k);
      }
    }
  };
  walk(tree, "");
  return { leaves, objects };
}

/**
 * Replaces JS/TS line and block comments with spaces while keeping newlines and string literals intact,
 * so line numbers stay exact and commented-out `t("...")` examples are ignored.
 */
export function stripComments(source: string): string {
  if (!source.includes("//") && !source.includes("/*")) return source;
  const parts: string[] = [];
  const templateDepths: number[] = [];
  let i = 0;
  let chunkStart = 0;
  let braceDepth = 0;
  const len = source.length;

  const flush = (end: number) => {
    if (end > chunkStart) parts.push(source.slice(chunkStart, end));
  };

  while (i < len) {
    const ch = source.charCodeAt(i);

    // `/` (47): line comment `//` or block comment `/*`
    if (ch === 47) {
      const next = source.charCodeAt(i + 1);
      if (next === 47) {
        flush(i);
        const nl = source.indexOf("\n", i + 2);
        const end = nl === -1 ? len : nl;
        parts.push(" ".repeat(end - i));
        i = end;
        chunkStart = i;
        continue;
      }
      if (next === 42) {
        flush(i);
        const close = source.indexOf("*/", i + 2);
        const end = close === -1 ? len : close + 2;
        parts.push(source.slice(i, end).replace(/[^\n]/g, " "));
        i = end;
        chunkStart = i;
        continue;
      }
      i++;
      continue;
    }

    // `'` (39) or `"` (34): string literal
    if (ch === 39 || ch === 34) {
      i++;
      while (i < len) {
        const c = source.charCodeAt(i);
        i++;
        if (c === 92 && i < len) {
          i++;
          continue;
        }
        if (c === ch) break;
      }
      continue;
    }

    // `` ` `` (96): template literal (pauses on `${` so embedded expressions still strip comments)
    if (ch === 96) {
      i++;
      while (i < len) {
        const c = source.charCodeAt(i);
        if (c === 92 && i + 1 < len) {
          i += 2;
          continue;
        }
        if (c === 36 && source.charCodeAt(i + 1) === 123) {
          i += 2;
          templateDepths.push(braceDepth);
          braceDepth++;
          break;
        }
        i++;
        if (c === 96) break;
      }
      continue;
    }

    // `{` (123)
    if (ch === 123) {
      braceDepth++;
      i++;
      continue;
    }

    // `}` (125)
    if (ch === 125) {
      braceDepth = Math.max(0, braceDepth - 1);
      i++;
      if (templateDepths.length > 0 && templateDepths[templateDepths.length - 1] === braceDepth) {
        templateDepths.pop();
        while (i < len) {
          const c = source.charCodeAt(i);
          if (c === 92 && i + 1 < len) {
            i += 2;
            continue;
          }
          if (c === 36 && source.charCodeAt(i + 1) === 123) {
            i += 2;
            templateDepths.push(braceDepth);
            braceDepth++;
            break;
          }
          i++;
          if (c === 96) break;
        }
      }
      continue;
    }

    i++;
  }

  if (chunkStart === 0) return source;
  flush(len);
  return parts.join("");
}

/** Reads the rest of a `t("key", ...)` argument list up to its balancing `)`. */
function readRestArgs(source: string, start: number): string {
  let depth = 1;
  let i = start;
  const len = source.length;
  while (i < len && depth > 0) {
    const ch = source.charCodeAt(i);
    if (ch === 39 || ch === 34 || ch === 96) {
      i++;
      while (i < len) {
        const c = source.charCodeAt(i);
        i++;
        if (c === 92 && i < len) {
          i++;
          continue;
        }
        if (c === ch) break;
      }
      continue;
    }
    if (ch === 40) depth++;
    else if (ch === 41) depth--;
    i++;
  }
  return source.slice(start, Math.max(start, i - 1)).trim();
}

export interface TranslationRef {
  key: string;
  index: number;
  hasDefaultValue: boolean;
  returnObjects: boolean;
}

/** Extracts static `t("...")`, `i18n.t("...")`, `instance.t("...")` and `<Trans i18nKey="...">` references. */
export function extractTranslationRefs(source: string): TranslationRef[] {
  const clean = stripComments(source);
  const refs: TranslationRef[] = [];

  if (clean.includes("t(")) {
    T_CALL.lastIndex = 0;
    for (const match of clean.matchAll(T_CALL)) {
      const key = match[2];
      const delim = match[3];
      if (!key) continue;
      let hasDefaultValue = false;
      let returnObjects = false;
      if (delim === ",") {
        const rest = readRestArgs(clean, (match.index ?? 0) + match[0].length);
        hasDefaultValue = /^["'`]/.test(rest) || /\bdefaultValue\s*:/.test(rest);
        returnObjects = /\breturnObjects\s*:\s*true\b/.test(rest);
      }
      refs.push({ key, index: match.index ?? 0, hasDefaultValue, returnObjects });
    }
  }

  if (clean.includes("i18nKey")) {
    TRANS_KEY.lastIndex = 0;
    for (const match of clean.matchAll(TRANS_KEY)) {
      const key = match[2];
      if (!key) continue;
      refs.push({ key, index: match.index ?? 0, hasDefaultValue: false, returnObjects: false });
    }
  }

  return refs;
}

/** Validates a translation reference against the English key index (supporting the single `translation` namespace). */
export function isValidTranslationRef(ref: TranslationRef, index: KeyIndex): boolean {
  if (ref.hasDefaultValue) return true;
  let key = ref.key;
  const colon = key.indexOf(":");
  if (colon !== -1) {
    const ns = key.slice(0, colon);
    if (ns !== "translation") return false;
    key = key.slice(colon + 1);
  }
  if (ref.returnObjects) return index.objects.has(key) || index.leaves.has(key);
  return index.leaves.has(key);
}

function lineAt(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (source.charCodeAt(i) === 10) line++;
  }
  return line;
}

describe("static web/client/ui translation keys", () => {
  const index = buildKeyIndex(en);

  test("every static t() and <Trans i18nKey> call resolves in English resources", () => {
    const missing: string[] = [];
    let files = 0;
    let checked = 0;

    for (const dir of SOURCE_DIRS) {
      for (const file of new Glob(`${dir}/**/*.{ts,tsx}`).scanSync({ cwd: ROOT })) {
        files++;
        const source = readFileSync(join(ROOT, file), "utf8");
        if (!source.includes("t(") && !source.includes("i18nKey")) continue;
        for (const ref of extractTranslationRefs(source)) {
          checked++;
          if (!isValidTranslationRef(ref, index)) {
            missing.push(`${file}:${lineAt(source, ref.index)}: ${ref.key}`);
          }
        }
      }
    }

    expect(files).toBeGreaterThan(1000);
    expect(checked).toBeGreaterThan(15_000);
    expect(missing).toEqual([]);
  });

  test("catches missing keys, checks returnObjects and namespaces, allows plurals/defaultValue, and ignores comments", () => {
    const mini = buildKeyIndex({
      shell: { approvals: "Approvals" },
      files: { count_one: "{{count}} file", count_other: "{{count}} files" },
      roles: { lead_female: "Lead", lead: "Lead" },
      finder: { terms: { a: "alpha", b: "beta" } },
    });

    const sample = `
      // t("commented.out.missing")
      /* t("block.comment.missing") */
      const a = t("shell.approvals");
      const b = t("translation:shell.approvals");
      const c = t("files.count", { count: 2 });
      const d = t("roles.lead", { context: "female" });
      const e = t("finder.terms", { returnObjects: true });
      const f = t("finder.terms");
      const g = t("missing.withDefault", { defaultValue: "Fallback" });
      const h = t("missing.withLiteralFallback", "Fallback");
      const i = t("missing.plain");
      const j = t("otherNs:shell.approvals");
      const k = i18n.t("missing.instance");
      const l = <Trans i18nKey="shell.approvals" />;
      const m = <Trans i18nKey="missing.trans" />;
    `;

    const bad = extractTranslationRefs(sample)
      .filter((ref) => !isValidTranslationRef(ref, mini))
      .map((ref) => ref.key);

    expect(bad).toEqual([
      "finder.terms",
      "missing.plain",
      "otherNs:shell.approvals",
      "missing.instance",
      "missing.trans",
    ]);
  });
});
