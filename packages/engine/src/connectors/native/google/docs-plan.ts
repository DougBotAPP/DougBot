import type { schema } from "@dougbot/db";
import { NativeError } from "../types";

type GoogleDocChange = schema.GoogleDocChange;
type ApprovalPreviewChange = schema.ApprovalPreviewChange;

/**
 * A Google Doc read as text the agent edits by exact excerpts, and the plan of one edit
 * (docs/adr/doug-0233-google-docs-edits.md). Pure: no network, no database. The same resolved changes make the
 * `documents.batchUpdate` requests, the card's before and after, and the changes that undo the edit, so what a person
 * approves is what Google applies.
 *
 * Indexes are the document's own: UTF-16 code units, as JavaScript strings count them. A text run's character `i` is
 * at `startIndex + i`. Whatever isn't text (a picture, a page break) holds its indexes with `OBJECT`; the indexes a
 * table's structure takes hold none, so an excerpt never spans them.
 */

/** A non-text element's place in the text: never matched by an excerpt the agent wrote. */
const OBJECT = "\uFFFC";
/** How much text around what an edit wrote is kept with its inverse, on each side, to find it again (`relocate`). */
const NEAR = 40;
/** The text right beside an excerpt that must still stand for a place to be the same one. */
const BESIDE = 8;
/** An excerpt this long says by itself which one it is, wherever it was moved to. */
const LONG_EXCERPT = 24;
/** How much text around a change its preview shows, on each side. */
export const PREVIEW_CONTEXT = 60;
/** The longest piece of a change a preview shows. */
const PREVIEW_TEXT = 1500;

export type Heading = "HEADING_1" | "HEADING_2" | "HEADING_3" | "NORMAL_TEXT";
export const HEADINGS: readonly Heading[] = ["HEADING_1", "HEADING_2", "HEADING_3", "NORMAL_TEXT"];

export type Alignment = "START" | "CENTER" | "END" | "JUSTIFIED";
export const ALIGNMENTS: readonly Alignment[] = ["START", "CENTER", "END", "JUSTIFIED"];
/** The most space before or after a paragraph an edit may set, in points (two inches). */
export const MAX_SPACE = 144;

/** How a paragraph stands on the page: spaces in points, `line` the line spacing as a percentage. */
export interface DocSpacing {
  alignment: Alignment;
  before: number;
  after: number;
  line: number;
}

export interface DocParagraph {
  /** 1-based, in reading order (table cells included). */
  n: number;
  start: number;
  end: number;
  /** Without its closing newline. */
  text: string;
  heading: string | null;
  bullet: boolean;
  /** As it shows: its own settings, else its named style's. */
  spacing: DocSpacing;
  /** What it sets itself, over its named style (null: inherited). */
  own: { alignment: string | null; spaceBefore: number | null; spaceAfter: number | null };
}

export interface DocRun {
  start: number;
  end: number;
  bold: boolean | null;
  italic: boolean | null;
}

export interface DocModel {
  documentId: string;
  title: string;
  revisionId: string;
  /** The tab read; null when the document came without tabs. */
  tabId: string | null;
  tabs: { id: string; title: string }[];
  /** Every character of the tab's body in order, and the document index of each. */
  text: string;
  at: number[];
  paragraphs: DocParagraph[];
  runs: DocRun[];
  /** Each picture in the text: its index and the id Google gave it. */
  pictures: { index: number; id: string }[];
  /** How wide a picture may be, in points: the page without its margins (US Letter's when the document doesn't say). */
  pageWidth: number;
  /** The body's last index (exclusive): its final newline is at `bodyEnd - 1` and is never removed. */
  bodyEnd: number;
}

/** An operation as the agent asks for it (`docs_edit`'s `operations`). */
export interface DocOperation {
  type: "replace_text" | "replace_range" | "insert_text" | "delete_text" | "format" | "insert_image";
  find?: string;
  /** `replace_range`: the exact excerpt the range ends with (`find` is the one it starts with). */
  until?: string;
  replace?: string;
  text?: string;
  after?: string;
  bold?: boolean;
  italic?: boolean;
  heading?: Heading;
  bullets?: boolean;
  /** `format`: on every paragraph the excerpt touches. `insert_text`: on the paragraphs it adds. */
  alignment?: Alignment;
  /** Points. `insert_text`: before the first paragraph it adds. */
  space_before?: number;
  /** Points. `insert_text`: after the last paragraph it adds. */
  space_after?: number;
  /** `insert_image`: a Drive file's id, and how wide it goes in, in points. */
  image?: string;
  /** `insert_image`: a picture's https address on the web, saved to the Drive before any card (`image` then names it). */
  image_url?: string;
  width?: number;
  /** That file as the server read it, never the agent's words (`docs-pictures.ts`): its version and size in pixels. */
  picture?: DocPicture;
}

/** A Drive picture at one version, with its size in pixels. */
export interface DocPicture {
  artifactId: string;
  version: number;
  name: string;
  pixels: { width: number; height: number };
  /** The web address it was saved from (`image_url`). */
  source?: string;
}

/**
 * What an edit or an undo would change isn't as its card showed it any more: someone changed that very excerpt.
 * Nothing is written. The rest of the document changing never raises it.
 */
export class ExcerptChanged extends NativeError {
  constructor(message: string) {
    super("connector.excerpt_changed", message);
    this.name = "ExcerptChanged";
  }
}

// ── Reading ─────────────────────────────────────────────────────────────────

interface RawElement {
  startIndex?: number;
  endIndex?: number;
  textRun?: { content?: string; textStyle?: { bold?: boolean; italic?: boolean } };
  inlineObjectElement?: { inlineObjectId?: string };
  [other: string]: unknown;
}
interface RawDimension {
  /** Google leaves a zero out. */
  magnitude?: number;
  unit?: string;
}
interface RawParagraphStyle {
  namedStyleType?: string;
  alignment?: string;
  spaceAbove?: RawDimension;
  spaceBelow?: RawDimension;
  lineSpacing?: number;
  [other: string]: unknown;
}
interface RawNamedStyles {
  styles?: { namedStyleType?: string; paragraphStyle?: RawParagraphStyle }[];
}
interface RawDocumentStyle {
  pageSize?: { width?: RawDimension };
  marginLeft?: RawDimension;
  marginRight?: RawDimension;
}
interface RawStructural {
  startIndex?: number;
  endIndex?: number;
  paragraph?: { elements?: RawElement[]; paragraphStyle?: RawParagraphStyle; bullet?: unknown };
  table?: { tableRows?: { tableCells?: { content?: RawStructural[] }[] }[] };
}
interface RawTab {
  tabProperties?: { tabId?: string; title?: string };
  documentTab?: {
    body?: { content?: RawStructural[] };
    namedStyles?: RawNamedStyles;
    documentStyle?: RawDocumentStyle;
  };
  childTabs?: RawTab[];
}
export interface RawDocument {
  documentId?: string;
  title?: string;
  revisionId?: string;
  body?: { content?: RawStructural[] };
  namedStyles?: RawNamedStyles;
  documentStyle?: RawDocumentStyle;
  tabs?: RawTab[];
}

function flatTabs(tabs: RawTab[] | undefined, out: RawTab[] = []): RawTab[] {
  for (const tab of tabs ?? []) {
    out.push(tab);
    flatTabs(tab.childTabs, out);
  }
  return out;
}

const points = (d: RawDimension | undefined): number | null => (d ? (d.magnitude ?? 0) : null);
const alignmentOf = (given: string | undefined): Alignment | null =>
  ALIGNMENTS.includes(given as Alignment) ? (given as Alignment) : null;

/** How a named style's paragraphs stand: its own settings, else the normal text's, as Google inherits them. */
function namedSpacing(styles: RawNamedStyles | undefined): (named: string | null) => DocSpacing {
  const known = new Map((styles?.styles ?? []).map((s) => [s.namedStyleType ?? "", s.paragraphStyle]));
  return (named) => {
    const from = [known.get(named ?? "NORMAL_TEXT"), known.get("NORMAL_TEXT")];
    const pick = <T>(of: (s: RawParagraphStyle | undefined) => T | null | undefined, none: T): T =>
      of(from[0]) ?? of(from[1]) ?? none;
    return {
      alignment: pick((s) => alignmentOf(s?.alignment), "START"),
      before: pick((s) => points(s?.spaceAbove), 0),
      after: pick((s) => points(s?.spaceBelow), 0),
      line: pick((s) => s?.lineSpacing, 100),
    };
  };
}

/** US Letter without its one-inch margins, and the least a page is taken for. */
const PAGE_WIDTH = 468;
const PAGE_LEAST = 72;

function pageWidthOf(style: RawDocumentStyle | undefined): number {
  const page = points(style?.pageSize?.width);
  if (!page) return PAGE_WIDTH;
  return Math.max(page - (points(style?.marginLeft) ?? 72) - (points(style?.marginRight) ?? 72), PAGE_LEAST);
}

