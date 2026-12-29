import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Plugin } from "vite";
import { CRITICAL_PATH_SOURCE } from "./src/lib/critical-paths";
import { prioritizeHeadStylesheets } from "./vite-head-order";

/**
 * Class tokens rendered on first paint across `/login`, `/home`, and `/channel` (desktop & mobile) plus
 * boot/loading/ghost/error states so initial frames match production styling before `app-deferred-*.css` loads.
 */
const CRITICAL_CLASSES = new Set<string>([
  // Observed initial DOM classes across login/home/channel (1280x800 and 412x823)
  "ac-actline",
  "ac-after-skeleton",
  "ac-btn",
  "ac-btn--block",
  "ac-btn--ghost",
  "ac-btn--icon",
  "ac-btn--lg",
  "ac-btn--primary",
  "ac-btn--sm",
  "ac-btn__kbd",
  "ac-btn__label",
  "ac-icon",
  "ac-iconline",
  "ac-inlinecode",
  "ac-input",
  "ac-kbd",
  "ac-locked",
  "ac-logo",
  "ac-logo__mark",
  "ac-logo__word",
  "ac-select",
  "ac-select--sm",
  "ac-select__chev",
  "ac-select__text",
  "ac-select__trigger",
  "ac-select__value",
  "ac-tabbar",
  "ac-tabbar__capsule",
  "ac-tabbar__icon",
  "ac-tabbar__indicator",
  "ac-tabbar__item",
  "ac-tabbar__label",
  "ac-visually-hidden",
  "active",
  "auth",
  "auth__ask",
  "auth__big",
  "auth__bubble",
  "auth__col",
  "auth__field",
  "auth__form",
  "auth__horizon",
  "auth__lang",
  "auth__lead",
  "auth__logo",
  "auth__mark",
  "auth__place",
  "auth__place-change",
  "auth__place-where",
  "auth__step",
  "auth__title",
  "boot",
  "boot__composer",
  "boot__doug",
  "boot__face",
  "boot__field",
  "boot__find",
  "boot__ghost",
  "boot__hash",
  "boot__head",
  "boot__label",
  "boot__logo",
  "boot__main",
  "boot__msg",
  "boot__msg--own",
  "boot__msg--short",
  "boot__msgs",
  "boot__name",
  "boot__plus",
  "boot__rail",
  "boot__row",
  "boot__side",
  "boot__space",
  "boot__tabs",
  "boot__title",
  "db-assina",
  "db-logo",
  "md",
  "md--message",
  "nav-back",
  "nav-toggle",
  "places__item",
  "places__label",
  "profile-trigger",
  "profile-trigger--name",
  "side-resize",
  "sidebar",
  "sidebar__brand-logo",
  "tabular",
  "vd-comp",
  "vd-tabbar",
  "vd-wspill",
  "vd-wspill--phone",
  "vd-wspill__chev",
  "vd-wspill__name",
  "vd-wspill__text",
  // Pending/loading/ghost/error states shown transiently before hydration settles
  "ac-badge",
  "ac-chip",
  "ac-empty",
  "ac-error",
  "ac-skeleton",
  "ac-spinner",
  "ac-tag",
  "center",
  "doug-cover",
  "doug-first",
  "error-screen",
  "loading-line",
  "loading-screen",
  "page",
  "page--mid",
  "page-title",
  "page__header",
  "places",
  "sidebar__header",
  "sidebar__list",
  "sidebar__scroll",
]);

/**
 * Whole families of classes on the first screen of the lab's conversations: a DM's header, its call and voice cards,
 * the message's stamps, the agents' faces and the rail's wallet. A family is its block and every element and modifier
 * of it (`lab-head`, `lab-head__name`, `lab-head--x`), so a part added later is not left out of the first paint: a
 * class missing here is drawn unstyled until the deferred stylesheet arrives.
 */
export const CRITICAL_FAMILIES: readonly string[] = [
  "ac-bot",
  // Reserve the actual columns and line heights before measuring and scrolling the first conversation.
  "ac-acts",
  "ac-actrow",
  "ac-avatar",
  "ac-brand",
  "ac-composer",
  "ac-count",
  "ac-countchip",
  "ac-grouphead",
  "ac-link",
  "ac-msg",
  "ac-pixstop",
  "ac-presence",
  "ac-seg",
  "ac-typing",
  "ai-limit",
  "channel",
  "db-face",
  "dm-side",
  "lab-sessions",
  "members-side",
  "outage",
  "outages",
  "refetch-bar",
  "right-resize",
  "shell",
  "vd-inl",
  "vd-now",
  "vd-runpane",
  // Bound the code scroller before its observer sees the entire source as visible.
  "code-card",
  "code-line",
  "code-page",
  "code-pages",
  "dm-who",
  "lab-head",
  "lab-home",
  "lab-mural",
  "lab-rail",
  "lab-rail-wallet",
  "lab-side",
  "vd-callcard",
  "vd-voice",
];

