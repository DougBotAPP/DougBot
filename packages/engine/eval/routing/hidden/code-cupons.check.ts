import { expect, test } from "bun:test";
import * as cupons from "../src/cupons";

const { criarCupom, usarCupom } = cupons as any;
const amanha = new Date("2026-12-02T00:00:00Z");
const hoje = new Date("2026-12-01T00:00:00Z");
const depois = new Date("2026-12-03T00:00:00Z");
test("cupom válido devolve o valor", () => {
  criarCupom("BEMVINDO", 20, amanha, false);
  expect(usarCupom("BEMVINDO", hoje)).toBe(20);
  expect(usarCupom("BEMVINDO", hoje)).toBe(20);
});
test("uso único só uma vez", () => {
  criarCupom("UNICO", 10, amanha, true);
  expect(usarCupom("UNICO", hoje)).toBe(10);
  expect(() => usarCupom("UNICO", hoje)).toThrow();
});
test("vencido lança erro", () => {
  criarCupom("VELHO", 5, amanha, false);
  expect(() => usarCupom("VELHO", depois)).toThrow();
});
test("inexistente lança erro", () => expect(() => usarCupom("NAOEXISTE", hoje)).toThrow());
