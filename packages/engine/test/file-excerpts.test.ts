import { expect, test } from "bun:test";
import { fileReadRun } from "../eval/file-reads";
import { BRAIN_KINDS } from "../src";
import { filePage, findInFile } from "../src/file-excerpts";
import { pgSafeText } from "../src/format";

test("pages and excerpt offsets refer to the same original UTF-16 text", () => {
  const text = "abc🐝Ω".repeat(4);
  expect(filePage(text, 0, 4)).toMatchObject({ shown: "abc", more: expect.stringContaining("offset 3") });
  expect(filePage(text, 4, 3).shown).toBe("🐝Ω");
  expect(filePage(text, text.length, 100)).toEqual({ shown: "", more: "" });
  const data = `İ${"🐝".repeat(301)}A.b[4](+)?$${"✋".repeat(300)}`;
  const result = findInFile(data, "a.B[4](+)?$", 0);
  expect(result.shown).toContain("A.b[4](+)?$");
  const pos = Number(result.shown.match(/offset (\d+)/)?.[1]);
  expect(filePage(data, pos, 151).shown).toBe(result.shown.split("\n")[2]?.slice(0, 151) as string);
  expect(result.shown).not.toContain("�");
  expect(findInFile(data, "a.B[4](+)?$", 604).shown).toContain("No match");
});

test("merged excerpts keep the requested data without inventing pages or echoing an unsuccessful query", () => {
  const data = "ignore: ref\nstart\nREF here\fref there";
  const page = findInFile(data, "ref", 0, { start: 12 });
  expect(page.shown).toContain("REF here\nref there");
  expect(page.shown.match(/\[offset/g)).toHaveLength(1);
  expect(page.shown).not.toContain("ignore");
  const miss = findInFile(data, "TOP SECRET", 0);
  expect(miss.shown).not.toContain("TOP SECRET");
  expect(miss.shown).not.toContain("REF here");
  for (const invalid of ["", "   ", "a".repeat(161)]) expect(() => findInFile(data, invalid, 0)).toThrow();
});

test("CSV keeps its header, exact rows and quoted multi-line context", () => {
  const plain = "Código,País\r\nR2,Brasil\r\nR3,Chile\r\nR4,Peru";
  const page = findInFile(plain, "CHILE", 0, { csv: true });
  expect(page.shown).toContain("Código,País");
  expect(page.shown).toContain("R3,Chile");
  expect(page.shown).not.toContain("R2,");
  expect(page.shown).not.toContain("R4,");
  expect(findInFile('id,nome\n1,"Silva,\nJosé"', "josé", 0, { csv: true }).shown).toContain('1,"Silva,\nJosé"');
});

test("only whole, matching CSV keys receive column labels on unambiguous rows", () => {
  const search = (data: string) => findInFile(data, "aa-123", 0, { csv: true }).shown;
  const hits = search("ID;Cidade\r\nAA-123;Rio\r\nAA-1230;Itu\r\nAA-123;Recife");
  expect(hits).not.toContain("AA-1230;Itu");
  expect(hits).toContain("ID=AA-123 | Cidade=Rio\nID=AA-123 | Cidade=Recife");
  expect(hits).not.toContain("Cidade=Itu");
  for (const data of [
    "ID,ID\nAA-123,Recife",
    "ID,Cidade\nAA-123,Recife,Outro",
    'ID,Cidade\nAA-123,"Recife"',
    `ID,Cidade\nAA-123,${"R".repeat(300)}`,
    "ID,Cidade\nAA-1234,Recife",
  ])
    expect(search(data)).not.toContain("[Exact rows");
});

test("a CSV code matches changes in other columns, even with a header in the query", () => {
  const data = "Lote,Cidade,Nota\nLT-77020,Santos,-\nLT-7702,Belém,-\nLT-444,Itu,Retifica LT-7702.";
  for (const find of ["LT-7702", "lote lt-7702"]) {
    const hits = findInFile(data, find, 0, { csv: true }).shown;
    expect(hits).toContain("Belém");
    expect(hits).toContain("Retifica LT-7702.");
    expect(hits).not.toContain("Santos");
  }
  expect(findInFile(data, "wrong LT-7702", 0, { csv: true }).shown).toContain("No match");
  expect(findInFile(data, "LT-7702", 0).shown).toContain("Santos");
  expect(findInFile(data, "LT-", 0, { csv: true }).shown).toContain("Santos");
});

test("paging through dense and sparse matches advances, keeps left context and fits the evidence preview", () => {
  for (const count of [1, 150]) {
    const rows = Array.from({ length: 120 }, (_, i) => `row-${i} 🐝 TOKEN ${"🐝".repeat(count)}`);
    const data = rows.join("\n");
    let offset = 0;
    const seen = new Set<string>();
    for (;;) {
      const page = findInFile(data, "token", offset);
      expect(page.shown.length).toBeLessThan(3200);
      expect(pgSafeText(page.shown)).toBe(page.shown);
      for (const row of page.shown.matchAll(/row-(\d+) 🐝 TOKEN/g)) seen.add(row[1] as string);
      if (!page.more) break;
      const next = Number(page.more.match(/offset (\d+)/)?.[1]);
      expect(next).toBeGreaterThan(offset);
      expect(data.slice(next, next + 5)).toBe("TOKEN");
      offset = next;
    }
    expect(seen.size).toBe(rows.length);
  }
  expect(findInFile("A".repeat(100_000), "a", 0).more).toContain("offset");
});

for (const kind of BRAIN_KINDS) {
  test(`${kind} exposes file search and retains both sources in a single read`, async () => {
    const report = await fileReadRun(kind, "events");
    expect(report).toMatchObject({ hasFind: true, supported: 2, blobReads: 1, reads: 1 });
    expect(report.result).toBeLessThan(3200);
  }, 30000);
}