/** Whether a class token is drawn on the first screen: listed, or of a critical family. */
export function isCriticalClass(cls: string): boolean {
  if (CRITICAL_CLASSES.has(cls)) return true;
  for (const family of CRITICAL_FAMILIES) {
    if (cls === family) return true;
    if (cls.startsWith(family) && (cls[family.length] === "_" || cls[family.length] === "-")) return true;
  }
  return false;
}

const CRITICAL_ATTRS = new Set<string>([
  "alt",
  "aria-autocomplete",
  "aria-current",
  "aria-describedby",
  "aria-expanded",
  "aria-haspopup",
  "aria-hidden",
  "aria-label",
  "aria-live",
  "aria-orientation",
  "aria-pressed",
  "aria-relevant",
  "aria-selected",
  "aria-valuemax",
  "aria-valuemin",
  "aria-valuenow",
  "autocomplete",
  "checked",
  "class",
  "content",
  "datetime",
  "disabled",
  "draggable",
  "focusable",
  "hidden",
  "href",
  "id",
  "lang",
  "media",
  "multiple",
  "name",
  "open",
  "placeholder",
  "property",
  "readonly",
  "rel",
  "required",
  "role",
  "rows",
  "src",
  "style",
  "tabindex",
  "title",
  "type",
  "value",
]);

const CRITICAL_IDS = new Set<string>(["root"]);

interface CssNode {
  kind: "stmt" | "block";
  header: string;
  body: string;
  raw: string;
}

const MIN_SPLIT_BYTES = 32_000;
const NOSCRIPT_RE = /<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi;
const STYLESHEET_LINK_RE = /<link\b(?=[^>]*\brel=(?:"stylesheet"|'stylesheet'|stylesheet\b))[^>]*>/gi;
const HREF_RE = /\bhref=(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i;
const GRAIN_DECL_RE = /--vd-grain\s*:\s*url\([^)]+\)/;

/** Parses CSS into top-level statements and brace-delimited blocks without allocating an AST for values. */
export function parseCssBlocks(css: string): CssNode[] {
  const nodes: CssNode[] = [];
  const len = css.length;
  let i = 0;

  while (i < len) {
    while (i < len && /\s/.test(css[i]!)) i++;
    if (i >= len) break;

    if (css[i] === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }

    let j = i;
    let inString: string | null = null;
    let paren = 0;
    let kind: "stmt" | "block" | null = null;

    while (j < len) {
      const ch = css[j]!;
      if (inString) {
        if (ch === "\\" && j + 1 < len) {
          j += 2;
          continue;
        }
        if (ch === inString) inString = null;
      } else {
        if (ch === '"' || ch === "'") inString = ch;
        else if (ch === "(") paren++;
        else if (ch === ")" && paren > 0) paren--;
        else if (ch === "{" && paren === 0) {
          kind = "block";
          break;
        } else if (ch === ";" && paren === 0) {
          kind = "stmt";
          break;
        }
      }
      j++;
    }

    if (kind === "stmt") {
      nodes.push({ kind: "stmt", header: css.slice(i, j).trim(), body: "", raw: css.slice(i, j + 1) });
      i = j + 1;
    } else if (kind === "block") {
      const header = css.slice(i, j).trim();
      let k = j + 1;
      let depth = 1;
      inString = null;
      while (k < len && depth > 0) {
        const ch = css[k]!;
        if (inString) {
          if (ch === "\\" && k + 1 < len) {
            k += 2;
            continue;
          }
          if (ch === inString) inString = null;
        } else {
          if (ch === '"' || ch === "'") inString = ch;
          else if (ch === "{") depth++;
          else if (ch === "}") depth--;
        }
        k++;
      }
      nodes.push({ kind: "block", header, body: css.slice(j + 1, k - 1), raw: css.slice(i, k) });
      i = k;
    } else {
      break;
    }
  }

  return nodes;
}

function splitTopLevelCommas(input: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let paren = 0;
  let bracket = 0;
  let inString: string | null = null;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (inString) {
      if (ch === "\\" && i + 1 < input.length) {
        i++;
        continue;
      }
      if (ch === inString) inString = null;
      continue;
    }
    if (ch === '"' || ch === "'") inString = ch;
    else if (ch === "(") paren++;
    else if (ch === ")" && paren > 0) paren--;
    else if (ch === "[") bracket++;
    else if (ch === "]" && bracket > 0) bracket--;
    else if (ch === "," && paren === 0 && bracket === 0) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(input.slice(start));
  return parts;
}

