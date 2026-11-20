import { expect, test } from "bun:test";
import { formatarCpf } from "../src/clientes";

test("cpf completo", () => expect(formatarCpf("12345678909")).toBe("123.456.789-09"));
test("cpf já com pontuação", () => expect(formatarCpf("123.456.789-09")).toBe("123.456.789-09"));
