/**
 * What the grid draws, from either place a spreadsheet comes from (ADR 0196, ADR 0198): a live document with its
 * engine (values computed on this device), or an uploaded workbook read by the server (values as the file saved
 * them). Both answer the same questions, so one grid draws both.
 */
import {
  type CellStyle,
  type CellValue,
  cellsMap,
  colIds,
  colWidths,
  DEFAULT_COL_WIDTH,
  DEFAULT_ROW_HEIGHT,
  type ErrorCode,
  errorText,
  formatValue,
  frozenOf,
  isError,
  readCell,
  readMerges,
  rowHeights,
  rowIds,
  type SheetChange,
  type SheetData,
  type SheetEngine,
  type SheetLocale,
  sheetMap,
  sheetsMap,
} from "@dougbot/live/spreadsheet";
import * as Y from "yjs";
import { Axis, type GridRange, inRange, MergeIndex } from "./model";

/** A cell as the grid draws it. */
export interface DrawCell {
  /** What it shows, formatted in the reader's language ("" for a cell with only a style). */
  text: string;
  kind: "number" | "text" | "bool" | "error" | "empty";
  style?: CellStyle;
  /** The color its number format asks for (`[Red]`). */
  color?: string;
  error?: { code: ErrorCode; circular?: boolean };
}

export interface GridSource {
  /** The sheet drawn (an id, or the workbook sheet's index as text). */
  readonly sheet: string;
  readonly rows: Axis;
  readonly cols: Axis;
  readonly frozen: { rows: number; cols: number };
  readonly merges: MergeIndex;
  /** A cell to draw, or null when there is nothing (no value, no style). */
  cell(r: number, c: number): DrawCell | null;
  /** Whether a cell holds a value (what text overflows over and ⌘ arrows stop at). */
  filled(r: number, c: number): boolean;
  /** What the cell's editor and the formula bar show. */
  input(r: number, c: number): string;
  /** The cell's computed value. */
  value(r: number, c: number): CellValue;
  /** Every non-empty value inside a range, with its number format (for the status line). */
  values(range: GridRange): Iterable<{ value: CellValue; nf?: string }>;
  /** The last row and column holding anything. */
  used(): { r: number; c: number } | null;
}

function axisOf(sizes: number[]) {
  return new Axis(sizes);
}

/** How a value reads in a cell: number, text, boolean or error, for where it sits and how it is drawn. */
function kindOf(value: CellValue): DrawCell["kind"] {
  if (value === null || value === "") return "empty";
  if (typeof value === "number") return "number";
  if (typeof value === "boolean") return "bool";
  if (isError(value)) return "error";
  return "text";
}

/** Shared backing state for incremental `DocSource` snapshots across edits on the same sheet. */
interface DocSourceBacking {
  rows: Axis;
  cols: Axis;
  frozen: { rows: number; cols: number };
  merges: MergeIndex;
  rowIds: string[];
  colIds: string[];
  cells: Y.Map<unknown> | null;
  memo: Map<string, DrawCell | null>;
  rowAt: Map<string, number> | null;
  colAt: Map<string, number> | null;
}

/**
 * A live document's sheet. Layout (rows, columns, sizes, merges, frozen panes) is read when made, so make a new one
 * (or call `DocSourceSession.at(version)`) after the document changed; cells are read when drawn and remembered until
 * invalidated.
 */
export class DocSource implements GridSource {
  readonly rows: Axis;
  readonly cols: Axis;
  readonly frozen: { rows: number; cols: number };
  readonly merges: MergeIndex;
  readonly rowIds: string[];
  readonly colIds: string[];
  private readonly cells: Y.Map<unknown> | null;
  private readonly memo: Map<string, DrawCell | null>;
  private readonly backing: DocSourceBacking | null;
  private rowAt: Map<string, number> | null = null;
  private colAt: Map<string, number> | null = null;

