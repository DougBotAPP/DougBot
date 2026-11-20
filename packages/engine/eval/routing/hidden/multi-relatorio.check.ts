import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { gerarRelatorio } from "../src/relatorio";

const r = gerarRelatorio(readFileSync(new URL("../vendas.csv", import.meta.url), "utf8"));
const close = (a: number, b: number) => expect(Math.abs(a - b)).toBeLessThan(0.01);
test("por mês", () => {
  close(r.porMes["2026-08"], 412.1);
  close(r.porMes["2026-09"], 587.4);
  close(r.porMes["2026-10"], 114);
});
test("por produto", () => {
  close(r.porProduto["Camiseta"], 599);
  close(r.porProduto["Caneca"], 379.5);
  close(r.porProduto["Boné"], 135);
});
