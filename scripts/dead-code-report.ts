/**
 * Dead code and dead CSS, found statically so the stylesheets and the front-end packages stay lean.
 *
 *   bun scripts/dead-code-report.ts            the report as JSON (CSS rules, orphan modules, unused exports, inventory)
 *   bun scripts/dead-code-report.ts --fix-css  also deletes the dead rules and the earlier copy of identical rules
 *                                              in every front-end stylesheet
 *
 * A class is dead when no file of code (apps, packages, scripts, clients; stylesheets left out) names it as a word,
 * no class a template literal or a string concatenation can build matches it, and no library draws it. Whatever a
 * dynamic piece could build is `dynamic`, never deleted; a library's own class is `library`. A rule is dead when
 * every selector of its list has a dead class outside parentheses; a selector list loses only its dead selectors.
 * Of two identical rules (same selector, body, file and at-rule context) the earlier one never wins, so it goes.
 * A module is an orphan when nothing imports it, it is no entry (package exports, HTML pages, routes, configs) and
 * no file names it in a string; an export is dead when no other file names it and its own module doesn't use it.
 * `dead-code-report.test.ts` holds every front-end stylesheet, the front-end's orphan modules and dead exports at zero.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");

/** Front-end source folders held at zero orphan modules. */
export const FRONT_END = ["apps/web/src/", "packages/ui/src/", "packages/client/src/", "apps/desktop/src/"];

/** Folders whose files count as users of a class, a module or an export. */
const USER_ROOTS = ["apps/", "packages/", "scripts/", "clients/"];

const CODE = /\.(tsx?|jsx?|mjs|cjs|html|json|svg)$/;
const SCRIPT = /\.(tsx?|jsx?|mjs|cjs)$/;
const SKIPPED = /(^|\/)(node_modules|dist|out|release|build)\//;

/** This report and its test name made-up classes; they never keep a real one alive. */
const SELF = new Set(["scripts/dead-code-report.ts", "scripts/dead-code-report.test.ts"]);

/** Classes a library puts on its own elements (ProseMirror, CodeMirror, noVNC, Yjs cursors, the browser's own). */
export const LIBRARY_CLASSES: RegExp[] = [/^ProseMirror/, /^cm-/, /^yRemote/, /^collaboration-cursor/, /^noVNC/];

// ---------------------------------------------------------------------------------------------------------------
// CSS

export type CssNode =
  | { kind: "rule"; selector: string; start: number; end: number; selStart: number; children: CssNode[] }
  | { kind: "at"; name: string; prelude: string; start: number; end: number; children: CssNode[] | null }
  | { kind: "comment"; start: number; end: number };

/**
 * A stylesheet as a tree of rules, at-rules and comments with their offsets (`end` exclusive, after `}` or `;`).
 * Nested rules (`& .x { }`) are children of their rule; declarations are not kept.
 */
export function parseCss(text: string): CssNode[] {
  let i = 0;
  const skipString = (q: string) => {
    i++;
    while (i < text.length && text[i] !== q) i += text[i] === "\\" ? 2 : 1;
    i++;
  };
  const block = (): CssNode[] => {
    const nodes: CssNode[] = [];
    let start = -1;
    while (i < text.length) {
      const c = text[i] as string;
      if (c === "/" && text[i + 1] === "*") {
        const end = text.indexOf("*/", i + 2);
        const stop = end < 0 ? text.length : end + 2;
        if (start < 0) nodes.push({ kind: "comment", start: i, end: stop });
        i = stop;
        continue;
      }
      if (c === "}") return nodes;
      if (/\s/.test(c)) {
        i++;
        continue;
      }
      if (start < 0) start = i;
      if (c === '"' || c === "'") {
        skipString(c);
        continue;
      }
      if (c === "(") {
        let depth = 0;
        while (i < text.length) {
          const d = text[i];
          if (d === '"' || d === "'") {
            skipString(d);
            continue;
          }
          if (d === "(") depth++;
          if (d === ")" && --depth === 0) break;
          i++;
        }
        i++;
        continue;
      }
      if (c === ";") {
        // A declaration (inside a nested rule's parent) or a statement at-rule like `@import x;`.
        const head = text.slice(start, i).trim();
        if (head.startsWith("@")) {
          const name = /^@([\w-]+)/.exec(head)?.[1] ?? "";
          nodes.push({
            kind: "at",
            name,
            prelude: head.slice(name.length + 1).trim(),
            start,
            end: i + 1,
            children: null,
          });
        }
        start = -1;
        i++;
        continue;
      }
      if (c === "{") {
        const head = text.slice(start, i).trim();
        i++;
        if (head.startsWith("@")) {
          const name = /^@([\w-]+)/.exec(head)?.[1] ?? "";
          let children: CssNode[] = [];
          if (/^(-[\w]+-)?keyframes$|^(font-face|property|page|counter-style)$/.test(name)) skipBlock();
          else children = block();
          i++;
          nodes.push({ kind: "at", name, prelude: head.slice(name.length + 1).trim(), start, end: i, children });
        } else {
          const children = block();
          i++;
          nodes.push({ kind: "rule", selector: head, start, end: i, selStart: start, children });
        }
        start = -1;
        continue;
      }
      i++;
    }
    return nodes;
  };
  const skipBlock = () => {
    let depth = 1;
    while (i < text.length && depth > 0) {
      const c = text[i];
      if (c === '"' || c === "'") {
        skipString(c);
        continue;
      }
      if (c === "/" && text[i + 1] === "*") {
        const end = text.indexOf("*/", i + 2);
        i = end < 0 ? text.length : end + 2;
        continue;
      }
      if (c === "{") depth++;
      if (c === "}") depth--;
      if (depth > 0) i++;
    }
  };
  return block();
}

/** The selectors of a list, split on the commas outside parentheses and brackets, with offsets into `selector`. */
export function splitSelectors(selector: string): { text: string; start: number; end: number }[] {
  const out: { text: string; start: number; end: number }[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i <= selector.length; i++) {
    const c = selector[i];
    if (c === "(" || c === "[") depth++;
    if (c === ")" || c === "]") depth--;
    if (i === selector.length || (c === "," && depth === 0)) {
      out.push({ text: selector.slice(from, i).trim(), start: from, end: i });
      from = i + 1;
    }
  }
  return out;
}

