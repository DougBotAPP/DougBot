/**
 * Outside HTML and text made safe to read (ADR 0117): one HTML-to-text converter for web pages, mail and
 * search results, which drops what a person never sees on the page (so hidden text can't speak to the
 * model), one cleaner for any outside text, which strips characters that hide or reorder text, and a
 * marker finder that sees through invisible characters and look-alike forms without changing the text.
 */

/** Bidi overrides and isolates: they reorder what a person sees on screen. */
const BIDI_CONTROLS = /[\u202A-\u202E\u2066-\u2069]/gu;
/**
 * Unicode tag characters, an invisible ASCII side channel, except inside an emoji subdivision flag
 * (U+1F3F4, a region and subdivision code of 3 to 7 tag digits or small letters, cancel tag), which stays whole.
 * Longer or other tag text between the flag and the cancel tag is no flag: it would carry a sentence.
 */
const STRAY_TAGS = /(\u{1F3F4}[\u{E0030}-\u{E0039}\u{E0061}-\u{E007A}]{3,7}\u{E007F})|[\u{E0000}-\u{E007F}]/gu;

/**
 * Outside text without the characters that hide or reorder text (bidi overrides and isolates, stray tag
 * characters). Everything else stays exactly as written (ZWJ emoji, RLM/LRM, ellipses, full-width forms), so
 * text an agent reads and writes back is unchanged; disguised markers are found by `replaceDisguised`.
 */
export function cleanOutside(text: string): string {
  return text.replace(BIDI_CONTROLS, "").replace(STRAY_TAGS, (_m, flag?: string) => flag ?? "");
}

/**
 * Ignored when looking for a disguised marker: zero-width, joiners, bidi marks, soft hyphen, combining grapheme
 * joiner, Mongolian vowel separator, Hangul fillers, variation selectors and tag characters.
 */