function stripNotFunctions(selector: string): string {
  let out = "";
  let i = 0;
  while (i < selector.length) {
    if (selector.startsWith(":not(", i)) {
      let k = i + 5;
      let depth = 1;
      let inStr: string | null = null;
      while (k < selector.length && depth > 0) {
        const ch = selector[k]!;
        if (inStr) {
          if (ch === "\\") k++;
          else if (ch === inStr) inStr = null;
        } else {
          if (ch === '"' || ch === "'") inStr = ch;
          else if (ch === "(") depth++;
          else if (ch === ")") depth--;
        }
        k++;
      }
      i = k;
      continue;
    }
    out += selector[i]!;
    i++;
  }
  return out;
}

function stripAttrValues(fragment: string): string {
  return fragment.replace(/\[([A-Za-z0-9_-]+)(?:[^\]"']|"[^"]*"|'[^']*')*\]/g, "[$1]");
}

const NON_CRITICAL_DATA_ATTRS = new Set<string>([
  "data-simple-mode",
  "data-desktop",
  "data-desktop-renderer",
  "data-rail",
]);

function simpleTokensCritical(fragment: string): boolean {
  const clean = stripAttrValues(fragment);
  for (const match of clean.matchAll(/\.([A-Za-z_-][A-Za-z0-9_\\-]*)/g)) {
    const cls = match[1]!.replace(/\\/g, "");
    if (!isCriticalClass(cls)) return false;
  }
  for (const match of clean.matchAll(/\[([A-Za-z0-9_-]+)\]/g)) {
    const attr = match[1]!;
    if (NON_CRITICAL_DATA_ATTRS.has(attr)) return false;
    if (!attr.startsWith("data-") && !CRITICAL_ATTRS.has(attr)) return false;
  }
  for (const match of clean.matchAll(/#([A-Za-z_-][A-Za-z0-9_\\-]*)/g)) {
    const id = match[1]!.replace(/\\/g, "");
    if (!CRITICAL_IDS.has(id)) return false;
  }
  return true;
}

function findFunctionalPseudo(
  selector: string,
  name: "is" | "where",
): { start: number; end: number; inner: string } | null {
  const marker = `:${name}(`;
  const idx = selector.indexOf(marker);
  if (idx === -1) return null;
  let k = idx + marker.length;
  let depth = 1;
  let inStr: string | null = null;
  while (k < selector.length && depth > 0) {
    const ch = selector[k]!;
    if (inStr) {
      if (ch === "\\") k++;
      else if (ch === inStr) inStr = null;
    } else {
      if (ch === '"' || ch === "'") inStr = ch;
      else if (ch === "(") depth++;
      else if (ch === ")") depth--;
    }
    k++;
  }
  if (depth !== 0) return null;
  return { start: idx, end: k, inner: selector.slice(idx + marker.length, k - 1) };
}

function isPartCritical(part: string): boolean {
  const clean = stripNotFunctions(part);
  const fnMatch = findFunctionalPseudo(clean, "is") ?? findFunctionalPseudo(clean, "where");
  if (!fnMatch) return simpleTokensCritical(clean);

  const outer = clean.slice(0, fnMatch.start) + clean.slice(fnMatch.end);
  if (!simpleTokensCritical(outer)) return false;
  const alts = splitTopLevelCommas(fnMatch.inner);
  return alts.some((alt) => isPartCritical(alt.trim()));
}

/**
 * The inline script that queues the deferred stylesheet, or links it at once when the page opens on an address the
 * critical stylesheet wasn't cut for (src/lib/critical-paths.ts): there its own rules are in the deferred one.
 */
export function deferredCssScript(defHref: string): string {
  const href = JSON.stringify(defHref);
  const paths = JSON.stringify(CRITICAL_PATH_SOURCE);
  return [
    `window.__agentesDeferredCss=(window.__agentesDeferredCss||[]).concat(${href});`,
    `if(!new RegExp(${paths}).test(location.pathname)){var l=document.createElement("link");l.rel="stylesheet";l.crossOrigin="";l.href=${href};document.head.appendChild(l)}`,
  ].join("");
}

/** Returns true when a selector targets elements present in the critical initial render across web routes. */
export function isCriticalSelector(selector: string): boolean {
  if (
    selector.includes("data-surface=extension") ||
    selector.includes("data-text-size=lg") ||
    selector.includes("data-text-size=sm")
  ) {
    return false;
  }
  return splitTopLevelCommas(selector).some((part) => isPartCritical(part.trim()));
}

function rewriteCriticalGrain(ruleRaw: string, deferredExtra: string[]): string {
  const match = GRAIN_DECL_RE.exec(ruleRaw);
  if (!match) return ruleRaw;
  deferredExtra.push(`@media (min-width:769px){:root,[data-theme=dark]{${match[0]}}}`);
  return `${ruleRaw.slice(0, match.index)}--vd-grain:none${ruleRaw.slice(match.index + match[0].length)}`;
}

interface RootConstraints {
  theme?: "dark" | "light";
  lab?: "yes" | "no";
  desktop?: "yes" | "no";
}

interface MediaConstraints {
  minW: number;
  maxW: number;
  motion?: "reduce" | "no-preference";
}

interface SelectorPartInfo {
  sel: string;
  spec: string;
  pseudo: string;
  tag: string;
  root: RootConstraints;
  media: MediaConstraints;
}

interface DeclInfo {
  fam: string;
  imp: 0 | 1;
  raw: string;
}

const PROP_PREFIX_FAMILIES: readonly string[] = [
  "background",
  "border",
  "outline",
  "margin",
  "padding",
  "flex",
  "grid",
  "animation",
  "transition",
  "overflow",
  "mask",
  "list-style",
  "text-decoration",
  "text-emphasis",
  "scroll-margin",
  "scroll-padding",
  "overscroll-behavior",
  "container",
  "contain-intrinsic",
  "offset",
];

function propFamily(prop: string): string {
  let p = prop.trim().toLowerCase();
  if (p.startsWith("--")) return p;
  if (p.startsWith("-webkit-")) p = p.slice(8);
  else if (p.startsWith("-moz-")) p = p.slice(5);
  if (p === "all") return "*";
  if (p === "top" || p === "right" || p === "bottom" || p === "left" || p.startsWith("inset")) return "inset";
  if (
    p === "gap" ||
    p === "row-gap" ||
    p === "column-gap" ||
    p === "grid-gap" ||
    p === "grid-row-gap" ||
    p === "grid-column-gap"
  ) {
    return "gap";
  }
  if (p === "place-items" || p === "align-items" || p === "justify-items") return "place-items";
  if (p === "place-content" || p === "align-content" || p === "justify-content") return "place-content";
  if (p === "place-self" || p === "align-self" || p === "justify-self") return "place-self";
  if (p === "line-height" || p.startsWith("font")) return "font";
  if (p === "columns" || p.startsWith("column-")) return "column";
  if (p.startsWith("text-wrap") || p.startsWith("white-space")) return "white-space";
  for (const prefix of PROP_PREFIX_FAMILIES) {
    if (p === prefix || p.startsWith(`${prefix}-`)) return prefix;
  }
  return p;
}

function parseSpecificity(sel: string): [number, number, number] {
  let a = 0;
  let b = 0;
  let c = 0;
  let i = 0;
  const len = sel.length;

  const maxOfList = (inner: string): [number, number, number] => {
    let ma = 0;
    let mb = 0;
    let mc = 0;
    for (const part of splitTopLevelCommas(inner)) {
      const [pa, pb, pc] = parseSpecificity(part.trim());
      if (pa > ma || (pa === ma && pb > mb) || (pa === ma && pb === mb && pc > mc)) {
        ma = pa;
        mb = pb;
        mc = pc;
      }
    }
    return [ma, mb, mc];
  };

  while (i < len) {
    const ch = sel[i]!;
    if (
      ch === " " ||
      ch === ">" ||
      ch === "+" ||
      ch === "~" ||
      ch === "*" ||
      ch === "|" ||
      ch === "\t" ||
      ch === "\n"
    ) {
      i++;
      continue;
    }
    if (ch === "#") {
      a++;
      i++;
      while (i < len && /[A-Za-z0-9_\\-]/.test(sel[i]!)) {
        if (sel[i] === "\\") i++;
        i++;
      }
      continue;
    }
    if (ch === ".") {
      b++;
      i++;
      while (i < len && /[A-Za-z0-9_\\-]/.test(sel[i]!)) {
        if (sel[i] === "\\") i++;
        i++;
      }
      continue;
    }
    if (ch === "[") {
      b++;
      i++;
      let inStr: string | null = null;
      while (i < len) {
        const c2 = sel[i]!;
        if (inStr) {
          if (c2 === "\\") i++;
          else if (c2 === inStr) inStr = null;
        } else if (c2 === '"' || c2 === "'") {
          inStr = c2;
        } else if (c2 === "]") {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === ":") {
      const dbl = sel[i + 1] === ":";
      i += dbl ? 2 : 1;
      const start = i;
      while (i < len && /[A-Za-z0-9_-]/.test(sel[i]!)) i++;
      const name = sel.slice(start, i).toLowerCase();
      let inner: string | null = null;
      if (sel[i] === "(") {
        let depth = 1;
        let k = i + 1;
        let inStr: string | null = null;
        while (k < len && depth > 0) {
          const c2 = sel[k]!;
          if (inStr) {
            if (c2 === "\\") k++;
            else if (c2 === inStr) inStr = null;
          } else if (c2 === '"' || c2 === "'") {
            inStr = c2;
          } else if (c2 === "(") {
            depth++;
          } else if (c2 === ")") {
            depth--;
          }
          k++;
        }
        inner = sel.slice(i + 1, k - 1);
        i = k;
      }
      if (dbl || name === "before" || name === "after" || name === "first-line" || name === "first-letter") {
        c++;
      } else if (name === "where") {
        // Zero specificity per CSS Selectors Level 4.
      } else if (name === "is" || name === "not" || name === "has") {
        if (inner !== null) {
          const [ma, mb, mc] = maxOfList(inner);
          a += ma;
          b += mb;
          c += mc;
        }
      } else if (name === "nth-child" || name === "nth-last-child") {
        b++;
        if (inner) {
          const ofIdx = inner.toLowerCase().indexOf(" of ");
          if (ofIdx >= 0) {
            const [ma, mb, mc] = maxOfList(inner.slice(ofIdx + 4));
            a += ma;
            b += mb;
            c += mc;
          }
        }
      } else {
        b++;
      }
      continue;
    }
    if (/[A-Za-z_-]/.test(ch)) {
      c++;
      while (i < len && /[A-Za-z0-9_\\-]/.test(sel[i]!)) {
        if (sel[i] === "\\") i++;
        i++;
      }
      continue;
    }
    i++;
  }
  return [a, b, c];
}

function subjectCompound(sel: string): string {
  let lastComb = -1;
  let paren = 0;
  let bracket = 0;
  let inStr: string | null = null;
  for (let i = 0; i < sel.length; i++) {
    const ch = sel[i]!;
    if (inStr) {
      if (ch === "\\" && i + 1 < sel.length) {
        i++;
        continue;
      }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'") inStr = ch;
    else if (ch === "(") paren++;
    else if (ch === ")" && paren > 0) paren--;
    else if (ch === "[") bracket++;
    else if (ch === "]" && bracket > 0) bracket--;
    else if (paren === 0 && bracket === 0 && (ch === " " || ch === ">" || ch === "+" || ch === "~")) {
      lastComb = i;
    }
  }
  return sel.slice(lastComb + 1).trim();
}

function subjectTag(sel: string): string {
  const subj = subjectCompound(sel);
  if (subj.startsWith(":root")) return "html";
  const match = /^([a-z][a-z0-9-]*)/i.exec(subj);
  return match ? match[1]!.toLowerCase() : "";
}

function pseudoElementOf(sel: string): string {
  const match = /(?:::([a-z-]+(?:\([^)]*\))?)|:(before|after|first-line|first-letter))\s*$/i.exec(sel);
  return match ? (match[1] ?? match[2] ?? "").toLowerCase() : "";
}

/** Root-level `html` attribute constraints that are provably mutually exclusive across rules. */
function rootConstraints(sel: string): RootConstraints {
  const c: RootConstraints = {};
  if (/html(?:\[[^\]]*\])*\[data-theme=(?:"dark"|'dark'|dark)\]/.test(sel)) c.theme = "dark";
  else if (/html(?:\[[^\]]*\])*\[data-theme=(?:"light"|'light'|light)\]/.test(sel)) c.theme = "light";
  if (/html(?:\[[^\]]*\])*:not\(\[data-shape=(?:"lab"|'lab'|lab)\]\)/.test(sel)) c.lab = "no";
  else if (/html(?:\[[^\]]*\])*\[data-shape=(?:"lab"|'lab'|lab)\]/.test(sel)) c.lab = "yes";
  if (/html(?:\[[^\]]*\])*:not\(\[data-desktop\]\)/.test(sel)) c.desktop = "no";
  else if (/html(?:\[[^\]]*\])*\[data-desktop(?:[=\]])/.test(sel)) c.desktop = "yes";
  return c;
}