/** The classes a selector requires: outside every parenthesis (so `:not(.x)` and `:is(.x, .y)` require nothing). */
export function requiredClasses(selector: string): string[] {
  let flat = "";
  let depth = 0;
  for (const c of selector.replace(/\[[^\]]*\]/g, "")) {
    if (c === "(") depth++;
    if (depth === 0) flat += c;
    if (c === ")") depth--;
  }
  return [...flat.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)].map((m) => m[1] as string);
}

// ---------------------------------------------------------------------------------------------------------------
// Who uses what

export type SourceFile = { path: string; text: string };

export type Usage = {
  /** Every word of every code file, and the files it appears in. */
  words: Map<string, Set<string>>;
  /** Patterns of the classes template literals and string concatenations can build. */
  built: RegExp[];
  /** Separators a template joins two holes with (`${block}--${modifier}`). */
  pairs: string[];
  /** Every word of every file, stylesheets included (for keyframe names), and the files it appears in. */
  anyWords: Map<string, Set<string>>;
};

const WORD = /[A-Za-z0-9_$-]+/g;

/** The repository's tracked files under `roots`, read once. */
export function readSources(roots = USER_ROOTS): SourceFile[] {
  const listed = Bun.spawnSync(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard", ...roots], {
    cwd: ROOT,
  });
  const files: SourceFile[] = [];
  for (const path of listed.stdout.toString().split("\0")) {
    if (!path || SKIPPED.test(path) || !(CODE.test(path) || path.endsWith(".css"))) continue;
    const full = join(ROOT, path);
    if (!existsSync(full)) continue;
    files.push({ path, text: readFileSync(full, "utf8") });
  }
  return files;
}

/**
 * The class-like pieces a script can build at run time: each chunk of a template literal that mixes text and holes
 * (`chip--${tone}`, `${base}__icon`) and each string glued to a value (`"chip--" + tone`), as an anchored pattern.
 */
