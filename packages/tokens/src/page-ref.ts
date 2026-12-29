import { cutText, pgTextPrefix } from "./text";

/** The tab sent with a message and its visual pins (ADRs doug-0078 and doug-0087). */
export interface PageViewport {
  width: number;
  height: number;
  dpr?: number;
}

export interface PageAnnotationRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PageAnnotationFrameworkSource {
  file: string;
  line?: number;
  col?: number;
}

export const ANNOTATION_FRAMEWORKS = [
  "react",
  "vue",
  "svelte",
  "angular",
  "solid",
  "web-component",
  "unknown",
] as const;
export type AnnotationFrameworkKind = (typeof ANNOTATION_FRAMEWORKS)[number];

export interface PageAnnotationFramework {
  kind?: AnnotationFrameworkKind;
  component?: string;
  ancestors?: string[];
  source?: PageAnnotationFrameworkSource;
}

export const ANNOTATION_STYLE_KEYS = [
  "color",
  "backgroundColor",
  "fontSize",
  "fontFamily",
  "display",
  "position",
  "padding",
  "margin",
  "borderRadius",
] as const;

export type AnnotationStyleKey = (typeof ANNOTATION_STYLE_KEYS)[number];
export type PageAnnotationStyles = Partial<Record<AnnotationStyleKey, string>>;

export interface PageAnnotation {
  /** 1-based pin index matching the badge drawn on the annotated screenshot (`#1`..`#10`). */
  index: number;
  /** What the person wrote for this pin (trusted author note; may be empty). */
  note: string;
  tag: string;
  id?: string;
  classes?: string[];
  role?: string;
  accessibleName?: string;
  dataTestId?: string;
  selector: string;
  ancestorChain?: string[];
  text?: string;
  outerHtmlSnippet?: string;
  rect: PageAnnotationRect;
  styles?: PageAnnotationStyles;
  framework?: PageAnnotationFramework;
}

export interface PageRef {
  url: string;
  title: string;
  /** What the person had selected on the page. */
  selection?: string;
  /** The page's readable text, cut to `PAGE_LIMITS.text`. */
  text?: string;
  /** Viewport dimensions (CSS pixels) when visual annotations were captured. */
  viewport?: PageViewport;
  /** Pinned visual element annotations (at most `PAGE_LIMITS.maxAnnotations`). */
  annotations?: PageAnnotation[];
}

export interface PageRefInput {
  url: string;
  title?: string;
  selection?: string;
  text?: string;
  viewport?: PageViewport;
  annotations?: PageAnnotation[];
}

export const PAGE_LIMITS = {
  url: 2048,
  title: 300,
  selection: 4000,
  text: 30_000,
  maxAnnotations: 10,
  note: 1000,
  tag: 64,
  id: 200,
  maxClasses: 20,
  className: 120,
  role: 64,
  accessibleName: 300,
  dataTestId: 200,
  selector: 500,
  maxAncestors: 12,
  ancestor: 160,
  elementText: 500,
  outerHtmlSnippet: 1200,
  styleValue: 160,
  frameworkComponent: 160,
  maxFrameworkAncestors: 10,
  frameworkFile: 400,
} as const;

// The panel discards invalid viewport readings and falls back to the pin's position.
// At storage the original message contract bounds numeric fields instead.
type Origin = "panel" | "message";

const FRAMEWORK_SET: ReadonlySet<string> = new Set(ANNOTATION_FRAMEWORKS);

const cut = (value: unknown, max: number): string | undefined => {
  if (typeof value !== "string") return undefined;
  return pgTextPrefix(value, max) || undefined;
};

const cutList = (value: unknown, maxItems: number, maxLen: number): string[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    const s = cut(item, maxLen);
    if (s) out.push(s);
    if (out.length >= maxItems) break;
  }
  return out.length > 0 ? out : undefined;
};

const finiteNumber = (value: unknown, min: number, max: number, decimals = 1): number | null => {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const clamped = Math.min(max, Math.max(min, value));
  if (decimals === 0) return Math.round(clamped);
  const f = 10 ** decimals;
  return Math.round(clamped * f) / f;
};

const positiveInt = (value: unknown, max = 1_000_000): number | undefined => {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return Math.min(max, Math.floor(value));
};