  constructor(
    doc: Y.Doc,
    private readonly engine: SheetEngine,
    readonly sheet: string,
    private readonly locale: SheetLocale,
    /** The document's version it was read at (a new one after every change). */
    readonly version = 0,
    backing?: DocSourceBacking,
  ) {
    if (backing) {
      this.backing = backing;
      this.rowIds = backing.rowIds;
      this.colIds = backing.colIds;
      this.rows = backing.rows;
      this.cols = backing.cols;
      this.frozen = backing.frozen;
      this.merges = backing.merges;
      this.cells = backing.cells;
      this.memo = backing.memo;
      this.rowAt = backing.rowAt;
      this.colAt = backing.colAt;
      return;
    }
    this.backing = null;
    this.rowIds = rowIds(doc, sheet);
    this.colIds = colIds(doc, sheet);
    this.rows = axisOf(rowHeights(doc, sheet, this.rowIds));
    this.cols = axisOf(colWidths(doc, sheet, this.colIds));
    this.frozen = frozenOf(doc, sheet, { rows: this.rowIds.length, cols: this.colIds.length });
    this.merges = new MergeIndex(readMerges(doc, sheet, { rows: this.rowIds, cols: this.colIds }));
    this.cells = cellsMap(doc, sheet) as Y.Map<unknown> | null;
    this.memo = new Map();
  }

  /** A row's index by its id (-1 when gone). */
  rowIndex(id: string): number {
    if (!this.rowAt) {
      const map = new Map<string, number>();
      for (let i = 0; i < this.rowIds.length; i++) map.set(this.rowIds[i] as string, i);
      this.rowAt = map;
      if (this.backing) this.backing.rowAt = map;
    }
    return this.rowAt.get(id) ?? -1;
  }

  colIndex(id: string): number {
    if (!this.colAt) {
      const map = new Map<string, number>();
      for (let i = 0; i < this.colIds.length; i++) map.set(this.colIds[i] as string, i);
      this.colAt = map;
      if (this.backing) this.backing.colAt = map;
    }
    return this.colAt.get(id) ?? -1;
  }

  private key(r: number, c: number): string | null {
    const row = this.rowIds[r];
    const col = this.colIds[c];
    return row === undefined || col === undefined ? null : `${row}:${col}`;
  }

  cell(r: number, c: number): DrawCell | null {
    const key = this.key(r, c);
    if (key === null) return null;
    const known = this.memo.get(key);
    if (known !== undefined) return known;
    const drawn = this.read(r, c, key);
    this.memo.set(key, drawn);
    return drawn;
  }

  private read(r: number, c: number, key: string): DrawCell | null {
    const raw = this.cells?.get(key);
    if (raw === undefined) return null;
    const data = readCell(raw);
    if (!data) return null;
    const rowId = this.rowIds[r] as string;
    const colId = this.colIds[c] as string;
    const value = data.f !== undefined || data.v !== undefined ? this.engine.value(this.sheet, rowId, colId) : null;
    const kind = kindOf(value);
    const style = data.s;
    if (kind === "empty") return style ? { text: "", kind, style } : null;
    const out: DrawCell = { text: "", kind };
    if (style) out.style = style;
    if (style?.nf) {
      const formatted = formatValue(value, style.nf, this.locale);
      out.text = formatted.text;
      if (formatted.color) out.color = formatted.color;
    } else {
      out.text = this.engine.display(this.sheet, rowId, colId, this.locale);
    }
    if (kind === "error") {
      const info = this.engine.errorInfo(this.sheet, rowId, colId);
      if (info) out.error = info.circular ? { code: info.code, circular: true } : { code: info.code };
    }
    return out;
  }

  filled(r: number, c: number): boolean {
    const drawn = this.cell(r, c);
    return drawn !== null && drawn.kind !== "empty";
  }

  input(r: number, c: number): string {
    const rowId = this.rowIds[r];
    const colId = this.colIds[c];
    if (rowId === undefined || colId === undefined) return "";
    return this.engine.input(this.sheet, rowId, colId, this.locale);
  }

  value(r: number, c: number): CellValue {
    const rowId = this.rowIds[r];
    const colId = this.colIds[c];
    if (rowId === undefined || colId === undefined) return null;
    return this.engine.value(this.sheet, rowId, colId);
  }

  *values(range: GridRange): Iterable<{ value: CellValue; nf?: string }> {
    const cells = this.cells;
    if (!cells) return;
    const area = (range.r2 - range.r1 + 1) * (range.c2 - range.c1 + 1);
    if (area <= cells.size) {
      for (let r = range.r1; r <= range.r2; r++) {
        for (let c = range.c1; c <= range.c2; c++) {
          const key = this.key(r, c);
          if (key === null || !cells.has(key)) continue;
          yield this.valueAt(r, c, key);
        }
      }
      return;
    }
    // A big selection (whole columns): only the cells the sheet holds.
    for (const key of cells.keys()) {
      const colon = key.indexOf(":");
      const r = this.rowIndex(key.slice(0, colon));
      const c = this.colIndex(key.slice(colon + 1));
      if (r < 0 || c < 0 || !inRange(range, r, c)) continue;
      yield this.valueAt(r, c, key);
    }
  }

