import { splitRecords } from "./csv-rows";
import { ValidationError } from "./errors";

/**
 * Shared RFC-4180 CSV utilities with OWASP formula-injection neutralization.
 * Cells beginning (after optional whitespace) with `=`, `+`, `-`, `@`, `\t`, or `\r`
 * are prefixed with `'` on export so spreadsheet tools cannot execute them as formulas.
 */

const FORMULA_TRIGGER = /^[\t\r\n ]*[=+\-@\t\r]/;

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

export function formatCsv(headers: readonly string[], rows: readonly (readonly unknown[])[]): string {
  const lines = [headers.map(neutralizeCsvCell).join(",")];
  for (const row of rows) {
    lines.push(row.map(neutralizeCsvCell).join(","));
  }
  return `${lines.join("\n")}\n`;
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
  if (records.length === 0) {
    throw new ValidationError("CSV has no header row", "csv.empty");
  }
  if (records.length - 1 > maxRows) {
    throw new ValidationError(`CSV exceeds limit of ${maxRows} rows`, "csv.limit");
  }
  const rawHeaders = records[0]!.map((h) => h.trim());
  if (rawHeaders.every((h) => !h)) {
    throw new ValidationError("CSV has empty headers", "csv.headers");
  }
  const headers = rawHeaders.map((h, i) => h || `col_${i + 1}`);
  const headerCount = headers.length;
  const rowCount = records.length - 1;
  const hasProtoHeader = headers.includes("__proto__");
  const outRows = new Array<Record<string, string>>(rowCount);
  for (let r = 0; r < rowCount; r++) {
    const line = records[r + 1]!;
    const obj: Record<string, string> = {};
    if (hasProtoHeader) {
      for (let c = 0; c < headerCount; c++) {
        const header = headers[c]!;
        const cell = line[c];
        const value = cell ? cell.trim() : "";
        if (header === "__proto__") {
          Object.defineProperty(obj, header, { value, enumerable: true, writable: true, configurable: true });
        } else {
          obj[header] = value;
        }
      }
    } else {
      for (let c = 0; c < headerCount; c++) {
        const cell = line[c];
        obj[headers[c]!] = cell ? cell.trim() : "";
      }
    }
    outRows[r] = obj;
  }
  return { headers, rows: outRows };
}
