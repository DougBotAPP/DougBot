import type { schema } from "@dougbot/db";
import { NativeError } from "../types";

type GoogleSlideChange = schema.GoogleSlideChange;
type GoogleSlideRun = schema.GoogleSlideRun;
type ApprovalPreviewChange = schema.ApprovalPreviewChange;

/**
 * A Google Slides presentation read as slides and the pieces of text on them, and the plan of one edit
 * (docs/adr/doug-0234-google-slides-edits.md). Pure: no network, no database. The agent writes Google's own
 * `presentations.batchUpdate` requests; they are run here on a copy of the presentation, and what differs, thing by
 * thing (a text box, a slide added, a slide taken out, a slide whose looks change), is what the card shows, what the
 * list keeps and what goes back.
 *
 * Indexes are Google's: UTF-16 code units from the start of a shape's or a table cell's text. Google ends every text
 * that isn't empty with a line break; here it is left out.
 */

/** What holds the place of a text element that isn't words (a slide number). */
const OBJECT = "\uFFFC";
/** The longest piece of a change a card shows. A text whose change is longer is refused: it couldn't be shown whole. */
const PREVIEW_TEXT = 6000;
/** A text up to this long is shown whole; of a longer one, the piece that changes and this much around it. */
const WHOLE_TEXT = 400;
const AROUND = 120;
export const MAX_REQUESTS = 100;

interface RawText {
  textElements?: {
    startIndex?: number;
    endIndex?: number;
    textRun?: { content?: string; style?: Record<string, unknown> };
    autoText?: { content?: string; style?: Record<string, unknown> };
  }[];
}
interface RawCell {
  text?: RawText;
  /** Merged cells come once, so a cell's place in the list isn't its place in the table. */
  location?: { rowIndex?: number; columnIndex?: number };
  rowSpan?: number;
  columnSpan?: number;
}
interface SlideDimension {
  magnitude?: number;
  unit?: string;
}
interface SlideTransform {
  scaleX?: number;
  scaleY?: number;
  shearX?: number;
  shearY?: number;
  translateX?: number;
  translateY?: number;
  unit?: string;
}

export interface RawElement {
  objectId?: string;
  size?: { width?: SlideDimension; height?: SlideDimension };
  transform?: SlideTransform;
  title?: string;
  description?: string;
  shape?: { shapeType?: string; text?: RawText; placeholder?: { type?: string; index?: number } };
  table?: { rows?: number; columns?: number; tableRows?: { tableCells?: RawCell[] }[] };
  elementGroup?: { children?: RawElement[] };
  [kind: string]: unknown;
}
export interface RawPage {
  objectId?: string;
  pageElements?: RawElement[];
  layoutProperties?: { name?: string; displayName?: string };
  slideProperties?: { layoutObjectId?: string; notesPage?: RawPage; [k: string]: unknown };
  [k: string]: unknown;
}
/** A presentation as `presentations.get` gives it. */
export interface RawPresentation {
  presentationId?: string;
  title?: string;
  revisionId?: string;
  slides?: RawPage[];
  layouts?: RawPage[];
  pageSize?: RawElement["size"];
}

type Corner = [number, number];

function imageCorners(elements: RawElement[], id: string): Corner[] | null {
  for (const element of elements) {
    const width = points(element.size?.width);
    const height = points(element.size?.height);
    const corners: Corner[] | null =
      element.objectId === id && element.image && width > 0 && height > 0
        ? [
            [0, 0],
            [width, 0],
            [width, height],
            [0, height],
          ]
        : imageCorners(element.elementGroup?.children ?? [], id);
    if (!corners) continue;
    const {
      scaleX = 0,
      scaleY = 0,
      shearX = 0,
      shearY = 0,
      translateX = 0,
      translateY = 0,
      unit,
    } = element.transform ?? { scaleX: 1, scaleY: 1 };
    const x0 = points({ magnitude: translateX, unit });
    const y0 = points({ magnitude: translateY, unit });
    return corners.map(([x, y]) => [scaleX * x + shearX * y + x0, shearY * x + scaleY * y + y0]);
  }
  return null;
}

function points(dimension?: SlideDimension): number {
  return (dimension?.magnitude ?? 0) / (dimension?.unit === "EMU" ? 12700 : 1);
}

/** The image's transformed corners, as percentages of the slide, including nested groups. */
export function slideImagePosition(raw: RawPresentation, pageId: string, objectId: string): Corner[] | null {
  const page = raw.slides?.find((slide) => slide.objectId === pageId);
  const width = points(raw.pageSize?.width);
  const height = points(raw.pageSize?.height);
  if (!page || !(width > 0 && height > 0)) return null;
  const corners = imageCorners(page.pageElements ?? [], objectId)?.map(
    ([x, y]): Corner => [(100 * x) / width, (100 * y) / height],
  );
  return corners?.every(([x, y]) => Number.isFinite(x) && Number.isFinite(y)) ? corners : null;
}

/** The words of one shape or table cell. */
export interface SlideText {
  key: string;
  /** While an edit is simulated: its key before the edit (a table's cells move with its rows). None: made by the edit. */
  was?: string;
  /** What an edit made by copying, that this came in with. */
  partOf?: string;
  objectId: string;
  cell: { row: number; column: number } | null;
  pageId: string;
  /** What the person calls it: TITLE, BODY, NOTES…; null: a text box. */
  role: string | null;
  text: string;
  runs: GoogleSlideRun[];
}
export interface SlideItem {
  id: string;
  type: string;
  /** The groups it is in: they go out with it inside. */
  groups?: string[];
}
export interface SlidePage {
  id: string;
  items: SlideItem[];
}
export interface SlidesModel {
  title: string;
  revisionId: string;
  slides: SlidePage[];
  texts: Map<string, SlideText>;
  /** Tables with merged cells. */
  merged: Set<string>;
}

const refuse = (said: string) => new NativeError("connector.refused", `${said} Nothing was changed.`);
const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const word = (v: unknown) => (typeof v === "string" ? v : "");

