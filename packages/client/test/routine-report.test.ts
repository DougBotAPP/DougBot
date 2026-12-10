import { describe, expect, test } from "bun:test";
import { routineReportOf } from "../src/lib/routines";

describe("routineReportOf", () => {
  test("reads the parts, leaving out empty items, and nothing new only with a headline", () => {
    expect(
      routineReportOf({ routineReport: { checked: ["Gmail", " "], missing: [], next: ["DM"], nothingNew: true } }),
    ).toEqual({
      metrics: [],
      checked: ["Gmail"],
      missing: [],
      next: ["DM"],
      blocked: null,
      headline: null,
      nothingNew: false,
    });
    expect(routineReportOf({ routineReport: { nothingNew: true, headline: "Nada novo." } })?.nothingNew).toBe(true);
  });

  test("reads the numbers: a label and a value each, a tone only when good or bad, at most four", () => {
    const metrics = [
      { label: "Vendas", value: "0", note: "4 no mês", tone: "bad" },
      { label: "Gasto", value: "R$ 91", tone: "up" },
      { label: " ", value: "1" },
      { label: "Retorno", value: "1,10×" },
      { label: "Cliques", value: "23" },
      { label: "CTR", value: "3,74%" },
    ];
    expect(routineReportOf({ routineReport: { metrics } })?.metrics).toEqual([
      { label: "Vendas", value: "0", note: "4 no mês", tone: "bad" },
      { label: "Gasto", value: "R$ 91", note: null, tone: null },
      { label: "Retorno", value: "1,10×", note: null, tone: null },
      { label: "Cliques", value: "23", note: null, tone: null },
    ]);
  });

  test("none when the message has no parts worth showing", () => {
    expect(routineReportOf({})).toBeNull();
    expect(routineReportOf({ routineReport: { checked: [], headline: "  " } })).toBeNull();
    expect(routineReportOf(null)).toBeNull();
  });
});