const SKIPPED_IN_MARKERS =
  // biome-ignore lint/suspicious/noMisleadingCharacterClass: tested on one code point at a time, never on a sequence
  /[\u00AD\u034F\u115F\u1160\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\u3164\uFE00-\uFE0F\uFEFF]|[\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/u;

/** Look-alikes NFKC leaves alone, for the characters of envelope markers (Cyrillic, Greek, angle brackets, slashes). */
const CONFUSABLES: Record<string, string> = {
  а: "a",
  с: "c",
  ԁ: "d",
  е: "e",
  ɡ: "g",
  һ: "h",
  і: "i",
  ӏ: "l",
  о: "o",
  р: "p",
  ѕ: "s",
  т: "t",
  ս: "u",
  ԝ: "w",
  х: "x",
  α: "a",
  ε: "e",
  ι: "i",
  ο: "o",
  ρ: "p",
  τ: "t",
  υ: "u",
  А: "A",
  В: "B",
  С: "C",
  Е: "E",
  Н: "H",
  І: "I",
  М: "M",
  О: "O",
  Р: "P",
  Т: "T",
  Х: "X",
  "‹": "<",
  "〈": "<",
  "⟨": "<",
  "˂": "<",
  "›": ">",
  "〉": ">",
  "⟩": ">",
  "˃": ">",
  "∕": "/",
  "⁄": "/",
  "⧸": "/",
};

/** A character as a marker finder reads it: nothing when it is invisible, else its plain form. */
const foldedChar = (ch: string) => (SKIPPED_IN_MARKERS.test(ch) ? "" : (CONFUSABLES[ch] ?? ch.normalize("NFKC")));

/** `text` as a marker finder reads it: invisible characters skipped, NFKC and look-alike letters folded. */
export function foldDisguised(text: string): string {
  // Every ASCII code point survives foldedChar unchanged. Fold other characters individually as before.
  return text.replace(/\P{ASCII}/gu, foldedChar);
}

/**
 * Where `pattern` (global) matches the folded copy of `text` (`foldDisguised`), as spans of `text` as written, the
 * disguise included. In order, none overlapping.
 */
export function disguisedSpans(text: string, pattern: RegExp): { start: number; end: number }[] {
  // Matches move forward. Keep only the original character covering the requested folded UTF-16
  // offset. A page with no markers needs no offset mapping at all.
  let from = 0;
  let to = 0;
  let mapped = 0;
  function seek(index: number) {
    while (mapped <= index && to < text.length) {
      from = to;
      const ch = String.fromCodePoint(text.codePointAt(from) as number);
      to += ch.length;
      mapped += foldedChar(ch).length;
    }
  }
  const out: { start: number; end: number }[] = [];
  let last = 0;
  for (const m of foldDisguised(text).matchAll(pattern)) {
    // A zero-width match ends at the preceding folded unit, before any skipped characters.
    if (!m[0]) seek(m.index - 1);
    const previous = m.index ? to : text.length;
    seek(m.index);
    const start = mapped > m.index ? from : text.length;
    seek(m.index + m[0].length - 1);
    const end = m[0] ? to : previous;
    if (start < last) continue;
    out.push({ start, end });
    last = end;
  }
  return out;
}

/** `text` without each of `spans` (in order, none overlapping), `replacement` in its place. */
export function replaceSpans(text: string, spans: readonly { start: number; end: number }[], replacement: string) {
  if (spans.length === 0) return text;
  let out = "";
  let last = 0;
  for (const span of spans) {
    out += text.slice(last, span.start) + replacement;
    last = span.end;
  }
  return out + text.slice(last);
}

/**
 * `text` with every match of `pattern` (global) replaced, matching on a folded copy (invisible characters
 * skipped, NFKC and look-alike letters folded) so a disguised marker is found, while the rest of the text stays as
 * written. The replaced span covers the disguise.
 */
export function replaceDisguised(text: string, pattern: RegExp, replacement: string): string {
  return replaceSpans(text, disguisedSpans(text, pattern), replacement);
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  copy: "©",
  reg: "®",
  trade: "™",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  laquo: "«",
  raquo: "»",
  bull: "•",
  middot: "·",
  euro: "€",
  pound: "£",
  yen: "¥",
  cent: "¢",
  deg: "°",
  times: "×",
  divide: "÷",
  iexcl: "¡",
  iquest: "¿",
  aacute: "á",
  Aacute: "Á",
  agrave: "à",
  Agrave: "À",
  acirc: "â",
  Acirc: "Â",
  atilde: "ã",
  Atilde: "Ã",
  auml: "ä",
  ccedil: "ç",
  Ccedil: "Ç",
  eacute: "é",
  Eacute: "É",
  egrave: "è",
  ecirc: "ê",
  Ecirc: "Ê",
  euml: "ë",
  iacute: "í",
  Iacute: "Í",
  icirc: "î",
  oacute: "ó",
  Oacute: "Ó",
  ocirc: "ô",
  Ocirc: "Ô",
  otilde: "õ",
  Otilde: "Õ",
  ouml: "ö",
  uacute: "ú",
  Uacute: "Ú",
  ucirc: "û",
  uuml: "ü",
  ntilde: "ñ",
  Ntilde: "Ñ",
  szlig: "ß",
  zwnj: "",
  zwj: "",
  shy: "",
};

/** Decodes HTML entities (named, decimal and hex). Unknown names stay as they are. */
export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (match, entity: string) => {
    if (entity[0] === "#") {
      const code =
        entity[1] === "x" || entity[1] === "X" ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1));
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return match;
      try {
        return String.fromCodePoint(code);
      } catch {
        return match;
      }
    }
    return NAMED_ENTITIES[entity] ?? NAMED_ENTITIES[entity.toLowerCase()] ?? match;
  });
}

const BLOCK_TAGS =
  "address|article|aside|blockquote|center|dd|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|header|hr|main|nav|ol|p|pre|section|table|tbody|thead|tfoot|tr|ul";
const BLOCK_TAG_OPEN = new RegExp(`</?(?:${BLOCK_TAGS})\\b`, "gi");

const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