  private valueAt(r: number, c: number, key: string): { value: CellValue; nf?: string } {
    const nf = readCell(this.cells?.get(key))?.s?.nf;
    const value = this.value(r, c);
    return nf ? { value, nf } : { value };
  }

  used(): { r: number; c: number } | null {
    const cells = this.cells;
    if (!cells || cells.size === 0) return null;
    let r = -1;
    let c = -1;
    for (const [key, raw] of cells.entries()) {
      const data = readCell(raw);
      if (!data || (data.v === undefined && data.f === undefined)) continue;
      const colon = key.indexOf(":");
      const ri = this.rowIndex(key.slice(0, colon));
      const ci = this.colIndex(key.slice(colon + 1));
      if (ri < 0 || ci < 0) continue;
      if (ri > r) r = ri;
      if (ci > c) c = ci;
    }
    return r < 0 ? null : { r, c };
  }
}

/**
 * Keeps one live sheet's layout axes, id indexes, merges and drawn-cell cache warm across edits: a plain cell edit
 * drops only the changed cells and their formula dependents instead of rebuilding 20,000-row axes and wiping every
 * visible cell on screen. Call `attach()`/`detach()` from an effect and `at(version)` on render.
 */
export class DocSourceSession {
  private readonly sheets: Y.Map<Y.Map<unknown>>;
  private sheetMapRef: Y.Map<unknown> | null = null;
  private rowsArr: Y.Array<unknown> | null = null;
  private colsArr: Y.Array<unknown> | null = null;
  private rowHeightsMap: Y.Map<unknown> | null = null;
  private colWidthsMap: Y.Map<unknown> | null = null;
  private mergesMapRef: Y.Map<unknown> | null = null;
  private backing: DocSourceBacking;
  private dirtyAll = false;
  private dirtyRows = false;
  private dirtyCols = false;
  private dirtyRowHeights = false;
  private dirtyColWidths = false;
  private dirtyFrozen = false;
  private dirtyMerges = false;
  private dirtyCells = false;
  private attached = false;
  private everDetached = false;
  private offEngine: (() => void) | null = null;
  private builtVersion = -1;

  constructor(
    private readonly doc: Y.Doc,
    private readonly engine: SheetEngine,
    private readonly sheet: string,
    private readonly locale: SheetLocale,
  ) {
    this.sheets = sheetsMap(doc);
    this.backing = this.buildAll();
  }

  attach(): void {
    if (this.attached) return;
    this.attached = true;
    // Anything changed while detached (e.g., StrictMode remount) is picked up on the next `at(version)`.
    if (this.everDetached) this.dirtyAll = true;
    this.doc.on("beforeObserverCalls", this.onBefore);
    this.offEngine = this.engine.onChange(this.onEngineChange);
  }

  detach(): void {
    if (!this.attached) return;
    this.attached = false;
    this.everDetached = true;
    this.doc.off("beforeObserverCalls", this.onBefore);
    this.offEngine?.();
    this.offEngine = null;
  }

  /** Lightweight `DocSource` view at `version` (new identity for `Grid`, warm axes and cell cache). */
  at(version: number): DocSource {
    if (!this.attached && this.builtVersion >= 0 && version !== this.builtVersion) {
      this.dirtyAll = true;
    }
    this.sync();
    this.builtVersion = version;
    return new DocSource(this.doc, this.engine, this.sheet, this.locale, version, this.backing);
  }

  private bindParts(): void {
    const s = sheetMap(this.doc, this.sheet);
    this.sheetMapRef = s;
    const rows = s?.get("rows");
    const cols = s?.get("cols");
    const rh = s?.get("rowHeights");
    const cw = s?.get("colWidths");
    const merges = s?.get("merges");
    const cells = s?.get("cells");
    this.rowsArr = rows instanceof Y.Array ? rows : null;
    this.colsArr = cols instanceof Y.Array ? cols : null;
    this.rowHeightsMap = rh instanceof Y.Map ? rh : null;
    this.colWidthsMap = cw instanceof Y.Map ? cw : null;
    this.mergesMapRef = merges instanceof Y.Map ? merges : null;
    if (this.backing) this.backing.cells = cells instanceof Y.Map ? cells : null;
  }

