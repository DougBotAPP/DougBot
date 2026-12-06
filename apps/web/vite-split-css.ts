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
  "ac-avatar",
  "ac-avatar--agent",
  "ac-avatar--bot",
  "ac-avatar--sm",
  "ac-avatar__initials",
  "ac-btn",
  "ac-btn--block",
  "ac-btn--ghost",
  "ac-btn--icon",
  "ac-btn--lg",
  "ac-btn--primary",
  "ac-btn--sm",
  "ac-btn__kbd",
  "ac-btn__label",
  "ac-composer",
  "ac-composer__box",
  "ac-composer__input",
  "ac-composer__row",
  "ac-composer__send",
  "ac-composer__text",
  "ac-composer__tools",
  "ac-icon",
  "ac-iconline",
  "ac-inlinecode",
  "ac-input",
  "ac-kbd",
  "ac-link",
  "ac-locked",
  "ac-logo",
  "ac-logo__mark",
  "ac-logo__word",
  "ac-msg",
  "ac-msg--agent",
  "ac-msg--own",
  "ac-msg__author",
  "ac-msg__avatar",
  "ac-msg__body",
  "ac-msg__head",
  "ac-msg__text",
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
  "channel__body",
  "channel__col",
  "channel__composer",
  "channel__head-text",
  "channel__header",
  "channel__icon",
  "channel__line",
  "channel__messages",
  "channel__spacer",
  "channel__title",
  "channel__title-hash",
  "channel__title-photo",
  "channel__topic",
  "db-assina",
  "db-logo",
  "lab-home",
  "lab-home__actions",
  "lab-home__greet",
  "lab-home__header",
  "lab-home__subtitle",
  "lab-home__title",
  "lab-home__wrap",
  "lab-mural__head",
  "lab-mural__list",
  "lab-mural__row",
  "lab-mural__row-body",
  "lab-mural__row-title",
  "lab-mural__stack",
  "lab-mural__tile",
  "lab-mural__title",
  "lab-rail",
  "lab-rail--inline",
  "lab-rail-label",
  "lab-rail__button",
  "lab-rail__end",
  "lab-rail__group",
  "lab-rail__lens",
  "lab-rail__me",
  "lab-side",
  "lab-side__doug",
  "lab-side__doug-name",
  "lab-side__face",
  "lab-side__filter",
  "lab-side__find",
  "lab-side__group-face",
  "lab-side__item",
  "lab-side__list",
  "lab-side__list--all",
  "lab-side__more",
  "lab-side__new",
  "lab-side__org",
  "lab-side__org-mark",
  "lab-side__org-name",
  "lab-side__row",
  "lab-side__row-bottom",
  "lab-side__row-line",
  "lab-side__row-more",
  "lab-side__row-name",
  "lab-side__row-pin",
  "lab-side__row-tag",
  "lab-side__row-text",
  "lab-side__row-time",
  "lab-side__row-top",
  "lab-side__scroll",
  "lab-side__search",
  "lab-side__tab-indicator",
  "lab-side__tablist",
  "lab-side__tabs",
  "lab-side__top",
  "md",
  "md--message",
  "nav-back",
  "nav-toggle",
  "places__item",
  "places__label",
  "profile-trigger",
  "profile-trigger--name",
  "shell",
  "shell__bar",
  "shell__bar--brand",
  "shell__bar-acts",
  "shell__bar-bell",
  "shell__bar-me",
  "shell__bar-round",
  "shell__main",
  "shell__main--chat",
  "shell__pages",
  "shell__work",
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
  "channel__empty",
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
  "shell-ghost",
  "shell-ghost--plain",
  "shell-ghost__bar",
  "shell-ghost__body",
  "shell-ghost__comp",
  "shell-ghost__head",
  "shell-ghost__main",
  "shell-ghost__mark",
  "shell-ghost__nav-button",
  "shell-ghost__new",
  "shell-ghost__page",
  "shell-ghost__row",
  "shell-ghost__rows",
  "shell-ghost__side",
  "shell-ghost__tabs",
  "sidebar__header",
  "sidebar__list",
  "sidebar__scroll",
]);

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