/** The document's text, paragraphs and runs, from `documents.get` with `includeTabsContent=true` (or without). */
export function readDocument(raw: RawDocument, tabId?: string | null): DocModel {
  const tabs = flatTabs(raw.tabs);
  const listed = tabs.map((t) => ({ id: t.tabProperties?.tabId ?? "", title: t.tabProperties?.title ?? "" }));
  let content: RawStructural[];
  let styles: RawNamedStyles | undefined;
  let page: RawDocumentStyle | undefined;
  let chosen: string | null = null;
  if (tabs.length > 0) {
    const tab = tabId ? tabs.find((t) => t.tabProperties?.tabId === tabId) : tabs[0];
    if (!tab) {
      throw new NativeError(
        "connector.refused",
        `This document has no tab "${tabId}". Its tabs: ${listed.map((t) => `${t.id} (${t.title})`).join(", ")}.`,
      );
    }
    chosen = tab.tabProperties?.tabId ?? null;
    content = tab.documentTab?.body?.content ?? [];
    styles = tab.documentTab?.namedStyles;
    page = tab.documentTab?.documentStyle;
  } else {
    if (tabId) throw new NativeError("connector.refused", `This document has no tab "${tabId}".`);
    content = raw.body?.content ?? [];
    styles = raw.namedStyles;
    page = raw.documentStyle;
  }
  const spacingOf = namedSpacing(styles);
  const chunks: string[] = [];
  const at: number[] = [];
  const paragraphs: DocParagraph[] = [];
  const runs: DocRun[] = [];
  const pictures: DocModel["pictures"] = [];
  let bodyEnd = 1;
  const walk = (items: RawStructural[]) => {
    for (const item of items) {
      if (typeof item.endIndex === "number") bodyEnd = Math.max(bodyEnd, item.endIndex);
      if (item.paragraph) {
        let text = "";
        for (const el of item.paragraph.elements ?? []) {
          const start = el.startIndex ?? 0;
          if (el.textRun) {
            const content = el.textRun.content ?? "";
            if (content.length > 0) {
              chunks.push(content);
              for (let i = 0; i < content.length; i++) at.push(start + i);
            }
            text += content;
            runs.push({
              start,
              end: start + content.length,
              bold: el.textRun.textStyle?.bold ?? null,
              italic: el.textRun.textStyle?.italic ?? null,
            });
          } else if (typeof el.endIndex === "number") {
            const count = Math.max(0, el.endIndex - start);
            if (count > 0) {
              const placeholder = OBJECT.repeat(count);
              chunks.push(placeholder);
              for (let i = start; i < el.endIndex; i++) at.push(i);
              text += placeholder;
            }
            const picture = el.inlineObjectElement?.inlineObjectId;
            if (picture) pictures.push({ index: start, id: picture });
          }
        }
        const style = item.paragraph.paragraphStyle;
        const named = spacingOf(style?.namedStyleType ?? null);
        const [spaceBefore, spaceAfter] = [points(style?.spaceAbove), points(style?.spaceBelow)];
        paragraphs.push({
          n: paragraphs.length + 1,
          start: item.startIndex ?? 0,
          end: item.endIndex ?? 0,
          text: text.replace(/\n$/, ""),
          heading: style?.namedStyleType ?? null,
          bullet: item.paragraph.bullet !== undefined && item.paragraph.bullet !== null,
          spacing: {
            alignment: alignmentOf(style?.alignment) ?? named.alignment,
            before: spaceBefore ?? named.before,
            after: spaceAfter ?? named.after,
            line: style?.lineSpacing ?? named.line,
          },
          own: { alignment: style?.alignment ?? null, spaceBefore, spaceAfter },
        });
      } else if (item.table) {
        for (const row of item.table.tableRows ?? []) for (const cell of row.tableCells ?? []) walk(cell.content ?? []);
      }
      // A section break and a table of contents hold no text an agent edits.
    }
  };
  walk(content);
  return {
    documentId: raw.documentId ?? "",
    title: raw.title ?? "",
    revisionId: raw.revisionId ?? "",
    tabId: chosen,
    tabs: listed,
    text: chunks.join(""),
    at,
    paragraphs,
    runs,
    pictures,
    pageWidth: pageWidthOf(page),
    bodyEnd,
  };
}

/** A Docs link (`/document/d/<id>/…?tab=t.0`) or a bare id: the document's id and the tab the link names. */
export function documentRef(given: string): { documentId: string; tabId: string | null } {
  const raw = given.trim();
  const fromUrl = raw.match(/\/document\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]{10,})/);
  if (fromUrl?.[1]) {
    let tabId: string | null = null;
    try {
      tabId = new URL(raw).searchParams.get("tab");
    } catch {
      tabId = raw.match(/[?&]tab=([^&#]+)/)?.[1] ?? null;
    }
    return { documentId: fromUrl[1], tabId: tabId?.trim() || null };
  }
  if (/^[A-Za-z0-9_-]{10,}$/.test(raw)) return { documentId: raw, tabId: null };
  throw new NativeError(
    "connector.refused",
    "That isn't a Google Docs link or document id: give the link (https://docs.google.com/document/d/…) or the id.",
  );
}

// ── How it is laid out ──────────────────────────────────────────────────────

/** A paragraph with nothing on it: how many documents separate their blocks. */
export const isEmptyLine = (p: DocParagraph) => p.text.trim() === "";
const inPoints = (n: number) => `${Math.round(n * 10) / 10}pt`;

/** The spacing most of a document's paragraphs of normal text have: what `docs_read` says once, for all of them. */
export function usualSpacing(model: DocModel): DocSpacing | null {
  const text = model.paragraphs.filter((p) => !isEmptyLine(p));
  const body = text.filter((p) => (p.heading ?? "NORMAL_TEXT") === "NORMAL_TEXT");
  const counts = new Map<string, { n: number; spacing: DocSpacing }>();
  for (const { spacing } of body.length > 0 ? body : text) {
    const key = JSON.stringify(spacing);
    const seen = counts.get(key);
    if (seen) seen.n += 1;
    else counts.set(key, { n: 1, spacing });
  }
  let most: { n: number; spacing: DocSpacing } | null = null;
  for (const c of counts.values()) if (!most || c.n > most.n) most = c;
  return most?.spacing ?? null;
}

/** What of a paragraph's spacing isn't the document's usual, in words ("CENTER, 24pt before"); "" when all is. */
export function spacingWords(p: DocParagraph, usual: DocSpacing | null): string {
  const s = p.spacing;
  return [
    s.alignment !== (usual?.alignment ?? "START") ? s.alignment : null,
    s.before !== (usual?.before ?? 0) ? `${inPoints(s.before)} before` : null,
    s.after !== (usual?.after ?? 0) ? `${inPoints(s.after)} after` : null,
    s.line !== (usual?.line ?? 100) ? `line spacing ${Math.round(s.line)}%` : null,
  ]
    .filter(Boolean)
    .join(", ");
}

/**
 * How a document keeps its paragraphs apart, and what that asks of a new block: what a person sees on the page and
 * the text alone doesn't say. Only numbers and our own words: safe beside the document's text, not part of it.
 */
export function layoutWords(model: DocModel): string {
  const usual = usualSpacing(model);
  if (!usual) return "Layout: the document is empty.";
  const texts = model.paragraphs.filter((p) => !isEmptyLine(p));
  // Between two texts: the document's last lines may be empty with nothing under them.
  const last = texts.at(-1)?.n ?? 0;
  const first = texts[0]?.n ?? 0;
  const blank = model.paragraphs.filter((p) => isEmptyLine(p) && p.n > first && p.n < last).length;
  const spaced = usual.before + usual.after > 0;
  const apart =
    blank > 0 && spaced
      ? `by empty lines (${blank}) and by the space around paragraphs`
      : blank > 0
        ? `by empty lines (${blank}): keep one before and after a new block`
        : spaced
          ? "by the space around paragraphs, with no empty lines: a new paragraph copies it, and needs no empty line"
          : "by nothing: no empty lines and no space around them, so a new line stands right against the text above it. A separate block (signature, title, section) needs an empty line before it, or space_before";
  const trailing = model.paragraphs.length - last;
  const end =
    trailing === 0
      ? ""
      : trailing === 1
        ? ` It ends with an empty line: text inserted at the end takes that line, right under paragraph ${last}${spaced ? "" : " with nothing between them"}.`
        : ` It ends with ${trailing} empty lines: text inserted at the end takes the last one.`;
  return `Layout: usual paragraph ${usual.alignment}, ${inPoints(usual.before)} before, ${inPoints(usual.after)} after, line spacing ${Math.round(usual.line)}%. Paragraphs are kept apart ${apart}.${end}`;
}

// ── Finding an excerpt ──────────────────────────────────────────────────────

const shown = (s: string, max = 80) => {
  const one = s.replace(/\n/g, "⏎");
  return one.length > max ? `${one.slice(0, max)}…` : one;
};

/** The one place an excerpt is, as document indexes `[start, end)`: refused when it is missing or not unique. */
export function locate(model: DocModel, find: string, what = "text"): { start: number; end: number } {
  const i = findOnce(model, find, what);
  const start = model.at[i] as number;
  const last = model.at[i + find.length - 1] as number;
  if (last - start !== find.length - 1) {
    throw new NativeError(
      "connector.refused",
      `The ${what} "${shown(find)}" crosses a table cell's edge: change one cell at a time. Nothing was changed.`,
    );
  }
  return { start, end: last + 1 };
}

/** Where an excerpt is in the document's text (an offset in `model.text`): refused when it is missing or not unique. */
function findOnce(model: DocModel, find: string, what: string): number {
  if (!find) throw new NativeError("connector.refused", `The ${what} to find is empty.`);
  const found: number[] = [];
  for (let i = model.text.indexOf(find); i !== -1; i = model.text.indexOf(find, i + 1)) {
    found.push(i);
    if (found.length > 50) break;
  }
  if (found.length === 0) {
    throw new NativeError(
      "connector.refused",
      `The ${what} "${shown(find)}" isn't in the document as it is now (exact characters, line breaks included). Read it again with docs_read and copy the excerpt exactly. Nothing was changed.`,
    );
  }
  if (found.length > 1) {
    throw new NativeError(
      "connector.refused",
      `The ${what} "${shown(find)}" appears ${found.length > 50 ? "more than 50" : found.length} times in the document: give a longer excerpt, with words around it, so it appears exactly once. Nothing was changed.`,
    );
  }
  return found[0] as number;
}

/**
 * The text from where `find` starts to where `until` ends, as document indexes `[start, end)`, and that text: one
 * run of words, refused when it holds a picture or crosses a table's structure, or when `until` comes first.
 */
export function locateRange(
  model: DocModel,
  find: string,
  until: string,
  label: string,
): { start: number; end: number; old: string } {
  const i = findOnce(model, find, `start of ${label}`);
  const j = findOnce(model, until, `end of ${label}`);
  const to = j + until.length;
  if (to <= i || j < i) {
    throw new NativeError(
      "connector.refused",
      `${label}: "until" must come after "find" in the document. Nothing was changed.`,
    );
  }
  const old = model.text.slice(i, to);
  if (old.includes(OBJECT)) throw new NativeError("connector.refused", `The text of ${label} ${HOLDS_PICTURE}`);
  const start = model.at[i] as number;
  const last = model.at[to - 1] as number;
  if (last - start !== to - 1 - i) {
    throw new NativeError(
      "connector.refused",
      `${label} crosses a table's edge: change the text before, inside and after the table as separate operations. Nothing was changed.`,
    );
  }
  return { start, end: last + 1, old };
}

const WORDISH = /[\p{L}\p{N}]/u;
const DIGIT = /\p{N}/u;

/**
 * Whether the piece `[from, to)` of a text starts or ends in the middle of a word or a number ("R$ 10 mil" inside
 * "R$ 10 milhões", "10" inside "10,50"): how someone typing right against an excerpt changes it while its own
 * characters stay.
 */
export function cutsWord(text: string, from: number, to: number): boolean {
  if (to <= from) return false;
  const [first = "", before = ""] = [text[from], text[from - 1]];
  if (WORDISH.test(first) && WORDISH.test(before)) return true;
  if (DIGIT.test(first) && /[.,]/.test(before) && DIGIT.test(text[from - 2] ?? "")) return true;
  return cutsWordEnd(text, to);
}

/** `cutsWord` at the piece's end alone. */
function cutsWordEnd(text: string, to: number): boolean {
  const [last = "", after = ""] = [text[to - 1], text[to]];
  if (WORDISH.test(last) && WORDISH.test(after)) return true;
  return DIGIT.test(last) && /[.,]/.test(after) && DIGIT.test(text[to + 1] ?? "");
}

// ── Sorted-array helpers ────────────────────────────────────────────────────

function lowerBound(arr: readonly number[], target: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((arr[mid] as number) < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function indexOfSorted(arr: readonly number[], target: number): number {
  const i = lowerBound(arr, target);
  return i < arr.length && arr[i] === target ? i : -1;
}

function overlapping<T extends { start: number; end: number }>(items: readonly T[], start: number, end: number): T[] {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((items[mid] as T).end <= start) lo = mid + 1;
    else hi = mid;
  }
  const out: T[] = [];
  for (let i = lo; i < items.length; i++) {
    const item = items[i] as T;
    if (item.start >= end) break;
    if (item.end > start) out.push(item);
  }
  return out;
}

function paragraphAt(paragraphs: readonly DocParagraph[], index: number): DocParagraph | undefined {
  let lo = 0;
  let hi = paragraphs.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((paragraphs[mid] as DocParagraph).end <= index) lo = mid + 1;
    else hi = mid;
  }
  const p = paragraphs[lo];
  return p && p.start <= index && index < p.end ? p : undefined;
}

function paragraphStartingAt(paragraphs: readonly { start: number; end: number }[], start: number): boolean {
  let lo = 0;
  let hi = paragraphs.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((paragraphs[mid] as { start: number }).start < start) lo = mid + 1;
    else hi = mid;
  }
  return lo < paragraphs.length && (paragraphs[lo] as { start: number }).start === start;
}

function paragraphEndingAt<T extends { start: number; end: number }>(
  paragraphs: readonly T[],
  end: number,
): T | undefined {
  let lo = 0;
  let hi = paragraphs.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((paragraphs[mid] as T).end < end) lo = mid + 1;
    else hi = mid;
  }
  return lo < paragraphs.length && (paragraphs[lo] as T).end === end ? paragraphs[lo] : undefined;
}

