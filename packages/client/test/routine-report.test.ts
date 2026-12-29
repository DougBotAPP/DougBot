import { describe, expect, test } from "bun:test";
import { array, forAll, pick } from "@dougbot/ui/testing/property";
import { type RoutineReportParts, reportWords, routineReportLayout, routineReportOf } from "../src/lib/routines";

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

describe("routineReportLayout", () => {
  const metrics = ["Entregas", "Vendas"].map((label) => ({ label, value: "2", note: null, tone: null }));
  const parts: RoutineReportParts = {
    headline: null,
    blocked: null,
    nothingNew: false,
    metrics,
    checked: [],
    missing: [],
    next: [],
  };

  test("a report of just numbers or checks still says something before opening it", () => {
    const numbers = routineReportLayout(parts, true);
    expect(numbers.visible.metrics).toEqual(metrics.slice(0, 1));
    expect(numbers.details?.metrics).toEqual(metrics.slice(1));
    const single = { ...parts, metrics: [], checked: ["Inbox"] };
    expect(routineReportLayout(single, true)).toEqual({ visible: single, details: null });
  });

  test("pending items lead in the absence of a next step, with every detail kept exactly once", () => {
    const report = { ...parts, headline: "Revisão", blocked: "Sem acesso", checked: ["Gmail"], missing: ["A", "B"] };
    const { visible, details } = routineReportLayout(report, true);
    expect(visible).toMatchObject({ headline: report.headline, blocked: report.blocked, missing: ["A"] });
    expect(details).toMatchObject({ headline: null, blocked: null, missing: ["B"] });
    for (const key of ["metrics", "checked", "missing", "next"] as const) {
      expect([...visible[key], ...(details?.[key] ?? [])]).toEqual(report[key]);
    }
    expect(routineReportLayout(report, false)).toEqual({ visible: report, details: null });
    const quiet = { ...report, nothingNew: true };
    expect(routineReportLayout(quiet, true)).toEqual({ visible: quiet, details: null });
  });
});

describe("reportWords", () => {
  const more =
    "O resto do relatório, com o que foi conferido em cada pasta e o que cada pessoa ainda deve mandar. ".repeat(2);

  test("the opening is the first paragraph, the one the conversation's preview announces; the rest is for the card", () => {
    const first =
      "Fechei a conferência das notas de novembro: onze das doze estão certas e falta só a da gráfica, que pedi agora.";
    expect(reportWords(`${first}\n\n${more}`)).toEqual({ opening: first, rest: more.trim() });
  });

  test("a short greeting or title never stands alone: the next words come with it", () => {
    const next = "Entraram mais dois vídeos da série na tua lista, com os roteiros já aprovados pela cliente.";
    expect(reportWords(`Ana, duas novidades:\n\n${next}\n\n${more}`).opening).toBe(`Ana, duas novidades:\n\n${next}`);
  });

  test("a list is cut between its items, and nothing is lost", () => {
    const items = Array.from({ length: 6 }, (_, i) =>
      `- Item ${i + 1}: ${"conferido na caixa de entrada ".repeat(3)}`.trim(),
    );
    const { opening, rest } = reportWords(items.join("\n"));
    expect(opening).toBe(items[0] as string);
    expect(`${opening}\n${rest}`).toBe(items.join("\n"));
  });

  test("a short report, or one that opens with a table or code, is said whole", () => {
    expect(reportWords("Conferi tudo de novo.")).toEqual({ opening: "Conferi tudo de novo.", rest: "" });
    const table = `| Dia | Vendas |\n| --- | --- |\n| 1 | 2 |\n\n${more}`.trim();
    expect(reportWords(table)).toEqual({ opening: table, rest: "" });
  });
});

test("983864240c: the chat always shows the announced opening and the card preserves every remaining line", () => {
  const line = pick([
    "",
    "  ",
    "**",
    "# Title",
    "| Dia |",
    "~~~code",
    "```ts",
    "- item",
    "• item",
    "2) next",
    "🙂".repeat(45),
    "a".repeat(79),
    "z".repeat(80),
    "#".repeat(280),
    "a".repeat(119),
    "b".repeat(120),
    "  Oi!  ",
  ]);
  forAll(
    array(line, { max: 32 }),
    (parts) => {
      const text = parts.join("\n").trim();
      const spoken = (s: string) => s.replace(/[*_#>`~]/g, "").trim().length;
      const lines = text.split("\n");
      let length = 0;
      const cut = lines.findIndex((row) => {
        if (/^\s*(?:```|~~~|\|)/.test(row)) return true;
        if (length >= 80 && (!row.trim() || /^\s*(?:[-*+•]|\d+[.)])\s/.test(row))) return true;
        length += spoken(row);
        return false;
      });
      const first = lines.slice(0, cut).join("\n").trim(),
        rest = lines.slice(cut).join("\n").trim();
      const expected =
        cut <= 0 || !first || spoken(rest) < 120 ? { opening: text, rest: "" } : { opening: first, rest };
      expect(reportWords(text)).toEqual(expected);
    },
    { runs: 700 },
  );
});
