/**
 * Writing one spreadsheet's content over another's (ADR 0196 §7: restoring a version), in one transaction. Only what
 * differs is written, by the same ids, so the change is as small as the difference, the people in the file keep their
 * selections on rows and sheets that are still there, and an edit someone makes at the same moment still lands.
 */
import * as Y from "yjs";
import {
  isHexColor,
  MAX_FONT_PT,
  MIN_FONT_PT,
  NUMBER_FORMAT_MAX,
  readCell,
  readMerge,
  sameData,
  sheetIds,
  sheetMap,
  sheetOrderArray,
  sheetsMap,
} from "./doc";

function plainCopy(value: unknown): unknown {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Uint8Array);
}

function countKeys(o: Record<string, unknown>): number {
  let n = 0;
  for (const _ in o) n++;
  return n;
}

function sameCleanBorderSide(a: unknown, b: unknown): boolean {
  if (!isPlainObj(a) || !isPlainObj(b)) return false;
  const w = b.w;
  if ((w !== 1 && w !== 2 && w !== 3) || a.w !== w) return false;
  let expected = 1;
  if (b.c !== undefined) {
    if (a.c !== b.c || !isHexColor(b.c)) return false;
    expected = 2;
  } else if (a.c !== undefined) return false;
  return countKeys(a) === expected && countKeys(b) === expected;
}

function sameCleanBorders(a: unknown, b: unknown): boolean {
  if (!isPlainObj(a) || !isPlainObj(b)) return false;
  let expected = 0;
  if (b.t !== undefined) {
    if (!sameCleanBorderSide(a.t, b.t)) return false;
    expected++;
  } else if (a.t !== undefined) return false;
  if (b.r !== undefined) {
    if (!sameCleanBorderSide(a.r, b.r)) return false;
    expected++;
  } else if (a.r !== undefined) return false;
  if (b.b !== undefined) {
    if (!sameCleanBorderSide(a.b, b.b)) return false;
    expected++;
  } else if (a.b !== undefined) return false;
  if (b.l !== undefined) {
    if (!sameCleanBorderSide(a.l, b.l)) return false;
    expected++;
  } else if (a.l !== undefined) return false;
  return expected > 0 && countKeys(a) === expected && countKeys(b) === expected;
}

function sameCleanStyle(a: unknown, b: unknown): boolean {
  if (!isPlainObj(a) || !isPlainObj(b)) return false;
  let expected = 0;
  if (b.b !== undefined) {
    if (b.b !== 1 || a.b !== 1) return false;
    expected++;
  } else if (a.b !== undefined) return false;
  if (b.i !== undefined) {
    if (b.i !== 1 || a.i !== 1) return false;
    expected++;
  } else if (a.i !== undefined) return false;
  if (b.u !== undefined) {
    if (b.u !== 1 || a.u !== 1) return false;
    expected++;
  } else if (a.u !== undefined) return false;
  if (b.x !== undefined) {
    if (b.x !== 1 || a.x !== 1) return false;
    expected++;
  } else if (a.x !== undefined) return false;
  if (b.w !== undefined) {
    if (b.w !== 1 || a.w !== 1) return false;
    expected++;
  } else if (a.w !== undefined) return false;
  if (b.fc !== undefined) {
    if (a.fc !== b.fc || !isHexColor(b.fc)) return false;
    expected++;
  } else if (a.fc !== undefined) return false;
  if (b.bg !== undefined) {
    if (a.bg !== b.bg || !isHexColor(b.bg)) return false;
    expected++;
  } else if (a.bg !== undefined) return false;
  if (b.ha !== undefined) {
    if (a.ha !== b.ha || (b.ha !== "l" && b.ha !== "c" && b.ha !== "r")) return false;
    expected++;
  } else if (a.ha !== undefined) return false;
  if (b.va !== undefined) {
    if (a.va !== b.va || (b.va !== "t" && b.va !== "m" && b.va !== "b")) return false;
    expected++;
  } else if (a.va !== undefined) return false;
  if (b.nf !== undefined) {
    if (
      a.nf !== b.nf ||
      typeof b.nf !== "string" ||
      b.nf.length === 0 ||
      b.nf.length > NUMBER_FORMAT_MAX ||
      b.nf.toLowerCase() === "general"
    ) {
      return false;
    }
    expected++;
  } else if (a.nf !== undefined) return false;
  if (b.fs !== undefined) {
    if (
      a.fs !== b.fs ||
      typeof b.fs !== "number" ||
      !Number.isFinite(b.fs) ||
      b.fs < MIN_FONT_PT ||
      b.fs > MAX_FONT_PT
    ) {
      return false;
    }
    expected++;
  } else if (a.fs !== undefined) return false;
  if (b.bd !== undefined) {
    if (!sameCleanBorders(a.bd, b.bd)) return false;
    expected++;
  } else if (a.bd !== undefined) return false;
  return expected > 0 && countKeys(a) === expected && countKeys(b) === expected;
}