function mediaConstraints(medias: readonly string[]): MediaConstraints {
  let minW = 0;
  let maxW = Number.POSITIVE_INFINITY;
  let motion: "reduce" | "no-preference" | undefined;
  for (const m of medias) {
    // Disjoint comma-separated media queries (`@media a, b`) stay unconstrained.
    if (m.includes(",")) continue;
    const minMatch = /(?:min-width\s*:\s*(\d+(?:\.\d+)?)px|width\s*>=\s*(\d+(?:\.\d+)?)px)/.exec(m);
    if (minMatch) minW = Math.max(minW, Number(minMatch[1] ?? minMatch[2]));
    const maxMatch = /(?:max-width\s*:\s*(\d+(?:\.\d+)?)px|width\s*<=\s*(\d+(?:\.\d+)?)px)/.exec(m);
    if (maxMatch) maxW = Math.min(maxW, Number(maxMatch[1] ?? maxMatch[2]));
    if (/prefers-reduced-motion\s*:\s*reduce\b/.test(m)) motion = "reduce";
    else if (/prefers-reduced-motion\s*:\s*no-preference\b/.test(m)) motion = "no-preference";
  }
  return { minW, maxW, motion };
}

function arePotentiallyCompatible(a: SelectorPartInfo, b: SelectorPartInfo): boolean {
  if (a.tag && b.tag && a.tag !== b.tag) return false;
  if (a.root.theme && b.root.theme && a.root.theme !== b.root.theme) return false;
  if (a.root.lab && b.root.lab && a.root.lab !== b.root.lab) return false;
  if (a.root.desktop && b.root.desktop && a.root.desktop !== b.root.desktop) return false;
  if (a.media.minW > b.media.maxW || b.media.minW > a.media.maxW) return false;
  if (a.media.motion && b.media.motion && a.media.motion !== b.media.motion) return false;
  return true;
}