/** The same object written the same way whatever the order of its keys. */
export function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (!value || typeof value !== "object") return JSON.stringify(value) ?? "null";
  const entries = Object.entries(value).filter(([, v]) => v !== undefined);
  return `{${entries
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`)
    .join(",")}}`;
}
const print = (value: unknown) => new Bun.CryptoHasher("sha256").update(stable(value)).digest("hex").slice(0, 32);

// ── Reading ─────────────────────────────────────────────────────────────────

/** The presentation a link or an id names. */
export function presentationRef(given: string): string {
  const raw = given.trim();
  const id = raw.match(/\/presentation\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]{10,})/)?.[1];
  if (id) return id;
  if (/^[A-Za-z0-9_-]{10,}$/.test(raw)) return raw;
  throw new NativeError(
    "connector.refused",
    "That isn't a Google Slides link or presentation id: give the link (https://docs.google.com/presentation/d/…) or the id.",
  );
}

const keyOf = (objectId: string, cell: SlideText["cell"]) =>
  cell ? `${objectId}:${cell.row}:${cell.column}` : objectId;

/** Runs side by side with the same style are one: Google may split them anywhere. */
function joined(runs: GoogleSlideRun[]): GoogleSlideRun[] {
  const out: GoogleSlideRun[] = [];
  for (const r of runs) {
    if (r.end <= r.start) continue;
    const last = out.at(-1);
    if (last && last.end === r.start && stable(last.style) === stable(r.style)) last.end = r.end;
    else out.push({ ...r });
  }
  return out;
}

function wordsIn(raw: RawText | undefined): { text: string; runs: GoogleSlideRun[] } {
  let text = "";
  const runs: GoogleSlideRun[] = [];
  for (const el of raw?.textElements ?? []) {
    const run = el.textRun ?? el.autoText;
    if (!run) continue;
    const start = el.startIndex ?? 0;
    const end = el.endIndex ?? start;
    const said = el.textRun?.content ?? "";
    text = text.padEnd(start, OBJECT);
    text += said.length === end - start ? said : OBJECT.repeat(Math.max(0, end - start));
    runs.push({ start, end, style: run.style ?? {} });
  }
  if (text.endsWith("\n")) text = text.slice(0, -1);
  return { text, runs: joined(runs.map((r) => ({ ...r, end: Math.min(r.end, text.length) }))) };
}

const KINDS = ["shape", "image", "video", "line", "table", "wordArt", "sheetsChart", "elementGroup"] as const;
export const elementType = (el: RawElement) =>
  (el.shape?.placeholder?.type ?? el.shape?.shapeType ?? KINDS.find((k) => el[k]) ?? "element").toString();

const flat = (elements: RawElement[]): RawElement[] =>
  elements.flatMap((e) => [e, ...flat(e.elementGroup?.children ?? [])]);

const itemsOf = (elements: RawElement[], groups: string[] = []): SlideItem[] =>
  elements.flatMap((e) => {
    const id = e.objectId ?? "";
    const item = { id, type: elementType(e), ...(groups.length > 0 ? { groups } : {}) };
    return [item, ...itemsOf(e.elementGroup?.children ?? [], [...groups, id])];
  });

function textsOf(el: RawElement, pageId: string, notes: boolean): SlideText[] {
  const objectId = el.objectId ?? "";
  const role = notes ? "NOTES" : (el.shape?.placeholder?.type ?? null);
  const made = (cell: SlideText["cell"], raw: RawText | undefined): SlideText => ({
    key: keyOf(objectId, cell),
    objectId,
    cell,
    pageId,
    role: cell ? "TABLE" : role,
    ...wordsIn(raw),
  });
  if (el.shape) return [made(null, el.shape.text)];
  return (el.table?.tableRows ?? []).flatMap((r, row) =>
    (r.tableCells ?? []).map((c, column) =>
      made(
        c.location ? { row: c.location.rowIndex ?? 0, column: c.location.columnIndex ?? 0 } : { row, column },
        c.text,
      ),
    ),
  );
}

export function readPresentation(raw: RawPresentation): SlidesModel {
  const texts = new Map<string, SlideText>();
  const merged = new Set<string>();
  const slides = (raw.slides ?? []).map((page): SlidePage => {
    const id = page.objectId ?? "";
    const elements = flat(page.pageElements ?? []);
    const notes = flat(page.slideProperties?.notesPage?.pageElements ?? []);
    for (const t of elements.flatMap((e) => textsOf(e, id, false))) texts.set(t.key, t);
    for (const e of elements) {
      const cells = (e.table?.tableRows ?? []).flatMap((r) => r.tableCells ?? []);
      if (cells.some((c) => (c.rowSpan ?? 1) > 1 || (c.columnSpan ?? 1) > 1)) merged.add(e.objectId ?? "");
    }
    for (const t of notes.filter((e) => e.shape?.placeholder?.type === "BODY").flatMap((e) => textsOf(e, id, true)))
      texts.set(t.key, t);
    return { id, items: itemsOf(page.pageElements ?? []) };
  });
  return { title: raw.title?.trim() || "", revisionId: raw.revisionId ?? "", slides, texts, merged };
}

/** What Google makes anew at each reading or revision. */
const FLEETING = new Set(["contentUrl", "thumbnailUrl", "revisionId"]);
const lasting = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(lasting)
    : value && typeof value === "object"
      ? Object.fromEntries(
          Object.entries(value)
            .filter(([k]) => !FLEETING.has(k))
            .map(([k, v]) => [k, lasting(v)]),
        )
      : value;

const standingCache = new WeakMap<RawPresentation, Map<string, string | null>>();
const rawObjectsCache = new WeakMap<RawPresentation, Map<string, RawPage | RawElement>>();

function rawObjectOf(raw: RawPresentation, objectId: string): RawPage | RawElement | undefined {
  let index = rawObjectsCache.get(raw);
  if (!index) {
    index = new Map();
    for (const page of raw.slides ?? []) {
      if (page.objectId !== undefined && !index.has(page.objectId)) index.set(page.objectId, page);
      for (const el of flat(page.pageElements ?? [])) {
        if (el.objectId !== undefined && !index.has(el.objectId)) index.set(el.objectId, el);
      }
    }
    rawObjectsCache.set(raw, index);
  }
  return index.get(objectId);
}

/** How a slide or an element stands, whole: anyone's change to it, words or looks, changes this. Null: it isn't there. */
export function standing(raw: RawPresentation, objectId: string): string | null {
  let cache = standingCache.get(raw);
  if (!cache) {
    cache = new Map();
    standingCache.set(raw, cache);
  }
  if (cache.has(objectId)) return cache.get(objectId) ?? null;
  const found = rawObjectOf(raw, objectId);
  const result = found ? print(lasting(found)) : null;
  cache.set(objectId, result);
  return result;
}

// ── One edit ─────────────────────────────────────────────────────────────────

const clone = (m: SlidesModel): SlidesModel => ({
  ...m,
  slides: m.slides.map((s) => ({ ...s, items: [...s.items] })),
  texts: new Map([...m.texts].map(([k, t]) => [k, { ...t, was: k }])),
});

/** What each creating request makes, as the element's type. */
const CREATES: Record<string, string> = {
  createShape: "shape",
  createImage: "image",
  createTable: "table",
  createLine: "line",
  createVideo: "video",
  createSheetsChart: "chart",
};

/**
 * What changes only looks, each with the card's line that says so. A request that isn't here or in `STEPS` is refused: a
 * new one of Google's could take something out and be shown as looks.
 */
const LOOKS = new Set([
  "updateTextStyle",
  "updateParagraphStyle",
  "createParagraphBullets",
  "deleteParagraphBullets",
  "updateShapeProperties",
  "updateImageProperties",
  "updateVideoProperties",
  "updateLineProperties",
  "updateLineCategory",
  "rerouteLine",
  "updatePageElementTransform",
  "updatePageElementsZOrder",
  "updatePageProperties",
  "updateTableCellProperties",
  "updateTableRowProperties",
  "updateTableColumnProperties",
  "updateTableBorderProperties",
  "groupObjects",
  "ungroupObjects",
]);

/** Google also reads `object_id`, which this reading would miss. Names a request maps (`objectIds`) are anyone's. */
function camelOnly(value: unknown) {
  if (Array.isArray(value)) return value.forEach(camelOnly);
  for (const [k, v] of Object.entries(record(value))) {
    if (k.includes("_")) throw refuse(`Write Google's fields in camelCase: ${JSON.stringify(k)} isn't.`);
    if (k !== "objectIds" || Array.isArray(v)) camelOnly(v);
  }
}

/** The addresses in a request: where a link goes, where a picture or a video comes from. */
function addressesIn(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(addressesIn);
  return Object.entries(record(value)).flatMap(([k, v]) =>
    (k === "url" || k === "contentUrl") && typeof v === "string" ? [v] : addressesIn(v),
  );
}

/** One request and its body: Google takes exactly one kind in each. */
function requestOf(raw: unknown): [string, Record<string, unknown>] {
  const entries = Object.entries(record(raw));
  const [first] = entries;
  if (entries.length !== 1 || !first) {
    throw refuse('Each request is one of Google\'s, with its body: {"insertText": {…}}.');
  }
  return [first[0], record(first[1])];
}

/** What takes out something Google can't put back from here. */
const TAKES_OUT = new Set(["deleteObject", "deleteTableRow", "deleteTableColumn"]);
/** The requests that bring in a picture by its address, which Google fetches as it is written. */
const BRINGS_PICTURE = new Set(["createImage", "replaceImage", "replaceAllShapesWithImage"]);
/** A picture filling a page or a shape, by its address. */
const fetches = (value: unknown): boolean =>
  Array.isArray(value)
    ? value.some(fetches)
    : Object.entries(record(value)).some(([k, v]) => (k === "contentUrl" && Boolean(v)) || fetches(v));

/**
 * Whether a person looks at an edit whatever they approved for good: one that takes something out for good, or has
 * Google fetch a web address (which can carry words out of the conversation).
 */
export const needsLook = (requests: unknown[]): boolean =>
  requests.some((raw) => {
    const [kind, body] = requestOf(raw);
    return TAKES_OUT.has(kind) || BRINGS_PICTURE.has(kind) || fetches(body);
  });

/**
 * The requests with a name for everything they make: Google would pick one itself, and what an edit made couldn't be
 * told, nor taken out, afterwards. A name the agent gave stays.
 */
export function withNames(requests: unknown[], prefix: string): Record<string, unknown>[] {
  return requests.map((raw, i) => {
    const [kind, body] = requestOf(raw);
    const name = `${prefix}_${i}`;
    if ((kind === "createSlide" || CREATES[kind]) && !body.objectId) return { [kind]: { ...body, objectId: name } };
    if (kind === "duplicateObject") {
      const ids = record(body.objectIds);
      const source = word(body.objectId);
      return { [kind]: { ...body, objectIds: { ...ids, [source]: ids[source] ?? name } } };
    }
    return { [kind]: body };
  });
}

/** Where a request's `cellLocation` points. */
function cellOf(body: Record<string, unknown>): SlideText["cell"] {
  if (!body.cellLocation) return null;
  const at = record(body.cellLocation);
  return { row: Number(at.rowIndex) || 0, column: Number(at.columnIndex) || 0 };
}

interface Run {
  model: SlidesModel;
  /** Slides and elements made by this edit, and the page each stands on. */
  made: Map<string, { pageId: string; slide: boolean }>;
  /** Slides and elements it took out. */
  removed: { id: string; pageId: string; slide: boolean; texts: SlideText[] }[];
  /** Slides whose looks it changes, with the tables it puts rows or columns in. */
  looks: Map<string, Set<string>>;
  moved: Set<string>;
  imageTransforms: Set<string>;
  /** The addresses it writes, by what they are told with: a text's key before it, something made, or a slide. */
  links: Map<string, string[]>;
  /** Texts whose style it may change, by their key before it: words written again lose their links and styles. */
  styled: Set<string>;
}

const pageOf = (m: SlidesModel, id: string) =>
  id ? m.slides.find((s) => s.id === id || s.items.some((i) => i.id === id)) : undefined;

function textAt(run: Run, body: Record<string, unknown>): SlideText {
  const id = word(body.objectId);
  const cell = cellOf(body);
  const found = run.model.texts.get(keyOf(id, cell));
  if (found) return found;
  const page = pageOf(run.model, id);
  // A shape or a table this edit makes starts with no text.
  if (page && run.made.has(id)) {
    const text: SlideText = {
      key: keyOf(id, cell),
      objectId: id,
      cell,
      pageId: page.id,
      role: null,
      text: "",
      runs: [],
    };
    run.model.texts.set(text.key, text);
    return text;
  }
  throw refuse(
    `There is no text ${JSON.stringify(id)}${cell ? " with that cell" : ""} on the slides: read them again with slides_read.`,
  );
}

function rangeOf(raw: unknown, length: number): [number, number] {
  const range = record(raw);
  const type = word(range.type) || "ALL";
  const start = type === "ALL" ? 0 : Number(range.startIndex) || 0;
  const end = type === "FIXED_RANGE" ? Number(range.endIndex) || 0 : length;
  // The line break Google ends a text with may be counted.
  if (start < 0 || start > end || end > length + 1) throw refuse("A text range is outside its text.");
  return [start, Math.min(end, length)];
}

function removeFrom(m: SlidesModel, gone: (t: SlideText) => boolean): SlideText[] {
  const texts = [...m.texts.values()].filter(gone);
  for (const t of texts) m.texts.delete(t.key);
  return texts;
}
const joinedText = (texts: SlideText[]) =>
  texts
    .map((t) => t.text)
    .filter((t) => t.trim() !== "")
    .join("\n");

function look(run: Run, id: string, table?: string) {
  const page = pageOf(run.model, id);
  if (!page || run.made.has(page.id) || run.made.has(id)) return;
  const tables = run.looks.get(page.id) ?? new Set();
  if (table) tables.add(table);
  run.looks.set(page.id, tables);
}

/** Keeps a request's addresses with what the card tells it by. */
function linked(run: Run, body: Record<string, unknown>, at: string | undefined) {
  const found = addressesIn(body);
  if (at && found.length > 0) run.links.set(at, [...new Set([...(run.links.get(at) ?? []), ...found])]);
}
const toldBy = (run: Run, id: string) => {
  const page = pageOf(run.model, id)?.id;
  return page && run.made.has(page) ? page : run.made.has(id) ? id : page;
};

/** A table's rows or columns from `from` on, `by` places further: the texts go with their cells. */
function shiftCells(m: SlidesModel, table: string, side: "row" | "column", from: number, by: number) {
  const moved = removeFrom(m, (t) => t.objectId === table && t.cell !== null && t.cell[side] >= from);
  for (const t of moved) {
    const cell = t.cell && { ...t.cell, [side]: t.cell[side] + by };
    const key = keyOf(table, cell);
    m.texts.set(key, { ...t, key, cell });
  }
}

function tableOf(run: Run, body: Record<string, unknown>) {
  const id = word(body.tableObjectId);
  const page = pageOf(run.model, id);
  if (!page) throw refuse(`There is no table ${JSON.stringify(id)} on the slides: read them again with slides_read.`);
  if (run.model.merged.has(id)) {
    throw refuse("This table has merged cells: its rows and columns can't be added or taken out from here.");
  }
  return { id, page, cell: cellOf(body) ?? { row: 0, column: 0 } };
}

function insertCells(run: Run, body: Record<string, unknown>, side: "row" | "column") {
  const { id, page, cell } = tableOf(run, body);
  const { texts } = run.model;
  const count = Number(body.number) || 1;
  const from = cell[side] + ((side === "row" ? body.insertBelow : body.insertRight) ? 1 : 0);
  const across = side === "row" ? "column" : "row";
  const others = new Set([...texts.values()].flatMap((t) => (t.objectId === id && t.cell ? [t.cell[across]] : [])));
  shiftCells(run.model, id, side, from, count);
  for (let i = from; i < from + count; i++) {
    for (const other of others) {
      const made = side === "row" ? { row: i, column: other } : { row: other, column: i };
      const key = keyOf(id, made);
      texts.set(key, { key, objectId: id, cell: made, pageId: page.id, role: "TABLE", text: "", runs: [] });
    }
  }
  look(run, id, id);
}

function deleteCells(run: Run, body: Record<string, unknown>, side: "row" | "column") {
  const { id, page, cell } = tableOf(run, body);
  const texts = removeFrom(run.model, (t) => t.objectId === id && t.cell?.[side] === cell[side]);
  shiftCells(run.model, id, side, cell[side] + 1, -1);
  if (run.made.has(id) || run.made.has(page.id)) return;
  run.removed.push({ id, pageId: page.id, slide: false, texts });
}

/** Each runs on the copy; one that gives a body back is written that way. */
const STEPS: Record<string, (run: Run, body: Record<string, unknown>) => Record<string, unknown> | void> = {
  insertText(run, body) {
    const at = textAt(run, body);
    const i = Number(body.insertionIndex) || 0;
    if (i < 0 || i > at.text.length) throw refuse("An insertion index is outside its text.");
    at.text = at.text.slice(0, i) + word(body.text) + at.text.slice(i);
  },
  deleteText(run, body) {
    const at = textAt(run, body);
    const [start, end] = rangeOf(body.textRange, at.text.length);
    at.text = at.text.slice(0, start) + at.text.slice(end);
    if (at.was && end > start) run.styled.add(at.was);
  },
  replaceAllText(run, body) {
    const wanted = record(body.containsText);
    const find = word(wanted.text);
    if (!find) throw refuse("replaceAllText needs the text to look for.");
    if (wanted.searchByRegex) throw refuse("replaceAllText by pattern can't be shown before it runs: give the words.");
    const { slides, texts } = run.model;
    const given = Array.isArray(body.pageObjectIds) ? body.pageObjectIds.map(String) : [];
    const slideIds = new Set(slides.map((s) => s.id));
    const pages = given.length > 0 ? given : slides.map((s) => s.id);
    if (!pages.every((id) => slideIds.has(id))) {
      throw refuse("replaceAllText reaches only slides here: pageObjectIds names something else.");
    }
    const pageSet = new Set(pages);
    let found = false;
    const pattern = new RegExp(find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), wanted.matchCase ? "gu" : "giu");
    for (const t of texts.values()) {
      if (t.role === "NOTES" || !pageSet.has(t.pageId)) continue;
      t.text = t.text.replace(pattern, () => {
        found = true;
        if (t.was) run.styled.add(t.was);
        return word(body.replaceText);
      });
    }
    if (!found) throw refuse(`${JSON.stringify(find)} isn't in the slides' texts.`);
    // Said slide by slide, Google leaves the notes, the layouts and the masters alone.
    return { ...body, pageObjectIds: pages };
  },
  createSlide(run, body) {
    const id = word(body.objectId);
    const at = body.insertionIndex === undefined ? run.model.slides.length : Number(body.insertionIndex);
    const slide: SlidePage = { id, items: [] };
    for (const m of Array.isArray(body.placeholderIdMappings) ? body.placeholderIdMappings : []) {
      const made = word(record(m).objectId);
      if (!made) continue;
      const role = word(record(record(m).layoutPlaceholder).type) || null;
      slide.items.push({ id: made, type: role ?? "placeholder" });
      run.model.texts.set(made, { key: made, objectId: made, cell: null, pageId: id, role, text: "", runs: [] });
    }
    run.model.slides.splice(at, 0, slide);
    run.made.set(id, { pageId: id, slide: true });
  },
  duplicateObject(run, body) {
    const { model } = run;
    const source = word(body.objectId);
    const ids = record(body.objectIds);
    const id = word(ids[source]);
    const n = model.slides.findIndex((s) => s.id === source);
    const page = n >= 0 ? model.slides[n] : pageOf(model, source);
    if (!page) throw refuse(`There is no ${JSON.stringify(source)} on the slides to duplicate.`);
    const pageId = n >= 0 ? id : page.id;
    const copied = page.items.filter((i) => n >= 0 || i.id === source || i.groups?.includes(source));
    const named = (old: string) => word(ids[old]) || `${id}/${old}`;
    const items = copied.map((i) => ({ ...i, id: named(i.id), ...(i.groups ? { groups: i.groups.map(named) } : {}) }));
    if (n >= 0) model.slides.splice(n + 1, 0, { id, items });
    else page.items.push(...items);
    const inside = new Set(copied.map((i) => i.id));
    for (const t of [...model.texts.values()]) {
      if (t.pageId !== page.id || (n < 0 && !inside.has(t.objectId))) continue;
      const { was: _, ...copy } = t;
      const key = keyOf(named(t.objectId), t.cell);
      model.texts.set(key, { ...copy, key, objectId: named(t.objectId), pageId, partOf: id });
      if (model.merged.has(t.objectId)) model.merged.add(named(t.objectId));
    }
    run.made.set(id, { pageId, slide: n >= 0 });
  },
  deleteObject(run, body) {
    const { model } = run;
    const id = word(body.objectId);
    const page = pageOf(model, id);
    if (!page) throw refuse(`There is no ${JSON.stringify(id)} on the slides to take out.`);
    const slide = page.id === id;
    const inside = new Set(page.items.filter((i) => i.id === id || i.groups?.includes(id)).map((i) => i.id));
    const texts = removeFrom(model, (t) => (slide ? t.pageId === id : inside.has(t.objectId)));
    if (slide) model.slides = model.slides.filter((s) => s !== page);
    else page.items = page.items.filter((i) => !inside.has(i.id));
    // Made and taken out by the same edit: nothing of it is left to tell.
    if (!run.made.delete(id) && !run.made.has(page.id)) run.removed.push({ id, pageId: page.id, slide, texts });
  },
  insertTableRows: (run, body) => insertCells(run, body, "row"),
  insertTableColumns: (run, body) => insertCells(run, body, "column"),
  deleteTableRow: (run, body) => deleteCells(run, body, "row"),
  deleteTableColumn: (run, body) => deleteCells(run, body, "column"),
  updateSlidesPosition(run, body) {
    const { model } = run;
    const ids = new Set((Array.isArray(body.slideObjectIds) ? body.slideObjectIds : []).map(String));
    const moved = model.slides.filter((s) => ids.has(s.id));
    if (moved.length < ids.size || ids.size === 0) throw refuse("A slide to move isn't in the presentation.");
    for (const s of moved) run.moved.add(s.id);
    const at = Number(body.insertionIndex) || 0;
    const before = model.slides.slice(0, at).filter((s) => !ids.has(s.id));
    model.slides = [...before, ...moved, ...model.slides.slice(at).filter((s) => !ids.has(s.id))];
  },
};

/**
 * Runs one of Google's requests on the copy, and gives it as it is to be written. What only changes looks is told by the
 * slide it is on.
 */
function step(run: Run, raw: Record<string, unknown>): Record<string, unknown> {
  const [kind, body] = requestOf(raw);
  camelOnly(body);
  const known = STEPS[kind];
  if (known) return { [kind]: known(run, body) ?? body };
  if (CREATES[kind]) {
    const id = word(body.objectId);
    const pageId = word(record(body.elementProperties).pageObjectId);
    const page = run.model.slides.find((s) => s.id === pageId);
    if (!page)
      throw refuse(`There is no slide ${JSON.stringify(pageId)}: say which one in elementProperties.pageObjectId.`);
    page.items.push({ id, type: CREATES[kind] as string });
    run.made.set(id, { pageId, slide: false });
    linked(run, body, toldBy(run, id));
    return raw;
  }
  if (!LOOKS.has(kind)) {
    throw refuse(
      `${JSON.stringify(kind)} can't be shown on a card, so it isn't done from here. To change a picture, take the old one out (deleteObject) and put the new one in (createImage).`,
    );
  }
  if (kind === "updateTextStyle") {
    const at = textAt(run, body);
    if (at.was) run.styled.add(at.was);
    linked(run, body, at.was ?? toldBy(run, at.objectId));
    return raw;
  }
  const ids = [
    body.objectId,
    body.tableObjectId,
    ...(Array.isArray(body.pageElementObjectIds) ? body.pageElementObjectIds : []),
    ...(Array.isArray(body.childrenObjectIds) ? body.childrenObjectIds : []),
    ...(Array.isArray(body.objectIds) ? body.objectIds : []),
  ].filter((id): id is string => typeof id === "string");
  const page = ids.map((id) => pageOf(run.model, id)).find(Boolean);
  if (!page) {
    throw refuse(
      `${kind} names nothing on the slides (this tool changes slides, not layouts or masters): read them again with slides_read.`,
    );
  }
  if (
    kind === "updatePageElementTransform" &&
    typeof body.objectId === "string" &&
    page.items.some((item) => item.id === body.objectId && item.type === "image")
  ) {
    if (!run.made.has(body.objectId)) run.imageTransforms.add(body.objectId);
    return raw;
  }
  for (const id of ids) look(run, id);
  linked(run, body, toldBy(run, ids.find((id) => pageOf(run.model, id)) as string));
  return raw;
}

export interface SlidesPlan {
  changes: GoogleSlideChange[];
  /** What each change's thing was when this was planned: an approved card only runs on the same. */
  seen: string[];
  /** What is sent to Google. */
  requests: Record<string, unknown>[];
}

interface TableCellsEntry {
  cells: SlideText[];
  maxRow: number;
  maxCol: number;
}
const tableCellsCache = new WeakMap<SlidesModel, Map<string, TableCellsEntry>>();
const editTextKeysCache = new WeakMap<GoogleSlideChange[], Set<string>>();

function tableCellsByObjectId(m: SlidesModel): Map<string, TableCellsEntry> {
  let byObject = tableCellsCache.get(m);
  if (!byObject) {
    byObject = new Map();
    for (const o of m.texts.values()) {
      if (!o.cell) continue;
      let entry = byObject.get(o.objectId);
      if (!entry) {
        entry = { cells: [], maxRow: o.cell.row, maxCol: o.cell.column };
        byObject.set(o.objectId, entry);
      }
      entry.cells.push(o);
      if (o.cell.row > entry.maxRow) entry.maxRow = o.cell.row;
      if (o.cell.column > entry.maxCol) entry.maxCol = o.cell.column;
    }
    tableCellsCache.set(m, byObject);
  }
  return byObject;
}

function editTextKeysOf(edit: GoogleSlideChange[]): Set<string> {
  let keys = editTextKeysCache.get(edit);
  if (!keys) {
    keys = new Set();
    for (const o of edit) {
      if (o.kind === "text") keys.add(keyOf(o.objectId, o.cell ?? null));
    }
    editTextKeysCache.set(edit, keys);
  }
  return keys;
}

/**
 * How a table cell stands: its words, and what tells it from a cell a row or a column away, since a cell has no name of
 * its own. `but`: cells left out, the others the same edit changed.
 */
function cellAt(m: SlidesModel, t: SlideText, but?: Set<string>) {
  const entry = tableCellsByObjectId(m).get(t.objectId);
  const cells = entry?.cells ?? [];
  const { row, column } = t.cell as NonNullable<SlideText["cell"]>;
  const near: [string, string][] = [];
  for (const o of cells) {
    if (o.key === t.key) continue;
    if (o.cell?.row !== row && o.cell?.column !== column) continue;
    if (but?.has(o.key)) continue;
    near.push([o.key, o.text]);
  }
  return {
    size: entry ? [entry.maxRow, entry.maxCol] : [-Infinity, -Infinity],
    near,
  };
}
const standsAs = (m: SlidesModel, t: SlideText, but?: Set<string>) =>
  print({ key: t.key, text: t.text, runs: t.runs, ...(t.cell ? { cell: cellAt(m, t, but) } : {}) });

/** What the requests do to the presentation, thing by thing: what is shown, kept and put back. */
export function planSlides(raw: RawPresentation, requests: Record<string, unknown>[]): SlidesPlan {
  if (requests.length === 0 || requests.length > MAX_REQUESTS) {
    throw refuse(`An edit has 1 to ${MAX_REQUESTS} requests.`);
  }
  const before = readPresentation(raw);
  const run: Run = {
    model: clone(before),
    made: new Map(),
    removed: [],
    looks: new Map(),
    moved: new Set(),
    imageTransforms: new Set(),
    links: new Map(),
    styled: new Set(),
  };
  const written = requests.map((r) => step(run, r));
  const { model } = run;
  const slideNumber = new Map(model.slides.map((s, i) => [s.id, i + 1]));
  const slideNumberWas = new Map(before.slides.map((s, i) => [s.id, i + 1]));
  const number = (id: string) => slideNumber.get(id) ?? 0;
  const numberWas = (id: string) => slideNumberWas.get(id) ?? 0;
  const changes: { change: GoogleSlideChange; seen: string }[] = [];
  const add = (change: GoogleSlideChange, seen: unknown, links = run.links.get(change.objectId)) =>
    changes.push({
      change: { ...change, ...(links ? { links } : {}) },
      seen: typeof seen === "string" ? seen : print(seen),
    });

  for (const [id, m] of run.made) {
    // What is made on a new slide is part of that slide.
    if (!m.slide && run.made.has(m.pageId)) continue;
    const texts = [...model.texts.values()].filter((t) =>
      m.slide ? t.pageId === id : t.objectId === id || t.partOf === id,
    );
    const kind = m.slide ? "slide_added" : "item_added";
    const text = joinedText(texts);
    add(
      {
        kind,
        objectId: id,
        pageId: m.pageId,
        slide: number(m.pageId),
        role: null,
        old: "",
        text,
        ...(pageOf(model, id)?.items.some((item) => item.id === id && item.type === "image")
          ? { imageAdded: true }
          : {}),
      },
      [kind, text],
    );
  }
  for (const r of run.removed) {
    const kind = r.slide ? "slide_removed" : "item_removed";
    // Its words as they were, even when the same edit cleared them first.
    const old = joinedText(r.texts.flatMap((t) => (t.was && before.texts.get(t.was)) || []));
    // A slide taken out has only the number people saw it with, before the edit.
    const at = number(r.pageId) || numberWas(r.pageId);
    add(
      { kind, objectId: r.id, ...(!r.slide ? { pageId: r.pageId } : {}), slide: at, role: null, old, text: "" },
      [r.id, standing(raw, r.id)],
      undefined,
    );
  }
  const nowOf = new Map([...model.texts.values()].flatMap((t) => (t.was ? [[t.was, t] as const] : [])));
  for (const was of before.texts.values()) {
    const now = nowOf.get(was.key);
    const styled = run.styled.has(was.key);
    if (!now || (now.text === was.text && !styled)) continue;
    const { from, same } = differing(was.text, now.text);
    if (Math.max(was.text.length, now.text.length) - from - same > PREVIEW_TEXT) {
      throw refuse("That is too long a text to show whole on a card: change it in smaller pieces.");
    }
    add(
      {
        kind: "text",
        objectId: was.objectId,
        ...(now.cell ? { cell: now.cell } : {}),
        pageId: was.pageId,
        slide: number(was.pageId),
        role: was.role,
        old: was.text,
        text: now.text,
        oldRuns: was.runs,
      },
      standsAs(before, was),
      run.links.get(was.key),
    );
  }
  // Words in a row or a column the edit put in a table that was there.
  for (const t of model.texts.values()) {
    if (t.was || t.partOf || !t.cell || !t.text || run.made.has(t.objectId) || run.made.has(t.pageId)) continue;
    const { objectId, cell, role, text } = t;
    const seen = [objectId, cell, text, standing(raw, objectId)];
    add(
      { kind: "text", objectId, cell, pageId: t.pageId, slide: number(t.pageId), role, old: "", text },
      seen,
      undefined,
    );
  }
  for (const id of run.imageTransforms) {
    const page = pageOf(model, id);
    if (!page) continue;
    const original = flat(raw.slides?.find((slide) => slide.objectId === page.id)?.pageElements ?? []).find(
      (element) => element.objectId === id,
    );
    if (!original?.image) continue;
    const previousTransform = original.transform ?? { scaleX: 1, scaleY: 1, unit: "PT" };
    add(
      {
        kind: "look",
        objectId: id,
        pageId: page.id,
        slide: number(page.id),
        role: null,
        old: "",
        text: "",
        previousTransform,
      },
      ["image-transform", standing(raw, id)],
    );
  }
  for (const [id, tables] of run.looks) {
    if (number(id) === 0) continue;
    const seen = ["look", id, ...[...tables].map((table) => standing(raw, table))];
    add({ kind: "look", objectId: id, pageId: id, slide: number(id), role: null, old: "", text: "" }, seen);
  }
  for (const id of run.moved) {
    const [from, to] = [numberWas(id), number(id)];
    if (!from || !to || from === to) continue;
    const change = {
      kind: "slide_moved",
      objectId: id,
      pageId: id,
      slide: to,
      role: null,
      old: `${from}`,
      text: `${to}`,
    } as const;
    add(change, [change.kind, id, from], undefined);
  }
  if (changes.length === 0) throw refuse("These requests change nothing on the slides.");
  changes.sort((a, b) => a.change.slide - b.change.slide);
  return { changes: changes.map((c) => c.change), seen: changes.map((c) => c.seen), requests: written };
}

/**
 * The changes with how each thing was left, read after the write: only what still stands that way is ever put back.
 * What isn't there, and looks and removals, which Google can't put back, keep none. `exact`: that reading is the very
 * revision the write left. Else someone may have written meanwhile: a text still counts by its words, something added
 * doesn't, since what a person put in it can't be told from what the edit did.
 */
export function withAfter(changes: GoogleSlideChange[], raw: RawPresentation, exact: boolean): GoogleSlideChange[] {
  const model = readPresentation(raw);
  return changes.map((c) => {
    const asPlanned =
      c.kind === "text"
        ? model.texts.get(keyOf(c.objectId, c.cell ?? null))?.text === c.text && (exact || !c.cell) && !losesObject(c)
        : exact;
    const after = asPlanned ? afterOf(raw, model, c, changes) : null;
    return after ? { ...c, after } : c;
  });
}

/** A slide number the edit took out of a text: Google has no request that writes one inside a text. */
const objects = (text: string) => text.split(OBJECT).length;
const losesObject = (c: GoogleSlideChange) => objects(c.old) > objects(c.text);

function afterOf(raw: RawPresentation, model: SlidesModel, c: GoogleSlideChange, edit: GoogleSlideChange[]) {
  if (c.kind === "slide_added" || c.kind === "item_added" || c.previousTransform) return standing(raw, c.objectId);
  if (c.kind !== "text") return null;
  const now = model.texts.get(keyOf(c.objectId, c.cell ?? null));
  if (!now) return null;
  return standsAs(model, now, now.cell ? editTextKeysOf(edit) : undefined);
}

/** Whether what a change of `edit` left still stands exactly as it left it. */
export const stillThere = (raw: RawPresentation, model: SlidesModel, c: GoogleSlideChange, edit: GoogleSlideChange[]) =>
  Boolean(c.after) && afterOf(raw, model, c, edit) === c.after;

/** Whether a change can ever go back from here: Google has no request that brings back a slide, or a slide's looks. */
export const goesBack = (c: GoogleSlideChange) => Boolean(c.after);

/** Adjustments to existing images that belong to the same insertion on this slide. */
export function imageWithdrawAlong(changes: GoogleSlideChange[], index: number, open: number[]): number[] {
  const added = changes[index];
  if (!added?.imageAdded || !added.pageId) return [];
  return open.filter((i) => changes[i]?.previousTransform && changes[i]?.pageId === added.pageId);
}

/** Where two texts start and stop being the same, never inside an emoji's two halves: Google refuses an index there. */
function differing(a: string, b: string): { from: number; same: number } {
  const half = (text: string, i: number) => /[\uDC00-\uDFFF]/.test(text[i] ?? "");
  let from = 0;
  while (from < a.length && from < b.length && a[from] === b[from]) from++;
  while (from > 0 && (half(a, from) || half(b, from))) from--;
  const most = Math.min(a.length, b.length) - from;
  let same = 0;
  while (same < most && a[a.length - 1 - same] === b[b.length - 1 - same]) same++;
  while (same > 0 && (half(a, a.length - same) || half(b, b.length - same))) same--;
  return { from, same };
}

/** Google's requests that put these changes back, for things that stand as they were left (`stillThere`). */
export function requestsBack(model: SlidesModel, changes: GoogleSlideChange[]): Record<string, unknown>[] {
  return changes.flatMap((c): Record<string, unknown>[] => {
    if (c.previousTransform) {
      return [
        { updatePageElementTransform: { objectId: c.objectId, applyMode: "ABSOLUTE", transform: c.previousTransform } },
      ];
    }
    if (c.kind === "slide_added" || c.kind === "item_added") return [{ deleteObject: { objectId: c.objectId } }];
    if (c.kind !== "text") return [];
    const now = model.texts.get(keyOf(c.objectId, c.cell ?? null))?.text ?? "";
    const where = {
      objectId: c.objectId,
      ...(c.cell ? { cellLocation: { rowIndex: c.cell.row, columnIndex: c.cell.column } } : {}),
    };
    // Only the piece that differs: the paragraphs around it keep their own bullets and spacing.
    const { from, same } = differing(now, c.old);
    const out = now.length - same;
    const back = c.old.slice(from, c.old.length - same);
    return [
      ...(out > from
        ? [{ deleteText: { ...where, textRange: { type: "FIXED_RANGE", startIndex: from, endIndex: out } } }]
        : []),
      ...(back ? [{ insertText: { ...where, insertionIndex: from, text: back } }] : []),
      ...(c.oldRuns ?? []).map((r) => ({
        updateTextStyle: {
          ...where,
          textRange: { type: "FIXED_RANGE", startIndex: r.start, endIndex: r.end },
          style: r.style,
          fields: "*",
        },
      })),
    ];
  });
}

// ── What a card and the list show ────────────────────────────────────────────

const plain = (text: string) => text.replaceAll(OBJECT, "").replace(/\v/g, "\n");
const shown = (text: string) => {
  const said = plain(text);
  return said.length > PREVIEW_TEXT ? `${said.slice(0, PREVIEW_TEXT / 2)}\n…\n${said.slice(-PREVIEW_TEXT / 2)}` : said;
};
const piece = (text: string) => ({ lead: "", text: shown(text), tail: "" });

/** A text before and after: whole, or of a long one the piece that changes, by whole words, with a little around it. */
function pieces(old: string, text: string) {
  if (Math.max(old.length, text.length) <= WHOLE_TEXT || old === text) return [piece(old), piece(text)] as const;
  let { from, same } = differing(old, text);
  const apart = (said: string, i: number) => /^\s|\s$/.test(said.slice(i - 1, i + 1));
  while (from > 0 && !(apart(old, from) && apart(text, from))) from--;
  while (same > 0 && !(apart(old, old.length - same) && apart(text, text.length - same))) same--;
  const lead = plain(old.slice(0, from));
  const tail = plain(old.slice(old.length - same));
  const around = {
    lead: lead.length > AROUND ? `…${lead.slice(-AROUND)}` : lead,
    tail: tail.length > AROUND ? `${tail.slice(0, AROUND)}…` : tail,
  };
  return [
    { ...around, text: shown(old.slice(from, old.length - same)) },
    { ...around, text: shown(text.slice(from, text.length - same)) },
  ] as const;
}

/** A change as the card shows it, or what putting it back does (`back`). */
export function slidePreview(c: GoogleSlideChange, back = false, seen?: string): ApprovalPreviewChange {
  const flipped = { slide_added: "slide_removed", item_added: "item_removed" } as const;
  const what = back && c.kind in flipped ? flipped[c.kind as keyof typeof flipped] : c.kind;
  const links = back || !c.links ? {} : { links: c.links };
  const slide = {
    number: c.slide,
    what,
    role: c.role,
    ...(c.pageId && what !== "slide_removed" ? { pageId: c.pageId } : {}),
    ...links,
    ...(seen ? { seen } : {}),
    ...(!back && c.picture ? { picture: c.picture } : {}),
  };
  if (c.kind === "slide_moved") {
    return { kind: "format", before: piece(""), after: piece(`${c.old} → ${c.text}`), slide };
  }
  const [old, text] = back ? [c.text, c.old] : [c.old, c.text];
  const kind =
    c.kind === "look" || (c.kind === "text" && old === text)
      ? "format"
      : what.endsWith("_added") || (c.kind === "text" && !old)
        ? "insert"
        : what.endsWith("_removed") || (c.kind === "text" && !text)
          ? "delete"
          : "replace";
  const [before, after] = pieces(old, text);
  return { kind, before, after, slide };
}

type Shown = {
  tool: string;
  params: unknown;
  preview?: { target: { kind: string }; changes: ApprovalPreviewChange[] } | null;
};

export const isSlidesEdit = (a: Shown) => /slides_edit$/.test(a.tool) && a.preview?.target.kind === "google_slides";

/**
 * Whether a newer request takes an older one's place: the same presentation, and everything the older one changes is
 * changed again, from the same words. Another slide's request is another request.
 */
export function replacesSlidesEdit(newer: Shown, older: Shown): boolean {
  if (!isSlidesEdit(newer) || !isSlidesEdit(older)) return false;
  try {
    const [a, b] = [newer, older].map((s) => presentationRef(word(record(s.params).presentation)));
    if (a !== b) return false;
  } catch {
    return false;
  }
  const again = new Set(newer.preview?.changes.map((c) => c.slide?.seen));
  return (older.preview?.changes ?? []).every((c) => c.slide?.seen && again.has(c.slide.seen));
}
