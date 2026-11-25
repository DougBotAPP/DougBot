import { expect, test } from "bun:test";
import { isCoderRole } from "../src/coder-role";

test("a programmer by the role's words, whole words in any case", () => {
  for (const role of [
    "VIBECODER",
    "Dev",
    "DevOps",
    "Code Review",
    "Programador",
    "Engenheira de software",
    "Full stack developer",
    "Desarrollador backend",
    "Back-end",
  ]) {
    expect(isCoderRole(role)).toBe(true);
  }
  for (const role of [
    "",
    null,
    undefined,
    "Diretora de arte",
    "Social media",
    "Desenvolvimento de negócios",
    "Codeína",
  ]) {
    expect(isCoderRole(role)).toBe(false);
  }
});
