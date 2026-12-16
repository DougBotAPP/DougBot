import { describe, expect, test } from "bun:test";
import { reportSubject, routineDelivery, routineStamp } from "../src/lib/routine-delivery";
import { reportWords, routineReportOf } from "../src/lib/routines";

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

describe("routine delivery (ADR 0053)", () => {
  function delivery(routineReport: unknown, opening = "", files = false) {
    const parts = routineReportOf({ routineReport });
    return parts && routineDelivery(parts, opening, files);
  }

  test("old reports choose by evidence, ignoring malformed values and unknown hints", () => {
    expect(delivery(null)).toBeNull();
    expect(delivery({ metrics: [null, {}], next: 42, blocked: [], nothingNew: true })).toBeNull();
    expect(delivery({ kind: "chart", metrics: [{ label: "Total", value: 0 }], headline: "Hello" })?.kind).toBe(
      "summary",
    );
    const numbers = { metrics: [{ label: "Total", value: "0" }] };
    expect(delivery(numbers)?.kind).toBe("numbers");
    expect(delivery({ ...numbers, blocked: "Private" })?.kind).toBe("alert");
    expect(delivery({ headline: "Draft" }, "", true)?.kind).toBe("piece");
    expect(delivery({ headline: "Nothing", nothingNew: true }, "Already said")?.headline).toBeNull();
    expect(delivery({ headline: "Nothing", nothingNew: true })?.headline).toBe("Nothing");
    expect(delivery({ missing: ["Invoice"] })?.kind).toBe("followUp");
  });

  test("only a whole timed section becomes an agenda, preserving the original order and other sections", () => {
    const plan = delivery({ checked: ["Mail"], next: ["9h • Revisão", "11h30 Almoço", "2:00 pm Meeting"] });
    expect(plan?.kind).toBe("agenda");
    expect(delivery({ next: ["9 AM Breakfast"] })?.timeline?.events[0]).toEqual({ time: "9 AM", title: "Breakfast" });
    expect(delivery({ next: ["9h Reunião", "11h Almoço"] }, "9h Reunião")?.timeline?.events).toEqual([
      { time: "11h", title: "Almoço" },
    ]);
    expect(plan?.timeline?.events).toEqual([
      { time: "9h", title: "Revisão" },
      { time: "11h30", title: "Almoço" },
      { time: "2:00 pm", title: "Meeting" },
    ]);
    expect(plan?.sections.map((s) => s.key)).toEqual(["checked"]);
    for (const bad of [
      "9h de vendas",
      "13:00 pm Meeting",
      "25:10 Lunch",
      "08:99 Coffee",
      "8.15",
      "At 9h",
      "9h",
      "09:00",
    ]) {
      expect(delivery({ checked: ["09:00 Primeiro", bad] })?.kind).toBe("summary");
    }
  });

  test("only a supplied subject gets emphasis, with no interpretation of the text", () => {
    expect(reportSubject("Shipping: expected tomorrow")).toBe("Shipping");
    expect(reportSubject("09:30 Meeting")).toBe("");
    expect(reportSubject("Recibo da loja — falta o valor")).toBe("Recibo da loja");
    expect(reportSubject("Waiting for the receipt.")).toBe("");
  });
  test("dense reports show what the person has to act on and leave every item available", () => {
    const rows = Array.from({ length: 20 }, (_, i) => `Item ${i} — ${"documento".repeat(18)}`);
    for (const blocked of ["Sem acesso", null]) {
      const plan = delivery({ checked: rows, missing: rows, next: rows.slice(0, 2), blocked });
      expect(plan?.sections.map((s) => [s.key, s.items.length - s.hidden])).toEqual([
        [blocked ? "next" : "missing", blocked ? 2 : 3],
        [blocked ? "missing" : "next", 0],
        ["checked", 0],
      ]);
      expect(plan?.sections.at(-1)?.items).toEqual(rows);
    }
    expect(delivery({ checked: rows })?.sections[0]?.hidden).toBe(19);
  });
  test("a sentence already spoken is left out and long groups disclose independently", () => {
    const report = delivery(
      { headline: "Olá, equipe!", checked: ["A", "B", "C", "D", "E"], missing: ["F", "G", "H", "I"] },
      "**Olá, equipe!** Tudo certo.",
    );
    expect(report?.headline).toBeNull();
    expect(report?.sections.map((s) => [s.key, s.hidden])).toEqual([
      ["missing", 1],
      ["checked", 5],
    ]);
    expect(routineStamp("one")).toEqual(routineStamp("one"));
    expect(routineStamp("one")).not.toEqual(routineStamp("two"));
  });
});
