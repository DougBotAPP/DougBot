import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { en } from "@dougbot/i18n/en";
import { ptBR } from "@dougbot/i18n/pt-BR";
import { desktopI18nKeepPaths, extractErrorHelperPaths, pruneLocaleTree } from "../electron/i18n-prune";

const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");
const DESKTOP_SRC = join(REPO_ROOT, "apps", "desktop", "src");
const I18N_SRC = join(REPO_ROOT, "packages", "i18n", "src");

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTsFiles(full));
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

function getPath(tree: Record<string, unknown>, path: string): unknown {
  let cur: unknown = tree;
  for (const part of path.split(".")) {
    if (cur && typeof cur === "object" && part in (cur as Record<string, unknown>)) {
      cur = (cur as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return cur;
}

/** True when `path` exists as a value or plural-suffixed family (`path_one`, `path_other`, …) in `tree`. */
function hasKeyOrPlural(tree: Record<string, unknown>, path: string): boolean {
  if (getPath(tree, path) !== undefined) return true;
  const dot = path.lastIndexOf(".");
  const parent = dot >= 0 ? path.slice(0, dot) : "";
  const leaf = dot >= 0 ? path.slice(dot + 1) : path;
  const parentObj = parent ? getPath(tree, parent) : tree;
  if (!parentObj || typeof parentObj !== "object") return false;
  const prefix = `${leaf}_`;
  return Object.keys(parentObj as Record<string, unknown>).some((k) => k.startsWith(prefix));
}

/** Collects every non-`desktop.*` translation key referenced statically in `apps/desktop/src`. */
function scanDesktopSharedKeys(): { keys: string[]; prefixes: string[] } {
  const keys = new Set<string>();
  const prefixes = new Set<string>();
  for (const file of walkTsFiles(DESKTOP_SRC)) {
    const src = readFileSync(file, "utf8");
    for (const m of src.matchAll(/\bt\(\s*["']([a-zA-Z0-9_.-]+)["']/g)) {
      const k = m[1];
      if (k && !k.startsWith("desktop.")) keys.add(k);
    }
    for (const m of src.matchAll(/i18nKey=["']([a-zA-Z0-9_.-]+)["']/g)) {
      const k = m[1];
      if (k && !k.startsWith("desktop.")) keys.add(k);
    }
    for (const m of src.matchAll(/\bt\(\s*`([a-zA-Z0-9_.-]+)\.\$\{/g)) {
      const p = m[1];
      if (p && !p.startsWith("desktop.")) prefixes.add(p);
    }
  }
  return { keys: [...keys].sort(), prefixes: [...prefixes].sort() };
}

/** Collects non-`desktop.*` keys referenced by `@dougbot/client/lib/*` modules imported by `apps/desktop/src`. */
function scanImportedClientHelperKeys(): string[] {
  const importedModules = new Set<string>();
  for (const file of walkTsFiles(DESKTOP_SRC)) {
    const src = readFileSync(file, "utf8");
    for (const m of src.matchAll(/from\s+["']@dougbot\/client\/lib\/([a-z0-9-]+)["']/g)) {
      if (m[1]) importedModules.add(m[1]);
    }
  }
  const enObj = en as unknown as Record<string, unknown>;
  const keys = new Set<string>();
  // Modules whose exported functions called by desktop take `t`: errors, devices, format (clockHour/joinNames).
  for (const mod of ["errors", "devices"]) {
    if (!importedModules.has(mod)) continue;
    const path = join(REPO_ROOT, "packages", "client", "src", "lib", `${mod}.ts`);
    const src = readFileSync(path, "utf8");
    for (const k of extractErrorHelperPaths(src)) {
      if (hasKeyOrPlural(enObj, k)) keys.add(k);
    }
  }
  // `Popover.tsx` uses `joinNames` from `@dougbot/client/lib/format` (`format.list`).
  if (importedModules.has("format")) keys.add("format.list");
  return [...keys].sort();
}

describe("desktop build-time i18n pruning", () => {
  const keepPaths = desktopI18nKeepPaths(REPO_ROOT);
  const enObj = en as unknown as Record<string, unknown>;
  const ptObj = ptBR as unknown as Record<string, unknown>;

  test("retains every non-desktop key referenced in apps/desktop/src and imported @dougbot/client helpers", () => {
    const prunedEn = pruneLocaleTree(enObj, keepPaths);
    const prunedPt = pruneLocaleTree(ptObj, keepPaths);
    const { keys: desktopKeys, prefixes: desktopPrefixes } = scanDesktopSharedKeys();
    const helperKeys = scanImportedClientHelperKeys();
    const allRequired = [...new Set([...desktopKeys, ...helperKeys])].sort();

    expect(desktopKeys.length).toBeGreaterThan(20);
    expect(helperKeys.length).toBeGreaterThan(100);

    const missingEn = allRequired.filter((k) => !hasKeyOrPlural(prunedEn, k));
    const missingPt = allRequired.filter((k) => hasKeyOrPlural(ptObj, k) && !hasKeyOrPlural(prunedPt, k));
    const missingPrefixEn = desktopPrefixes.filter((p) => getPath(prunedEn, p) === undefined);

    expect(missingEn).toEqual([]);
    expect(missingPt).toEqual([]);
    expect(missingPrefixEn).toEqual([]);
  });

  test("preserves every desktop-reachable key present in every JSON locale and cuts bundle size by >85%", () => {
    const localesDir = join(I18N_SRC, "locales");
    const jsonFiles = readdirSync(localesDir).filter((f) => f.endsWith(".json"));
    expect(jsonFiles.length).toBeGreaterThanOrEqual(10);

    const { keys: desktopKeys } = scanDesktopSharedKeys();
    const helperKeys = scanImportedClientHelperKeys();
    const allRequired = [...new Set([...desktopKeys, ...helperKeys])];

    const enFullBytes = Buffer.byteLength(JSON.stringify(enObj));
    const enPrunedBytes = Buffer.byteLength(JSON.stringify(pruneLocaleTree(enObj, keepPaths)));
    expect(enPrunedBytes).toBeLessThan(enFullBytes * 0.15);

    for (const file of jsonFiles) {
      const raw = JSON.parse(readFileSync(join(localesDir, file), "utf8")) as Record<string, unknown>;
      const pruned = pruneLocaleTree(raw, keepPaths);
      const missing = allRequired.filter((k) => hasKeyOrPlural(raw, k) && !hasKeyOrPlural(pruned, k));
      expect({ file, missing }).toEqual({ file, missing: [] });
      expect(Buffer.byteLength(JSON.stringify(pruned))).toBeLessThan(Buffer.byteLength(JSON.stringify(raw)) * 0.15);
    }
  });

  test("preserves plural-suffixed siblings and never mutates the source tree", () => {
    const source = {
      common: { items_one: "{{count}} item", items_other: "{{count}} items", unused: "drop" },
      errors: { nested: { a: "keep" } },
      webOnly: { huge: "removed" },
    };
    const snapshot = JSON.stringify(source);
    const pruned = pruneLocaleTree(source, ["common.items", "errors", "errors.nested.a"]);
    expect(pruned).toEqual({
      common: { items_one: "{{count}} item", items_other: "{{count}} items" },
      errors: { nested: { a: "keep" } },
    });
    expect(JSON.stringify(source)).toBe(snapshot);
  });
});