/** True only when both objects are already clean `CellData` entries with identical fields (no false positives). */
function sameCleanCell(a: unknown, b: unknown): boolean {
  if (!isPlainObj(a) || !isPlainObj(b)) return false;
  let expected = 0;
  if (b.f !== undefined) {
    if (typeof b.f !== "string" || b.f.length === 0 || a.f !== b.f || a.v !== undefined || b.v !== undefined) {
      return false;
    }
    expected++;
  } else {
    if (a.f !== undefined) return false;
    if (b.v !== undefined) {
      const v = b.v;
      if (a.v !== v) return false;
      if (
        !(
          (typeof v === "number" && Number.isFinite(v)) ||
          (typeof v === "string" && v.length > 0) ||
          typeof v === "boolean"
        )
      ) {
        return false;
      }
      expected++;
    } else if (a.v !== undefined) return false;
  }
  if (b.s !== undefined) {
    if (!sameCleanStyle(a.s, b.s)) return false;
    expected++;
  } else if (a.s !== undefined) return false;
  return expected > 0 && countKeys(a) === expected && countKeys(b) === expected;
}

/** True only when both objects are already clean `Merge` entries with identical corner ids. */
function sameMerge(a: unknown, b: unknown): boolean {
  if (!isPlainObj(a) || !isPlainObj(b)) return false;
  return (
    typeof b.r1 === "string" &&
    typeof b.c1 === "string" &&
    typeof b.r2 === "string" &&
    typeof b.c2 === "string" &&
    a.r1 === b.r1 &&
    a.c1 === b.c1 &&
    a.r2 === b.r2 &&
    a.c2 === b.c2 &&
    countKeys(a) === 4 &&
    countKeys(b) === 4
  );
}

/** Makes a Y.Array of ids read like `next`, changing only the middle run between what both share at each end. */
function patchIds(array: Y.Array<string>, next: readonly string[]): void {
  const current: unknown[] = array.toArray();
  let start = 0;
  while (start < current.length && start < next.length && current[start] === next[start]) start++;
  let endCurrent = current.length;
  let endNext = next.length;
  while (endCurrent > start && endNext > start && current[endCurrent - 1] === next[endNext - 1]) {
    endCurrent--;
    endNext--;
  }
  if (endCurrent > start) array.delete(start, endCurrent - start);
  if (endNext > start) array.insert(start, next.slice(start, endNext));
}

/** Single-pass cell patch: skips `readCell` and `sameData` on unchanged clean cells and exits early when nothing was deleted. */
function patchCells(map: Y.Map<unknown>, next: Y.Map<unknown> | null): void {
  if (!next || next.size === 0) {
    if (map.size > 0) for (const key of [...map.keys()]) map.delete(key);
    return;
  }
  let kept = 0;
  let added = 0;
  let sawInvalid = false;
  for (const [key, raw] of next.entries()) {
    const cur = map.get(key);
    if (cur !== undefined) {
      if (sameCleanCell(cur, raw)) {
        kept++;
        continue;
      }
      const value = readCell(raw);
      if (value === undefined) {
        sawInvalid = true;
        continue;
      }
      kept++;
      if (!sameData(cur, value)) map.set(key, value);
    } else {
      const value = readCell(raw);
      if (value === undefined) {
        sawInvalid = true;
        continue;
      }
      if (map.has(key)) kept++;
      else added++;
      map.set(key, value);
    }
  }
  if (kept === map.size - added) return;
  for (const key of [...map.keys()]) {
    if (!next.has(key) || (sawInvalid && readCell(next.get(key)) === undefined)) map.delete(key);
  }
}

function patchSizes(map: Y.Map<unknown>, next: Y.Map<unknown> | null): void {
  if (!next || next.size === 0) {
    if (map.size > 0) for (const key of [...map.keys()]) map.delete(key);
    return;
  }
  let kept = 0;
  let added = 0;
  let sawInvalid = false;
  for (const [key, raw] of next.entries()) {
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
      sawInvalid = true;
      continue;
    }
    const cur = map.get(key);
    if (cur === raw) {
      kept++;
      continue;
    }
    if (cur !== undefined || map.has(key)) kept++;
    else added++;
    map.set(key, raw);
  }
  if (kept === map.size - added) return;
  for (const key of [...map.keys()]) {
    if (!next.has(key)) {
      map.delete(key);
    } else if (sawInvalid) {
      const raw = next.get(key);
      if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) map.delete(key);
    }
  }
}

