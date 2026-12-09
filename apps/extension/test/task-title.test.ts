import { expect, test } from "bun:test";
import { taskTitle } from "../src/task-title";

test("a request becomes a task's name, with the tab's site", () => {
  expect(taskTitle("testa o dropdown de duração", { host: "www.zimstudio.app" })).toBe(
    "Teste do dropdown de duração · zimstudio.app",
  );
  expect(taskTitle("pode verificar a página de preços?")).toBe("Verificação da página de preços");
  expect(taskTitle("por favor, preenche os campos do cadastro")).toBe("Preenchimento dos campos do cadastro");
  expect(taskTitle("pesquisa preços de passagem")).toBe("Pesquisa de preços de passagem");
  expect(taskTitle("can you test the checkout flow", { lang: "en" })).toBe("Test of the checkout flow");
});

test("words with no verb keep their own, QA says it is a test, and a long one is cut whole-word", () => {
  expect(taskTitle("o login com Google", { qa: true })).toBe("Teste: o login com Google");
  expect(taskTitle("quanto custa isso?")).toBe("Quanto custa isso");
  const long = taskTitle(`testa ${"campo ".repeat(30)}`);
  expect(long.length).toBeLessThanOrEqual(61);
  expect(long.endsWith("…")).toBe(true);
  expect(taskTitle("   ")).toBe("");
});