  private buildAll(): DocSourceBacking {
    this.bindParts();
    const rIds = rowIds(this.doc, this.sheet);
    const cIds = colIds(this.doc, this.sheet);
    const cells = this.sheetMapRef?.get("cells");
    this.dirtyAll = false;
    this.dirtyRows = false;
    this.dirtyCols = false;
    this.dirtyRowHeights = false;
    this.dirtyColWidths = false;
    this.dirtyFrozen = false;
    this.dirtyMerges = false;
    this.dirtyCells = false;
    return {
      rowIds: rIds,
      colIds: cIds,
      rows: axisOf(rowHeights(this.doc, this.sheet, rIds)),
      cols: axisOf(colWidths(this.doc, this.sheet, cIds)),
      frozen: frozenOf(this.doc, this.sheet, { rows: rIds.length, cols: cIds.length }),
      merges: new MergeIndex(readMerges(this.doc, this.sheet, { rows: rIds, cols: cIds })),
      cells: cells instanceof Y.Map ? cells : null,
      memo: new Map(),
      rowAt: null,
      colAt: null,
    };
  }

  private sync(): void {
    if (this.dirtyAll) {
      this.backing = this.buildAll();
      return;
    }
    if (
      !this.dirtyRows &&
      !this.dirtyCols &&
      !this.dirtyRowHeights &&
      !this.dirtyColWidths &&
      !this.dirtyFrozen &&
      !this.dirtyMerges &&
      !this.dirtyCells
    ) {
      return;
    }
    this.bindParts();
    const b = this.backing;
    if (this.dirtyRows) {
      b.rowIds = rowIds(this.doc, this.sheet);
      b.rowAt = null;
      this.dirtyRowHeights = true;
      this.dirtyFrozen = true;
      this.dirtyMerges = true;
      b.memo.clear();
    }
    if (this.dirtyCols) {
      b.colIds = colIds(this.doc, this.sheet);
      b.colAt = null;
      this.dirtyColWidths = true;
      this.dirtyFrozen = true;
      this.dirtyMerges = true;
      b.memo.clear();
    }
    if (this.dirtyRowHeights) b.rows = axisOf(rowHeights(this.doc, this.sheet, b.rowIds));
    if (this.dirtyColWidths) b.cols = axisOf(colWidths(this.doc, this.sheet, b.colIds));
    if (this.dirtyFrozen) b.frozen = frozenOf(this.doc, this.sheet, { rows: b.rowIds.length, cols: b.colIds.length });
    if (this.dirtyMerges) {
      b.merges = new MergeIndex(readMerges(this.doc, this.sheet, { rows: b.rowIds, cols: b.colIds }));
    }
    if (this.dirtyCells) b.memo.clear();
    this.dirtyRows = false;
    this.dirtyCols = false;
    this.dirtyRowHeights = false;
    this.dirtyColWidths = false;
    this.dirtyFrozen = false;
    this.dirtyMerges = false;
    this.dirtyCells = false;
  }

  private readonly onBefore = (tr: Y.Transaction) => {
    if (this.dirtyAll) return;
    const changed = tr.changed as unknown as Map<unknown, Set<string | null>>;
    if (changed.has(this.sheets)) {
      this.dirtyAll = true;
      return;
    }
    if (this.sheetMapRef && changed.has(this.sheetMapRef)) {
      const keys = changed.get(this.sheetMapRef);
      if (keys) {
        for (const key of keys) {
          if (key === "rows") this.dirtyRows = true;
          else if (key === "cols") this.dirtyCols = true;
          else if (key === "rowHeights") this.dirtyRowHeights = true;
          else if (key === "colWidths") this.dirtyColWidths = true;
          else if (key === "frozen") this.dirtyFrozen = true;
          else if (key === "merges") this.dirtyMerges = true;
          else if (key === "cells") this.dirtyCells = true;
        }
      }
    }
    if (this.rowsArr && changed.has(this.rowsArr)) this.dirtyRows = true;
    if (this.colsArr && changed.has(this.colsArr)) this.dirtyCols = true;
    if (this.rowHeightsMap && changed.has(this.rowHeightsMap)) this.dirtyRowHeights = true;
    if (this.colWidthsMap && changed.has(this.colWidthsMap)) this.dirtyColWidths = true;
    if (this.mergesMapRef && changed.has(this.mergesMapRef)) this.dirtyMerges = true;
    const cells = this.backing.cells;
    if (cells && changed.has(cells)) {
      const keys = changed.get(cells);
      if (keys) {
        for (const key of keys) {
          if (key !== null) this.backing.memo.delete(key);
        }
      }
    }
  };