// ── Resolving ───────────────────────────────────────────────────────────────

const textBetween = (model: DocModel, start: number, end: number) => {
  if (end <= start) return "";
  const lo = lowerBound(model.at, start);
  const hi = lowerBound(model.at, end);
  return model.text.slice(lo, hi);
};

function priorStyles(model: DocModel, start: number, end: number): NonNullable<GoogleDocChange["restore"]> {
  const runs = overlapping(model.runs, start, end).map((r) => ({
    start: Math.max(r.start, start),
    end: Math.min(r.end, end),
    bold: r.bold,
    italic: r.italic,
  }));
  const paragraphs = overlapping(model.paragraphs, start, end).map((p) => ({
    start: p.start,
    end: p.end,
    heading: p.heading,
    bullet: p.bullet,
    ...p.own,
  }));
  return { runs, paragraphs, fields: {} };
}

type Style = NonNullable<GoogleDocChange["style"]>;

/** The alignment and spaces an operation sets, checked. */
function blockStyleOf(op: DocOperation, label: string): Style {
  const style: Style = {};
  if (op.alignment) {
    if (!ALIGNMENTS.includes(op.alignment)) {
      throw new NativeError("connector.refused", `${label}: alignment is one of ${ALIGNMENTS.join(", ")}.`);
    }
    style.alignment = op.alignment;
  }
  for (const [name, to] of [
    ["space_before", "spaceBefore"],
    ["space_after", "spaceAfter"],
  ] as const) {
    const given = op[name];
    if (given === undefined || given === null) continue;
    if (typeof given !== "number" || !(given >= 0 && given <= MAX_SPACE)) {
      throw new NativeError("connector.refused", `${label}: ${name} is a number of points from 0 to ${MAX_SPACE}.`);
    }
    style[to] = given;
  }
  return style;
}

/**
 * The lines of an inserted text that end up as paragraphs of their own, as offsets in it: not a piece that joins what
 * stands before or after its place, nor an empty line. `into`: the last of them closes the paragraph it went into, so
 * that one keeps what the insertion sets once its text is gone, unless put back.
 */
function newParagraphs(at: number, text: string, paragraphs: { start: number; end: number }[]) {
  const starts = paragraphStartingAt(paragraphs, at);
  const ends = paragraphEndingAt(paragraphs, at + 1) !== undefined;
  const lines = text.split("\n");
  let from = 0;
  const own: { from: number; to: number; last: boolean }[] = [];
  lines.forEach((line, i) => {
    const alone = (i > 0 || starts) && (i < lines.length - 1 || ends);
    if (alone && line.trim()) own.push({ from, to: from + line.length, last: i === lines.length - 1 });
    from += line.length + 1;
  });
  return { own, into: own.at(-1)?.last === true };
}

/**
 * Where text with no anchor goes: the document's end, as a paragraph of its own unless it says otherwise (it starts
 * with a space or a line break). It never runs into the last line's words.
 */
function atTheEnd(model: DocModel, text: string): string {
  const last = model.paragraphs.at(-1);
  return last && !isEmptyLine(last) && !/^\s/.test(text) ? `\n${text}` : text;
}

/** The tallest a picture goes in when nobody says its size, so it never takes a page of its own. */
const PICTURE_TALLEST = 500;
export const PICTURE_NARROWEST = 20;

/** A picture's size on the page, in points: as asked, else its own (96 pixels to the inch) made to fit. */
function pictureSize(pixels: DocPicture["pixels"], asked: number | undefined, page: number, label: string) {
  if (asked !== undefined && asked !== null) {
    if (typeof asked !== "number" || !(asked >= PICTURE_NARROWEST)) {
      throw new NativeError("connector.refused", `${label}: width is a number of points from ${PICTURE_NARROWEST}.`);
    }
  }
  const own = pixels.width * 0.75;
  const tallest = (PICTURE_TALLEST * pixels.width) / pixels.height;
  const width = Math.min(asked ?? Math.min(own, tallest), page);
  const at = (n: number) => Math.max(1, Math.round(n * 10) / 10);
  return { width: at(width), height: at((width * pixels.height) / pixels.width) };
}

/**
 * A picture on a line of its own, right under the paragraph its anchor ends in (or at the document's end): never in
 * the middle of anyone's sentence. An empty line there takes it. Inside a list item it stays in that item, under its
 * text, instead of making an empty item for it.
 */
function resolvePicture(model: DocModel, op: DocOperation, label: string): GoogleDocChange {
  const picture = op.picture;
  if (!picture) throw new NativeError("connector.refused", `${label} needs "image": a Drive file's id.`);
  const last = op.after ? locate(model, op.after, `anchor of ${label}`).end - 1 : model.bodyEnd - 1;
  const home = paragraphAt(model.paragraphs, last);
  if (!home) throw new NativeError("connector.refused", `${label}: there is no line to put the picture under.`);
  const at = home.end - 1;
  const inItem = home.bullet && !isEmptyLine(home);
  const text = `${isEmptyLine(home) ? "" : inItem ? "\v" : "\n"}${OBJECT}`;
  const { artifactId, version, name, pixels, source } = picture;
  const size = pictureSize(pixels, op.width, model.pageWidth, label);
  const change: GoogleDocChange = {
    kind: "insert",
    start: at,
    end: at,
    old: "",
    text,
    image: { artifactId, version, name, ...size, ...(source ? { source } : {}) },
  };
  const style = blockStyleOf(op, label);
  if (inItem) {
    if (Object.keys(style).length === 0) return change;
    throw new NativeError(
      "connector.refused",
      `${label} goes inside a list item, which has one alignment and spacing: leave them out, or anchor it after a paragraph. Nothing was changed.`,
    );
  }
  // Under a title the new line would be a title too, an empty one in the document's outline.
  if ((home.heading ?? "NORMAL_TEXT") !== "NORMAL_TEXT") style.heading = "NORMAL_TEXT";
  if (Object.keys(style).length === 0) return change;
  return {
    ...change,
    style,
    paragraphs: [{ from: text.length - 1, to: text.length }],
    restore: { ...priorStyles(model, home.start, home.end), runs: [] },
  };
}

/** The operations with each picture as their card showed it: to find where they go, never to write them. */
export function withShownPictures(operations: DocOperation[], shown: ApprovalPreviewChange[]): DocOperation[] {
  return operations.map((op) => {
    const image = op.type === "insert_image" && shownOf(op, shown)?.image;
    if (!image) return op;
    const { artifactId, version, name, width, height, source } = image;
    return { ...op, picture: { artifactId, version, name, pixels: { width, height }, ...(source ? { source } : {}) } };
  });
}

const HOLDS_PICTURE =
  "has a picture (or another object) inside, which a text edit would delete for good: change the text before and after it as separate excerpts. Nothing was changed.";