function patchMerges(map: Y.Map<unknown>, next: Y.Map<unknown> | null): void {
  if (!next || next.size === 0) {
    if (map.size > 0) for (const key of [...map.keys()]) map.delete(key);
    return;
  }
  let kept = 0;
  let added = 0;
  let sawInvalid = false;
  for (const [key, raw] of next.entries()) {
    const cur = map.get(key);
    if (cur !== undefined) {
      if (sameMerge(cur, raw)) {
        kept++;
        continue;
      }
      const value = readMerge(raw);
      if (!value) {
        sawInvalid = true;
        continue;
      }
      kept++;
      if (!sameData(cur, value)) map.set(key, value);
    } else {
      const value = readMerge(raw);
      if (!value) {
        sawInvalid = true;
        continue;
      }
      if (map.has(key)) kept++;
      else added++;
      map.set(key, value);
    }
  }
  if (kept === map.size - added) return;
  for (const key of [...map.keys()]) {
    if (!next.has(key) || (sawInvalid && readMerge(next.get(key)) === null)) map.delete(key);
  }
}

function idsOf(value: unknown): string[] {
  if (!(value instanceof Y.Array)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of value.toArray()) {
    if (typeof id === "string" && id.length > 0 && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

const isYArray = (v: unknown) => v instanceof Y.Array;
const isYMap = (v: unknown) => v instanceof Y.Map;
const makeYArray = () => new Y.Array<string>();
const makeYMap = () => new Y.Map<unknown>();

function partOf<T>(sheet: Y.Map<unknown>, key: string, make: () => T, ok: (v: unknown) => boolean): T {
  const value = sheet.get(key);
  if (ok(value)) return value as T;
  const made = make();
  sheet.set(key, made);
  return made;
}

function sourceMap(source: Y.Map<unknown>, key: string): Y.Map<unknown> | null {
  const value = source.get(key);
  return value instanceof Y.Map ? (value as Y.Map<unknown>) : null;
}

/** Makes `target` (a sheet's map in the document) hold what `source` (from another document) holds. */
function patchSheet(target: Y.Map<unknown>, source: Y.Map<unknown>): void {
  for (const key of ["name", "tab"] as const) {
    const value = source.get(key);
    if (typeof value === "string") {
      if (target.get(key) !== value) target.set(key, value);
    } else if (target.has(key)) target.delete(key);
  }
  const rawFrozen = source.get("frozen");
  const curFrozen = target.get("frozen");
  if (
    isPlainObj(rawFrozen) &&
    typeof rawFrozen.rows === "number" &&
    Number.isFinite(rawFrozen.rows) &&
    typeof rawFrozen.cols === "number" &&
    Number.isFinite(rawFrozen.cols) &&
    countKeys(rawFrozen) === 2
  ) {
    const rows = rawFrozen.rows === 0 ? 0 : rawFrozen.rows;
    const cols = rawFrozen.cols === 0 ? 0 : rawFrozen.cols;
    if (!isPlainObj(curFrozen) || curFrozen.rows !== rows || curFrozen.cols !== cols || countKeys(curFrozen) !== 2) {
      target.set("frozen", { rows, cols });
    }
  } else {
    const frozen = plainCopy(rawFrozen) ?? { rows: 0, cols: 0 };
    if (!sameData(curFrozen, frozen)) target.set("frozen", frozen);
  }
  patchIds(partOf(target, "rows", makeYArray, isYArray), idsOf(source.get("rows")));
  patchIds(partOf(target, "cols", makeYArray, isYArray), idsOf(source.get("cols")));
  patchCells(partOf(target, "cells", makeYMap, isYMap), sourceMap(source, "cells"));
  patchSizes(partOf(target, "colWidths", makeYMap, isYMap), sourceMap(source, "colWidths"));
  patchSizes(partOf(target, "rowHeights", makeYMap, isYMap), sourceMap(source, "rowHeights"));
  patchMerges(partOf(target, "merges", makeYMap, isYMap), sourceMap(source, "merges"));
}

/**
 * Writes `from`'s spreadsheet (its sheets in order, with everything they hold) over `doc`'s, in one transaction with
 * `origin` (the apps' and the server's origins, `SYSTEM` for a restore). Sheets, rows, columns and cells keep their
 * ids, so only what differs changes.
 */
export function replaceSpreadsheet(doc: Y.Doc, from: Y.Doc, origin: unknown): void {
  const wanted = sheetIds(from);
  const wantedSet = new Set(wanted);
  doc.transact(() => {
    const sheets = sheetsMap(doc);
    for (const id of [...sheets.keys()]) if (!wantedSet.has(id)) sheets.delete(id);
    for (const id of wanted) {
      const source = sheetMap(from, id);
      if (!source) continue;
      const target = sheets.get(id);
      if (target instanceof Y.Map) patchSheet(target, source);
      else {
        // A sheet the document doesn't have: an empty one first (Yjs reads a map only once it is in a document).
        sheets.set(id, new Y.Map<unknown>());
        patchSheet(sheets.get(id) as Y.Map<unknown>, source);
      }
    }
    patchIds(sheetOrderArray(doc), wanted);
  }, origin);
}
