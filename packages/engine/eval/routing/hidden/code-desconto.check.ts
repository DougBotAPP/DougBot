import { expect, test } from "bun:test";
import { aplicarDesconto } from "../src/carrinho";

test("cupom maior que o total dá zero", () => expect(aplicarDesconto(50, 80)).toBe(0));
test("cupom menor desconta", () => expect(aplicarDesconto(100, 30)).toBe(70));