/** Each operation as a change at fixed indexes of the document as read: refused when any excerpt is unclear. */
export function resolveOperations(model: DocModel, operations: DocOperation[]): GoogleDocChange[] {
  if (operations.length === 0) throw new NativeError("connector.refused", "No operations: nothing to change.");
  const changes = operations.map((op, n): GoogleDocChange => {
    const label = `operation ${n + 1} (${op.type})`;
    if (op.type === "replace_text" || op.type === "delete_text") {
      const { start, end } = locate(model, op.find ?? "", `text of ${label}`);
      if (op.find?.includes(OBJECT))
        throw new NativeError("connector.refused", `The text of ${label} ${HOLDS_PICTURE}`);
      const text = op.type === "replace_text" ? (op.replace ?? "") : "";
      if (op.type === "replace_text" && op.replace === undefined) {
        throw new NativeError("connector.refused", `${label} needs "replace": the new text.`);
      }
      return { kind: text ? "replace" : "delete", start, end, old: op.find ?? "", text };
    }
    if (op.type === "replace_range") {
      if (op.replace === undefined)
        throw new NativeError("connector.refused", `${label} needs "replace": the new text.`);
      const { start, end, old } = locateRange(model, op.find ?? "", op.until ?? "", label);
      const text = op.replace;
      return { kind: text ? "replace" : "delete", start, end, old, text };
    }
    if (op.type === "insert_text") {
      const text = op.text ?? "";
      if (!text) throw new NativeError("connector.refused", `${label} needs "text": what to insert.`);
      const at = op.after ? locate(model, op.after, `anchor of ${label}`).end : model.bodyEnd - 1;
      const change: GoogleDocChange = {
        kind: "insert",
        start: at,
        end: at,
        old: "",
        text: op.after ? text : atTheEnd(model, text),
      };
      const style = blockStyleOf(op, label);
      if (op.heading) {
        if (!HEADINGS.includes(op.heading)) {
          throw new NativeError("connector.refused", `${label}: heading is one of ${HEADINGS.join(", ")}.`);
        }
        style.heading = op.heading;
      }
      if (typeof op.bullets === "boolean") style.bullets = op.bullets;
      // Bold and italic go on the inserted words themselves: nothing of the document's own to put back.
      const words: Style = {};
      if (typeof op.bold === "boolean") words.bold = op.bold;
      if (typeof op.italic === "boolean") words.italic = op.italic;
      if (Object.keys(style).length === 0) {
        return Object.keys(words).length === 0 ? change : { ...change, style: words };
      }
      const { own, into } = newParagraphs(at, change.text, model.paragraphs);
      if (own.length === 0) {
        throw new NativeError(
          "connector.refused",
          `${label} adds no paragraph of its own to align, space, make a heading or a list: start its text with a line break ("\\n"), or use format. Nothing was changed.`,
        );
      }
      const home = paragraphEndingAt(model.paragraphs, at + 1);
      return {
        ...change,
        style: { ...style, ...words },
        paragraphs: own.map(({ from, to }) => ({ from, to })),
        ...(into && home ? { restore: { ...priorStyles(model, home.start, home.end), runs: [] } } : {}),
      };
    }
    if (op.type === "insert_image") return resolvePicture(model, op, label);
    if (op.type === "format") {
      const { start, end } = locate(model, op.find ?? "", `text of ${label}`);
      const style: Style = blockStyleOf(op, label);
      if (typeof op.bold === "boolean") style.bold = op.bold;
      if (typeof op.italic === "boolean") style.italic = op.italic;
      if (op.heading) {
        if (!HEADINGS.includes(op.heading)) {
          throw new NativeError("connector.refused", `${label}: heading is one of ${HEADINGS.join(", ")}.`);
        }
        style.heading = op.heading;
      }
      if (typeof op.bullets === "boolean") style.bullets = op.bullets;
      if (Object.keys(style).length === 0) {
        throw new NativeError(
          "connector.refused",
          `${label} says no style: bold, italic, heading, bullets, alignment, space_before or space_after.`,
        );
      }
      const prior = priorStyles(model, start, end);
      return { kind: "format", start, end, old: op.find ?? "", text: op.find ?? "", style, restore: prior };
    }
    throw new NativeError("connector.refused", `Unknown operation "${String(op.type)}".`);
  });
  checkChanges(model, changes);
  return changes;
}

const EXCERPT_CHANGED =
  "Someone changed this very excerpt after the request was made, so nothing was written (DougBot never writes over anyone's words). Read the document again with docs_read and propose the change again with docs_edit on what it says now, on a new card. Tell the person in one plain sentence that the excerpt changed while the request waited.";

/** The text of a preview right beside its change, without the mark of what was cut; null: cut too short to tell. */
const besideShown = (side: string, cut: boolean) => (cut && side.replaceAll("…", "") === "" ? null : side);

/** What a card showed of an operation, found by its own words (each excerpt occurs once, so at most one matches). */
function shownOf(op: DocOperation, shown: ApprovalPreviewChange[]): ApprovalPreviewChange | undefined {
  if (op.type === "insert_image") {
    const source = op.image_url?.trim();
    return shown.find((c) => c.image && (source ? c.image.source === source : c.image.artifactId === op.image));
  }
  if (op.type === "insert_text") {
    const text = cutMiddle(clean((op.text ?? "").split("")));
    return shown.find((c) => c.kind === "insert" && c.after.text === text);
  }
  const text = cutMiddle(clean((op.find ?? "").split("")));
  const format = op.type === "format";
  return shown.find((c) => (c.kind === "format") === format && c.kind !== "insert" && c.before.text === text);
}

/**
 * The document's text without the edits made here (`ours`, what puts them back) and where `[start, end)` was in it;
 * null when one of them wrote there: that text is theirs, not what a card asked before showed.
 */
function beforeOurs(model: DocModel, ours: GoogleDocChange[], start: number, end: number) {
  if (ours.length === 0 || ours.some((c) => c.start < end && start < c.end)) return null;
  const view = viewOf(applyRequests(model, requestsFor(ours, model.tabId)));
  const i = indexOfSorted(view.at, shiftedIndex(ours, start));
  return i < 0 ? null : { text: view.text, i };
}

/** Whether one side of a place is what the card showed there: a line break alone tells nothing. */
function sameSide(now: string, side: string, way: "before" | "after"): boolean {
  const shown = way === "before" ? side.replace(/^…/, "").slice(-BESIDE) : side.replace(/…$/, "").slice(0, BESIDE);
  if (!/[\p{L}\p{N}]/u.test(shown)) return false;
  return way === "before" ? now.endsWith(shown) : now.startsWith(shown);
}

/**
 * Whether a picture still goes where its card showed it. It goes under the whole paragraph its anchor ends in, so what
 * was typed against the anchor stays above it; but the anchor's words may now stand only somewhere else.
 */
function pictureStands(
  model: DocModel,
  op: DocOperation,
  shown: ApprovalPreviewChange[] | null,
  ours: GoogleDocChange[],
): boolean {
  const card = shown ? shownOf(op, shown) : undefined;
  if (!card) return true;
  const { start } = resolvePicture(model, op, op.type);
  const beside = (text: string, i: number) =>
    sameSide(clean(text.slice(Math.max(0, i - PREVIEW_CONTEXT), i).split("")), card.before.lead, "before") ||
    sameSide(clean(text.slice(i, i + PREVIEW_CONTEXT).split("")), card.before.tail, "after");
  if (beside(model.text, indexOfSorted(model.at, start))) return true;
  const then = beforeOurs(model, ours, start, start);
  return then !== null && beside(then.text, then.i);
}

/**
 * The operations on a document that moved since the agent read it (`docs_read`) or a person saw its card: resolved
 * again where each excerpt stands now, wherever the changes around it pushed it. Refused as `ExcerptChanged` when an
 * excerpt is gone, repeated, had something typed against it ("R$ 10 mil" now "R$ 10 milhões"), or its words now stand
 * somewhere else entirely (a short excerpt with neither side as the card showed it). `shown`: the card's changes; null
 * before there is a card, when an excerpt inside a word is refused too, since nobody saw it. `ours`: what puts back
 * the edits made here since that card, where they stand now: a neighbour one of them changed (the same round's, on the
 * line above and the one below) is read as the card showed it, never taken for someone moving the excerpt.
 */
export function resolveMoved(
  model: DocModel,
  operations: DocOperation[],
  shown: ApprovalPreviewChange[] | null,
  ours: GoogleDocChange[] = [],
): GoogleDocChange[] {
  // The two anchors do not identify changes between them. Re-review against the latest document before replacing a range.
  if (operations.some((op) => op.type === "replace_range")) throw new ExcerptChanged(EXCERPT_CHANGED);
  let changes: GoogleDocChange[];
  try {
    changes = resolveOperations(model, operations);
  } catch (error) {
    // Before the card, the agent reads which excerpt is unclear; after it, only a change by someone explains it.
    if (shown && error instanceof NativeError) throw new ExcerptChanged(EXCERPT_CHANGED);
    throw error;
  }
  for (const op of operations) {
    if (op.type === "insert_image") {
      if (op.after && !pictureStands(model, op, shown, ours)) throw new ExcerptChanged(EXCERPT_CHANGED);
      continue;
    }
    const inserts = op.type === "insert_text";
    const excerpt = (inserts ? op.after : op.find) ?? "";
    // An insertion with no anchor goes to the document's end, wherever that is now.
    if (!excerpt) continue;
    const from = model.text.indexOf(excerpt);
    const to = from + excerpt.length;
    const card = shown ? shownOf(op, shown) : undefined;
    // An insertion only needs its anchor's end: that is where its text goes.
    const cutNow = inserts ? cutsWordEnd(model.text, to) : cutsWord(model.text, from, to);
    if (cutNow) {
      const lead = card?.before.lead ?? "";
      const piece = `${lead}${card?.before.text ?? ""}`;
      const then = `${piece}${card?.before.tail ?? ""}`;
      const cutThen =
        card !== undefined && (inserts ? cutsWordEnd(then, piece.length) : cutsWord(then, lead.length, piece.length));
      if (!cutThen) throw new ExcerptChanged(EXCERPT_CHANGED);
    }
    if (!card || inserts || excerpt.length >= LONG_EXCERPT) continue;
    const lead = besideShown(card.before.lead, card.before.lead.startsWith("…"));
    const tail = besideShown(card.before.tail, card.before.tail.endsWith("…"));
    const beside = (text: string, i: number) => {
      const leadNow = clean(text.slice(Math.max(0, i - PREVIEW_CONTEXT), i).split(""));
      const tailNow = clean(text.slice(i + excerpt.length, i + excerpt.length + PREVIEW_CONTEXT).split(""));
      const sameLead = lead !== null && (lead === "" ? leadNow === "" : leadNow.endsWith(lead.slice(-BESIDE)));
      const sameTail = tail !== null && (tail === "" ? tailNow === "" : tailNow.startsWith(tail.slice(0, BESIDE)));
      return sameLead || sameTail;
    };
    if (beside(model.text, from)) continue;
    const start = model.at[from] as number;
    const then = beforeOurs(model, ours, start, start + excerpt.length);
    if (!then || !beside(then.text, then.i)) throw new ExcerptChanged(EXCERPT_CHANGED);
  }
  return changes;
}

/** Changes that may go together: inside the body, its last newline kept, none overlapping or at the same place. */
export function checkChanges(model: DocModel, changes: GoogleDocChange[]) {
  checkBounds(model, changes);
  const sorted = [...changes].sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < sorted.length; i++) {
    const a = sorted[i - 1] as GoogleDocChange;
    const b = sorted[i] as GoogleDocChange;
    if (b.start < a.end || b.start === a.start) {
      throw new NativeError(
        "connector.refused",
        "Two operations touch the same text: make one operation of them, or edit in two steps. Nothing was changed.",
      );
    }
  }
}

/**
 * Changes inside the body that keep its last newline. An undo's changes are only held to this: an edit's inverse may
 * put back two neighbours at one place (a deleted excerpt right before a replaced one), in the order `requestsFor`
 * keeps.
 */
export function checkBounds(model: DocModel, changes: GoogleDocChange[]) {
  for (const c of changes) {
    if (c.start < 1 || c.end > model.bodyEnd || c.start > c.end) {
      throw new NativeError("connector.refused", "A change falls outside the document's text. Nothing was changed.");
    }
    if (c.kind !== "insert" && c.kind !== "format" && c.kind !== "restore" && c.end >= model.bodyEnd) {
      throw new NativeError(
        "connector.refused",
        "A change would remove the document's last line break, which Google keeps: leave the final line break out of the excerpt. Nothing was changed.",
      );
    }
  }
}

