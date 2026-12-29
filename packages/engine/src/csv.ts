import { splitRecords } from "./csv-rows";
import { ValidationError } from "./errors";

/**
 * Shared RFC-4180 CSV utilities with OWASP formula-injection neutralization.
 * Cells beginning (after optional whitespace) with `=`, `+`, `-`, `@`, `\t`, or `\r`
 * are prefixed with `'` on export so spreadsheet tools cannot execute them as formulas.
 */

// Add one guard even after literal quotes, so =x and '=x remain distinct.
const FORMULA_TRIGGER = /^'*[\t\r\n ]*[=+\-@\t\r]/;

// Remove exactly the guard added by our exporter. A literal leading quote is otherwise data.
export const importedCsvCell = (raw: string) =>
  raw.startsWith("'") && FORMULA_TRIGGER.test(raw.slice(1)) ? raw.slice(1) : raw;

export function neutralizeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  const raw = Array.isArray(value)
    ? value.map((v) => String(v ?? "")).join("; ")
    : typeof value === "object"
      ? JSON.stringify(value)
      : String(value);
  const safe = FORMULA_TRIGGER.test(raw) ? `'${raw}` : raw;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** Report cells keep the scalar string conversion used by the audit and usage exports. */
export const csvCell = (value: unknown) => neutralizeCsvCell(String(value ?? ""));

export function spreadsheetCsv(rows: readonly (readonly unknown[])[], bom = true) {
  return `${bom ? "\uFEFF" : ""}${rows.map((row) => row.map(csvCell).join(",")).join("\r\n")}\r\n`;
}

export function formatCsv(headers: readonly string[], rows: readonly (readonly unknown[])[]): string {
  return `${[headers, ...rows].map((row) => row.map(neutralizeCsvCell).join(",")).join("\n")}\n`;
}

export function parseCsvRecords(
  raw: string,
  options: { maxRows?: number; maxBytes?: number } = {},
): { headers: string[]; rows: Record<string, string>[] } {
  const maxRows = options.maxRows ?? 1000;
  const maxBytes = options.maxBytes ?? 2 * 1024 * 1024;
  const text = raw.replace(/^\uFEFF/, "");
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new ValidationError("CSV file is too large", "csv.too_large");
  }
  const records = splitRecords(text, ",", maxRows + 2, {
    blanks: "records",
    malformed: () => new ValidationError("Malformed CSV: unclosed quote", "csv.malformed"),
  });
  const first = records[0];
  if (!first) {
    throw new ValidationError("CSV has no header row", "csv.empty");
  }
  if (records.length - 1 > maxRows) {
    throw new ValidationError(`CSV exceeds limit of ${maxRows} rows`, "csv.limit");
  }
  const rawHeaders = first.map((h) => h.trim());
  if (rawHeaders.every((h) => !h)) {
    throw new ValidationError("CSV has empty headers", "csv.headers");
  }
  const headers = rawHeaders.map((h, i) => h || `col_${i + 1}`);
  const outRows = records
    .slice(1)
    .map((line) => Object.fromEntries(headers.map((header, c) => [header, (line[c] ?? "").trim()])));
  return { headers, rows: outRows };
}
