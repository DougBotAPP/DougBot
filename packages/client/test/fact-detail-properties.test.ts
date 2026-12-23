import { expect, test } from "bun:test";
import { excerpt, factParts } from "../src/lib/origins";

test("5bea48f506: the excerpt finds the whole value even behind a similar price or percent", () => {
  for (const [fact, other] of [
    ["19,90", "119,90"],
    ["10%", "110%"],
    ["19", "19,90"],
    ["37", "-37"],
    ["32", "−32"],
    ["55", "55%"],
    ["127", "127h"],
    ["19,90", "R$ 19,90"],
  ] as const) {
    expect(excerpt(other, fact)).toBe("");
    for (const padding of ["–".repeat(220), "İ".repeat(220), "🙂".repeat(110)]) {
      const text = `${other} ${padding} ${fact}`;
      const quote = excerpt(text, fact);
      expect(quote).toEndWith(fact);
      expect(quote).not.toContain(`${other} `);
    }
  }
});

test("687497144c 5bea48f506: both cuts use positions from the original string and keep complete characters", () => {
  for (const fact of ["12%", "a+b? (literal)", "a conversa é hoje", "[valor] = {sim}"]) {
    for (const length of [88, 89, 90, 91]) {
      const pad = ".".repeat(length);
      const full = `${"İ".repeat(120)}🚦${pad} ${fact} ${pad}🚦${"Z".repeat(120)}`;
      const quote = excerpt(full, fact);
      expect(quote).toContain(fact);
      expect(Buffer.from(quote).toString()).toBe(quote);
      expect(full.includes(quote.slice(1, -1))).toBe(true);
      expect(quote.length).toBeLessThanOrEqual(fact.length + 182);
    }
  }
});

test("5bea48f506: a negative measurement and its unsigned magnitude are different targets", () => {
  for (const v of ["47", "51%", "83,72", "250 dias"]) {
    for (const sign of ["-", "−", "+"]) {
      const word = sign + v;
      const text = `Variou de ${word} para ${v}.`;
      const parts = factParts(text, [{ text: word, origin: { kind: "memory" } }]);
      expect(parts.map((p) => p.text).join("")).toBe(text);
      expect(parts.filter((p) => p.fact).map((p) => p.text)).toEqual([word, v]);
      expect(parts.filter((p) => p.fact?.origin).map((p) => p.text)).toEqual([word]);
    }
  }
});