const INPUT_FAST_RE = /<input/i;
const INPUT_TAG_RE = /<input(?=[\s/>]|$)(?:[^>"']|"[^"]*(?:"|$)|'[^']*(?:'|$))*(?:>|$)/gi;

function isWsCode(c: number): boolean {
  if (c <= 32) return c === 32 || (c >= 9 && c <= 13);
  return (
    c === 0xa0 ||
    c === 0x1680 ||
    c === 0xfeff ||
    (c >= 0x2000 && c <= 0x200a) ||
    c === 0x2028 ||
    c === 0x2029 ||
    c === 0x202f ||
    c === 0x205f ||
    c === 0x3000
  );
}

/** Linear-time quote-aware attribute scanner that redacts `value=...` on an `<input>` tag. */
function redactInputTag(tag: string): string {
  const n = tag.length;
  let out = "";
  let last = 0;
  let i = 0;
  while (i < n) {
    const c = tag.charCodeAt(i);
    if (c === 34 || c === 39) {
      const close = tag.indexOf(c === 34 ? '"' : "'", i + 1);
      i = close < 0 ? n : close + 1;
      continue;
    }
    if (isWsCode(c)) {
      const wsStart = i;
      while (i < n && isWsCode(tag.charCodeAt(i))) i++;
      if (
        i + 5 <= n &&
        (tag.charCodeAt(i) | 32) === 118 &&
        (tag.charCodeAt(i + 1) | 32) === 97 &&
        (tag.charCodeAt(i + 2) | 32) === 108 &&
        (tag.charCodeAt(i + 3) | 32) === 117 &&
        (tag.charCodeAt(i + 4) | 32) === 101
      ) {
        let j = i + 5;
        while (j < n && isWsCode(tag.charCodeAt(j))) j++;
        if (j < n && tag.charCodeAt(j) === 61) {
          j++;
          while (j < n && isWsCode(tag.charCodeAt(j))) j++;
          if (j < n) {
            const vc = tag.charCodeAt(j);
            let valEnd = j;
            if (vc === 34 || vc === 39) {
              const close = tag.indexOf(vc === 34 ? '"' : "'", j + 1);
              valEnd = close < 0 ? n : close + 1;
            } else {
              while (valEnd < n && !isWsCode(tag.charCodeAt(valEnd)) && tag.charCodeAt(valEnd) !== 62) valEnd++;
            }
            if (valEnd > j) {
              out += `${tag.slice(last, wsStart)} value="[redacted]"`;
              last = valEnd;
              i = valEnd;
              continue;
            }
          }
        }
      }
      continue;
    }
    i++;
  }
  return last === 0 ? tag : out + tag.slice(last);
}

/** A snippet may already end inside the input's value. Honor quoted > signs and redact through a missing end. */
export function sanitizeOuterHtmlSnippet(raw: string): string {
  if (raw.length < 6 || !raw.includes("<") || !INPUT_FAST_RE.test(raw)) return raw;
  return raw.replace(INPUT_TAG_RE, redactInputTag);
}

export function cleanViewport(raw: unknown, origin: Origin = "panel"): PageViewport | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const v = raw as Record<string, unknown>;
  if (
    origin === "panel" &&
    ((typeof v.width === "number" && v.width <= 0) || (typeof v.height === "number" && v.height <= 0))
  )
    return undefined;
  const width = finiteNumber(v.width, 1, 100_000, 0);
  const height = finiteNumber(v.height, 1, 100_000, 0);
  if (width === null || height === null) return undefined;
  const dpr =
    origin === "panel" && typeof v.dpr === "number" && (v.dpr < 0.1 || v.dpr > 10)
      ? null
      : finiteNumber(v.dpr, 0.1, 10, 2);
  return { width, height, ...(dpr !== null ? { dpr } : {}) };
}

function cleanStyles(raw: unknown): PageAnnotationStyles | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const s = raw as Record<string, unknown>;
  const out: PageAnnotationStyles = {};
  let any = false;
  for (const key of ANNOTATION_STYLE_KEYS) {
    const val = cut(s[key], PAGE_LIMITS.styleValue);
    if (val) {
      out[key] = val;
      any = true;
    }
  }
  return any ? out : undefined;
}

function cleanFramework(raw: unknown): PageAnnotationFramework | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const f = raw as Record<string, unknown>;
  const kind =
    typeof f.kind === "string" && FRAMEWORK_SET.has(f.kind) ? (f.kind as AnnotationFrameworkKind) : undefined;
  const component = cut(f.component, PAGE_LIMITS.frameworkComponent);
  const ancestors = cutList(f.ancestors, PAGE_LIMITS.maxFrameworkAncestors, PAGE_LIMITS.frameworkComponent);
  let source: PageAnnotationFrameworkSource | undefined;
  if (f.source && typeof f.source === "object" && !Array.isArray(f.source)) {
    const src = f.source as Record<string, unknown>;
    const file = cut(src.file, PAGE_LIMITS.frameworkFile);
    if (file) {
      const line = positiveInt(src.line);
      const col = positiveInt(src.col);
      source = { file, ...(line !== undefined ? { line } : {}), ...(col !== undefined ? { col } : {}) };
    }
  }
  if (!kind && !component && !ancestors && !source) return undefined;
  return {
    ...(kind ? { kind } : {}),
    ...(component ? { component } : {}),
    ...(ancestors ? { ancestors } : {}),
    ...(source ? { source } : {}),
  };
}

function cleanRect(raw: unknown): PageAnnotationRect | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const x = finiteNumber(r.x, -100_000, 100_000, 1);
  const y = finiteNumber(r.y, -100_000, 100_000, 1);
  const width = finiteNumber(r.width, 0, 100_000, 1);
  const height = finiteNumber(r.height, 0, 100_000, 1);
  if (x === null || y === null || width === null || height === null) return null;
  return { x, y, width, height };
}