// ── The requests ────────────────────────────────────────────────────────────

const range = (start: number, end: number, tabId: string | null) => ({
  startIndex: start,
  endIndex: end,
  ...(tabId ? { tabId } : {}),
});

const BULLETS = "BULLET_DISC_CIRCLE_SQUARE";

/** A paragraph style's fields to set, each only when given; null: back to what the named style says. */
interface ParagraphSet {
  heading?: string | undefined;
  alignment?: string | null | undefined;
  spaceBefore?: number | null | undefined;
  spaceAfter?: number | null | undefined;
}

const inPt = (magnitude: number | null | undefined) =>
  typeof magnitude === "number" ? { magnitude, unit: "PT" } : magnitude;

/** One `updateParagraphStyle`; none when nothing is set. A field in the mask with no value goes back to inherited. */
function paragraphStyleRequests(at: ReturnType<typeof range>, set: ParagraphSet): Record<string, unknown>[] {
  const given = Object.entries({
    namedStyleType: set.heading,
    alignment: set.alignment,
    spaceAbove: inPt(set.spaceBefore),
    spaceBelow: inPt(set.spaceAfter),
  }).filter(([, value]) => value !== undefined);
  if (given.length === 0) return [];
  const paragraphStyle = Object.fromEntries(given.filter(([, value]) => value !== null));
  return [{ updateParagraphStyle: { range: at, paragraphStyle, fields: given.map(([field]) => field).join(",") } }];
}

type Restore = NonNullable<GoogleDocChange["restore"]>;

/** What puts a paragraph's own alignment and spaces back, for the ones an edit set. */
const blockBack = (p: Restore["paragraphs"][number], fields: Restore["fields"]): ParagraphSet => ({
  ...(fields.heading ? { heading: p.heading ?? "NORMAL_TEXT" } : {}),
  ...(fields.alignment ? { alignment: p.alignment ?? null } : {}),
  ...(fields.spaceBefore ? { spaceBefore: p.spaceBefore ?? null } : {}),
  ...(fields.spaceAfter ? { spaceAfter: p.spaceAfter ?? null } : {}),
});

const PICTURE_SCHEME = "drive-picture:";
/** Stands for a picture's link in a plan's requests: the link is made only when they are about to go (`withLinks`). */
export const pictureUri = (image: schema.GoogleDocImage) => `${PICTURE_SCHEME}${image.artifactId}:${image.version}`;

/** A plan's requests with each picture's link in its place. */
export async function withLinks(
  requests: Record<string, unknown>[],
  link: (artifactId: string, version: number) => Promise<string>,
): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  for (const r of requests) {
    const insert = r.insertInlineImage as { uri: string } | undefined;
    if (!insert) {
      out.push(r);
      continue;
    }
    const [id = "", version = ""] = insert.uri.slice(PICTURE_SCHEME.length).split(":");
    out.push({ insertInlineImage: { ...insert, uri: await link(id, Number(version)) } });
  }
  return out;
}

/** One change's requests, at the indexes of the document as it is when they run. */
function requestsOf(c: GoogleDocChange, tabId: string | null): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  if (c.kind === "replace" || c.kind === "delete") {
    out.push({ deleteContentRange: { range: range(c.start, c.end, tabId) } });
  }
  if ((c.kind === "replace" || c.kind === "insert") && c.text) {
    // A picture's own character is the picture itself, put in after the line break that sets it apart.
    const words = c.image ? c.text.replaceAll(OBJECT, "") : c.text;
    const at = (index: number) => ({ index, ...(tabId ? { tabId } : {}) });
    if (words) out.push({ insertText: { location: at(c.start), text: words } });
    if (c.image) {
      const pt = (magnitude: number) => ({ magnitude, unit: "PT" });
      out.push({
        insertInlineImage: {
          uri: pictureUri(c.image),
          location: at(c.start + words.length),
          objectSize: { width: pt(c.image.width), height: pt(c.image.height) },
        },
      });
    }
  }
  if (c.kind === "insert" && c.style && !c.image) {
    const textStyle: Record<string, boolean> = {};
    if (c.style.bold !== undefined) textStyle.bold = c.style.bold;
    if (c.style.italic !== undefined) textStyle.italic = c.style.italic;
    const fields = Object.keys(textStyle);
    if (fields.length > 0 && c.text) {
      out.push({
        updateTextStyle: { range: range(c.start, c.start + c.text.length, tabId), textStyle, fields: fields.join(",") },
      });
    }
  }
  if (c.kind === "insert" && c.style) {
    const { heading, alignment, spaceBefore, spaceAfter, bullets } = c.style;
    const added = c.paragraphs ?? [];
    for (const p of bullets === undefined ? [] : added) {
      const at = range(c.start + p.from, c.start + p.to, tabId);
      out.push(
        bullets
          ? { createParagraphBullets: { range: at, bulletPreset: BULLETS } }
          : { deleteParagraphBullets: { range: at } },
      );
    }
    added.forEach((p, i) => {
      const at = range(c.start + p.from, c.start + p.to, tabId);
      out.push(
        ...paragraphStyleRequests(at, {
          heading,
          alignment,
          ...(i === 0 ? { spaceBefore } : {}),
          ...(i === added.length - 1 ? { spaceAfter } : {}),
        }),
      );
    });
  }
  // The paragraph an undone insertion went into, one again: the style the insertion left on it goes back.
  const home = c.kind === "delete" ? c.restore?.paragraphs[0] : undefined;
  if (home && c.restore) {
    out.push(...paragraphStyleRequests(range(c.start, c.start + 1, tabId), blockBack(home, c.restore.fields)));
    const { bullets } = c.restore.fields;
    if (bullets === "created" && !home.bullet) {
      out.push({ deleteParagraphBullets: { range: range(c.start, c.start + 1, tabId) } });
    } else if (bullets === "deleted" && home.bullet) {
      out.push({ createParagraphBullets: { range: range(c.start, c.start + 1, tabId), bulletPreset: BULLETS } });
    }
  }
  if (c.kind === "format" && c.style) {
    const textStyle: Record<string, boolean> = {};
    const fields: string[] = [];
    if (c.style.bold !== undefined) {
      textStyle.bold = c.style.bold;
      fields.push("bold");
    }
    if (c.style.italic !== undefined) {
      textStyle.italic = c.style.italic;
      fields.push("italic");
    }
    if (fields.length > 0) {
      out.push({ updateTextStyle: { range: range(c.start, c.end, tabId), textStyle, fields: fields.join(",") } });
    }
    const { heading, alignment, spaceBefore, spaceAfter } = c.style;
    out.push(...paragraphStyleRequests(range(c.start, c.end, tabId), { heading, alignment, spaceBefore, spaceAfter }));
    if (c.style.bullets === true) {
      out.push({ createParagraphBullets: { range: range(c.start, c.end, tabId), bulletPreset: BULLETS } });
    } else if (c.style.bullets === false) {
      out.push({ deleteParagraphBullets: { range: range(c.start, c.end, tabId) } });
    }
  }
  if (c.kind === "restore" && c.restore) {
    const { fields } = c.restore;
    const textFields = [fields.bold ? "bold" : null, fields.italic ? "italic" : null].filter(Boolean) as string[];
    if (textFields.length > 0) {
      for (const run of c.restore.runs) {
        const textStyle: Record<string, boolean> = {};
        // A field in the mask with no value goes back to what the paragraph's style says (Google's own rule).
        if (fields.bold && run.bold !== null) textStyle.bold = run.bold;
        if (fields.italic && run.italic !== null) textStyle.italic = run.italic;
        out.push({
          updateTextStyle: { range: range(run.start, run.end, tabId), textStyle, fields: textFields.join(",") },
        });
      }
    }
    for (const p of c.restore.paragraphs) {
      out.push(...paragraphStyleRequests(range(p.start, p.end, tabId), blockBack(p, fields)));
      if (fields.bullets === "created" && !p.bullet) {
        out.push({ deleteParagraphBullets: { range: range(p.start, p.end, tabId) } });
      } else if (fields.bullets === "deleted" && p.bullet) {
        out.push({ createParagraphBullets: { range: range(p.start, p.end, tabId), bulletPreset: BULLETS } });
      }
    }
  }
  return out;
}

/**
 * The order changes resolved on one revision run in: the last place first, so an earlier change never moves the
 * indexes of a later one; at one place, the later in the list first, so the earlier one's text ends up before it.
 */
function runOrder(changes: GoogleDocChange[]): GoogleDocChange[] {
  return changes
    .map((c, i) => ({ c, i }))
    .sort((a, b) => b.c.start - a.c.start || b.i - a.i)
    .map(({ c }) => c);
}

/** The `batchUpdate` requests for changes resolved on one revision, in `runOrder`. */
export function requestsFor(changes: GoogleDocChange[], tabId: string | null): Record<string, unknown>[] {
  return runOrder(changes).flatMap((c) => requestsOf(c, tabId));
}

// ── After the edit ──────────────────────────────────────────────────────────

const delta = (c: GoogleDocChange) => c.text.length - (c.end - c.start);
const changesText = (c: GoogleDocChange) => c.kind !== "format" && c.kind !== "restore";

/**
 * Where an index of the document as read lands once the changes ran (in `runOrder`): moved by every other change
 * whose text ends up before it. A range that ends at or before it does; an insertion at exactly that index does only
 * when it is `self`'s own place and comes earlier in the list (its text goes first). `self`, the change the index
 * belongs to, moves nothing of its own.
 */
export function shiftedIndex(changes: GoogleDocChange[], index: number, self?: GoogleDocChange): number {
  const own = self ? changes.indexOf(self) : -1;
  let shift = 0;
  changes.forEach((c, i) => {
    if (c === self || !changesText(c) || c.end > index) return;
    const before = c.end < index || c.start < c.end || (self !== undefined && self.start === index && i < own);
    if (before) shift += delta(c);
  });
  return index + shift;
}

/**
 * Precomputed O(log K) shifter matching `shiftedIndex(changes, index, self)` for repeated queries in one pass.
 */
