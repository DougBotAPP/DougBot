import { expect, test } from "bun:test";
import { subtotal } from "../src/carrinho";

test("subtotal soma preço vezes quantidade", () => {
  expect(subtotal([{ nome: "a", preco: 10, qtd: 2 }, { nome: "b", preco: 5, qtd: 1 }])).toBe(25);
});