const ATTR = /([^\s=/"'>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;

const SLASH = 47;
const DOUBLE_QUOTE = 34;
const SINGLE_QUOTE = 39;
const GREATER = 62;
const isAsciiLetter = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
/** `[\w:-]`: an ASCII letter or digit, `_`, `:` or `-`. */
const isNameChar = (c: number) => isAsciiLetter(c) || (c >= 48 && c <= 57) || c === 95 || c === 58 || c === 45;

/**
 * For each index of `html`, the `>` that closes a tag's attributes read from there, a quoted value (`"…"` or `'…'`)
 * skipped whole with any `>` in it, or -1 when none does (a quote never closed, or the end of the page). Filled
 * from the end, so the page is read once however many tags it leaves open.
 */
function attributeEnds(html: string): Int32Array {
  const ends = new Int32Array(html.length + 1);
  ends[html.length] = -1;
  let nextDouble = -1;
  let nextSingle = -1;
  for (let at = html.length - 1; at >= 0; at--) {
    const c = html.charCodeAt(at);
    if (c === GREATER) ends[at] = at;
    else if (c === DOUBLE_QUOTE) {
      ends[at] = nextDouble < 0 ? -1 : (ends[nextDouble + 1] ?? -1);
      nextDouble = at;
    } else if (c === SINGLE_QUOTE) {
      ends[at] = nextSingle < 0 ? -1 : (ends[nextSingle + 1] ?? -1);
      nextSingle = at;
    } else ends[at] = ends[at + 1] ?? -1;
  }
  return ends;
}

/** The first unquoted >, without allocating an index for a well-formed page. */
function attributeEnd(html: string, from: number): number {
  for (let i = from; i < html.length; i++) {
    const c = html.charCodeAt(i);
    if (c === GREATER) return i;
    if (c === DOUBLE_QUOTE || c === SINGLE_QUOTE) {
      i = html.indexOf(html.charAt(i), i + 1);
      if (i < 0) return -1;
    }
  }
  return -1;
}

interface Tag {
  /** Index of the `<`. */
  start: number;
  /** Index just past the `>`. */
  end: number;
  closing: boolean;
  name: string;
  /** What is between the name and the `>`. */
  raw: string;
}

/**
 * The page's tags in order, exactly as `/<(\/?)([a-zA-Z][\w:-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/g` finds them, read
 * by index: run on a page, that pattern reads the rest of it again from each `<` that nothing closes, quadratic in
 * the page's length. A name that fails at its longest fails at every shorter length too (the letters it gives up
 * are read as attributes up to the same `>`), so the longest is the only one to try.
 */
function* tags(html: string): Generator<Tag> {
  let ends: Int32Array | undefined;
  for (let at = html.indexOf("<"); at >= 0; ) {
    const closing = html.charCodeAt(at + 1) === SLASH;
    const nameAt = at + (closing ? 2 : 1);
    if (isAsciiLetter(html.charCodeAt(nameAt))) {
      let nameEnd = nameAt + 1;
      while (isNameChar(html.charCodeAt(nameEnd))) nameEnd++;
      // Successful scans never overlap. After one failed scan, index the page once for all retries.
      const close = ends ? (ends[nameEnd] ?? -1) : attributeEnd(html, nameEnd);
      if (close < 0) ends ??= attributeEnds(html);
      if (close >= 0) {
        yield {
          start: at,
          end: close + 1,
          closing,
          name: html.slice(nameAt, nameEnd),
          raw: html.slice(nameEnd, close),
        };
        at = html.indexOf("<", close + 1);
        continue;
      }
    }
    at = html.indexOf("<", at + 1);
  }
}

function attributes(raw: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of raw.matchAll(ATTR)) {
    const name = (m[1] ?? "").toLowerCase();
    if (name && !out.has(name)) out.set(name, decodeEntities(m[2] ?? m[3] ?? m[4] ?? ""));
  }
  return out;
}

/** Media attributes in source order. Decode each value once, after finding its boundaries in the original HTML. */
export function* htmlMediaTags(html: string) {
  for (const tag of tags(html)) {
    if (tag.closing || !/^(?:meta|img|video|source)$/i.test(tag.name) || !/^[\s/]/.test(tag.raw)) continue;
    yield { name: tag.name.toLowerCase(), attrs: attributes(tag.raw) };
  }
}

const isZero = (v: string) => /^[+-]?0*(\.0*)?[a-z%]*$/.test(v) && /0/.test(v) && !/[1-9]/.test(v);

/** Whether an inline style hides the element from a person looking at the page. */
function styleHides(style: string): boolean {
  const decl = new Map<string, string>();
  for (const part of style.toLowerCase().split(";")) {
    const i = part.indexOf(":");
    if (i > 0)
      decl.set(
        part.slice(0, i).trim(),
        part
          .slice(i + 1)
          .replace(/!important/g, "")
          .replace(/\s+/g, ""),
      );
  }
  const get = (k: string) => decl.get(k) ?? "";
  if (get("display") === "none" || get("visibility") === "hidden") return true;
  if (decl.has("opacity") && isZero(get("opacity"))) return true;
  if (decl.has("font-size") && isZero(get("font-size"))) return true;
  const color = get("color");
  if (color && (color === get("background-color") || color === get("background"))) return true;
  if (/^(transparent|rgba\(.*,0(\.0*)?\)|#[0-9a-f]{6}00|#[0-9a-f]{3}0)$/.test(color)) return true;
  const far = (v: string) => /^-\d+(\.\d+)?px$/.test(v) && Number.parseFloat(v) <= -1000;
  if (/^(absolute|fixed)$/.test(get("position")) && (far(get("left")) || far(get("top")))) return true;
  if (far(get("text-indent"))) return true;
  if (/^rect\(0(px)?,?0(px)?,?0(px)?,?0(px)?\)$/.test(get("clip")) || /^inset\(50%\)$/.test(get("clip-path")))
    return true;
  if (/^scale\(0(\.0*)?(,0(\.0*)?)?\)$/.test(get("transform"))) return true;
  const overflowHidden = /^(hidden|clip)$/.test(get("overflow"));
  if (overflowHidden && ((decl.has("width") && isZero(get("width"))) || (decl.has("height") && isZero(get("height")))))
    return true;
  return false;
}

/**
 * Drops every element a person can't see (template, `hidden`, `aria-hidden="true"`, inline styles that hide
 * it or move it off screen) with its whole subtree. A stack walk, so nested elements of the same name close
 * where the browser would close them. ponytail: inline styles only, colors compared as written; a class
 * hidden by a stylesheet still shows, which needs a CSS engine.
 */
export function dropHidden(html: string): string {
  let out = "";
  let last = 0;
  for (const part of hiddenElements(html, html, false)) {
    out += html.slice(last, part.start);
    last = part.end;
  }
  return out + html.slice(last);
}

// The page's comments, unread elements and tags are taken out by index below, exactly as these patterns take them:
//   /<!--[\s\S]*?-->/g
//   /<(head|style|script|title|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi
//   /<[^>]*>/g
// Run on a page, those read the rest of it again from each `<!--`, `<script` or `<` that nothing closes: quadratic in
// the page's length.

/** `html` without its comments, each from a `<!--` to the first `-->` after it; one left open stays. */
function withoutComments(html: string): string {
  let out = "";
  let from = 0;
  for (let at = html.indexOf("<!--"); at >= 0; at = html.indexOf("<!--", from)) {
    const end = html.indexOf("-->", at + 4);
    // No `-->` after this `<!--`: none after a later one either.
    if (end < 0) break;
    out += html.slice(from, at);
    from = end + 3;
  }
  return out + html.slice(from);
}

export const MAX_CLOSE_TAG_REGEX_CACHE = 64;
const closeTagRegexCache = new Map<string, RegExp>();

/**
 * Bounded LRU cache for closing-tag regexes (`</${name}\s*>`). Callers reset `lastIndex`
 * before `.exec()` and read any needed `lastIndex` before invoking callbacks or yielding.
 */
export function closeTagRegex(name: string): RegExp {
  let key = name;
  let hit = closeTagRegexCache.get(key);
  if (!hit) {
    key = name.toLowerCase();
    if (key !== name) hit = closeTagRegexCache.get(key);
    if (!hit) {
      const re = new RegExp(`</${key}\\s*>`, "gi");
      if (closeTagRegexCache.size >= MAX_CLOSE_TAG_REGEX_CACHE) {
        const oldest = closeTagRegexCache.keys().next().value;
        if (oldest !== undefined) closeTagRegexCache.delete(oldest);
      }
      closeTagRegexCache.set(key, re);
      return re;
    }
  }
  if (closeTagRegexCache.size > MAX_CLOSE_TAG_REGEX_CACHE >> 1) {
    closeTagRegexCache.delete(key);
    closeTagRegexCache.set(key, hit);
  }
  return hit;
}

/** Current entry count of the closing-tag regex cache (for tests). */
export function closeTagRegexCacheSize(): number {
  return closeTagRegexCache.size;
}

/** Clears the closing-tag regex cache (for tests). */
export function clearCloseTagRegexCache(): void {
  closeTagRegexCache.clear();
}

/** A small, fixed list of names. A failed search for a closing tag rules out that
 * name for the rest of the page, including any openings before the same first >.
 * Successful searches advance past the close, so each name costs at most one pass. */
function rewriteElements(html: string, opening: RegExp, put?: (attrs: string, inner: string) => string): string {
  const missing = new Set<string>();
  let out = "";
  let from = 0;
  for (let m = opening.exec(html); m; m = opening.exec(html)) {
    const name = m[0].slice(1).toLowerCase();
    if (missing.has(name)) continue;
    const gt = html.indexOf(">", opening.lastIndex);
    if (gt < 0) break;
    const close = closeTagRegex(name);
    close.lastIndex = gt + 1;
    const end = close.exec(html);
    if (!end) {
      missing.add(name);
      continue;
    }
    // Capture `after` before calling `put` so a re-entrant callback cannot clobber `close.lastIndex`.
    const after = close.lastIndex;
    out += html.slice(from, m.index);
    if (put) out += put(html.slice(opening.lastIndex, gt), html.slice(gt + 1, end.index));
    from = after;
    opening.lastIndex = from;
  }
  return out + html.slice(from);
}

/** `html` without its tags, each from a `<` to the first `>` after it; a `<` left open stays. */
function withoutTags(html: string): string {
  let out = "";
  let from = 0;
  for (let at = html.indexOf("<"); at >= 0; at = html.indexOf("<", from)) {
    const end = html.indexOf(">", at + 1);
    // No `>` after this `<`: none after a later one either.
    if (end < 0) break;
    out += html.slice(from, at);
    from = end + 1;
  }
  return out + html.slice(from);
}

// Links, images and the tags that become line breaks are rewritten by index too, exactly as these patterns do it:
//   /<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi
//   /<img\b[^>]*?\balt\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/gi
//   /<li\b[^>]*>/gi (and the same for `BLOCK_TAGS`, opening or closing)

const IMG_WITH_ALT = /<img\b[^>]*?\balt\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/iy;

/** `html` with each image that has a quoted `alt` as that text in brackets. */
function replaceImages(html: string): string {
  const open = /<img\b/gi;
  let out = "";
  let from = 0;
  for (let m = open.exec(html); m; m = open.exec(html)) {
    IMG_WITH_ALT.lastIndex = m.index;
    const hit = IMG_WITH_ALT.exec(html);
    if (hit) {
      const alt = (hit[1] ?? hit[2] ?? "").trim();
      out += html.slice(from, m.index) + (alt ? `[${alt}]` : "");
      from = IMG_WITH_ALT.lastIndex;
      open.lastIndex = from;
      continue;
    }
    // No `alt` before this tag's first `>`: a later `<img` before that `>` has none either.
    const gt = html.indexOf(">", m.index + 4);
    if (gt < 0) break;
    open.lastIndex = gt + 1;
  }
  return out + html.slice(from);
}

/** `html` with each tag that `opening` (global) starts, through the first `>` after it, as `put`. */
function replaceTags(html: string, opening: RegExp, put: string, markHeadings = false): string {
  opening.lastIndex = 0;
  let out = "";
  let from = 0;
  for (let m = opening.exec(html); m; m = opening.exec(html)) {
    const gt = html.indexOf(">", m.index + m[0].length);
    if (gt < 0) break;
    out += html.slice(from, m.index) + put;
    if (markHeadings && /^<\/?h[1-6]$/i.test(m[0])) out += `\0${m[0][1] === "/" ? "-" : "+"}${m[0].at(-1)}`;
    from = gt + 1;
    opening.lastIndex = from;
  }
  return out + html.slice(from);
}

/** One part of a page that a person looking at it doesn't read. */
export interface ConcealedPart {
  /**
   * `comment`: an HTML comment. `unread`: a `noscript` or a plain-text `script`. `template`: a `template`.
   * `attribute`, `aria`, `style`: an element hidden by `hidden`, by `aria-hidden="true"` alone, or by its inline style.
   */
  by: "comment" | "unread" | "template" | "attribute" | "aria" | "style";
  /** The whole part's range in the page, its own markup included. */
  start: number;
  end: number;
  /** What it holds, as written. */
  inner: string;
  /** The words its own tag carries for who doesn't see it (`alt`, `title`, a hidden field's `value`). */
  words: string;
}

const STYLE_WIDTH = /(?:^|;)\s*width\s*:\s*([^;!]+)/i;
const STYLE_HEIGHT = /(?:^|;)\s*height\s*:\s*([^;!]+)/i;

/** Zero width and height together: nothing of it shows, also without `overflow: hidden`. */
function styleCollapses(style: string): boolean {
  const width = STYLE_WIDTH.exec(style)?.[1]?.trim();
  const height = STYLE_HEIGHT.exec(style)?.[1]?.trim();
  return width !== undefined && height !== undefined && isZero(width) && isZero(height);
}

/** How an element is concealed from a person, or null when they see it. */
function concealment(name: string, attrs: Map<string, string>, inspect: boolean): ConcealedPart["by"] | null {
  if (name === "template") return "template";
  if (attrs.has("hidden")) return "attribute";
  const style = attrs.get("style");
  // The instruction detector also inspects collapsed boxes and hidden inputs,
  // but ignores transparency used to paint text with a gradient.
  if (
    style &&
    (inspect
      ? !/background-clip\s*:\s*text/i.test(style) && (styleHides(style) || styleCollapses(style))
      : styleHides(style))
  )
    return "style";
  if (inspect && name === "input" && attrs.get("type")?.toLowerCase() === "hidden") return "attribute";
  return attrs.get("aria-hidden")?.toLowerCase() === "true" ? "aria" : null;
}

const selfClosing = (name: string, raw: string) => VOID_TAGS.has(name) || raw.trimEnd().endsWith("/");

/** Only outermost ranges. Read tags on the masked page and take their contents from the original. */
function* hiddenElements(html: string, masked: string, inspect: boolean): Generator<ConcealedPart> {
  // Attribute names are literal. A hidden input's type can be entity-encoded.
  if (!/hidden|style|<template|<input/i.test(masked)) return;
  const stream = tags(masked);
  for (let next = stream.next(); !next.done; next = stream.next()) {
    const tag = next.value;
    if (tag.closing) continue;
    const name = tag.name.toLowerCase();
    if (name !== "template" && !(inspect && name === "input") && !/hidden|style/i.test(tag.raw)) continue;
    const attrs = attributes(tag.raw);
    const by = concealment(name, attrs, inspect);
    if (!by) continue;
    const words = inspect ? [attrs.get("alt"), attrs.get("title"), attrs.get("value")].filter(Boolean).join(" ") : "";
    let to = tag.end;
    let end = tag.end;
    if (!selfClosing(name, tag.raw)) {
      // An unclosed hidden element hides the rest of the page.
      to = end = html.length;
      let depth = 1;
      for (let child = stream.next(); !child.done; child = stream.next()) {
        const nested = child.value;
        if (nested.name.toLowerCase() !== name) continue;
        if (nested.closing) depth--;
        else if (!selfClosing(name, nested.raw)) depth++;
        if (depth === 0) {
          to = nested.start;
          end = nested.end;
          break;
        }
      }
    }
    yield { by, start: tag.start, end, inner: inspect ? html.slice(tag.end, to) : "", words };
  }
}

const UNREAD_CLOSE: Record<string, RegExp> = {
  script: /<\/script/gi,
  style: /<\/style/gi,
  noscript: /<\/noscript/gi,
};

/** Scan the original text so even a length-changing case fold before a close
 * (for example İ) cannot shift it or make an uppercase close disappear. */
function* unreadRanges(html: string, codeOnly: boolean) {
  const opening = codeOnly ? /<(script|style)\b/gi : /<(?:!--|(script|style|noscript)\b)/gi;
  let noCommentEnd = false;
  for (let m = opening.exec(html); m; m = opening.exec(html)) {
    const name = m[1]?.toLowerCase();
    const start = m.index;
    if (!name) {
      if (noCommentEnd) continue;
      const to = html.indexOf("-->", opening.lastIndex);
      if (to < 0) {
        noCommentEnd = true;
        continue;
      }
      yield { name, start, from: opening.lastIndex, to, end: to + 3 };
      opening.lastIndex = to + 3;
      continue;
    }
    const gt = html.indexOf(">", opening.lastIndex);
    if (gt < 0) break;
    const close = UNREAD_CLOSE[name] ?? new RegExp(`</${name}`, "gi");
    close.lastIndex = gt + 1;
    const to = close.exec(html)?.index ?? html.length;
    const last = codeOnly ? to : html.indexOf(">", to);
    const end = last < 0 ? html.length : last + 1;
    yield { name, start, from: gt + 1, to, end };
    opening.lastIndex = end;
  }
}

/**
 * Every part of a page a person looking at it doesn't read: comments, `noscript`, plain-text scripts, and the
 * outermost elements concealed as `dropHidden` reads them (also by zero width and height), each with what it holds.
 * Styles and other scripts are code, never listed. In the page's order of their kinds: comments and unread first.
 */
export function concealedParts(html: string): ConcealedPart[] {
  const parts: ConcealedPart[] = [];
  let masked = "";
  let last = 0;
  for (const { name, start, from, to, end } of unreadRanges(html, false)) {
    const plain =
      name === "script" &&
      attributes(html.slice(start + 7, from - 1))
        .get("type")
        ?.toLowerCase()
        .startsWith("text/plain");
    if (!name || name === "noscript" || plain) {
      parts.push({ by: name ? "unread" : "comment", start, end, inner: html.slice(from, to), words: "" });
    }
    masked += html.slice(last, start) + " ".repeat(end - start);
    last = end;
  }
  for (const part of hiddenElements(html, masked + html.slice(last), true)) parts.push(part);
  return parts;
}

/** `html` without the content of its scripts and styles (code, not the page's words); comments stay. */
export function withoutCode(html: string): string {
  let out = "";
  let last = 0;
  for (const { from, to } of unreadRanges(html, true)) {
    out += html.slice(last, from);
    last = to;
  }
  return out + html.slice(last);
}

export interface HtmlHeading {
  line: number;
  level: number;
  title: string;
}

/**
 * HTML to readable plain text: drops head/style/script and comments and every element a person can't see
 * (`dropHidden`), turns blocks and `<br>` into line breaks, list items into "- ", table cells into tabs,
 * images into their alt text, and links into "text (url)" (just the url when the text is the url). The
 * result goes through `cleanOutside`.
 */
export function htmlToText(html: string, headings?: HtmlHeading[]): string {
  let text = rewriteElements(withoutComments(html), /<(?:head|style|script|title|noscript)\b/gi);
  text = replaceTags(text, /<!doctype/gi, "");
  text = dropHidden(text);
  text = rewriteElements(text, /<a\b/gi, (attrs, inner) => {
    const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
    const url = decodeEntities((href?.[1] ?? href?.[2] ?? href?.[3] ?? "").trim());
    const label = withoutTags(inner).replace(/\s+/g, " ").trim();
    const labelText = decodeEntities(label);
    if (!url || /^(javascript|data):/i.test(url) || url.startsWith("#")) return label;
    const shownUrl = url.replace(/^mailto:/i, "");
    if (!labelText || labelText === url || labelText === shownUrl) return shownUrl;
    return `${label} (${shownUrl})`;
  });
  text = replaceImages(text).replace(/<br\s*\/?>/gi, "\n");
  text = replaceTags(text, /<li\b/gi, "\n- ").replace(/<\/(td|th)\s*>/gi, "\t");
  // Record boundaries on the block breaks themselves. The same words can also be
  // in a menu or table of contents. decodeEntities never creates a NUL.
  const mark = Boolean(headings) && !text.includes("\0");
  text = replaceTags(text, BLOCK_TAG_OPEN, "\n", mark);
  text = withoutTags(text.replace(/<\/li\s*>/gi, ""));
  text = decodeEntities(text).replace(/ /g, " ");
  const out: string[] = [];
  let blank = false;
  let level = 0;
  let start = 0;
  for (let row of cleanOutside(text).split("\n")) {
    if (mark && row.startsWith("\0")) {
      const n = Number(row[2]);
      if (row[1] === "+") {
        level = n;
        start = out.length;
      } else {
        const title = out.at(-1);
        if (n === level && title && out.length === start + (out[start] === "" ? 2 : 1)) {
          headings?.push({ line: out.length, level, title });
        }
        level = 0;
      }
      row = row.slice(3);
    }
    const line = row.replace(/[ \t\f\v\r]+/g, " ").trim();
    if (line) {
      if (blank && out.length) out.push("");
      out.push(line);
    }
    blank = !line;
  }
  return out.join("\n");
}
