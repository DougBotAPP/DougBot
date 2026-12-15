import { describe, expect, test } from "bun:test";
import { applyVoiceFixes, isVoiceFact, voiceFactParts, voiceFacts, voiceFixesOf } from "../src/voice-facts";

const kinds = (text: string, names?: string[]) => voiceFacts(text, { names }).map((f) => [f.kind, f.text]);

describe("voiceFacts", () => {
  test("finds prices, times, dates, quantities and names in Portuguese", () => {
    expect(kinds("Fala com a Marina amanhã às 15h, são 12 caixas por R$ 350,00")).toEqual([
      ["name", "Marina"],
      ["date", "amanhã"],
      ["time", "15h"],
      ["quantity", "12 caixas"],
      ["price", "R$ 350,00"],
    ]);
  });

  test("finds them in English and dated forms", () => {
    expect(kinds("Send 3 boxes to Paul on March 4 at 9:30 am, it costs 200 dollars")).toEqual([
      ["quantity", "3 boxes"],
      ["name", "Paul"],
      ["date", "March 4"],
      ["time", "9:30 am"],
      ["price", "200 dollars"],
    ]);
    expect(kinds("entrega dia 15/03 e 20 de abril")).toEqual([
      ["date", "15/03"],
      ["date", "20 de abril"],
    ]);
  });

  test("a time after 'às' is the hour alone", () => {
    expect(kinds("chega às 10")).toEqual([["time", "10"]]);
  });

  test("never takes the word that opens a sentence as a name, but takes the workspace's names anywhere", () => {
    expect(kinds("Bom dia. Hoje vou ao banco")).toEqual([["date", "Hoje"]]);
    expect(kinds("rosa vai cuidar disso", ["Rosa"])).toEqual([["name", "rosa"]]);
    expect(kinds("o João da Silva ligou")).toEqual([["name", "João da Silva"]]);
  });

  test("facts never overlap, and the words split around them", () => {
    const text = "paga R$ 50 até sexta";
    const facts = voiceFacts(text);
    expect(facts.map((f) => f.kind)).toEqual(["price", "date"]);
    expect(voiceFactParts(text, facts)).toEqual([{ text: "paga " }, { fact: 0 }, { text: " até " }, { fact: 1 }]);
  });
});

describe("applyVoiceFixes", () => {
  const said = "Manda 2 caixas para a Marina por R$ 50 às 15h";
  const facts = voiceFacts(said);

  test("puts the corrected fields into the words and keeps the rest as said", () => {
    const price = facts.findIndex((f) => f.kind === "price");
    const name = facts.findIndex((f) => f.kind === "name");
    const fixes = voiceFixesOf(facts, { [price]: "R$ 500", [name]: "Mariana" });
    expect(applyVoiceFixes(said, fixes)).toEqual({
      text: "Manda 2 caixas para a Mariana por R$ 500 às 15h",
      fixes: [
        { kind: "name", start: 22, end: 28, from: "Marina", to: "Mariana" },
        { kind: "price", start: 33, end: 38, from: "R$ 50", to: "R$ 500" },
      ],
    });
  });

  test("drops a field that says the same", () => {
    expect(applyVoiceFixes(said, [{ kind: "time", start: 42, end: 45, from: "15h", to: " 15h " }])).toEqual({
      text: said,
      fixes: [],
    });
  });

  test("refuses what isn't a correction of a fact", () => {
    // Not where it says.
    expect(applyVoiceFixes(said, [{ kind: "price", start: 0, end: 5, from: "R$ 50", to: "R$ 5" }])).toBeNull();
    // A whole clause as a "name".
    expect(applyVoiceFixes(said, [{ kind: "price", start: 0, end: 14, from: "Manda 2 caixas", to: "x" }])).toBeNull();
    // A new line or nothing.
    expect(applyVoiceFixes(said, [{ kind: "time", start: 42, end: 45, from: "15h", to: "16h\nmais" }])).toBeNull();
    expect(applyVoiceFixes(said, [{ kind: "time", start: 42, end: 45, from: "15h", to: "  " }])).toBeNull();
    // Two on the same span.
    const twice = { kind: "time" as const, start: 42, end: 45, from: "15h" };
    expect(
      applyVoiceFixes(said, [
        { ...twice, to: "16h" },
        { ...twice, to: "17h" },
      ]),
    ).toBeNull();
  });

  test("isVoiceFact reads each kind", () => {
    expect(isVoiceFact("price", "R$ 50")).toBe(true);
    expect(isVoiceFact("date", "amanhã")).toBe(true);
    expect(isVoiceFact("time", "10")).toBe(true);
    expect(isVoiceFact("name", "Ana Paula")).toBe(true);
    expect(isVoiceFact("name", "não sei se dá pra fazer isso hoje à tarde")).toBe(false);
    expect(isVoiceFact("date", "qualquer coisa")).toBe(false);
  });
});
