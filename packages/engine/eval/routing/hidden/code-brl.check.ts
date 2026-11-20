import { expect, test } from "bun:test";
import { formatarBRL } from "../src/carrinho";

const norm = (s: string) => s.replace(/\s/g, " ");
test("milhar com ponto e centavos com vírgula", () => expect(norm(formatarBRL(1234.5))).toBe("R$ 1.234,50"));
test("valor pequeno", () => expect(norm(formatarBRL(9.9))).toBe("R$ 9,90"));
test("milhão", () => expect(norm(formatarBRL(1234567.891))).toBe("R$ 1.234.567,89"));
