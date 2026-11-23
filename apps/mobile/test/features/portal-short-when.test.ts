import { describe, expect, test } from "bun:test";
import { shortWhen } from "../../src/features/portal/short-when";

// The Portal list's second line stays one short line: "3 com o cliente · próximo 21/11 10h".
describe("shortWhen", () => {
  test("a day alone keeps only the day, in the reader's order", () => {
    expect(shortWhen("pt-BR", "2026-11-21")).toBe("21/11");
    expect(shortWhen("en", "2026-11-21")).toBe("11/21");
  });

  test("a time reads as people say it", () => {
    expect(shortWhen("pt-BR", "2026-11-21T10:00:00-03:00", "America/Sao_Paulo")).toBe("21/11 10h");
    expect(shortWhen("pt-BR", "2026-11-21T10:30:00-03:00", "America/Sao_Paulo")).toBe("21/11 10h30");
    expect(shortWhen("en", "2026-11-21T10:00:00-03:00", "America/Sao_Paulo")).toBe("11/21 10am");
    expect(shortWhen("en", "2026-11-21T15:30:00-03:00", "America/Sao_Paulo")).toBe("11/21 3:30pm");
    expect(shortWhen("en", "2026-11-21T00:00:00-03:00", "America/Sao_Paulo")).toBe("11/21 12am");
  });

  test("something it can't read comes back as it was", () => {
    expect(shortWhen("pt-BR", "amanhã")).toBe("amanhã");
  });
});
