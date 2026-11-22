import { expect, test } from "bun:test";
import { cleanPlan, WORK_LIMITS, workSteps } from "../src";

test("a plan step keeps its short detail, on one line, without mentions and clipped; a step without one has none", () => {
  const plan = cleanPlan([
    { text: "Ler os posts da semana", state: "done", detail: "18 posts em 3 contas" },
    { text: "Montar a planilha", state: "doing", detail: `Planilhas\nGoogle de @ana ${"x".repeat(200)}` },
    { text: "Te mostrar antes de enviar" },
  ]);
  expect(plan?.[0]).toEqual({
    id: "s1",
    text: "Ler os posts da semana",
    state: "done",
    detail: "18 posts em 3 contas",
  });
  expect(plan?.[1]?.detail?.length).toBeLessThanOrEqual(WORK_LIMITS.planDetailMax);
  expect(plan?.[1]?.detail).toStartWith("Planilhas Google de ana ");
  expect(plan?.[2]).toEqual({ id: "s3", text: "Te mostrar antes de enviar", state: "todo" });
});

test("the apps' steps: each step's words, state and detail, from rows of any age", () => {
  expect(
    workSteps([
      { text: "Ler os posts", state: "done", detail: "18 posts em 3 contas" },
      { text: "Montar a planilha", state: "doing" },
      { text: "", state: "todo" },
      { text: "Passo estranho", state: "skipped" },
    ]),
  ).toEqual([
    { text: "Ler os posts", state: "done", detail: "18 posts em 3 contas" },
    { text: "Montar a planilha", state: "doing", detail: null },
  ]);
});
