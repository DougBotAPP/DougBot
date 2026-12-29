import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { Plugin } from "vite";
import { enBoot } from "../../packages/i18n/src/en-boot";
import { sliceLocaleTree } from "../../packages/i18n/src/tree";

/** Where index.html's inline script takes each language's file: empty in development, where it preloads nothing. */
export const LOCALE_FILES = "/* LOCALE_FILES */ {}";

const SPLIT_QUERY = /^([^?]+)\?(boot|rest)$/;
const LOCALE_JSON_PATH = /\/packages\/i18n\/src\/locales\/([\w-]+)\.json$/;
const VIRTUAL_PREFIX = "\0locale-split/";

/** The language a bundled module is the file of: `packages/i18n/src/en.ts`, `pt-BR.ts` or `locales/<code>.json`. */
export function localeOfModule(id: string): string | null {
  const m = /\/packages\/i18n\/src\/(?:locales\/([\w-]+)\.json|(en|pt-BR)\.ts)$/.exec(id.replaceAll("\\", "/"));
  return m ? (m[1] ?? m[2] ?? null) : null;
}

/** Boot-subset chunk of a split language (`en-boot.ts`, `pt-BR-boot.ts`, or a virtual `locales/<code>.json?boot`). */
export function bootLocaleOfModule(id: string): string | null {
  const norm = id.replaceAll("\\", "/");
  const ts = /\/packages\/i18n\/src\/(en|pt-BR)-boot\.ts$/.exec(norm);
  if (ts?.[1]) return ts[1];
  const virtual = /^\0locale-split\/([\w-]+)-boot\.js$/.exec(norm);
  if (virtual?.[1]) return virtual[1];
  const query = /\/packages\/i18n\/src\/locales\/([\w-]+)\.json\?boot$/.exec(norm);
  return query?.[1] ?? null;
}

/**
 * Splits JSON locales imported with `?boot` or `?rest` at build time against `enBoot`'s key tree and wires
 * `index.html` to preload each language's boot chunk beside the app instead of after it (`savedLocale()`).
 */
export function preloadLocale(): Plugin {
  let base = "/";
  const virtualSources = new Map<string, { filePath: string; part: "boot" | "rest" }>();
  const parsedJsonCache = new Map<string, Record<string, unknown>>();
  return {
    name: "dougbot:preload-locale",
    apply: "build",
    enforce: "pre",
    configResolved(config) {
      base = config.base;
    },
    resolveId(source, importer) {
      const q = SPLIT_QUERY.exec(source);
      if (!q || !importer) return null;
      const [, rel, part] = q;
      if (!rel || (part !== "boot" && part !== "rest")) return null;
      const filePath = resolve(dirname(importer), rel);
      const m = LOCALE_JSON_PATH.exec(filePath.replaceAll("\\", "/"));
      if (!m?.[1]) return null;
      const virtualId = `${VIRTUAL_PREFIX}${m[1]}-${part}.js`;
      virtualSources.set(virtualId, { filePath, part });
      return virtualId;
    },
    load(id) {
      const entry = virtualSources.get(id);
      if (!entry) return null;
      let parsed = parsedJsonCache.get(entry.filePath);
      if (!parsed) {
        parsed = JSON.parse(readFileSync(entry.filePath, "utf8")) as Record<string, unknown>;
        parsedJsonCache.set(entry.filePath, parsed);
      }
      const sliced = sliceLocaleTree(parsed, enBoot, entry.part);
      return `export const __split = true;\nexport default JSON.parse(${JSON.stringify(JSON.stringify(sliced))});\n`;
    },
    transformIndexHtml: {
      order: "post",
      handler(html, ctx) {
        const files: Record<string, string | string[]> = {};
        for (const out of Object.values(ctx.bundle ?? {})) {
          const code = out.type === "chunk" && out.facadeModuleId ? localeOfModule(out.facadeModuleId) : null;
          if (code) files[code] = base + out.fileName;
        }
        for (const out of Object.values(ctx.bundle ?? {})) {
          if (out.type !== "chunk" || !out.facadeModuleId) continue;
          const code = bootLocaleOfModule(out.facadeModuleId);
          if (!code) continue;
          const bootNeedle = `${code.toLowerCase()}-boot`;
          const payload =
            typeof out.code === "string" && out.code.length < 250
              ? out.imports.find((imp: string) => imp.toLowerCase().includes(bootNeedle))
              : undefined;
          files[code] = payload ? [base + out.fileName, base + payload] : base + out.fileName;
        }
        return html.replace(LOCALE_FILES, JSON.stringify(files));
      },
    },
  };
}