function parseDeclarations(body: string): DeclInfo[] | null {
  const decls: DeclInfo[] = [];
  let i = 0;
  const len = body.length;
  while (i < len) {
    while (i < len && /[\s;]/.test(body[i]!)) i++;
    if (i >= len) break;
    if (body[i] === "/" && body[i + 1] === "*") {
      const end = body.indexOf("*/", i + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }
    const dStart = i;
    while (i < len && body[i] !== ":" && body[i] !== ";" && body[i] !== "{") i++;
    if (body[i] === "{") return null;
    if (body[i] === ":") {
      const prop = body.slice(dStart, i).trim();
      let paren = 0;
      let inStr: string | null = null;
      i++;
      const vStart = i;
      while (i < len) {
        const ch = body[i]!;
        if (inStr) {
          if (ch === "\\" && i + 1 < len) {
            i += 2;
            continue;
          }
          if (ch === inStr) inStr = null;
        } else if (ch === '"' || ch === "'") {
          inStr = ch;
        } else if (ch === "(") {
          paren++;
        } else if (ch === ")" && paren > 0) {
          paren--;
        } else if (ch === "{" && paren === 0) {
          return null;
        } else if (ch === ";" && paren === 0) {
          break;
        }
        i++;
      }
      const val = body.slice(vStart, i);
      const raw = body.slice(dStart, i).trim();
      if (prop) {
        decls.push({ fam: propFamily(prop), imp: /!important\s*$/i.test(val) ? 1 : 0, raw });
      }
      if (body[i] === ";") i++;
    } else {
      while (i < len && body[i] !== ";") i++;
      i++;
    }
  }
  return decls;
}

/**
 * Splits a built initial CSS bundle into `app-critical-*.css` (including all Inter Variable `@font-face` rules so late
 * stylesheet injection never invalidates Chromium's `CSSFontSelector` for an artificial late LCP, plus critical/boot
 * rules and `--vd-grain:none`) and an async `app-deferred-*.css` carrying deferred rules, unused `@keyframes`, desktop
 * `--vd-grain`, and only the critical declarations that could lose a same-layer, same-specificity cascade tie to an
 * earlier deferred rule (with inductive closure).
 *
 * `app-critical-*.css` stays mounted permanently and no extra `@layer` is added, so specificity and cascade order
 * across `@layer base`, unlayered app sheets, and lazy route stylesheets remain identical to the unsplit bundle.
 */
export function splitCriticalCss(css: string): { critical: string; deferred: string } {
  const keyframes = new Map<string, string[]>();
  const deferredExtra: string[] = [];
  const emittedBuckets = new Map<string, SelectorPartInfo[]>();

  const recordEmitted = (layer: string, items: readonly SelectorPartInfo[], decls: readonly DeclInfo[]) => {
    for (const it of items) {
      for (const d of decls) {
        const key = `${layer}|${it.spec}|${it.pseudo}|${d.imp}|${d.fam}`;
        const list = emittedBuckets.get(key);
        if (list) list.push(it);
        else emittedBuckets.set(key, [it]);
      }
    }
  };

  const partsInfo = (selector: string, media: MediaConstraints): SelectorPartInfo[] =>
    splitTopLevelCommas(selector)
      .map((p) => p.trim())
      .filter(Boolean)
      .map((p) => ({
        sel: p,
        spec: parseSpecificity(p).join(","),
        pseudo: pseudoElementOf(p),
        tag: subjectTag(p),
        root: rootConstraints(p),
        media,
      }));

  /** `crit`: what paints the first frame; `def`: deferred rules + cascade-required critical overrides in order. */
  function walk(
    nodes: CssNode[],
    top: boolean,
    layer: string,
    medias: readonly string[],
  ): { crit: string[]; def: string[]; fontsDef: string[] } {
    const crit: string[] = [];
    const def: string[] = [];
    const fontsDef: string[] = [];

    for (const node of nodes) {
      if (node.kind === "stmt") {
        crit.push(node.raw);
        if (node.header.startsWith("@layer")) def.push(node.raw);
        continue;
      }

      const h = node.header;
      if (h.startsWith("@font-face")) {
        if (!top || /Inter Variable/i.test(node.body)) crit.push(node.raw);
        else fontsDef.push(node.raw);
      } else if (h.startsWith("@property")) {
        crit.push(node.raw);
      } else if (h.startsWith("@keyframes") || h.startsWith("@-webkit-keyframes")) {
        const name = h.slice(h.indexOf(" ") + 1).trim();
        if (name) {
          const list = keyframes.get(name);
          if (list) list.push(node.raw);
          else keyframes.set(name, [node.raw]);
        } else {
          def.push(node.raw);
        }
      } else if (
        h.startsWith("@layer ") ||
        h.startsWith("@media") ||
        h.startsWith("@supports") ||
        h.startsWith("@container") ||
        h.startsWith("@starting-style")
      ) {
        if (h === "@media print" || h.startsWith("@media print ")) {
          def.push(node.raw);
          continue;
        }
        const nextLayer = h.startsWith("@layer ")
          ? layer
            ? `${layer}.${h.slice(7).trim()}`
            : h.slice(7).trim()
          : layer;
        const nextMedias = h.startsWith("@media") ? [...medias, h] : medias;
        const inner = walk(parseCssBlocks(node.body), false, nextLayer, nextMedias);
        if (inner.crit.length > 0) crit.push(`${h}{${inner.crit.join("")}}`);
        if (inner.def.length > 0) def.push(`${h}{${inner.def.join("")}}`);
      } else if (isCriticalSelector(h)) {
        const rule = rewriteCriticalGrain(node.raw, deferredExtra);
        crit.push(rule);
        const bodyStart = rule.indexOf("{");
        const ruleBody = bodyStart >= 0 && rule.endsWith("}") ? rule.slice(bodyStart + 1, -1) : node.body;
        const decls = parseDeclarations(ruleBody);
        const media = mediaConstraints(medias);
        const items = partsInfo(h, media);
        if (!decls) {
          // Conservative fallback for nested rules: preserve verbatim in deferred.
          def.push(rule);
          continue;
        }
        const conflictFams = new Set<string>();
        const conflictItems = new Set<SelectorPartInfo>();
        for (const it of items) {
          for (const d of decls) {
            const keys = d.fam === "*" ? ["*"] : [d.fam, "*"];
            for (const fk of keys) {
              const list = emittedBuckets.get(`${layer}|${it.spec}|${it.pseudo}|${d.imp}|${fk}`);
              if (list?.some((prev) => arePotentiallyCompatible(prev, it))) {
                conflictFams.add(`${d.imp}|${d.fam}`);
                conflictItems.add(it);
                break;
              }
            }
          }
        }
        if (conflictFams.size === 0) continue;
        const keptDecls = decls.filter((d) => conflictFams.has(`${d.imp}|${d.fam}`) || d.fam === "*");
        const keptItems = [...conflictItems];
        recordEmitted(layer, keptItems, keptDecls);
        if (keptItems.length === items.length && keptDecls.length === decls.length) {
          def.push(rule);
        } else {
          def.push(`${keptItems.map((it) => it.sel).join(",")}{${keptDecls.map((d) => d.raw).join(";")}}`);
        }
      } else {
        const decls = parseDeclarations(node.body);
        const media = mediaConstraints(medias);
        const items = partsInfo(h, media);
        if (decls) recordEmitted(layer, items, decls);
        else
          recordEmitted(layer, items, [
            { fam: "*", imp: 0, raw: "" },
            { fam: "*", imp: 1, raw: "" },
          ]);
        def.push(node.raw);
      }
    }

    return { crit, def, fontsDef };
  }

  // A layer statement (`@layer base;`) stays where the bundle had it, in both files.
  const { crit, def, fontsDef } = walk(parseCssBlocks(css), true, "", []);

  let criticalCss = crit.join("");

  const usedKeyframes: string[] = [];
  const deferredKeyframes: string[] = [];
  for (const [name, raws] of keyframes) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`(?<![A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])`).test(criticalCss)) {
      usedKeyframes.push(...raws);
    } else {
      deferredKeyframes.push(...raws);
    }
  }
  criticalCss += usedKeyframes.join("");

  const deferredCss = `${fontsDef.join("")}${def.join("")}${deferredKeyframes.join("")}${deferredExtra.join("")}`;
  return { critical: criticalCss, deferred: deferredCss };
}