export const pinIndex = (index: unknown): index is number =>
  typeof index === "number" && Number.isInteger(index) && index >= 1 && index <= PAGE_LIMITS.maxAnnotations;

export const pinNote = (note: unknown) => cut(note, PAGE_LIMITS.note) ?? "";

export function cleanAnnotation(raw: unknown, fallbackIndex: number, origin: Origin = "panel"): PageAnnotation | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const a = raw as Record<string, unknown>;
  const selector = cut(a.selector, PAGE_LIMITS.selector);
  const rect = cleanRect(a.rect);
  if (!selector || !rect) return null;
  const idx =
    origin === "panel" && !pinIndex(a.index)
      ? fallbackIndex
      : (finiteNumber(a.index, 1, PAGE_LIMITS.maxAnnotations, 0) ?? fallbackIndex);
  // Lowercasing can expand a single character (İ) into two code units.
  const tag = cut(cut(a.tag, PAGE_LIMITS.tag)?.toLowerCase(), PAGE_LIMITS.tag) ?? "element";
  const note = pinNote(a.note);
  const id = cut(a.id, PAGE_LIMITS.id);
  const classes = cutList(a.classes, PAGE_LIMITS.maxClasses, PAGE_LIMITS.className);
  const role = cut(a.role, PAGE_LIMITS.role);
  const accessibleName = cut(a.accessibleName, PAGE_LIMITS.accessibleName);
  const dataTestId = cut(a.dataTestId, PAGE_LIMITS.dataTestId);
  const ancestorChain = cutList(a.ancestorChain, PAGE_LIMITS.maxAncestors, PAGE_LIMITS.ancestor);
  const text = cut(a.text, PAGE_LIMITS.elementText);
  const rawHtml = cut(a.outerHtmlSnippet, PAGE_LIMITS.outerHtmlSnippet);
  const outerHtmlSnippet = rawHtml
    ? cutText(sanitizeOuterHtmlSnippet(rawHtml), PAGE_LIMITS.outerHtmlSnippet).trimEnd()
    : undefined;
  const styles = cleanStyles(a.styles);
  const framework = cleanFramework(a.framework);
  return {
    index: idx,
    note,
    tag,
    ...(id ? { id } : {}),
    ...(classes ? { classes } : {}),
    ...(role ? { role } : {}),
    ...(accessibleName ? { accessibleName } : {}),
    ...(dataTestId ? { dataTestId } : {}),
    selector,
    ...(ancestorChain ? { ancestorChain } : {}),
    ...(text ? { text } : {}),
    ...(outerHtmlSnippet ? { outerHtmlSnippet } : {}),
    rect,
    ...(styles ? { styles } : {}),
    ...(framework ? { framework } : {}),
  };
}

export function cleanAnnotations(raw: unknown, origin: Origin = "panel"): PageAnnotation[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: PageAnnotation[] = [];
  for (const item of raw) {
    if (out.length >= PAGE_LIMITS.maxAnnotations) break;
    const cleaned = cleanAnnotation(item, out.length + 1, origin);
    if (cleaned) out.push(cleaned);
  }
  return out.length > 0 ? out : undefined;
}

/** An http or https address, as the URL parser writes it (spaces and quotes encoded); null for anything else. */
export function webUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > PAGE_LIMITS.url) return null;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

/** The transport checks the URL again after the browser has percent-encoded it. Never send a partial address. */
export function pageUrl(value: unknown): string | null {
  const url = webUrl(value);
  return url && url.length <= PAGE_LIMITS.url ? url : null;
}

export function tabInfo(raw: unknown): Pick<PageRef, "url" | "title"> | null {
  if (!raw || typeof raw !== "object") return null;
  const tab = raw as Record<string, unknown>;
  const url = pageUrl(tab.url);
  if (!url) return null;
  return { url, title: cut(tab.title, PAGE_LIMITS.title) ?? cutText(new URL(url).host, PAGE_LIMITS.title) };
}

/** A plain read never supplies a person's pin notes. */
export function plainPage(raw: unknown): PageRef | null {
  const tab = tabInfo(raw);
  if (!tab) return null;
  const p = raw as Record<string, unknown>;
  const selection = cut(p.selection, PAGE_LIMITS.selection);
  const text = cut(p.text, PAGE_LIMITS.text);
  return { ...tab, ...(selection ? { selection } : {}), ...(text ? { text } : {}) };
}

export function cleanRead(raw: unknown, origin: Origin = "panel"): PageRef | null {
  const page = plainPage(raw);
  if (!page) return null;
  const p = raw as Record<string, unknown>;
  const viewport = cleanViewport(p.viewport, origin);
  const annotations = cleanAnnotations(p.annotations, origin);
  if (viewport) page.viewport = viewport;
  if (annotations) page.annotations = annotations;
  return page;
}

/** meta.page as stored with a message. */
export function pageRefOf(meta: Record<string, unknown> | null | undefined): PageRef | null {
  return cleanRead(meta?.page, "message");
}
