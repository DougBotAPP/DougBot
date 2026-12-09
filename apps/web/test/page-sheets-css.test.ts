import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

/*
 * A page's stylesheet loads with its page alone: a piece of a page drawn somewhere else (the model's mark under a
 * generated picture in the chat, from Mídia) finds no rule there and draws at its file's size (the owner saw the Zim
 * mark fill the conversation, 8 December 2026). So every module under `src/pages/` imported from outside its own page
 * finds each of its classes in a sheet that is always there (outside `src/pages/`) or in one it imports itself.
 */
const SRC = resolve(import.meta.dir, "../src");

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });

const files = walk(SRC);
const sources = files.filter((f) => /\.tsx?$/.test(f));
// The kit's sheets load with the app: they count as always there.
const sheets = [...files, ...walk(resolve(SRC, "../../../packages/ui/src"))].filter((f) => f.endsWith(".css"));

/** The classes a sheet defines a rule for. */
const defined = new Map<string, Set<string>>();
for (const sheet of sheets) {
  const css = readFileSync(sheet, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  for (const m of css.matchAll(/\.(-?[a-zA-Z_][\w-]*)/g)) {
    const name = m[1] as string;
    if (!defined.has(name)) defined.set(name, new Set());
    defined.get(name)?.add(sheet);
  }
}

/** The page a file belongs to: its first folder or file name under `src/pages/` (`media`, `MediaPage`, …). */
const pageOf = (file: string) => {
  const rel = relative(join(SRC, "pages"), file);
  if (rel.startsWith("..")) return null;
  const first = rel.split("/")[0] as string;
  return first
    .replace(/\.(tsx?|css)$/, "")
    .toLowerCase()
    .replace(/page$/, "");
};

const resolveImport = (from: string, spec: string) => {
  const base = spec.startsWith("@/") ? join(SRC, spec.slice(2)) : resolve(dirname(from), spec);
  for (const ext of ["", ".tsx", ".ts", "/index.tsx", "/index.ts"]) {
    const path = base + ext;
    if (files.includes(path) && /\.tsx?$/.test(path)) return path;
  }
  return null;
};

/** What a module imports: other modules and its sheets (a sheet's own `@import`s too). */
const importsOf = new Map<string, { modules: string[]; sheets: string[] }>();
for (const file of sources) {
  const text = readFileSync(file, "utf8");
  const modules: string[] = [];
  for (const m of text.matchAll(/(?:from|import)\s+"((?:@\/|\.)[^"]+)"/g)) {
    const target = resolveImport(file, m[1] as string);
    if (target) modules.push(target);
  }
  const sheetsHere = [...text.matchAll(/import\s+"((?:@\/|\.)[^"]+\.css)"/g)].map((m) => {
    const spec = m[1] as string;
    return spec.startsWith("@/") ? join(SRC, spec.slice(2)) : resolve(dirname(file), spec);
  });
  importsOf.set(file, { modules, sheets: sheetsHere });
}
const sheetImports = (sheet: string): string[] => {
  let css = "";
  try {
    css = readFileSync(sheet, "utf8");
  } catch {
    return [];
  }
  return [...css.matchAll(/@import\s+(?:url\()?"(\.[^"]+\.css)"/g)].map((m) => resolve(dirname(sheet), m[1] as string));
};

/** Every sheet that loads whenever a module does: its own, and those of everything it imports. */
const sheetsWith = (module: string) => {
  const seen = new Set<string>();
  const out = new Set<string>();
  const stack = [module];
  while (stack.length) {
    const file = stack.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    const own = importsOf.get(file);
    if (!own) continue;
    const pending = [...own.sheets];
    while (pending.length) {
      const sheet = pending.pop() as string;
      if (out.has(sheet)) continue;
      out.add(sheet);
      pending.push(...sheetImports(sheet));
    }
    stack.push(...own.modules);
  }
  return out;
};

const literalClasses = (text: string) =>
  [...text.matchAll(/className=(?:"([^"]+)"|\{`([^`$]+))/g)].flatMap((m) =>
    (m[1] ?? m[2] ?? "").split(/\s+/).filter((c) => /^[a-z][\w-]*$/.test(c)),
  );

const isRoute = (file: string) => !relative(join(SRC, "routes"), file).startsWith("..");
const importersOf = new Map<string, string[]>();
for (const [file, own] of importsOf)
  for (const target of own.modules) importersOf.set(target, [...(importersOf.get(target) ?? []), file]);

/**
 * Whether a sheet is surely loaded whenever a module draws: one it or what it imports brings, or one every module that
 * imports it surely has (a route loads its page and stops the climb).
 */
const surely = (file: string, sheet: string, path = new Set<string>()): boolean => {
  if (sheetsWith(file).has(sheet)) return true;
  if (isRoute(file) || path.has(file)) return false;
  const above = importersOf.get(file) ?? [];
  if (above.length === 0) return false;
  const next = new Set(path).add(file);
  return above.every((importer) => surely(importer, sheet, next));
};

test("a page's piece drawn outside its page brings the sheet its classes live in", () => {
  const missing = new Set<string>();
  for (const module of sources) {
    if (pageOf(module) === null) continue;
    for (const name of new Set(literalClasses(readFileSync(module, "utf8")))) {
      const where = defined.get(name);
      if (!where) continue;
      if ([...where].some((sheet) => pageOf(sheet) === null || surely(module, sheet))) continue;
      const places = [...where].map((sheet) => relative(SRC, sheet)).join(", ");
      missing.add(`${relative(SRC, module)} .${name} (only in ${places})`);
    }
  }
  expect([...missing]).toEqual([]);
});