function shortHash(content: string): string {
  return createHash("sha256").update(content).digest("base64url").slice(0, 8);
}

/**
 * Vite plugin splitting the initial `index.html` stylesheet into `app-critical-*.css` (`fetchpriority="high"`)
 * and `app-deferred-*.css` (`media="print" onload="this.media='all'" fetchpriority="low"` + `<noscript>`).
 */
export function splitCss(): Plugin {
  let outDir = "dist";
  let replacedPairs: Array<{ oldFile: string; critFile: string }> = [];
  return {
    name: "dougbot:split-css",
    apply: "build",
    enforce: "post",
    configResolved(config) {
      outDir = join(config.root, config.build.outDir);
    },
    generateBundle(_options, bundle) {
      replacedPairs = [];
      const htmlAsset = bundle["index.html"];
      if (!htmlAsset || htmlAsset.type !== "asset" || typeof htmlAsset.source !== "string") return;
      let html = htmlAsset.source;

      const screenAsset = bundle["screen.html"];
      const screenHtml =
        screenAsset && screenAsset.type === "asset" && typeof screenAsset.source === "string" ? screenAsset.source : "";

      const noscripts: string[] = [];
      const maskedHtml = html.replace(NOSCRIPT_RE, (block) => {
        const token = `__DOUGBOT_NOSCRIPT_${noscripts.length}__`;
        noscripts.push(block);
        return token;
      });

      const replacements: Array<{
        fileName: string;
        critFile: string;
        origTag: string;
        critHref: string;
        defHref: string;
      }> = [];
      const removedCssFiles = new Set<string>();

      STYLESHEET_LINK_RE.lastIndex = 0;
      for (let m = STYLESHEET_LINK_RE.exec(maskedHtml); m !== null; m = STYLESHEET_LINK_RE.exec(maskedHtml)) {
        const tag = m[0];
        if (/\bmedia=(?:"print"|'print'|print\b)/i.test(tag)) continue;
        const hrefMatch = HREF_RE.exec(tag);
        const href = hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? "";
        const fileName = href.replace(/^\/+/, "");
        const asset = bundle[fileName];
        if (!asset || asset.type !== "asset" || typeof asset.source !== "string") continue;
        if (asset.source.length < MIN_SPLIT_BYTES) continue;

        const { critical, deferred } = splitCriticalCss(asset.source);
        if (!deferred || critical.length >= asset.source.length) continue;

        const slashIdx = fileName.lastIndexOf("/");
        const dirPrefix = slashIdx >= 0 ? fileName.slice(0, slashIdx + 1) : "";
        const hrefPrefix = href.startsWith("/") ? "/" : "";

        const critFile = `${dirPrefix}app-critical-${shortHash(critical)}.css`;
        const defFile = `${dirPrefix}app-deferred-${shortHash(deferred)}.css`;

        this.emitFile({ type: "asset", fileName: critFile, source: critical });
        this.emitFile({ type: "asset", fileName: defFile, source: deferred });

        replacements.push({
          fileName,
          critFile,
          origTag: tag,
          critHref: `${hrefPrefix}${critFile}`,
          defHref: `${hrefPrefix}${defFile}`,
        });
        removedCssFiles.add(fileName);
      }

      if (replacements.length === 0) return;

      let updatedMasked = maskedHtml;
      for (const rep of replacements) {
        const replacementHtml = [
          `<link rel="stylesheet" crossorigin href="${rep.critHref}" fetchpriority="high">`,
          `<script>${deferredCssScript(rep.defHref)}</script>`,
          `<noscript><link rel="stylesheet" crossorigin href="${rep.defHref}"></noscript>`,
        ].join("\n    ");
        updatedMasked = updatedMasked.replace(rep.origTag, replacementHtml);
      }

      html = updatedMasked.replace(/__DOUGBOT_NOSCRIPT_(\d+)__/g, (_x, idx) => noscripts[Number(idx)] ?? "");
      for (const rep of replacements) {
        replacedPairs.push({ oldFile: rep.fileName, critFile: rep.critFile });
        html = html.replaceAll(rep.fileName, rep.critFile);
        for (const item of Object.values(bundle)) {
          if (item.type !== "chunk") continue;
          const meta = (item as { viteMetadata?: { importedCss?: Set<string> } }).viteMetadata;
          if (meta?.importedCss?.has(rep.fileName)) {
            meta.importedCss.delete(rep.fileName);
            meta.importedCss.add(rep.critFile);
          }
          if (item.fileName.endsWith(".js") && item.code.includes(rep.fileName)) {
            item.code = item.code.replaceAll(rep.fileName, rep.critFile);
          }
        }
      }
      html = prioritizeHeadStylesheets(html);
      htmlAsset.source = html;

      for (const oldFile of removedCssFiles) {
        if (!screenHtml.includes(oldFile)) {
          delete bundle[oldFile];
        }
      }
    },
    async writeBundle() {
      if (replacedPairs.length === 0) return;
      const targets: string[] = [join(outDir, "index.html")];
      try {
        const assetsDir = join(outDir, "assets");
        for (const entry of await readdir(assetsDir, { withFileTypes: true })) {
          if (entry.isFile() && entry.name.endsWith(".js")) targets.push(join(assetsDir, entry.name));
        }
      } catch {
        // Ignore missing assets directory.
      }
      await Promise.all(
        targets.map(async (filePath) => {
          let content: string;
          try {
            content = await readFile(filePath, "utf8");
          } catch {
            return;
          }
          let next = content;
          for (const { oldFile, critFile } of replacedPairs) {
            if (next.includes(oldFile)) next = next.replaceAll(oldFile, critFile);
          }
          if (next !== content) await writeFile(filePath, next, "utf8");
        }),
      );
    },
  };
}