  private readonly onEngineChange = (change: SheetChange) => {
    if (change.sheetId !== this.sheet) return;
    if (change.all) {
      this.backing.memo.clear();
      return;
    }
    if (change.cells) {
      for (const key of change.cells) this.backing.memo.delete(key);
    }
  };
}

/**
 * An uploaded workbook's sheet (ADR 0198), read-only: each cell shows the text the file saved for it (`t`), else its
 * value in its number format; formulas are shown as the file wrote them, in English.
 */
export class WorkbookSource implements GridSource {
  readonly rows: Axis;
  readonly cols: Axis;
  readonly frozen: { rows: number; cols: number };
  readonly merges: MergeIndex;
  private readonly byKey = new Map<string, SheetData["cells"][number]>();
  private readonly memo = new Map<string, DrawCell | null>();

  constructor(
    private readonly data: SheetData,
    readonly sheet: string,
    private readonly locale: SheetLocale,
  ) {
    const rows = Math.max(1, data.rows);
    const cols = Math.max(1, data.cols);
    this.rows = axisOf(Array.from({ length: rows }, (_, i) => data.rowHeights?.[i] ?? DEFAULT_ROW_HEIGHT));
    this.cols = axisOf(Array.from({ length: cols }, (_, i) => data.colWidths?.[i] ?? DEFAULT_COL_WIDTH));
    this.frozen = {
      rows: Math.min(rows, Math.max(0, data.frozen?.rows ?? 0)),
      cols: Math.min(cols, Math.max(0, data.frozen?.cols ?? 0)),
    };
    this.merges = new MergeIndex(
      (data.merges ?? []).map((m) => ({
        r1: Math.min(m.r1, m.r2),
        c1: Math.min(m.c1, m.c2),
        r2: Math.max(m.r1, m.r2),
        c2: Math.max(m.c1, m.c2),
      })),
    );
    for (const cell of data.cells) this.byKey.set(`${cell.r}:${cell.c}`, cell);
  }

  private valueOf(cell: SheetData["cells"][number] | undefined): CellValue {
    if (!cell) return null;
    if (cell.e) return { error: cell.e };
    return cell.v ?? null;
  }

  cell(r: number, c: number): DrawCell | null {
    const key = `${r}:${c}`;
    const known = this.memo.get(key);
    if (known !== undefined) return known;
    const raw = this.byKey.get(key);
    let drawn: DrawCell | null = null;
    if (raw) {
      const value = this.valueOf(raw);
      const kind = kindOf(value);
      if (kind === "empty") {
        // A formula the file saved no value for still shows what the file says it shows.
        if (raw.t) drawn = { text: raw.t, kind: "text", ...(raw.s ? { style: raw.s } : {}) };
        else drawn = raw.s ? { text: "", kind, style: raw.s } : null;
      } else {
        // Values are shown in the reader's language and the cell's format, the file's own text only as a fallback.
        const formatted = kind === "error" ? null : formatValue(value, raw.s?.nf, this.locale);
        drawn = {
          text: raw.e ? errorText(raw.e, this.locale) : formatted?.text || raw.t || "",
          kind,
        };
        if (raw.s) drawn.style = raw.s;
        if (formatted?.color) drawn.color = formatted.color;
        if (raw.e) drawn.error = { code: raw.e };
      }
    }
    this.memo.set(key, drawn);
    return drawn;
  }

  filled(r: number, c: number): boolean {
    const drawn = this.cell(r, c);
    return drawn !== null && drawn.kind !== "empty";
  }

  input(r: number, c: number): string {
    const raw = this.byKey.get(`${r}:${c}`);
    if (!raw) return "";
    if (raw.f) return `=${raw.f}`;
    return this.cell(r, c)?.text ?? "";
  }

  value(r: number, c: number): CellValue {
    return this.valueOf(this.byKey.get(`${r}:${c}`));
  }

  *values(range: GridRange): Iterable<{ value: CellValue; nf?: string }> {
    for (const cell of this.data.cells) {
      if (!inRange(range, cell.r, cell.c)) continue;
      const value = this.valueOf(cell);
      yield cell.s?.nf ? { value, nf: cell.s.nf } : { value };
    }
  }

  used(): { r: number; c: number } | null {
    let r = -1;
    let c = -1;
    for (const cell of this.data.cells) {
      if (cell.v === undefined && cell.f === undefined && !cell.e) continue;
      if (cell.r > r) r = cell.r;
      if (cell.c > c) c = cell.c;
    }
    return r < 0 ? null : { r, c };
  }
}