export function builtClasses(text: string): string[] {
  const out: string[] = [];
  const piece = "[A-Za-z0-9_-]*";
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Template literals: a small lexer, so comments and other strings never open one.
  let i = 0;
  const templates: string[] = [];
  const stack: number[] = [];
  let current: string[] = [];
  const currentStack: string[][] = [];
  while (i < text.length) {
    const c = text[i] as string;
    const inTemplate = stack.length > 0 && stack[stack.length - 1] === 0;
    if (inTemplate) {
      if (c === "\\") {
        current.push("x");
        i += 2;
        continue;
      }
      if (c === "`") {
        templates.push(current.join(""));
        stack.pop();
        current = currentStack.pop() ?? [];
        i++;
        continue;
      }
      if (c === "$" && text[i + 1] === "{") {
        current.push("\u0000");
        stack.push(1);
        i += 2;
        continue;
      }
      current.push(c);
      i++;
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      const end = text.indexOf("\n", i);
      i = end < 0 ? text.length : end;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 2;
      continue;
    }
    if (c === '"' || c === "'") {
      i++;
      while (i < text.length && text[i] !== c && text[i] !== "\n") i += text[i] === "\\" ? 2 : 1;
      i++;
      continue;
    }
    if (c === "`") {
      currentStack.push(current);
      current = [];
      stack.push(0);
      i++;
      continue;
    }
    if (stack.length > 0) {
      if (c === "{") stack[stack.length - 1] = (stack[stack.length - 1] as number) + 1;
      if (c === "}") {
        const depth = (stack[stack.length - 1] as number) - 1;
        if (depth === 0) {
          stack.pop();
          i++;
          continue;
        }
        stack[stack.length - 1] = depth;
      }
    }
    i++;
  }
  for (const template of templates) {
    for (const chunk of template.split(/[\s"'`,;:()<>=]+/)) {
      if (!chunk.includes("\u0000")) continue;
      const parts = chunk.split("\u0000");
      if (!parts.every((p) => /^[A-Za-z0-9_-]*$/.test(p))) continue;
      const last = parts.length - 1;
      // Each piece of text a hole touches must meet it at a separator (`chip--${x}`, `${x}__icon`); a piece glued to
      // a hole (`M${x}`, `${n}px`) builds no class name.
      const joined = parts.every(
        (p, i) => p === "" || ((i === last || /[-_]$/.test(p)) && (i === 0 || /^[-_]/.test(p))),
      );
      if (!joined) continue;
      const letters = parts.join("").replace(/[-_]/g, "").length;
      if (letters >= 2) out.push(`^${parts.map(esc).join(piece)}$`);
      // `${block}--${modifier}`: any BEM pair, both halves named somewhere.
      else if (letters === 0 && parts.some((p) => p === "--" || p === "__")) out.push(`^PAIR${parts.join("")}`);
    }
  }
  // "chip--" + tone, 'class="chip chip--' + tone, tone + "--on"
  for (const m of text.matchAll(/(?<![A-Za-z0-9_-])([A-Za-z0-9_-]*[-_])["'`]\s*\+/g))
    out.push(`^${esc(m[1] as string)}${piece}$`);
  for (const m of text.matchAll(/\+\s*["'`]([-_][A-Za-z0-9_-]*)["'`]/g)) out.push(`^${piece}${esc(m[1] as string)}$`);
  return out;
}

/** Only the front-end's own code puts classes on the page; tests and the server build ids and keys. */
const buildsClasses = (path: string) =>
  SCRIPT.test(path) && FRONT_END.some((d) => path.startsWith(d)) && !/\.(test|spec)\.[jt]sx?$/.test(path);

function addTo(map: Map<string, Set<string>>, key: string, value: string) {
  const set = map.get(key);
  if (set) set.add(value);
  else map.set(key, new Set([value]));
}

export function usageOf(files: SourceFile[]): Usage {
  const words = new Map<string, Set<string>>();
  const built = new Set<string>();
  const anyWords = new Map<string, Set<string>>();
  for (const file of files) {
    if (SELF.has(file.path)) continue;
    const css = file.path.endsWith(".css");
    for (const m of file.text.matchAll(WORD)) {
      // `chip${on ? " is-on" : ""}` names the class `chip`: the `$` before the brace is the template's, not the word's.
      const word = m[0].endsWith("$") && file.text[(m.index ?? 0) + m[0].length] === "{" ? m[0].slice(0, -1) : m[0];
      if (!word) continue;
      addTo(anyWords, word, file.path);
      if (!css) addTo(words, word, file.path);
    }
    if (buildsClasses(file.path)) for (const p of builtClasses(file.text)) built.add(p);
  }
  const pairs = [...built].filter((p) => p.startsWith("^PAIR")).map((p) => p.slice("^PAIR".length));
  const patterns = [...built].filter((p) => !p.startsWith("^PAIR")).map((p) => new RegExp(p));
  return { words, built: patterns, pairs: [...new Set(pairs)], anyWords };
}

/** A class `${block}--${modifier}` or `${block}__${element}` could build: both halves are words some file names. */
function pairBuilt(name: string, usage: Usage): boolean {
  for (const sep of usage.pairs) {
    for (let at = name.indexOf(sep); at > 0; at = name.indexOf(sep, at + 1)) {
      if (usage.words.has(name.slice(0, at)) && usage.words.has(name.slice(at + sep.length))) return true;
    }
  }
  return false;
}

const IS_WORD_CHAR = new Uint8Array(128);
for (let c = 48; c <= 57; c++) IS_WORD_CHAR[c] = 1; // 0-9
for (let c = 65; c <= 90; c++) IS_WORD_CHAR[c] = 1; // A-Z
for (let c = 97; c <= 122; c++) IS_WORD_CHAR[c] = 1; // a-z
IS_WORD_CHAR[36] = 1; // $
IS_WORD_CHAR[45] = 1; // -
IS_WORD_CHAR[95] = 1; // _

function fnv1aAscii(word: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < word.length; i++) h = Math.imul(h ^ word.charCodeAt(i), 16777619) >>> 0;
  return h;
}

/**
 * Indexes only the target words `report()` actually queries into a flat open-addressed `Uint32Array` FNV-1a table,
 * scanning every source file via ASCII charCodes with zero `text.slice()` allocations unless matching a target slot.
 */
function indexedUsageOf(
  files: SourceFile[],
  targetWords: Set<string>,
  targetAnyWords: Set<string>,
  built: RegExp[],
  pairs: string[],
): Usage {
  const words = new Map<string, Set<string>>();
  const anyWords = new Map<string, Set<string>>();
  const targetList: string[] = [];
  const flagsList: number[] = [];
  const seenTarget = new Map<string, number>();
  for (const w of targetWords) {
    if (!w) continue;
    seenTarget.set(w, targetList.length);
    targetList.push(w);
    flagsList.push(1);
  }
  for (const w of targetAnyWords) {
    if (!w) continue;
    const existing = seenTarget.get(w);
    if (existing !== undefined) {
      flagsList[existing] = (flagsList[existing] as number) | 2;
    } else {
      seenTarget.set(w, targetList.length);
      targetList.push(w);
      flagsList.push(2);
    }
  }
  const count = targetList.length;
  if (count === 0) return { words, built, pairs, anyWords };

  let cap = 16;
  while (cap < count * 4) cap <<= 1;
  const mask = cap - 1;
  const slotIdx = new Uint32Array(cap);
  const slotHash = new Uint32Array(cap);
  const targetLen = new Uint32Array(count);
  const targetFlags = new Uint8Array(count);
  const targetWordSets: (Set<string> | null)[] = new Array(count).fill(null);
  const targetAnySets: (Set<string> | null)[] = new Array(count).fill(null);
  const lastWordFile = new Int32Array(count).fill(-1);
  const lastAnyFile = new Int32Array(count).fill(-1);

  for (let i = 0; i < count; i++) {
    const w = targetList[i] as string;
    const h = fnv1aAscii(w);
    targetLen[i] = w.length;
    targetFlags[i] = flagsList[i] as number;
    let slot = h & mask;
    while (slotIdx[slot] !== 0) slot = (slot + 1) & mask;
    slotIdx[slot] = i + 1;
    slotHash[slot] = h;
  }

  const hasAnyTargets = targetAnyWords.size > 0;
  for (let fileIdx = 0; fileIdx < files.length; fileIdx++) {
    const file = files[fileIdx] as SourceFile;
    if (SELF.has(file.path)) continue;
    const css = file.path.endsWith(".css");
    if (css && !hasAnyTargets) continue;
    const text = file.text;
    const n = text.length;
    let i = 0;
    while (i < n) {
      let c = text.charCodeAt(i);
      if (c >= 128 || IS_WORD_CHAR[c] === 0) {
        i++;
        continue;
      }
      const start = i;
      let h = 0x811c9dc5;
      let prevH = h;
      while (i < n) {
        c = text.charCodeAt(i);
        if (c >= 128 || IS_WORD_CHAR[c] === 0) break;
        prevH = h;
        h = Math.imul(h ^ c, 16777619) >>> 0;
        i++;
      }
      let end = i;
      // `chip${on ? " is-on" : ""}` names the class `chip`: the `$` before the brace is the template's, not the word's.
      if (end > start && text.charCodeAt(end - 1) === 36 && end < n && text.charCodeAt(end) === 123) {
        end--;
        h = prevH;
      }
      const len = end - start;
      if (len === 0) continue;
      let slot = h & mask;
      while (true) {
        const idx = slotIdx[slot] as number;
        if (idx === 0) break;
        const ti = idx - 1;
        if (slotHash[slot] === h && targetLen[ti] === len) {
          const target = targetList[ti] as string;
          let eq = true;
          for (let k = 0; k < len; k++) {
            if (text.charCodeAt(start + k) !== target.charCodeAt(k)) {
              eq = false;
              break;
            }
          }
          if (eq) {
            const flags = targetFlags[ti] as number;
            if ((flags & 2) !== 0 && lastAnyFile[ti] !== fileIdx) {
              lastAnyFile[ti] = fileIdx;
              let s = targetAnySets[ti];
              if (!s) {
                s = new Set<string>();
                targetAnySets[ti] = s;
                anyWords.set(target, s);
              }
              s.add(file.path);
            }
            if (!css && (flags & 1) !== 0 && lastWordFile[ti] !== fileIdx) {
              lastWordFile[ti] = fileIdx;
              let s = targetWordSets[ti];
              if (!s) {
                s = new Set<string>();
                targetWordSets[ti] = s;
                words.set(target, s);
              }
              s.add(file.path);
            }
            break;
          }
        }
        slot = (slot + 1) & mask;
      }
    }
  }
  return { words, built, pairs, anyWords };
}

export type ClassVerdict = "live" | "dead" | "dynamic" | "library";

const builtRegexCache = new WeakMap<RegExp[], RegExp | null>();

function combinedBuilt(patterns: RegExp[]): RegExp | null | undefined {
  if (patterns.length === 0) return null;
  if (builtRegexCache.has(patterns)) return builtRegexCache.get(patterns);
  if (!patterns.every((p) => p.flags === "")) return undefined;
  const combined = new RegExp(patterns.map((p) => `(?:${p.source})`).join("|"));
  builtRegexCache.set(patterns, combined);
  return combined;
}

export function classVerdict(name: string, usage: Usage, cache = new Map<string, ClassVerdict>()): ClassVerdict {
  const known = cache.get(name);
  if (known) return known;
  let verdict: ClassVerdict = "dead";
  if (usage.words.has(name)) verdict = "live";
  else if (LIBRARY_CLASSES.some((p) => p.test(name))) verdict = "library";
  else {
    const combined = combinedBuilt(usage.built);
    const matchesBuilt = combined === undefined ? usage.built.some((p) => p.test(name)) : Boolean(combined?.test(name));
    if (matchesBuilt || pairBuilt(name, usage)) verdict = "dynamic";
  }
  cache.set(name, verdict);
  return verdict;
}

// ---------------------------------------------------------------------------------------------------------------
// Dead rules

export type DeadSelector = { file: string; line: number; selector: string; dead: string[] };
export type CssFinding = {
  /** Selectors that can match nothing (a dead class outside parentheses). */
  dead: DeadSelector[];
  /** Selectors whose only missing classes a script may build: kept, listed for a person to decide. */
  dynamic: DeadSelector[];
  /** Keyframes no file names. */
  deadKeyframes: { file: string; line: number; name: string }[];
  /** Earlier copies of identical rules in the same context. */
  duplicates: { file: string; line: number; selector: string }[];
};

type Edit = { start: number; end: number; text: string };

function lineIndex(text: string): number[] {
  const newlines: number[] = [];
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) newlines.push(at);
  return newlines;
}

function lineAt(newlines: number[], offset: number): number {
  let lo = 0;
  let hi = newlines.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((newlines[mid] as number) < offset) lo = mid + 1;
    else hi = mid;
  }
  return lo + 1;
}

function countLines(text: string, start = 0, end = text.length): number {
  let n = 1;
  for (let at = text.indexOf("\n", start); at >= 0 && at < end; at = text.indexOf("\n", at + 1)) n++;
  return n;
}

function countOccurrences(text: string, needle: string): number {
  if (!needle) return Math.max(0, text.length - 1);
  let n = 0;
  for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length)) n++;
  return n;
}

const squash = (s: string) =>
  s
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\s+/g, " ")
    .trim();

/** What is dead in one stylesheet, and the edits that take it out. */
export function cssFindings(
  file: string,
  text: string,
  usage: Usage,
  preParsed?: CssNode[],
): CssFinding & { edits: Edit[] } {
  const tree = preParsed ?? parseCss(text);
  const newlines = lineIndex(text);
  const cache = new Map<string, ClassVerdict>();
  const finding: CssFinding & { edits: Edit[] } = {
    dead: [],
    dynamic: [],
    deadKeyframes: [],
    duplicates: [],
    edits: [],
  };
  const removed = new Set<CssNode>();
  const seen = new Map<string, CssNode>();

  const visit = (nodes: CssNode[], context: string) => {
    for (const node of nodes) {
      if (node.kind === "comment") continue;
      if (node.kind === "at") {
        if (/keyframes$/.test(node.name)) {
          const name = node.prelude.trim();
          const uses = countOccurrences(text, name);
          const elsewhere = [...(usage.anyWords.get(name) ?? [])].some((p) => p !== file);
          if (uses <= 1 && !elsewhere) {
            finding.deadKeyframes.push({ file, line: lineAt(newlines, node.start), name });
            removed.add(node);
          }
          continue;
        }
        if (node.children) visit(node.children, `${context}@${node.name} ${squash(node.prelude)}{`);
        continue;
      }
      const selectors = splitSelectors(node.selector);
      const verdicts = selectors.map((s) => {
        const classes = requiredClasses(s.text).map((c) => [c, classVerdict(c, usage, cache)] as const);
        return {
          ...s,
          dead: classes.filter(([, v]) => v === "dead").map(([c]) => c),
          dynamic: classes.filter(([, v]) => v === "dynamic").map(([c]) => c),
        };
      });
      const line = lineAt(newlines, node.start);
      for (const v of verdicts) {
        if (v.dead.length) finding.dead.push({ file, line, selector: v.text, dead: v.dead });
        else if (v.dynamic.length) finding.dynamic.push({ file, line, selector: v.text, dead: v.dynamic });
      }
      const alive = verdicts.filter((v) => !v.dead.length);
      if (!alive.length) {
        removed.add(node);
        continue;
      }
      if (alive.length < verdicts.length) {
        // Keep the live selectors, one per line as the formatter writes them.
        const indent = /[ \t]*$/.exec(text.slice(text.lastIndexOf("\n", node.start) + 1, node.start))?.[0] ?? "";
        finding.edits.push({
          start: node.start,
          end: node.start + node.selector.length,
          text: alive.map((v) => v.text).join(`,\n${indent}`),
        });
      }
      const squashedSel = squash(node.selector);
      const key = `${context}${squashedSel}{${squash(text.slice(node.start + node.selector.length, node.end))}`;
      const earlier = seen.get(key);
      if (earlier && !removed.has(earlier)) {
        finding.duplicates.push({ file, line: lineAt(newlines, earlier.start), selector: squashedSel });
        removed.add(earlier);
      }
      seen.set(key, node);
      visit(node.children, `${context}${squashedSel}{`);
    }
  };
  visit(tree, "");

  // Whole nodes out, with a comment heading a group (nodes between blank lines) that loses all its rules,
  // and at-rules left empty.
  const takeOut = (nodes: CssNode[]): boolean => {
    let groupComments: CssNode[] = [];
    let groupNodes: CssNode[] = [];
    let groupAllGone = true;
    const closeGroup = () => {
      if (groupNodes.length && groupAllGone) for (const c of groupComments) removed.add(c);
      groupComments = [];
      groupNodes = [];
      groupAllGone = true;
    };
    let last = -1;
    for (const node of nodes) {
      if (last >= 0 && /\n[ \t]*\n/.test(text.slice(last, node.start))) closeGroup();
      last = node.end;
      if (node.kind === "comment") {
        if (!groupNodes.length) groupComments.push(node);
        continue;
      }
      if (node.kind === "at" && node.children && node.children.length && !removed.has(node)) {
        if (takeOut(node.children)) removed.add(node);
      } else if (node.kind === "rule" && !removed.has(node) && node.children.length) {
        takeOut(node.children);
      }
      groupNodes.push(node);
      if (!removed.has(node)) groupAllGone = false;
    }
    closeGroup();
    // A comment written right above a node (no blank line between) speaks of it, and goes with it.
    for (let k = nodes.length - 2; k >= 0; k--) {
      const node = nodes[k] as CssNode;
      const next = nodes[k + 1] as CssNode;
      if (node.kind === "comment" && removed.has(next) && !/\n[ \t]*\n/.test(text.slice(node.end, next.start))) {
        removed.add(node);
      }
    }
    const real = nodes.filter((n) => n.kind !== "comment");
    return real.length > 0 && real.every((n) => removed.has(n));
  };
  takeOut(tree);

  const sortedRemoved = [...removed].sort((a, b) => a.start - b.start || b.end - a.end);
  const outer: CssNode[] = [];
  let maxEnd = -1;
  for (const node of sortedRemoved) {
    if (node.end <= maxEnd) continue;
    outer.push(node);
    maxEnd = node.end;
  }
  const outerEdits: Edit[] = [];
  for (const node of outer) {
    // The node with its own line: the indentation before it and the line break after it.
    let start = node.start;
    while (start > 0 && (text[start - 1] === " " || text[start - 1] === "\t")) start--;
    let end = node.end;
    while (end < text.length && (text[end] === " " || text[end] === "\t")) end++;
    if (text[end] === "\n") end++;
    outerEdits.push({ start, end, text: "" });
  }
  if (outerEdits.length) {
    if (finding.edits.length) {
      finding.edits = finding.edits.filter((e) => !outerEdits.some((o) => e.start >= o.start && e.end <= o.end));
    }
    finding.edits.push(...outerEdits);
  }
  return finding;
}

/** The stylesheet with the edits applied and the blank lines they leave behind folded. */
export function applyEdits(text: string, edits: Edit[]): string {
  let out = text;
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  }
  return out
    .replace(/\n{3,}/g, "\n\n")
    .replace(/\{\n\n/g, "{\n")
    .replace(/\n\n(\s*\})/g, "\n$1")
    .replace(/^\n+/, "");
}

// ---------------------------------------------------------------------------------------------------------------
// Modules

type Resolver = (from: string, spec: string) => string | null;

const EXTENSIONS = [".ts", ".tsx", ".js", ".mjs", ".jsx", ".d.ts", ".css", ".json"];

type PackageMeta = { path: string; dir: string; name?: string; exports?: unknown; main?: string };

function readPackages(pkgPaths: string[], fileByPath?: Map<string, SourceFile>): PackageMeta[] {
  const out: PackageMeta[] = [];
  for (const path of pkgPaths) {
    if (!path.endsWith("package.json") || path.split("/").length !== 3) continue;
    const raw = fileByPath?.get(path)?.text ?? readFileSync(join(ROOT, path), "utf8");
    const json = JSON.parse(raw) as { name?: string; exports?: unknown; main?: string };
    out.push({ path, dir: dirname(path), name: json.name, exports: json.exports, main: json.main });
  }
  return out;
}

function makeResolver(files: Set<string>, pkgMeta?: PackageMeta[], fileByPath?: Map<string, SourceFile>): Resolver {
  const packages = new Map<string, { dir: string; exports: unknown; main?: string }>();
  const list = pkgMeta ?? readPackages([...files], fileByPath);
  for (const pkg of list) {
    if (pkg.name) packages.set(pkg.name, { dir: pkg.dir, exports: pkg.exports, main: pkg.main });
  }
  const tryFile = (base: string): string | null => {
    const clean = base.replace(/^\.\//, "");
    if (files.has(clean)) return clean;
    const stem = clean.replace(/\.(js|mjs|jsx)$/, "");
    for (const ext of EXTENSIONS) if (files.has(stem + ext)) return stem + ext;
    for (const ext of EXTENSIONS) if (files.has(`${clean}/index${ext}`)) return `${clean}/index${ext}`;
    return null;
  };
  const target = (value: unknown): string | null => {
    if (typeof value === "string") return value;
    if (value && typeof value === "object") {
      const v = value as Record<string, unknown>;
      return target(v.import ?? v.default ?? v.browser ?? v.types);
    }
    return null;
  };
  return (from, spec) => {
    const bare = spec.split("?")[0] as string;
    if (bare.startsWith(".")) return tryFile(join(dirname(from), bare));
    if (bare.startsWith("/")) {
      const app = from.split("/").slice(0, 2).join("/");
      return tryFile(join(app, bare)) ?? tryFile(join(app, "public", bare));
    }
    if (bare.startsWith("@/")) {
      const app = from.split("/").slice(0, 2).join("/");
      return tryFile(join(app, "src", bare.slice(2)));
    }
    const parts = bare.split("/");
    const name = bare.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] as string);
    const pkg = packages.get(name);
    if (!pkg) return null;
    const sub = `.${bare.slice(name.length)}`;
    const exports = pkg.exports;
    if (exports && typeof exports === "object" && !Array.isArray(exports)) {
      const map = exports as Record<string, unknown>;
      const direct = target(map[sub]);
      if (direct) return tryFile(join(pkg.dir, direct));
      for (const [key, value] of Object.entries(map)) {
        if (!key.includes("*")) continue;
        const [head, tail] = key.split("*") as [string, string];
        if (sub.startsWith(head) && sub.endsWith(tail)) {
          const hole = sub.slice(head.length, sub.length - tail.length);
          const t = target(value);
          if (t) return tryFile(join(pkg.dir, t.replace("*", hole)));
        }
      }
      return null;
    }
    if (sub === ".") return tryFile(join(pkg.dir, pkg.main ?? (typeof exports === "string" ? exports : "index")));
    return tryFile(join(pkg.dir, sub));
  };
}

