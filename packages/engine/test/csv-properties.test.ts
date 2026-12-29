import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { exhaust, product } from "@dougbot/ui/testing/property";
import { formatCsv, importedCsvCell, parseCsvRecords } from "../src/csv";
import { guessSeparator, readCsv } from "../src/office/csv";
import { parseVaultCsv } from "../src/vault/csv";

// Public calibration results, read as tables only. No account data or credentials.
const science = new URL("../../../apps/server/runner/calibrate/docs/ciencia/", import.meta.url);
const files = readdirSync(science)
  .filter((name) => name.endsWith(".csv"))
  .sort();
const datasets = files.map((name) => readFileSync(new URL(name, science), "utf8"));
const field = (v: string) => `"${v.replaceAll('"', '""')}"`;

test("68233e3a8c: blank records before a calibration table never change its delimiter or cell positions", () => {
  expect(datasets.length).toBeGreaterThan(0);
  for (const raw of datasets) {
    const header = parseCsvRecords(raw).headers;
    for (const sep of [",", ";", "|", "\t"]) {
      const line = header.map(field).join(sep);
      for (const br of ["\n", "\r", "\r\n"]) {
        const text = [line, line, line].join(br);
        for (const count of [0, 1, 19, 20, 16_385]) {
          const input = br.repeat(count) + text;
          expect(guessSeparator(input)).toBe(sep);
          const sheet = readCsv(input).sheets[0];
          if (!sheet) throw new Error("Missing sheet");
          expect(sheet.rows).toBe(count + 3);
          expect(sheet.cols).toBe(header.length);
          expect(sheet.cells.filter((c) => c.r === count).map((c) => c.v)).toEqual(header);
        }
      }
    }
  }
});

test("34e7a7a998: the vault parser stops after complete records, before an unread malformed suffix", () => {
  expect(datasets.length).toBeGreaterThan(0);
  for (const raw of datasets) {
    const all = parseVaultCsv(raw);
    expect(all.length).toBeGreaterThan(1);
    const quoted = all.map((row) => row.map(field).join(",")).join("\r\n\r\n");
    const broken = `\ufeff\n${quoted}\r\n"`;
    for (let n = 0; n <= all.length; n++) expect(parseVaultCsv(broken, n)).toEqual(all.slice(0, n));
    expect(() => parseVaultCsv(broken, all.length + 1)).toThrow();
    expect(() => parseCsvRecords(broken)).toThrow();
    const [header, ...rows] = all;
    expect(header).toEqual(parseCsvRecords(raw).headers);
    expect(parseCsvRecords(quoted)).toEqual(parseCsvRecords(raw));
    expect(() => parseCsvRecords(quoted, { maxRows: rows.length - 1 })).toThrow();
    expect(parseCsvRecords(quoted, { maxRows: rows.length }).rows).toHaveLength(rows.length);
  }
});

test("guarded CSV distinguishes literal leading apostrophes from spreadsheet protection", () => {
  const signs = ["=", "+", "-", "@", "\t", "\r"];
  exhaust(product(signs, ["", "  ", "\n "], ["text", "a,b", '"quoted"', "two\nlines"]), ([sign, pad, tail]) => {
    const values = [0, 1, 2, 7].map((n) => "'".repeat(n) + pad + sign + tail);
    const csv = formatCsv(
      ["Name"],
      values.map((v) => [v]),
    );
    const cells = parseCsvRecords(csv).rows.map((r) => r.Name ?? "");
    expect(new Set(cells).size).toBe(values.length);
    expect(cells.every((v) => v.startsWith("'"))).toBe(true);
    expect(cells.map(importedCsvCell)).toEqual(values);
  });
  for (const value of ["'plain", "O'Brien", "''", "a=b"]) expect(importedCsvCell(value)).toBe(value);
});
