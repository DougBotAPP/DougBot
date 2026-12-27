import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";
import type { UserConfig } from "vite";
import viteConfig from "../vite.config";

const WEB_ROOT = join(import.meta.dir, "..");
const SRC_DIR = join(WEB_ROOT, "src");

function findNamedJsonImports(source: string): string[] {
  const hits: string[] = [];
  const staticRe =
    /(?:^|[;\n])\s*(import|export)\s+(?!type\b)(?:(\*)|(?:[\w$]+\s*,\s*)?\{([^}]*)\})\s*from\s*["']([^"']+\.json(?:[?#][^"']*)?)["']/gm;
  for (const match of source.matchAll(staticRe)) {
    const [, kind, star, bindings, specifier] = match;
    if (star) {
      hits.push(`${kind} * from "${specifier}"`);
      continue;
    }
    const named = (bindings ?? "")
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0 && !part.startsWith("type "))
      .map((part) => part.split(/\s+as\s+/)[0]?.trim() ?? "")
      .filter((name) => name.length > 0 && name !== "default");
    if (named.length > 0) {
      hits.push(`${kind} { ${named.join(", ")} } from "${specifier}"`);
    }
  }
  return hits;
}

describe("Vite JSON stringify configuration", () => {
  test("apps/web/vite.config.ts sets json: { namedExports: false, stringify: true }", () => {
    const config = viteConfig as UserConfig;
    expect(config.json).toEqual({ namedExports: false, stringify: true });
  });

  test("findNamedJsonImports flags named and star JSON imports while allowing default and type-only imports", () => {
    expect(findNamedJsonImports('import locale from "./es.json";')).toEqual([]);
    expect(findNamedJsonImports('import type { Foo } from "./es.json";')).toEqual([]);
    expect(findNamedJsonImports('import { type Foo, default as locale } from "./es.json";')).toEqual([]);
    expect(findNamedJsonImports('import { title } from "./es.json";')).toEqual(['import { title } from "./es.json"']);
    expect(findNamedJsonImports('import locale, {\n  title,\n  subtitle as sub,\n} from "./es.json";')).toEqual([
      'import { title, subtitle } from "./es.json"',
    ]);
    expect(findNamedJsonImports('export { title } from "./es.json";')).toEqual(['export { title } from "./es.json"']);
    expect(findNamedJsonImports('export * from "./es.json";')).toEqual(['export * from "./es.json"']);
  });

  test("apps/web/src contains zero named imports from .json files", () => {
    const violations: string[] = [];
    for (const relPath of new Glob("**/*.{ts,tsx,js,jsx,mts,mjs}").scanSync({ cwd: SRC_DIR })) {
      const source = readFileSync(join(SRC_DIR, relPath), "utf8");
      for (const hit of findNamedJsonImports(source)) {
        violations.push(`apps/web/src/${relPath}: ${hit}`);
      }
    }
    expect(violations).toEqual([]);
  });
});