function createShifter(changes: GoogleDocChange[]) {
  const indexMap = new Map<GoogleDocChange, number>();
  const entries: { end: number; isInsert: number; orig: number; change: GoogleDocChange; d: number }[] = [];
  for (let i = 0; i < changes.length; i++) {
    const c = changes[i] as GoogleDocChange;
    indexMap.set(c, i);
    if (!changesText(c)) continue;
    entries.push({ end: c.end, isInsert: c.start === c.end ? 1 : 0, orig: i, change: c, d: delta(c) });
  }
  entries.sort((a, b) => a.end - b.end || a.isInsert - b.isInsert || a.orig - b.orig);
  const prefix = new Array<number>(entries.length + 1);
  prefix[0] = 0;
  for (let i = 0; i < entries.length; i++) {
    prefix[i + 1] = (prefix[i] as number) + (entries[i] as (typeof entries)[number]).d;
  }
  const shift = (index: number, self?: GoogleDocChange): number => {
    const own = self !== undefined ? (indexMap.get(self) ?? -1) : -1;
    const includeInserts = self !== undefined && self.start === index;
    // Count entries strictly satisfying `before` in `shiftedIndex`.
    let lo = 0;
    let hi = entries.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const e = entries[mid] as (typeof entries)[number];
      const inRange = e.end < index || (e.end === index && (e.isInsert === 0 || (includeInserts && e.orig < own)));
      if (inRange) lo = mid + 1;
      else hi = mid;
    }
    let total = prefix[lo] as number;
    if (self !== undefined && changesText(self)) {
      const selfIsInsert = self.start === self.end ? 1 : 0;
      const selfInRange = self.end < index || (self.end === index && selfIsInsert === 0);
      if (selfInRange) total -= delta(self);
    }
    return index + total;
  };
  return { shift };
}

/**
 * The changes that put the document back, at the indexes of the revision the edit leaves, in the order of the places
 * the edit changed (so two of them at one place run as `runOrder` needs). `left`: the document as the edit leaves it
 * (`applyRequests`), so each keeps what stands around it and can be found again once the document moves (`placesOf`).
 */
export function inverseOf(changes: GoogleDocChange[], left?: (string | null)[]): GoogleDocChange[] {
  const view = left ? viewOf(left) : null;
  const cache: OccurrenceCache | undefined = view ? new Map() : undefined;
  const contiguous = view ? isContiguous(view) : true;
  const shifter = createShifter(changes);
  return [...changes]
    .sort((a, b) => a.start - b.start)
    .map((c) => backOf(shifter.shift, c))
    .map((c) => (view ? { ...c, near: nearOf(view, c, cache, contiguous) } : c));
}

const blockFields = (style: GoogleDocChange["style"]): Restore["fields"] => ({
  ...(style?.heading !== undefined ? { heading: true } : {}),
  ...(style?.alignment !== undefined ? { alignment: true } : {}),
  ...(style?.spaceBefore !== undefined ? { spaceBefore: true } : {}),
  ...(style?.spaceAfter !== undefined ? { spaceAfter: true } : {}),
});

function backOf(shift: (index: number, self?: GoogleDocChange) => number, c: GoogleDocChange): GoogleDocChange {
  const start = shift(c.start, c);
  if (c.kind === "replace") return { kind: "replace", start, end: start + c.text.length, old: c.text, text: c.old };
  if (c.kind === "insert") {
    const back: GoogleDocChange = { kind: "delete", start, end: start + c.text.length, old: c.text, text: "" };
    if (c.image) back.image = c.image;
    if (!c.restore) return back;
    // The paragraph put back is the one at `start` once the text is gone: its indexes here are never read.
    const fields = blockFields(c.style);
    if (c.style?.bullets !== undefined) fields.bullets = c.style.bullets ? "created" : "deleted";
    return { ...back, restore: { runs: [], paragraphs: c.restore.paragraphs, fields } };
  }
  if (c.kind === "delete") return { kind: "insert", start, end: start, old: "", text: c.old };
  const prior = c.restore ?? { runs: [], paragraphs: [], fields: {} };
  const fields = blockFields(c.style);
  if (c.style?.bold !== undefined) fields.bold = true;
  if (c.style?.italic !== undefined) fields.italic = true;
  if (c.style?.bullets !== undefined) fields.bullets = c.style.bullets ? "created" : "deleted";
  const move = (i: number) => shift(i, c);
  return {
    kind: "restore",
    start,
    end: start + (c.end - c.start),
    old: c.old,
    text: c.old,
    ...(c.style ? { style: c.style } : {}),
    restore: {
      runs: prior.runs.map((r) => ({ ...r, start: move(r.start), end: move(r.end) })),
      paragraphs: prior.paragraphs.map((p) => ({ ...p, start: move(p.start), end: move(p.end) })),
      fields,
    },
  };
}

// ── Finding what an edit wrote again ─────────────────────────────────────────

/** A document's characters in order and the index of each: a piece whose indexes jump crosses a table's structure. */
interface TextView {
  text: string;
  at: number[];
}

type OccurrenceCache = Map<string, number[]>;

function viewOf(cells: (string | null)[]): TextView {
  const at: number[] = [];
  const chars: string[] = [];
  for (let i = 0; i < cells.length; i++) {
    const c = cells[i];
    if (c === null || c === undefined) continue;
    chars.push(c);
    at.push(i);
  }
  return { text: chars.join(""), at };
}

const joined = (v: TextView, from: number, to: number) =>
  to <= from || (v.at[to - 1] as number) - (v.at[from] as number) === to - 1 - from;

const isContiguous = (v: TextView) =>
  v.at.length <= 1 || (v.at[v.at.length - 1] as number) - (v.at[0] as number) === v.at.length - 1;

function occurrences(text: string, needle: string, cache?: OccurrenceCache): number[] {
  if (cache) {
    const cached = cache.get(needle);
    if (cached) return cached;
  }
  const positions: number[] = [];
  if (needle) {
    for (let p = text.indexOf(needle); p !== -1; p = text.indexOf(needle, p + 1)) {
      positions.push(p);
    }
  }
  if (cache) cache.set(needle, positions);
  return positions;
}

/** Up to `reach` characters right before (or from) a place, stopping at the edge of its table cell or the document. */
function sideOf(v: TextView, i: number, reach: number, way: "before" | "after"): string {
  let n = 0;
  if (way === "before") {
    while (n < reach && i - n - 1 >= 0 && (i >= v.at.length || v.at[i - n - 1] === (v.at[i] as number) - n - 1)) n++;
    return v.text.slice(i - n, i);
  }
  while (n < reach && i + n < v.at.length && v.at[i + n] === (v.at[i] as number) + n) n++;
  return v.text.slice(i, i + n);
}

type Near = NonNullable<GoogleDocChange["near"]>;
/** The least a line's own text says to tell a place by. */
const WORDY = 3;
/** How far around itself a place is told by, the surest first; 0: by its own words alone. */
const REACHES = [NEAR, BESIDE, 0] as const;

/** The part of a side in the place's own line, up to `BESIDE`: a line's edge is an edge like the document's own. */
const ownLine = {
  before: (side: string) => side.slice(side.lastIndexOf("\n") + 1).slice(-BESIDE),
  after: (side: string) => {
    const nl = side.indexOf("\n");
    const line = nl === -1 ? side : side.slice(0, nl);
    return line.slice(0, BESIDE);
  },
};

/** What must be the same around a place at a reach: all of it (`NEAR`), its own line's (`BESIDE`), nothing (0). */
const sidesAt = (sides: Pick<Near, "before" | "after">, reach: number) =>
  reach === NEAR
    ? sides
    : reach === BESIDE
      ? { before: ownLine.before(sides.before), after: ownLine.after(sides.after) }
      : { before: "", after: "" };

/** The same around it: exactly, or, in its own line, with someone's text beyond a line's old start or end. */
const sameSides = (has: Pick<Near, "before" | "after">, want: Pick<Near, "before" | "after">, reach: number) =>
  reach === NEAR
    ? has.before === want.before && has.after === want.after
    : has.before.endsWith(want.before) && has.after.startsWith(want.after);

const sidesOf = (v: TextView, i: number, length: number) => ({
  before: sideOf(v, i, NEAR, "before"),
  after: sideOf(v, i + length, NEAR, "after"),
});

/** Every place that holds `old` with the same text around it at that reach (`old` empty: a seam between them). */
function standing(
  v: TextView,
  old: string,
  near: Pick<Near, "before" | "after">,
  reach: number,
  cache?: OccurrenceCache,
  contiguous = isContiguous(v),
  baseMatches?: readonly number[],
): number[] {
  const want = sidesAt(near, reach);
  if (reach === 0) {
    if (!old) return [];
    const positions = occurrences(v.text, old, cache);
    if (contiguous) return positions;
    const found: number[] = [];
    for (let k = 0; k < positions.length; k++) {
      const i = positions[k] as number;
      if (joined(v, i, i + old.length)) found.push(i);
    }
    return found;
  }
  const lead = want.before.length;
  const afterLen = want.after.length;
  const exactFullNear = contiguous && reach === NEAR && lead === NEAR && afterLen === NEAR;
  if (baseMatches && old.length > 0 && baseMatches.length * 32 <= v.text.length) {
    const found: number[] = [];
    const text = v.text;
    const oldLen = old.length;
    const bFirst = lead > 0 ? want.before.charCodeAt(0) : -1;
    const bMidIdx = lead >> 1;
    const bMid = lead > 1 ? want.before.charCodeAt(bMidIdx) : -1;
    const bLast = lead > 0 ? want.before.charCodeAt(lead - 1) : -1;
    const aFirst = afterLen > 0 ? want.after.charCodeAt(0) : -1;
    const aMidIdx = afterLen >> 1;
    const aMid = afterLen > 1 ? want.after.charCodeAt(aMidIdx) : -1;
    const aLast = afterLen > 0 ? want.after.charCodeAt(afterLen - 1) : -1;
    for (let k = 0; k < baseMatches.length; k++) {
      const i = baseMatches[k] as number;
      if (i < lead || i + oldLen + afterLen > text.length) continue;
      if (bLast !== -1 && text.charCodeAt(i - 1) !== bLast) continue;
      if (bFirst !== -1 && text.charCodeAt(i - lead) !== bFirst) continue;
      if (bMid !== -1 && text.charCodeAt(i - lead + bMidIdx) !== bMid) continue;
      if (aFirst !== -1 && text.charCodeAt(i + oldLen) !== aFirst) continue;
      if (aLast !== -1 && text.charCodeAt(i + oldLen + afterLen - 1) !== aLast) continue;
      if (aMid !== -1 && text.charCodeAt(i + oldLen + aMidIdx) !== aMid) continue;
      if (lead > 0 && !text.startsWith(want.before, i - lead)) continue;
      if (afterLen > 0 && !text.startsWith(want.after, i + oldLen)) continue;
      if (exactFullNear) {
        found.push(i);
        continue;
      }
      const has = sidesAt(sidesOf(v, i, oldLen), reach);
      if (sameSides(has, want, reach)) found.push(i);
    }
    return found;
  }
  const seek = want.before + old + want.after;
  if (!seek) return [];
  const found: number[] = [];
  for (let p = v.text.indexOf(seek); p !== -1; p = v.text.indexOf(seek, p + 1)) {
    const i = p + lead;
    if (exactFullNear) {
      found.push(i);
      continue;
    }
    if (!contiguous && !joined(v, i, i + old.length)) continue;
    const has = sidesAt(sidesOf(v, i, old.length), reach);
    if (sameSides(has, want, reach)) found.push(i);
  }
  return found;
}