function simpleTokensCritical(fragment: string): boolean {
  const clean = stripAttrValues(fragment);
  for (const match of clean.matchAll(/\.([A-Za-z_-][A-Za-z0-9_\\-]*)/g)) {
    const cls = match[1]!.replace(/\\/g, "");
    if (!CRITICAL_CLASSES.has(cls)) return false;
  }
  for (const match of clean.matchAll(/\[([A-Za-z0-9_-]+)\]/g)) {
    const attr = match[1]!;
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

/**
 * Splits a built initial CSS bundle into `app-critical-*.css` (including all `@font-face` rules so late stylesheet
 * injection never invalidates Chromium's `CSSFontSelector` for an artificial late LCP, plus critical/boot rules and
 * `--vd-grain:none`) and an async `app-deferred-*.css` carrying only unused `@keyframes`, desktop `--vd-grain`, and
 * offscreen/secondary route rules.
 */
export function splitCriticalCss(css: string): { critical: string; deferred: string } {
  const keyframes = new Map<string, string[]>();
  const deferredExtra: string[] = [];

  function walkNested(nodes: CssNode[]): { crit: string[]; def: string[] } {
    const crit: string[] = [];
    const def: string[] = [];

    for (const node of nodes) {
      if (node.kind === "stmt") {
        crit.push(node.raw);
        if (node.header.startsWith("@layer")) def.push(node.raw);
        continue;
      }

      const h = node.header;
      if (h.startsWith("@font-face")) {
        crit.push(node.raw);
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
        h === "@layer base" ||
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
        const inner = walkNested(parseCssBlocks(node.body));
        if (inner.crit.length > 0) crit.push(`${h}{${inner.crit.join("")}}`);
        if (inner.def.length > 0) def.push(`${h}{${inner.def.join("")}}`);
      } else if (isCriticalSelector(h)) {
        crit.push(rewriteCriticalGrain(node.raw, deferredExtra));
      } else {
        def.push(node.raw);
      }
    }

    return { crit, def };
  }

  const topNodes = parseCssBlocks(css);
  const hasLayerBase = topNodes.some(
    (n) => n.header === "@layer base" || (n.kind === "stmt" && /^@layer\b/.test(n.header) && /\bbase\b/.test(n.header)),
  );

  const critTop: string[] = [];
  const defTop: string[] = [];
  const zone1Crit: string[] = [];
  const zone1Def: string[] = [];
  const crit: string[] = [];
  const def: string[] = [];
  let seenLayerBase = false;

  for (const node of topNodes) {
    if (node.kind === "stmt") {
      if (hasLayerBase && /^@layer\b/.test(node.header) && /\bbase\b/.test(node.header)) {
        seenLayerBase = true;
        continue;
      }
      critTop.push(node.raw);
      if (node.header.startsWith("@layer")) defTop.push(node.raw);
      continue;
    }

    const h = node.header;
    if (h.startsWith("@font-face")) {
      if (/Inter Variable/i.test(node.body)) {
        critTop.push(node.raw);
      } else {
        defTop.push(node.raw);
      }
    } else if (h.startsWith("@property")) {
      critTop.push(node.raw);
    } else if (h.startsWith("@keyframes") || h.startsWith("@-webkit-keyframes")) {
      const name = h.slice(h.indexOf(" ") + 1).trim();
      if (name) {
        const list = keyframes.get(name);
        if (list) list.push(node.raw);
        else keyframes.set(name, [node.raw]);
      } else {
        def.push(node.raw);
      }
    } else if (h === "@layer base" || h.startsWith("@layer ")) {
      seenLayerBase = true;
      const inner = walkNested(parseCssBlocks(node.body));
      if (inner.crit.length > 0) crit.push(`${h}{${inner.crit.join("")}}`);
      if (inner.def.length > 0) def.push(`${h}{${inner.def.join("")}}`);
    } else if (
      h.startsWith("@media") ||
      h.startsWith("@supports") ||
      h.startsWith("@container") ||
      h.startsWith("@starting-style")
    ) {
      if (h === "@media print" || h.startsWith("@media print ")) {
        (hasLayerBase && !seenLayerBase ? zone1Def : def).push(node.raw);
        continue;
      }
      const inner = walkNested(parseCssBlocks(node.body));
      const critTarget = hasLayerBase && !seenLayerBase ? zone1Crit : crit;
      const defTarget = hasLayerBase && !seenLayerBase ? zone1Def : def;
      if (inner.crit.length > 0) critTarget.push(`${h}{${inner.crit.join("")}}`);
      if (inner.def.length > 0) defTarget.push(`${h}{${inner.def.join("")}}`);
    } else if (isCriticalSelector(h)) {
      const critTarget = hasLayerBase && !seenLayerBase ? zone1Crit : crit;
      critTarget.push(rewriteCriticalGrain(node.raw, deferredExtra));
    } else {
      const defTarget = hasLayerBase && !seenLayerBase ? zone1Def : def;
      defTarget.push(node.raw);
    }
  }

  const layerDecl = hasLayerBase ? "@layer base,boot-deferred;" : "";
  const z1CritBlock = zone1Crit.length > 0 ? `@layer boot-deferred{${zone1Crit.join("")}}` : "";
  const z1DefBlock = zone1Def.length > 0 ? `@layer boot-deferred{${zone1Def.join("")}}` : "";

  let criticalCss = `${layerDecl}${critTop.join("")}${z1CritBlock}${crit.join("")}`;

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

  const deferredCss = `${layerDecl}${defTop.join("")}${z1DefBlock}${def.join("")}${deferredKeyframes.join("")}${deferredExtra.join("")}`;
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
        const token = `__AGENTES_NOSCRIPT_${noscripts.length}__`;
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

      html = updatedMasked.replace(/__AGENTES_NOSCRIPT_(\d+)__/g, (_x, idx) => noscripts[Number(idx)] ?? "");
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
