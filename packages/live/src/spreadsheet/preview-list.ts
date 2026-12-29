/**
 * A spreadsheet's preview read as a short list, for the card a message shows: the header row's names, then each row as
 * its label (a short first column, such as a priority or a status), its main words and the rest of its cells. The
 * apps lay it out as a table while the card is wide and as one line per row with the rest under it while it is
 * narrow, so the words are read whole instead of cut by a grid drawn small.
 */
import { PREVIEW_ROWS, type SheetPreview } from "./preview";

export type SheetAlign = "l" | "c" | "r";

/** How a label reads: done, needs attention, late or urgent, or nothing in particular. */
export type SheetTone = "ok" | "warn" | "danger" | "plain";

export interface SheetListRow {
  /** The short first column, shown as a label; empty when the sheet has none. */
  lead: string;
  leadTone: SheetTone;
  main: string;
  mainAlign: SheetAlign;
  /** The other cells, in their columns' order (empty strings kept, so they line up under the header). */
  rest: string[];
  restAlign: SheetAlign[];
}

export interface SheetList {
  /** The names over the columns (label, main, then the rest), when the first row is a header. */
  header: { lead: string; main: string; rest: string[] } | null;
  /** Whether the first column is read as a label. */
  hasLead: boolean;
  rows: SheetListRow[];
  /** Rows the card leaves out: a count, or `atLeast` when the preview stopped before the sheet did. */
  more: { count: number; atLeast: boolean };
}

/** The longest a first column's words may be to be read as a label. */
const LEAD_CHARS = 16;

/** Words of a label that read as done, as urgent and as needing attention (Portuguese, English and Spanish). */
const TONE_MAP: ReadonlyMap<string, SheetTone> = /* @__PURE__ */ new Map<string, SheetTone>([
  ["ok", "ok"],
  ["pronto", "ok"],
  ["pronta", "ok"],
  ["feito", "ok"],
  ["feita", "ok"],
  ["concluido", "ok"],
  ["concluida", "ok"],
  ["concluído", "ok"],
  ["concluída", "ok"],
  ["entregue", "ok"],
  ["aprovado", "ok"],
  ["aprovada", "ok"],
  ["pago", "ok"],
  ["paga", "ok"],
  ["done", "ok"],
  ["ready", "ok"],
  ["complete", "ok"],
  ["completed", "ok"],
  ["approved", "ok"],
  ["paid", "ok"],
  ["listo", "ok"],
  ["lista", "ok"],
  ["hecho", "ok"],
  ["completado", "ok"],
  ["completada", "ok"],
  ["urgente", "danger"],
  ["atrasado", "danger"],
  ["atrasada", "danger"],
  ["critico", "danger"],
  ["critica", "danger"],
  ["crítico", "danger"],
  ["crítica", "danger"],
  ["bloqueado", "danger"],
  ["bloqueada", "danger"],
  ["urgent", "danger"],
  ["late", "danger"],
  ["overdue", "danger"],
  ["critical", "danger"],
  ["blocked", "danger"],
  ["hoje", "warn"],
  ["pendente", "warn"],
  ["em andamento", "warn"],
  ["aguardando", "warn"],
  ["today", "warn"],
  ["pending", "warn"],
  ["in progress", "warn"],
  ["waiting", "warn"],
  ["hoy", "warn"],
  ["pendiente", "warn"],
]);

export function sheetTone(text: string): SheetTone {
  const words = text.trim();
  const len = words.length;
  // Shortest tone word is "ok" (2 chars), longest is "em andamento" (12 chars).
  if (len < 2 || len > 12) return "plain";
  return TONE_MAP.get(words.toLowerCase()) ?? "plain";
}

/**
 * The preview as a list of at most `max` rows. Rows and columns with nothing in them are left out; a first row all in
 * bold, with rows under it, is the header.
 */