/** What stands around a change's place, and which of the places alike it is, in the document as the edit leaves it. */
function nearOf(v: TextView, c: GoogleDocChange, cache?: OccurrenceCache, contiguous = isContiguous(v)): Near {
  const i = indexOfSorted(v.at, c.start);
  const sides = sidesOf(v, i, c.old.length);
  if (c.old.length > 0) {
    const found0 = standing(v, c.old, sides, 0, cache, contiguous);
    if (found0.length === 1 && found0[0] === i) {
      return { ...sides, nth: [0, 0, 0], of: [1, 1, 1] };
    }
    const foundNear = standing(v, c.old, sides, NEAR, cache, contiguous, found0);
    const foundBeside = standing(v, c.old, sides, BESIDE, cache, contiguous, found0);
    return {
      ...sides,
      nth: [indexOfSorted(foundNear, i), indexOfSorted(foundBeside, i), indexOfSorted(found0, i)],
      of: [foundNear.length, foundBeside.length, found0.length],
    };
  }
  const alike = REACHES.map((reach) => standing(v, c.old, sides, reach, cache, contiguous));
  return { ...sides, nth: alike.map((found) => indexOfSorted(found, i)), of: alike.map((found) => found.length) };
}

/** Where a change's place is now (as a position in the text), or null when what stood there was changed. */
function placeNow(
  model: DocModel,
  c: GoogleDocChange,
  cache?: OccurrenceCache,
  contiguous = isContiguous(model),
): number | null {
  const near = c.near;
  const baseMatches =
    c.old.length > 0 ? standing(model, c.old, { before: "", after: "" }, 0, cache, contiguous) : undefined;
  if (!near) {
    return c.old.length >= LONG_EXCERPT && baseMatches && baseMatches.length === 1 ? (baseMatches[0] as number) : null;
  }
  if (baseMatches && baseMatches.length === 0) return null;
  for (const [k, reach] of REACHES.entries()) {
    const of = near.of[k] ?? 0;
    const found =
      reach === 0 && baseMatches ? baseMatches : standing(model, c.old, near, reach, cache, contiguous, baseMatches);
    // Places alike are told apart by their order only while all of them stand, with everything around them.
    if (of === 0 || found.length !== of || (of > 1 && reach !== NEAR)) continue;
    const i = found[near.nth[k] ?? -1];
    if (i === undefined) continue;
    if (reach === NEAR) return i;
    // Less of what surrounded it stands: not grown into another word, and, when its own line says little, still
    // beside what one of its sides had.
    const then = `${near.before}${c.old}${near.after}`;
    const cutThen = cutsWord(then, near.before.length, near.before.length + c.old.length);
    if (cutsWord(model.text, i, i + c.old.length) && !cutThen) return null;
    const line = sidesAt(near, reach);
    if (
      line.before.length + c.old.length + line.after.length >= LONG_EXCERPT / 2 &&
      (reach || c.old.length >= LONG_EXCERPT)
    )
      return i;
    const now = sidesOf(model, i, c.old.length);
    const own = sidesAt(near, BESIDE);
    const one =
      now.before.slice(-BESIDE) === near.before.slice(-BESIDE) ||
      now.after.slice(0, BESIDE) === near.after.slice(0, BESIDE) ||
      (own.before.length >= WORDY && now.before.endsWith(own.before)) ||
      (own.after.length >= WORDY && now.after.startsWith(own.after));
    return one ? i : null;
  }
  return null;
}

/** Whether a style an edit set is still what the text at `[start, end)` has. */
function styleKept(model: DocModel, start: number, end: number, style: NonNullable<GoogleDocChange["style"]>) {
  const runs = overlapping(model.runs, start, end);
  const paragraphs = overlapping(model.paragraphs, start, end);
  return (
    (style.bold === undefined || runs.every((r) => (r.bold ?? false) === style.bold)) &&
    (style.italic === undefined || runs.every((r) => (r.italic ?? false) === style.italic)) &&
    (style.heading === undefined || paragraphs.every((p) => (p.heading ?? "NORMAL_TEXT") === style.heading)) &&
    (style.bullets === undefined || paragraphs.every((p) => p.bullet === style.bullets)) &&
    (style.alignment === undefined || paragraphs.every((p) => p.spacing.alignment === style.alignment)) &&
    (style.spaceBefore === undefined || paragraphs.every((p) => p.spacing.before === style.spaceBefore)) &&
    (style.spaceAfter === undefined || paragraphs.every((p) => p.spacing.after === style.spaceAfter))
  );
}

/**
 * An edit's inverse where each piece stands in the document now, whatever changed around it; null for a piece someone
 * changed. The text it holds is what the edit wrote, word for word, so putting it back takes nobody else's words.
 */
export function placesOf(model: DocModel, inverse: GoogleDocChange[]): (GoogleDocChange | null)[] {
  const taken: { start: number; end: number }[] = [];
  const cache: OccurrenceCache = new Map();
  const contiguous = isContiguous(model);
  return inverse.map((c) => {
    if (c.image) return pictureNow(model, c);
    const i = placeNow(model, c, cache, contiguous);
    const start = i === null ? undefined : model.at[i];
    if (start === undefined) return null;
    const end = start + c.old.length;
    if (c.old && taken.some((t) => t.start < end && start < t.end)) return null;
    if (c.kind === "restore" && c.style && !styleKept(model, start, end, c.style)) return null;
    if (c.old) taken.push({ start, end });
    return movedTo(c, start);
  });
}

/**
 * Where a picture an edit put in is now, told by the id Google gave it, so nobody else's picture is ever taken for it;
 * null once it is gone. Its line goes with it only while it is alone there: with a caption typed beside it, or its line
 * joined to another, the picture leaves and every word stays.
 */
function pictureNow(model: DocModel, c: GoogleDocChange): GoogleDocChange | null {
  const index = model.pictures.find((p) => p.id === c.image?.objectId)?.index;
  if (index === undefined) return null;
  const i = indexOfSorted(model.at, index);
  const lead = c.old.length - 1;
  const from = i - lead;
  const whole = from >= 0 && joined(model, from, i + 1) && model.text.slice(from, i + 1) === c.old;
  const beforeIt = lead > 0 ? "" : (model.text[i - 1] ?? "\n");
  const alone = whole && model.text[i + 1] === "\n" && (lead > 0 || beforeIt === "\n" || !joined(model, i - 1, i + 1));
  const { restore, ...bare } = c;
  const only = { ...bare, old: OBJECT, start: index, end: index + 1 };
  if (!alone) return only;
  if (c.old[0] !== "\n") return movedTo(c, index - lead);
  // The line above takes the picture's line break, and that line's style with it: it gets back the one it has now, as
  // someone may have written it, or changed it, since the picture went in.
  const above = paragraphEndingAt(model.paragraphs, index);
  const own = paragraphAt(model.paragraphs, index);
  if (!above || !own || own.start !== index || above.bullet !== own.bullet) return only;
  const fields: Restore["fields"] = {
    ...restore?.fields,
    ...((above.heading ?? "NORMAL_TEXT") !== (own.heading ?? "NORMAL_TEXT") ? { heading: true } : {}),
    ...((above.own.alignment ?? null) !== (own.own.alignment ?? null) ? { alignment: true } : {}),
    ...((above.own.spaceBefore ?? null) !== (own.own.spaceBefore ?? null) ? { spaceBefore: true } : {}),
    ...((above.own.spaceAfter ?? null) !== (own.own.spaceAfter ?? null) ? { spaceAfter: true } : {}),
  };
  const at = { ...bare, start: index - lead, end: index + 1 };
  if (Object.keys(fields).length === 0) return at;
  return { ...at, restore: { ...priorStyles(model, above.start, above.end), runs: [], fields } };
}

/**
 * An edit's inverse with the ids Google gave the pictures it put in, in the order it says them back: that of the
 * requests (`runOrder`).
 */
export function withPictureIds(
  changes: GoogleDocChange[],
  inverse: GoogleDocChange[],
  ids: (string | null)[],
): GoogleDocChange[] {
  const put = runOrder(changes).filter((c) => c.image);
  // `inverse` is in the order of the places changed (`inverseOf`), as `changes` sorted by theirs.
  const placed = [...changes].sort((a, b) => a.start - b.start);
  return inverse.map((back, i) => {
    const change = placed[i];
    const id = change?.image ? ids[put.indexOf(change)] : null;
    return back.image && id ? { ...back, image: { ...back.image, objectId: id } } : back;
  });
}

/** An inverse's change at another place of the document, its styles' own places with it. */
function movedTo(c: GoogleDocChange, start: number): GoogleDocChange {
  const by = start - c.start;
  const end = start + c.old.length;
  if (!c.restore) return { ...c, start, end };
  return {
    ...c,
    start,
    end,
    restore: {
      ...c.restore,
      runs: c.restore.runs.map((r) => ({ ...r, start: r.start + by, end: r.end + by })),
      // A paragraph's style goes to every paragraph its range touches: the part inside the excerpt is enough, and
      // the rest of the paragraph may have grown or shrunk since.
      paragraphs: c.restore.paragraphs.map((p) => ({
        ...p,
        start: Math.max(p.start, c.start) + by,
        end: Math.min(p.end, c.end) + by,
      })),
    },
  };
}

/**
 * `picked` and whatever of the same edit touches it, one after the other (indexes of `places`, sorted): nothing stands
 * between them, so one can't be told from the next once either is gone, and they go back together.
 */
export function goingTogether(places: (GoogleDocChange | null)[], picked: number[]): number[] {
  const all = new Set(picked);
  for (let grown = true; grown; ) {
    grown = false;
    places.forEach((c, i) => {
      if (!c || all.has(i)) return;
      const touches = [...all].some((k) => {
        const other = places[k];
        return other && (other.end === c.start || c.end === other.start);
      });
      if (!touches) return;
      all.add(i);
      grown = true;
    });
  }
  return [...all].sort((a, b) => a - b);
}