const CSS_IMPORT = /@import\s+(?:url\()?["']([^"']+)["']/g;
const HTML_IMPORT =
  /\bsrc=["']([^"']+\.(?:tsx?|jsx?|mjs))["']|\b(?:from|import)\s*["']([^"']+)["']|\bimport\s*\(\s*["'`]([^"'`$]+)["'`]|@import\s+(?:url\()?["']([^"']+)["']/g;
const SCRIPT_IMPORT =
  /\b(?:from|import)\s*["']([^"']+)["']|\bimport\s*\(\s*["'`]([^"'`$]+)["'`]|\b(?:require|mock\.module)\s*\(\s*["']([^"']+)["']|new URL\(\s*["']([^"']+)["']\s*,\s*import\.meta\.url|\bsrc=["']([^"']+\.(?:tsx?|jsx?|mjs))["']|@import\s+(?:url\()?["']([^"']+)["']/g;

/** Who imports whom, over every file read. */
export function importGraph(
  files: SourceFile[],
  pkgMeta?: PackageMeta[],
  fileByPath?: Map<string, SourceFile>,
): Map<string, Set<string>> {
  const paths = new Set(files.map((f) => f.path));
  const pkgs = pkgMeta ?? readPackages(listedPackageJsons(), fileByPath);
  for (const pkg of pkgs) paths.add(pkg.path);
  const resolver = makeResolver(paths, pkgs, fileByPath);
  const importedBy = new Map<string, Set<string>>();
  for (const file of files) {
    let pattern: RegExp | null = null;
    if (SCRIPT.test(file.path)) pattern = SCRIPT_IMPORT;
    else if (file.path.endsWith(".css")) pattern = CSS_IMPORT;
    else if (file.path.endsWith(".html")) pattern = HTML_IMPORT;
    if (!pattern) continue;
    for (const m of file.text.matchAll(pattern)) {
      const spec = (m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? m[6]) as string;
      const to = resolver(file.path, spec);
      if (!to || to === file.path) continue;
      addTo(importedBy, to, file.path);
    }
  }
  return importedBy;
}

function listedPackageJsons(): string[] {
  const listed = Bun.spawnSync(["git", "ls-files", "-z", "apps/*/package.json", "packages/*/package.json"], {
    cwd: ROOT,
  });
  return listed.stdout.toString().split("\0").filter(Boolean);
}

/** Files a tool loads by itself: package entries, route files, configs, HTML pages, declarations. */
function entries(files: SourceFile[], pkgMeta?: PackageMeta[], fileByPath?: Map<string, SourceFile>): Set<string> {
  const out = new Set<string>();
  const paths = new Set(files.map((f) => f.path));
  const pkgs = pkgMeta ?? readPackages(listedPackageJsons(), fileByPath);
  for (const pkg of pkgs) {
    const dir = pkg.dir;
    const walk = (v: unknown) => {
      if (typeof v === "string") {
        const p = join(dir, v).replace(/^\.\//, "");
        if (p.includes("*")) {
          const [head, tail] = p.split("*") as [string, string];
          for (const f of paths) if (f.startsWith(head) && f.endsWith(tail)) out.add(f);
        } else out.add(p);
      } else if (v && typeof v === "object") for (const x of Object.values(v)) walk(x);
    };
    walk(pkg.exports);
    if (pkg.main) walk(pkg.main);
  }
  for (const path of paths) {
    if (
      /\/routes\//.test(path) ||
      /(^|\/)[\w.-]+\.config\.[cm]?[jt]s$/.test(path) ||
      /\.d\.ts$/.test(path) ||
      /\.(test|spec)\.[jt]sx?$/.test(path) ||
      /\/(test|tests|eval|scripts|e2e|harness)\//.test(path) ||
      /\.html$/.test(path) ||
      /(^|\/)(main|start|preload|worker|sw|service-worker)\.[jt]sx?$/.test(path)
    )
      out.add(path);
  }
  return out;
}

export type ModuleFinding = { orphans: string[]; namedSomewhere: { file: string; by: string[] }[] };

/** Front-end modules nothing imports. One whose file name another file writes as a word is only listed. */
export function orphanModules(
  files: SourceFile[],
  usage: Usage,
  graph?: Map<string, Set<string>>,
  precomputed?: { entry: Set<string>; fileByPath: Map<string, SourceFile> },
): ModuleFinding {
  const fileByPath = precomputed?.fileByPath ?? new Map(files.map((f) => [f.path, f]));
  const pkgs = precomputed ? undefined : readPackages(listedPackageJsons(), fileByPath);
  const resolvedGraph = graph ?? importGraph(files, pkgs, fileByPath);
  const entry = precomputed?.entry ?? entries(files, pkgs, fileByPath);
  const orphans: string[] = [];
  const namedSomewhere: { file: string; by: string[] }[] = [];
  for (const file of files) {
    if (!FRONT_END.some((d) => file.path.startsWith(d))) continue;
    if (!(SCRIPT.test(file.path) || file.path.endsWith(".css"))) continue;
    if (entry.has(file.path) || resolvedGraph.has(file.path)) continue;
    // Its name as a path piece (`"./Profile"`, `profile.css`): a build step or a dynamic import may load it.
    const name = file.path.split("/").pop() as string;
    const stem = name.replace(/\.(d\.)?[^.]+$/, "");
    const esc = stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const piece = new RegExp(`/${esc}(\\.[\\w.]+)?["'\`]|\\b${esc}\\.(tsx?|jsx?|mjs|css)\\b`);
    const by = [...(usage.words.get(stem) ?? [])].filter(
      (p) => p !== file.path && piece.test(fileByPath.get(p)?.text ?? ""),
    );
    if (by.length) namedSomewhere.push({ file: file.path, by: by.slice(0, 5) });
    else orphans.push(file.path);
  }
  return { orphans: orphans.sort(), namedSomewhere };
}

export type ExportFinding = { file: string; line: number; name: string; usedInFile: boolean };

const EXPORTED =
  /^export\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:const|let|var|function\*?|class|type|interface|enum|abstract\s+class)\s+([A-Za-z_$][\w$]*)/gm;

/** Exports of front-end modules no other file names. `usedInFile`: the module still uses it itself. */
export function unusedExports(files: SourceFile[], usage: Usage): ExportFinding[] {
  const out: ExportFinding[] = [];
  for (const file of files) {
    if (!FRONT_END.some((d) => file.path.startsWith(d)) || !SCRIPT.test(file.path)) continue;
    if (/\.d\.ts$/.test(file.path) || /\/routes\//.test(file.path)) continue;
    let newlines: number[] | null = null;
    for (const m of file.text.matchAll(EXPORTED)) {
      const name = m[1] as string;
      if (name === "Route") continue;
      const users = usage.words.get(name);
      if (users && [...users].some((p) => p !== file.path)) continue;
      newlines ??= lineIndex(file.text);
      const own = file.text.split(new RegExp(`(?<![\\w$])${name.replace(/\$/g, "\\$")}(?![\\w$])`)).length - 1;
      out.push({ file: file.path, line: lineAt(newlines, m.index ?? 0), name, usedInFile: own > 1 });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Inventory: what only a product decision can cut

export type InventoryItem = { area: string; why: string; files: string[]; lines: number; count: number };

/** Lines of the rules of a stylesheet whose every selector passes `keep`. */
function ruleLines(text: string, keep: (selector: string) => boolean, preParsed?: CssNode[]): number {
  let n = 0;
  const walk = (nodes: CssNode[]) => {
    for (const node of nodes) {
      if (node.kind === "at" && node.children) walk(node.children);
      if (node.kind !== "rule") continue;
      if (splitSelectors(node.selector).every((sel) => keep(sel.text))) n += countLines(text, node.start, node.end);
      else walk(node.children);
    }
  };
  walk(preParsed ?? parseCss(text));
  return n;
}

/**
 * Large blocks still live in code (or kept out of this check), held until someone decides their feature or file goes:
 * the files each one holds, its lines, and how many findings it counts.
 */
export function inventory(
  files: SourceFile[],
  css: Report["css"],
  exportOnly: ExportFinding[],
  fileByPath?: Map<string, SourceFile>,
  parsedCss?: Map<string, CssNode[]>,
): InventoryItem[] {
  const byPath = fileByPath ?? new Map(files.map((f) => [f.path, f]));
  const text = (path: string) => byPath.get(path)?.text ?? "";
  const lines = (path: string) => countLines(text(path));
  const front = (f: SourceFile) => FRONT_END.some((d) => f.path.startsWith(d)) && !f.path.endsWith(".test.ts");
  const item = (area: string, why: string, paths: string[], extra = 0, count = paths.length): InventoryItem => ({
    area,
    why,
    files: paths.sort(),
    lines: paths.reduce((n, p) => n + lines(p), 0) + extra,
    count,
  });
  const matching = (test: (f: SourceFile) => boolean) => files.filter((f) => front(f) && test(f)).map((f) => f.path);
  const sidebarRules = ruleLines(
    text("apps/web/src/layout.css"),
    (sel) => {
      const classes = requiredClasses(sel);
      return classes.length > 0 && classes.every((c) => c.startsWith("sidebar"));
    },
    parsedCss?.get("apps/web/src/layout.css"),
  );
  const pixelFlag = files.filter((f) => front(f) && /\bPIXEL_ART\b/.test(f.text)).length;
  const dynamicSheets = Object.entries(css).filter(([, f]) => f.dynamic.length > 0);
  return [
    item(
      "classic shell",
      "The sidebar shell before the lab shape (labShape): drawn only with advanced options on. Its components and the layout.css rules of .sidebar* alone.",
      matching((f) => /^apps\/web\/src\/components\/(Sidebar[A-Z]?\w*\.tsx|sidebar-[\w-]+\.tsx?)$/.test(f.path)),
      sidebarRules,
    ),
    item(
      `pixel art (PIXEL_ART is false; ${pixelFlag} files branch on it)`,
      "Pixel skies, dithered horizons and pixel marks beside the glass look; some pixel parts still draw (run and tool marks), so each needs a look.",
      matching(
        (f) =>
          SCRIPT.test(f.path) &&
          (/^packages\/ui\/src\/sky\//.test(f.path) || /Pixel|[/-]sky\.|Sky\.tsx$|memory-sky/.test(f.path)),
      ),
    ),
    {
      area: "selectors a script may build",
      why: "Kept: a template or a glued string can build their class; a person checks each one before it goes.",
      files: dynamicSheets.map(([sheet]) => sheet).sort(),
      lines: 0,
      count: dynamicSheets.reduce((n, [, f]) => n + f.dynamic.length, 0),
    },
    {
      area: "exports only their own module uses",
      why: "Dropping the `export` keyword narrows each module's surface; no line goes.",
      files: [...new Set(exportOnly.map((e) => e.file))].sort(),
      lines: 0,
      count: exportOnly.length,
    },
    item(
      "dev gallery",
      "The /dev gallery route and the scenes only it shows.",
      matching((f) => /(dev\.gallery|\/gallery\/|DevGallery)/.test(f.path)),
    ),
    item(
      "companies landing",
      "The marketing landing inside the app bundle.",
      matching((f) => /companies-landing|CompaniesLanding/.test(f.path)),
    ),
  ].filter((i) => i.files.length);
}

// ---------------------------------------------------------------------------------------------------------------

export type Report = {
  css: Record<string, CssFinding & { lines: number }>;
  modules: ModuleFinding;
  exports: { unused: number; deadDeclarations: ExportFinding[]; exportOnly: ExportFinding[] };
  inventory: InventoryItem[];
};

export function report(files = readSources(), opts: { fix?: boolean } = {}): Report {
  const fileByPath = new Map<string, SourceFile>();
  for (const file of files) fileByPath.set(file.path, file);
  const pkgs = readPackages(listedPackageJsons(), fileByPath);
  const graph = importGraph(files, pkgs, fileByPath);
  const entry = entries(files, pkgs, fileByPath);

  const builtSet = new Set<string>();
  const targetWords = new Set<string>();
  const targetAnyWords = new Set<string>();
  const sheets: SourceFile[] = [];
  const parsedCss = new Map<string, CssNode[]>();

  for (const file of files) {
    if (SELF.has(file.path)) continue;
    if (buildsClasses(file.path)) for (const p of builtClasses(file.text)) builtSet.add(p);
    if (!FRONT_END.some((d) => file.path.startsWith(d))) continue;
    if (file.path.endsWith(".css")) {
      sheets.push(file);
    } else if (SCRIPT.test(file.path) && !/\.d\.ts$/.test(file.path) && !/\/routes\//.test(file.path)) {
      for (const m of file.text.matchAll(EXPORTED)) {
        const name = m[1] as string;
        if (name !== "Route") targetWords.add(name);
      }
    }
    if ((SCRIPT.test(file.path) || file.path.endsWith(".css")) && !entry.has(file.path) && !graph.has(file.path)) {
      const name = file.path.split("/").pop() as string;
      const stem = name.replace(/\.(d\.)?[^.]+$/, "");
      if (stem) targetWords.add(stem);
    }
  }

  const pairs = [...new Set([...builtSet].filter((p) => p.startsWith("^PAIR")).map((p) => p.slice("^PAIR".length)))];
  const patterns = [...builtSet].filter((p) => !p.startsWith("^PAIR")).map((p) => new RegExp(p));

  const collectCssTargets = (nodes: CssNode[]) => {
    for (const node of nodes) {
      if (node.kind === "comment") continue;
      if (node.kind === "at") {
        if (/keyframes$/.test(node.name)) {
          const name = node.prelude.trim();
          if (name) targetAnyWords.add(name);
        } else if (node.children) {
          collectCssTargets(node.children);
        }
        continue;
      }
      for (const sel of splitSelectors(node.selector)) {
        for (const cls of requiredClasses(sel.text)) {
          targetWords.add(cls);
          for (const sep of pairs) {
            for (let at = cls.indexOf(sep); at > 0; at = cls.indexOf(sep, at + 1)) {
              targetWords.add(cls.slice(0, at));
              targetWords.add(cls.slice(at + sep.length));
            }
          }
        }
      }
      collectCssTargets(node.children);
    }
  };
  for (const sheet of sheets) {
    const tree = parseCss(sheet.text);
    parsedCss.set(sheet.path, tree);
    collectCssTargets(tree);
  }

  const usage = indexedUsageOf(files, targetWords, targetAnyWords, patterns, pairs);
  const css: Report["css"] = {};
  for (const sheet of sheets) {
    const { edits, ...rest } = cssFindings(sheet.path, sheet.text, usage, parsedCss.get(sheet.path));
    css[sheet.path] = { ...rest, lines: countLines(sheet.text) };
    if (opts.fix && edits.length) {
      writeFileSync(join(ROOT, sheet.path), applyEdits(sheet.text, edits));
    }
  }
  const exported = unusedExports(files, usage);
  const exportOnly = exported.filter((e) => e.usedInFile);
  return {
    css,
    modules: orphanModules(files, usage, graph, { entry, fileByPath }),
    exports: { unused: exported.length, deadDeclarations: exported.filter((e) => !e.usedInFile), exportOnly },
    inventory: inventory(files, css, exportOnly, fileByPath, parsedCss),
  };
}

if (import.meta.main) {
  const out = report(readSources(), { fix: process.argv.includes("--fix-css") });
  const findings = Object.entries(out.css).filter(
    ([, f]) => f.dead.length || f.dynamic.length || f.deadKeyframes.length || f.duplicates.length,
  );
  const summary = {
    css: Object.fromEntries(
      findings.map(([file, f]) => [
        file,
        {
          lines: f.lines,
          dead: f.dead.length,
          dynamic: f.dynamic.length,
          deadKeyframes: f.deadKeyframes.length,
          duplicates: f.duplicates.length,
        },
      ]),
    ),
    orphanModules: out.modules.orphans.length,
    deadExports: out.exports.deadDeclarations.length,
    exportOnly: out.exports.exportOnly.length,
    inventory: out.inventory.map(({ area, lines, count }) => ({ area, lines, count })),
  };
  const css = Object.fromEntries(findings.map(([file, { lines: _, ...f }]) => [file, f]));
  console.log(
    JSON.stringify({ summary, css, modules: out.modules, exports: out.exports, inventory: out.inventory }, null, 2),
  );
}