export function sheetList(preview: SheetPreview, max: number): SheetList {
  const grid = preview.rows ?? [];
  let width = 0;
  for (let i = 0; i < grid.length; i++) {
    const r = grid[i];
    if (r && r.length > width) width = r.length;
  }

  // Trim every cell once while tracking which rows and columns have non-empty content.
  const colUsed = new Uint8Array(width);
  const nonEmpty: { i: number; trimmed: string[] }[] = [];
  for (let i = 0; i < grid.length; i++) {
    const r = grid[i];
    if (!r || r.length === 0) continue;
    const trimmed: string[] = new Array(r.length);
    let hasText = false;
    for (let c = 0; c < r.length; c++) {
      const cell = (r[c] ?? "").trim();
      trimmed[c] = cell;
      if (cell.length > 0) {
        colUsed[c] = 1;
        hasText = true;
      }
    }
    if (hasText) nonEmpty.push({ i, trimmed });
  }

  const cols: number[] = [];
  for (let c = 0; c < width; c++) {
    if (colUsed[c] === 1) cols.push(c);
  }
  const colCount = cols.length;
  const lines: { i: number; cells: string[] }[] = [];
  for (const entry of nonEmpty) {
    const cells: string[] = new Array(colCount);
    for (let k = 0; k < colCount; k++) cells[k] = entry.trimmed[cols[k] ?? 0] ?? "";
    lines.push({ i: entry.i, cells });
  }

  const first = lines[0];
  let isHeader = first !== undefined && lines.length > 1;
  if (isHeader && first) {
    const boldRow = preview.bold?.[first.i];
    for (let k = 0; k < colCount; k++) {
      if (first.cells[k] !== "" && boldRow?.[cols[k] ?? 0] !== true) {
        isHeader = false;
        break;
      }
    }
  }

  const bodyStart = isHeader ? 1 : 0;
  const bodyLen = lines.length - bodyStart;

  let hasLead = colCount >= 2 && bodyLen > 0;
  if (hasLead) {
    const col0 = cols[0] ?? 0;
    const align = preview.align;
    const checkDup = bodyLen > 2;
    const seen = checkDup ? new Set<string>() : null;
    let hasDup = !checkDup;
    for (let j = 0; j < bodyLen; j++) {
      const l = lines[bodyStart + j];
      if (!l) continue;
      const lead = l.cells[0] ?? "";
      if (lead.length > LEAD_CHARS || (align?.[l.i]?.[col0] ?? "l") === "r") {
        hasLead = false;
        break;
      }
      if (seen && !hasDup) {
        if (seen.has(lead)) hasDup = true;
        else seen.add(lead);
      }
    }
    if (hasLead && !hasDup) hasLead = false;
  }

  const mainAt = hasLead ? 1 : 0;
  const mainCol = cols[mainAt] ?? 0;
  const limit = max < 0 ? Math.max(0, bodyLen + max) : Math.min(bodyLen, max);
  const restStart = mainAt + 1;
  const restCount = Math.max(0, colCount - restStart);
  const align = preview.align;
  const rows: SheetListRow[] = [];
  for (let j = 0; j < limit; j++) {
    const l = lines[bodyStart + j];
    if (!l) continue;
    const rowAlign = align?.[l.i];
    const rest: string[] = new Array(restCount);
    const restAlign: SheetAlign[] = new Array(restCount);
    for (let k = 0; k < restCount; k++) {
      const idx = restStart + k;
      rest[k] = l.cells[idx] ?? "";
      restAlign[k] = rowAlign?.[cols[idx] ?? 0] ?? "l";
    }
    const lead = hasLead ? (l.cells[0] ?? "") : "";
    rows.push({
      lead,
      leadTone: hasLead ? sheetTone(lead) : "plain",
      main: l.cells[mainAt] ?? "",
      mainAlign: rowAlign?.[mainCol] ?? "l",
      rest,
      restAlign,
    });
  }

  const header =
    isHeader && first
      ? {
          lead: hasLead ? (first.cells[0] ?? "") : "",
          main: first.cells[mainAt] ?? "",
          rest: first.cells.slice(restStart),
        }
      : null;
  const shown = rows.length + (header ? 1 : 0);
  const filled = preview.filled;
  const more =
    filled !== undefined
      ? { count: Math.max(0, filled - shown), atLeast: false }
      : { count: Math.max(0, lines.length - shown), atLeast: grid.length >= PREVIEW_ROWS };
  return { header, hasLead, rows, more };
}
