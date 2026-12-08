import { describe, expect, test } from "bun:test";
import { type SheetPreview, sheetList, sheetTone } from "../src/spreadsheet";

const b = (rows: string[][], boldFirst = true): SheetPreview => ({
  sheet: "Docs",
  sheets: 2,
  rows,
  widths: rows[0]?.map(() => 100) ?? [],
  bold: rows.map((r, i) => r.map(() => boldFirst && i === 0)),
  align: rows.map((r) => r.map(() => "l" as const)),
});

const spain = [
  ["Prioridade", "Documento ou ação", "Quem", ""],
  ["Hoje", "Confirmar protocolo e lista final", "Gabriel", ""],
  ["Hoje", "Passaportes completos", "Todos", ""],
  ["", "", "", ""],
  ["Hoje", "Cartões de embarque", "Ana", ""],
  ["Urgente", "Antecedentes brasileiros", "Gabriel", ""],
  ["Feito", "Endereço na Espanha", "Ana", ""],
];

describe("sheetList", () => {
  test("a bold first row is the header, a short repeated first column the label, empty rows and columns gone", () => {
    const list = sheetList(b(spain), 3);
    expect(list.header).toEqual({ lead: "Prioridade", main: "Documento ou ação", rest: ["Quem"] });
    expect(list.hasLead).toBe(true);
    expect(list.rows.map((r) => [r.lead, r.main, r.rest])).toEqual([
      ["Hoje", "Confirmar protocolo e lista final", ["Gabriel"]],
      ["Hoje", "Passaportes completos", ["Todos"]],
      ["Hoje", "Cartões de embarque", ["Ana"]],
    ]);
    expect(list.more).toEqual({ count: 2, atLeast: false });
  });

  test("the rows the sheet holds count past the preview", () => {
    expect(sheetList({ ...b(spain), filled: 15 }, 4).more).toEqual({ count: 10, atLeast: false });
  });

  test("a preview cut at its twelve rows says at least", () => {
    const many = [
      ["Nome", "Valor"],
      ...Array.from({ length: 11 }, (_, i) => [`Item ${i} com nome longo demais aqui`, `${i}`]),
    ];
    const list = sheetList(b(many), 5);
    expect(list.hasLead).toBe(false);
    expect(list.rows[0]?.main).toBe("Item 0 com nome longo demais aqui");
    expect(list.more).toEqual({ count: 6, atLeast: true });
  });

  test("no bold row, no header; unique long first cells are the main words", () => {
    const list = sheetList(
      b(
        [
          ["Ana", "ana@x.com"],
          ["Bruno", "b@x.com"],
          ["Carla", "c@x.com"],
        ],
        false,
      ),
      5,
    );
    expect(list.header).toBeNull();
    expect(list.hasLead).toBe(false);
    expect(list.rows.map((r) => r.main)).toEqual(["Ana", "Bruno", "Carla"]);
  });

  test("a number first column is never a label", () => {
    const p = b(
      [
        ["1", "Um"],
        ["1", "Dois"],
      ],
      false,
    );
    p.align = p.rows.map((r) => r.map((_, c) => (c === 0 ? ("r" as const) : ("l" as const))));
    expect(sheetList(p, 5).hasLead).toBe(false);
  });

  test("an empty sheet is an empty list", () => {
    expect(sheetList(b([]), 5)).toEqual({ header: null, hasLead: false, rows: [], more: { count: 0, atLeast: false } });
  });
});

describe("sheetTone", () => {
  test("reads done, urgent and pending words", () => {
    expect(sheetTone("Feito")).toBe("ok");
    expect(sheetTone(" urgente ")).toBe("danger");
    expect(sheetTone("Hoje")).toBe("warn");
    expect(sheetTone("Baixa")).toBe("plain");
  });
});
