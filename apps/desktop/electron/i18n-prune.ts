/**
 * Build-time pruning of the shared web `@dougbot/i18n` locale files for the desktop renderer.
 * Desktop windows carry their own strings under `desktop.*` (`src/i18n/keys.*.ts`) and only reach a narrow subset of
 * shared web keys directly and through `@dougbot/client/lib/{devices,errors,format,machines}`. Stripping the unused
 * web-only namespaces from `en.ts`, `pt-BR.ts` and `locales/*.json` at build time cuts the renderer locale chunks by
 * over 90% and speeds up per-window i18n initialization.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Plugin } from "vite";
import { en } from "../../../packages/i18n/src/en";
import { ptBR } from "../../../packages/i18n/src/pt-BR";

/** Shared web i18n keys and subtrees directly referenced by desktop windows or imported client helpers. */
export const DESKTOP_SHARED_I18N_PATHS: readonly string[] = [
  "audience.people",
  "audience.roles",
  "auth.continueWithGoogle",
  "common.about",
  "common.and",
  "common.joinSentences",
  "common.justNow",
  "common.now",
  "common.or",
  "common.today",
  "common.yesterday",
  "devices",
  "errors",
  "format",
  "machines.host",
  "machines.os",
  "queue.spill.plan",
  "settings.about",
  "settings.section.about",
  "shell.language",
];

/** Extracts every i18n key and dynamic prefix referenced by `@dougbot/client/lib/errors.ts`. */
export function extractErrorHelperPaths(errorsSource: string): string[] {
  const keys = new Set<string>();
  for (const m of errorsSource.matchAll(/["'][a-z0-9_.-]+["']:\s*["']([a-zA-Z0-9_.-]+)["']/g)) {
    if (m[1]) keys.add(m[1]);
  }
  for (const m of errorsSource.matchAll(/\bt\(\s*["']([a-zA-Z0-9_.-]+)["']/g)) {
    if (m[1]) keys.add(m[1]);
  }
  for (const m of errorsSource.matchAll(/\bt\(\s*`([a-zA-Z0-9_.-]+)\.\$\{/g)) {
    if (m[1]) keys.add(m[1]);
  }
  return [...keys];
}

/** Full deduplicated list of shared web i18n key paths retained in the desktop renderer bundle. */
export function desktopI18nKeepPaths(repoRoot: string): string[] {
  const errorsPath = join(repoRoot, "packages", "client", "src", "lib", "errors.ts");
  const errorsSource = readFileSync(errorsPath, "utf8");
  return [...new Set([...DESKTOP_SHARED_I18N_PATHS, ...extractErrorHelperPaths(errorsSource)])];
}

function pickPath(obj: Record<string, unknown>, path: string): unknown {
  let cur: unknown = obj;
  for (const part of path.split(".")) {
    if (cur && typeof cur === "object" && part in (cur as Record<string, unknown>)) {
      cur = (cur as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return cur;
}

function setPath(dst: Record<string, unknown>, path: string, val: unknown): void {
  const parts = path.split(".");
  let cur = dst;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i] as string;
    const existing = cur[part];
    if (!existing || typeof existing !== "object") cur[part] = {};
    cur = cur[part] as Record<string, unknown>;
  }
  cur[parts[parts.length - 1] as string] = val;
}

function hasAncestor(path: string, pathSet: ReadonlySet<string>): boolean {
  let dot = path.indexOf(".");
  while (dot >= 0) {
    if (pathSet.has(path.slice(0, dot))) return true;
    dot = path.indexOf(".", dot + 1);
  }
  return false;
}

/**
 * Returns a new locale tree containing only the specified dot-paths and any plural-suffixed sibling keys
 * (`key_one`, `key_other`, `key_few`, `key_many`, etc.). Never mutates `source`.
 */
export function pruneLocaleTree(
  source: Readonly<Record<string, unknown>>,
  paths: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const pathSet = new Set(paths);
  for (const key of pathSet) {
    if (hasAncestor(key, pathSet)) continue;
    const value = pickPath(source as Record<string, unknown>, key);
    if (value !== undefined) setPath(out, key, value);
    const dot = key.lastIndexOf(".");
    const parent = dot >= 0 ? key.slice(0, dot) : "";
    const leaf = dot >= 0 ? key.slice(dot + 1) : key;
    const parentObj = parent ? pickPath(source as Record<string, unknown>, parent) : source;
    if (parentObj && typeof parentObj === "object") {
      const prefix = `${leaf}_`;
      for (const [siblingKey, siblingVal] of Object.entries(parentObj as Record<string, unknown>)) {
        if (siblingKey.startsWith(prefix)) {
          setPath(out, parent ? `${parent}.${siblingKey}` : siblingKey, siblingVal);
        }
      }
    }
  }
  return out;
}

function findRepoRoot(): string {
  for (const base of [import.meta.dirname, process.cwd()]) {
    let dir = resolve(base);
    for (let i = 0; i < 6; i++) {
      if (existsSync(join(dir, "packages", "i18n", "src", "en.ts"))) return dir;
      const parent = resolve(dir, "..");
      if (parent === dir) break;
      dir = parent;
    }
  }
  return resolve(import.meta.dirname, "..", "..", "..");
}

/** Vite plugin that prunes `@dougbot/i18n` locale files down to desktop-reachable keys during renderer builds. */
export function pruneDesktopI18nPlugin(repoRoot: string = findRepoRoot()): Plugin {
  let keepPaths: string[] | null = null;
  let prunedEnSource: string | null = null;
  let prunedPtBrSource: string | null = null;

  const paths = () => {
    keepPaths ??= desktopI18nKeepPaths(repoRoot);
    return keepPaths;
  };

  return {
    name: "dougbot-prune-desktop-i18n",
    enforce: "pre",
    load(id) {
      const clean = (id.split("?")[0] ?? "").replaceAll("\\", "/");
      if (clean.endsWith("/packages/i18n/src/en.ts") || clean.endsWith("/@dougbot/i18n/src/en.ts")) {
        prunedEnSource ??= `export const en = ${JSON.stringify(pruneLocaleTree(en as unknown as Record<string, unknown>, paths()))};`;
        return prunedEnSource;
      }
      if (clean.endsWith("/packages/i18n/src/pt-BR.ts") || clean.endsWith("/@dougbot/i18n/src/pt-BR.ts")) {
        prunedPtBrSource ??= `export const ptBR = ${JSON.stringify(pruneLocaleTree(ptBR as unknown as Record<string, unknown>, paths()))};`;
        return prunedPtBrSource;
      }
      if (
        (clean.includes("/packages/i18n/src/locales/") || clean.includes("/@dougbot/i18n/src/locales/")) &&
        clean.endsWith(".json")
      ) {
        const raw = JSON.parse(readFileSync(clean, "utf8")) as Record<string, unknown>;
        return JSON.stringify(pruneLocaleTree(raw, paths()));
      }
      return null;
    },
  };
}