/**
 * An edit's inverse once some of its actions went back (`gone`, by index): each of the others where the write leaves
 * it and with what stands around it then, so it is found again although a neighbour changed. One not standing in the
 * document read (`places` null) stays as it was kept.
 */
export function inverseWithout(
  model: DocModel,
  inverse: GoogleDocChange[],
  places: (GoogleDocChange | null)[],
  gone: number[],
): GoogleDocChange[] {
  const back = gone.map((i) => places[i]).filter((c) => c != null);
  const view = viewOf(applyRequests(model, requestsFor(back, model.tabId)));
  const cache: OccurrenceCache = new Map();
  const contiguous = isContiguous(view);
  const goneSet = new Set(gone);
  return inverse.map((kept, i) => {
    const place = places[i];
    if (!place || goneSet.has(i)) return kept;
    // In the list's own order: at one place, an earlier one's text goes before it and a later one's after.
    const around = places.filter((c, k) => c && (k === i || goneSet.has(k))) as GoogleDocChange[];
    const moved = movedTo(place, shiftedIndex(around, place.start, place));
    return { ...moved, near: nearOf(view, moved, cache, contiguous) };
  });
}

/** Whether each change still finds the text it expects (an undo, before it asks anyone). */
export function expectText(model: DocModel, changes: GoogleDocChange[]) {
  for (const c of changes) {
    if (c.kind === "insert") continue;
    const now = textBetween(model, c.start, c.end);
    if (now !== c.old) {
      throw new NativeError(
        "connector.refused",
        `The document no longer has "${shown(c.old)}" where the edit left it: someone changed it. Nothing was changed; read it again with docs_read.`,
      );
    }
  }
}

// ── What it looks like ──────────────────────────────────────────────────────

/** The document as one string by index (a table's structure as empty slots), to apply the requests to. */
function byIndex(model: DocModel): (string | null)[] {
  const out: (string | null)[] = new Array(model.bodyEnd).fill(null);
  for (let i = 0; i < model.at.length; i++) out[model.at[i] as number] = model.text[i] as string;
  return out;
}

type RequestPiece =
  | { kind: "base"; start: number; len: number }
  | { kind: "nulls"; len: number }
  | { kind: "text"; value: string; start: number; len: number };

function splitPieceAt(pieces: RequestPiece[], offset: number): number {
  if (offset <= 0) return 0;
  let pos = 0;
  for (let i = 0; i < pieces.length; i++) {
    const p = pieces[i] as RequestPiece;
    const end = pos + p.len;
    if (offset === pos) return i;
    if (offset < end) {
      const leftLen = offset - pos;
      const rightLen = p.len - leftLen;
      const right: RequestPiece =
        p.kind === "base"
          ? { kind: "base", start: p.start + leftLen, len: rightLen }
          : p.kind === "nulls"
            ? { kind: "nulls", len: rightLen }
            : { kind: "text", value: p.value, start: p.start + leftLen, len: rightLen };
      p.len = leftLen;
      pieces.splice(i + 1, 0, right);
      return i + 1;
    }
    pos = end;
  }
  return pieces.length;
}

/**
 * The document's text once the requests ran, as Google would leave it: their `deleteContentRange`, `insertText` and
 * `insertInlineImage` in order (style requests leave the text as it is).
 */
export function applyRequests(model: DocModel, requests: Record<string, unknown>[]): (string | null)[] {
  const fastContiguous =
    model.text.length > 0 &&
    model.at[0] === 1 &&
    model.at[model.text.length - 1] === model.text.length &&
    model.bodyEnd === model.text.length + 1;
  const base = fastContiguous ? null : byIndex(model);
  const pieces: RequestPiece[] = fastContiguous
    ? [
        { kind: "nulls", len: 1 },
        { kind: "text", value: model.text, start: 0, len: model.text.length },
      ]
    : base && base.length > 0
      ? [{ kind: "base", start: 0, len: base.length }]
      : [];
  for (const r of requests) {
    const del = r.deleteContentRange as { range: { startIndex: number; endIndex: number } } | undefined;
    if (del) {
      const len = del.range.endIndex - del.range.startIndex;
      if (len > 0) {
        const lo = splitPieceAt(pieces, del.range.startIndex);
        const hi = splitPieceAt(pieces, del.range.endIndex);
        if (hi > lo) pieces.splice(lo, hi - lo);
      }
    }
    const ins = r.insertText as { location: { index: number }; text: string } | undefined;
    if (ins && ins.text.length > 0) {
      const at = splitPieceAt(pieces, ins.location.index);
      pieces.splice(at, 0, { kind: "text", value: ins.text, start: 0, len: ins.text.length });
    }
    const picture = r.insertInlineImage as { location: { index: number } } | undefined;
    if (picture) {
      const at = splitPieceAt(pieces, picture.location.index);
      pieces.splice(at, 0, { kind: "text", value: OBJECT, start: 0, len: 1 });
    }
  }
  let total = 0;
  for (let i = 0; i < pieces.length; i++) total += (pieces[i] as RequestPiece).len;
  const out: (string | null)[] = new Array(total);
  let cursor = 0;
  for (let i = 0; i < pieces.length; i++) {
    const p = pieces[i] as RequestPiece;
    if (p.kind === "base") {
      const src = base as (string | null)[];
      for (let j = 0; j < p.len; j++) out[cursor++] = src[p.start + j] ?? null;
    } else if (p.kind === "nulls") {
      for (let j = 0; j < p.len; j++) out[cursor++] = null;
    } else {
      for (let j = 0; j < p.len; j++) out[cursor++] = p.value[p.start + j] as string;
    }
  }
  return out;
}

const clean = (cells: (string | null)[]) =>
  cells
    .filter((c): c is string => c !== null)
    .join("")
    .replaceAll(OBJECT, "");

const cutLead = (s: string) => (s.length > PREVIEW_CONTEXT ? `…${s.slice(-PREVIEW_CONTEXT).replace(/^\S*\s/, "")}` : s);
const cutTail = (s: string) =>
  s.length > PREVIEW_CONTEXT ? `${s.slice(0, PREVIEW_CONTEXT).replace(/\s\S*$/, "")}…` : s;
const cutMiddle = (s: string) =>
  s.length > PREVIEW_TEXT ? `${s.slice(0, PREVIEW_TEXT / 2)}\n…\n${s.slice(-PREVIEW_TEXT / 2)}` : s;

/** A picture's change as a card shows it: the picture, not the line break that sets it apart. */
const pictureShown = ({
  artifactId,
  version,
  name,
  width,
  height,
  source,
}: schema.GoogleDocImage): schema.GoogleDocImage => ({
  artifactId,
  version,
  name,
  width,
  height,
  ...(source ? { source } : {}),
});

/** The style a card tells: not the plain text a picture's own line is given under a title. */
function styleShown(c: GoogleDocChange): GoogleDocChange["style"] {
  if (!c.image || !c.style) return c.style;
  const { heading: _, ...style } = c.style;
  return Object.keys(style).length > 0 ? style : undefined;
}

/**
 * Each change's text before and after, with a little around it: the before from the document as read, the after from
 * applying the very requests the edit sends (`applyRequests`), at the place each change lands.
 */
export function previewOf(model: DocModel, changes: GoogleDocChange[], tabId: string | null): ApprovalPreviewChange[] {
  const before = byIndex(model);
  const after = applyRequests(model, requestsFor(changes, tabId));
  const shifter = createShifter(changes);
  const span = PREVIEW_CONTEXT * 2;
  return [...changes]
    .sort((a, b) => a.start - b.start)
    .map((c) => {
      const s = shifter.shift(c.start, c);
      const e = changesText(c) ? s + c.text.length : s + (c.end - c.start);
      const change: ApprovalPreviewChange = {
        kind: c.kind,
        before: {
          lead: cutLead(clean(before.slice(Math.max(0, c.start - span), c.start))),
          text: cutMiddle(clean(before.slice(c.start, c.end))),
          tail: cutTail(clean(before.slice(c.end, c.end + span))),
        },
        after: {
          lead: cutLead(clean(after.slice(Math.max(0, s - span), s))),
          text: cutMiddle(clean(after.slice(s, e))),
          tail: cutTail(clean(after.slice(e, e + span))),
        },
      };
      if (c.image) {
        change.image = pictureShown(c.image);
        change.before.text = "";
        change.after.text = "";
      }
      const style = styleShown(c);
      if ((c.kind === "format" || c.kind === "insert") && style) change.format = { ...style };
      if (c.kind === "restore" && c.restore) {
        const f = c.restore.fields;
        change.format = {
          ...(f.bold ? { bold: c.restore.runs.some((r) => r.bold === true) } : {}),
          ...(f.italic ? { italic: c.restore.runs.some((r) => r.italic === true) } : {}),
          ...(f.heading ? { heading: c.restore.paragraphs[0]?.heading ?? "NORMAL_TEXT" } : {}),
          ...(f.bullets ? { bullets: f.bullets === "deleted" } : {}),
          ...(f.alignment ? { alignment: c.restore.paragraphs[0]?.alignment ?? "START" } : {}),
          ...(f.spaceBefore ? { spaceBefore: c.restore.paragraphs[0]?.spaceBefore ?? null } : {}),
          ...(f.spaceAfter ? { spaceAfter: c.restore.paragraphs[0]?.spaceAfter ?? null } : {}),
        };
      }
      return change;
    });
}

/** What stood beside an action, as a card shows it: cut at a word where there was more of it. */
const sideShown = (side: string, way: "before" | "after") => {
  const said = side.replaceAll(OBJECT, "");
  if (side.length < NEAR) return said;
  return way === "before" ? `…${said.replace(/^\S*\s/, "")}` : `${said.replace(/\s\S*$/, "")}…`;
};

/**
 * The actions of an edit already made, each as a card shows a change: its text before and after and what stands around
 * it. From what the edit kept (`changes` and `inverse`), in `inverse`'s order, whatever became of the document since.
 */
export function actionsOf(changes: GoogleDocChange[], inverse: GoogleDocChange[]): ApprovalPreviewChange[] {
  const made = [...changes].sort((a, b) => a.start - b.start);
  const words = (s: string) => cutMiddle(s.replaceAll(OBJECT, ""));
  return inverse.map((back, i) => {
    const change = made[i];
    const lead = sideShown(back.near?.before ?? "", "before");
    const tail = sideShown(back.near?.after ?? "", "after");
    const style = change && styleShown(change);
    const image = back.image && pictureShown(back.image);
    return {
      kind: change?.kind ?? "replace",
      before: { lead, text: image ? "" : words(back.text), tail },
      after: { lead, text: image ? "" : words(back.old), tail },
      ...(image ? { image } : {}),
      ...(style ? { format: { ...style } } : {}),
    };
  });
}
