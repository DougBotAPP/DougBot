import { basename, join } from "node:path";
import { build } from "vite";

const WEB = join(import.meta.dir, "..");
const MAX_CACHE = 64;

const sheetCache = new Map<string, Promise<string>>();

function buildOneSheet(input: string): Promise<string> {
  const cached = sheetCache.get(input);
  if (cached) return cached;
  const pending = (async () => {
    const out = await build({
      configFile: false,
      logLevel: "silent",
      root: WEB,
      build: {
        write: false,
        rollupOptions: { input: join(WEB, input) },
      },
    });
    return (Array.isArray(out) ? out : [out])
      .flatMap((o) => ("output" in o ? o.output : []))
      .flatMap((o) => (o.type === "asset" && o.fileName.endsWith(".css") ? [String(o.source)] : []))
      .join("\n");
  })().catch((err) => {
    sheetCache.delete(input);
    throw err;
  });
  sheetCache.set(input, pending);
  return pending;
}

/**
 * Stylesheets as the production build writes them: Vite's own CSS pipeline (its minifier and targets). The app's
 * own unless `inputs` names others (paths under apps/web, a page's or a component's), built together.
 */
export async function builtCss(...inputs: string[]) {
  const list = (inputs.length ? [...inputs] : ["src/styles.css"]).sort((a, b) =>
    basename(a).localeCompare(basename(b)),
  );
  const parts = await Promise.all(list.map(buildOneSheet));
  return parts.join("\n");
}

const stripComments = (css: string) => (css.includes("/*") ? css.replace(/\/\*[\s\S]*?\*\//g, "") : css);

function stripAtRules(text: string): string {
  const chunks: string[] = [];
  let seg = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) !== 64 /* @ */) continue;
    if (i > seg) chunks.push(text.slice(seg, i));
    const open = text.indexOf("{", i);
    const semi = text.indexOf(";", i);
    if (open < 0 || (semi >= 0 && semi < open)) {
      i = semi < 0 ? text.length : semi;
      seg = i + 1;
      continue;
    }
    let depth = 0;
    let end = open;
    for (; end < text.length; end++) {
      const ch = text.charCodeAt(end);
      if (ch === 123 /* { */) depth++;
      else if (ch === 125 /* } */ && --depth === 0) break;
    }
    if (/^@layer\b/.test(text.slice(i, open))) chunks.push(stripAtRules(text.slice(open + 1, end)));
    i = end;
    seg = end + 1;
  }
  if (seg < text.length) chunks.push(text.slice(seg));
  return chunks.join("");
}

const topLevelCache = new Map<string, string>();

/**
 * A stylesheet without its comments and its at-rule blocks (`@media`, `@supports`…): what applies at every width. A
 * cascade layer's block (`@layer base { … }`: the kit and the app's base sheets) applies at every width, so it keeps
 * what applies at every width inside it.
 */
export function topLevel(css: string) {
  const hit = topLevelCache.get(css);
  if (hit !== undefined) return hit;
  const out = stripAtRules(stripComments(css));
  if (topLevelCache.size >= MAX_CACHE) topLevelCache.clear();
  topLevelCache.set(css, out);
  return out;
}

/** A block's condition as the minifier writes it: `(max-width: 720px)` as `(width<=720px)`, spaces out. */
const condition = (query: string) =>
  query
    .replace(/\(\s*max-(width|height)\s*:\s*([\d.]+px)\s*\)/g, "($1<=$2)")
    .replace(/\(\s*min-(width|height)\s*:\s*([\d.]+px)\s*\)/g, "($1>=$2)")
    .replace(/\s+/g, "")
    .toLowerCase();

/**
 * The rules of every block opened as `block` (`@media (max-width: 720px)`, `@supports (…)`), however its condition is
 * written, as one sheet.
 */
export function atRule(css: string, block: string) {
  const text = stripComments(css);
  const name = block.match(/^@[\w-]+/)?.[0] ?? "@media";
  const wanted = condition(block.slice(name.length));
  const chunks: string[] = [];
  for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + 1)) {
    const open = text.indexOf("{", at);
    if (condition(text.slice(at + name.length, open)) !== wanted) continue;
    let depth = 0;
    let end = open;
    for (; end < text.length; end++) {
      const ch = text.charCodeAt(end);
      if (ch === 123 /* { */) depth++;
      else if (ch === 125 /* } */ && --depth === 0) break;
    }
    chunks.push(`${text.slice(open + 1, end)}\n`);
  }
  return chunks.join("");
}

/** A selector as the minifier writes it: spaces and quotes out, `::before` as `:before`. */
const normal = (selector: string) =>
  selector
    .replace(/\s*([>+~,()])\s*/g, "$1")
    .replace(/="([^"]*)"/g, "=$1")
    .replace(/::(before|after)\b/g, ":$1")
    .replace(/\s+/g, " ")
    .trim();

type Declaration = readonly [string, string];
type ParsedRule = { selectors: string[]; declarations: Declaration[] };
type RulesEntry = { list: ParsedRule[]; bySelector: Map<string, Declaration[]> };

const rulesCache = new Map<string, RulesEntry>();

function parsedOf(css: string): RulesEntry {
  const hit = rulesCache.get(css);
  if (hit) return hit;
  const clean = stripComments(css);
  const list: ParsedRule[] = [];
  const bySelector = new Map<string, Declaration[]>();
  const re = /([^{}]+)\{([^{}]*)\}/g;
  for (let m = re.exec(clean); m !== null; m = re.exec(clean)) {
    const selectors = splitList(normal(m[1] ?? ""));
    const body = m[2] ?? "";
    const decls: Declaration[] = [];
    for (const raw of body.split(";")) {
      const d = raw.trim();
      if (!d) continue;
      const colon = d.indexOf(":");
      decls.push([d.slice(0, colon).trim(), d.slice(colon + 1).trim()] as const);
    }
    list.push({ selectors, declarations: decls });
    if (decls.length > 0) {
      const seenSel = new Set<string>();
      for (const s of selectors) {
        if (seenSel.has(s)) continue;
        seenSel.add(s);
        let arr = bySelector.get(s);
        if (!arr) {
          arr = [];
          bySelector.set(s, arr);
        }
        for (const pair of decls) arr.push(pair);
      }
    }
  }
  if (rulesCache.size >= MAX_CACHE) rulesCache.clear();
  const entry: RulesEntry = { list, bySelector };
  rulesCache.set(css, entry);
  return entry;
}

/** Every rule, in order (an at-rule block's too), as its selectors, normalised, and its [property, value] pairs. */
export function rules(css: string) {
  return parsedOf(css).list.slice();
}

/** The declarations of every rule whose selector list holds `selector`, in order, as [property, value]. */
export function declarations(css: string, selector: string) {
  const found = parsedOf(css).bySelector.get(normal(selector));
  return found ? found.slice() : [];
}

/** A selector list's selectors, split on its top-level commas only (`:is(a, b)` stays one). */
function splitList(list: string) {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < list.length; i++) {
    const c = list.charCodeAt(i);
    if (c === 40 /* ( */) depth++;
    else if (c === 41 /* ) */) depth--;
    else if (c === 44 /* , */ && depth === 0) {
      out.push(list.slice(start, i));
      start = i + 1;
    }
  }
  out.push(list.slice(start));
  return out;
}
