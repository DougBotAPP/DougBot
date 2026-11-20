import { expect, test } from "bun:test";
import { calcularFrete } from "../src/frete";

test("grátis a partir de 200", () => expect(calcularFrete(200, "BA")).toBe(0));
test("SP 15", () => expect(calcularFrete(100, "SP")).toBe(15));
test("rj minúsculo 15", () => expect(calcularFrete(50, "rj")).toBe(15));
test("outros 25", () => expect(calcularFrete(199.99, "MG")).toBe(25));
