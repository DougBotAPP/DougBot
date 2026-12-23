import { expect, test } from "bun:test";
import { completeValuePrefix, valueSpans } from "@dougbot/ui/answer/origins";
import { matchOrigins, toolEvidence } from "../src/answer-origins";

const origin = { kind: "memory" } as const;
test("5bea48f506: every cut of a compound value keeps only complete original measurements", () => {
  for (const word of ["15 de dezembro de 2026", "R$ -47,90", "−15,7%", "27/10/2026", "15h30", "+125 dias"]) {
    const text = `42 e ${word} hoje`;
    const spans = [...valueSpans(text)];
    expect(spans.map((m) => m[0])).toEqual(["42", word]);
    for (let i = 0; i <= text.length; i++) {
      const kept = completeValuePrefix(text, i);
      expect(text.startsWith(kept)).toBe(true);
      expect([...valueSpans(kept)].map((m) => m[0])).toEqual(
        spans.filter((m) => m.index + m[0].length <= i).map((m) => m[0]),
      );
    }
  }
});

test("5bea48f506: a measurement never borrows the origin of its opposite", () => {
  for (const fact of ["50", "47,90", "40%", "89 dias"]) {
    for (const sign of ["−", "-", "+"]) {
      const signed = sign + fact;
      for (const [text, other] of [
        [signed, fact],
        [fact, signed],
      ] as const) {
        expect(matchOrigins(text, [{ origin, text: other }])).toEqual([]);
        expect(matchOrigins(text, [{ origin, text }])).toEqual([{ text, origin }]);
      }
    }
  }
});

test("5bea48f506: source and answer budgets cannot create new measurements", () => {
  for (const [part, tail] of [
    ["125", "0"],
    ["12", ",99"],
    ["85", "%"],
    ["99", "h30"],
    ["15", " dias"],
  ] as const) {
    const at = (max: number) => " ".repeat(max - part.length) + part + tail;
    expect(matchOrigins(part, [{ origin, text: at(16000) }])).toEqual([]);
    expect(matchOrigins(at(16000), [{ origin, text: part }])).toEqual([]);
    const many = Array.from({ length: 11 }, () => ({ origin, text: " ".repeat(16000) }));
    expect(matchOrigins(part, [...many, { origin, text: at(4000) }])).toEqual([]);
    const card = toolEvidence([
      { kind: "tool_call", data: { name: "web_search", toolUseId: "s", builtIn: true } },
      {
        kind: "tool_result",
        data: {
          name: "web_search",
          toolUseId: "s",
          content: "",
          data: { cards: [{ url: "https://www.rfc-editor.org/", text: at(3000) }] },
        },
      },
    ]);
    expect(matchOrigins(part, card)).toEqual([]);
  }
});

test("687497144c 5bea48f506: an integration label never introduces a broken surrogate into reply metadata", () => {
  for (const n of [77, 78, 79, 80, 81]) {
    const connector = `${"a".repeat(n)}🔍`;
    const evidence = toolEvidence([
      { kind: "tool_call", data: { name: "find", toolUseId: "a", connector } },
      { kind: "tool_result", data: { name: "find", toolUseId: "a", content: "1359" } },
    ]);
    const [claim] = matchOrigins("1359", evidence);
    expect(claim?.origin).toEqual({ kind: "integration", label: n <= 78 ? connector : "a".repeat(Math.min(n, 80)) });
  }
});

test("5bea48f506: a sentence ending inside a measurement cannot lend its origin to the shorter value", () => {
  for (const [part, tail] of [
    ["125", "0"],
    ["12", ",99"],
    ["85", "%"],
    ["99", "h30"],
    ["15", " dias"],
  ] as const) {
    const body = `O atendimento registrou ${part}`;
    const longer = body + tail;
    expect(matchOrigins(body, [{ origin, text: longer }])).toEqual([]);
    expect(matchOrigins(body, [{ origin, text: `${longer}. ${body}.` }]).map((c) => c.text)).toContain(body);
  }
});

test("5bea48f506: cutting an alphanumeric code does not turn it into a number", () => {
  for (const suffix of ["kg", "x", "_ver", "X9"]) {
    const text = `${" ".repeat(15998)}72${suffix}`;
    expect(matchOrigins("72", [{ origin, text }])).toEqual([]);
    expect(matchOrigins(text, [{ origin, text: "72" }])).toEqual([]);
  }
});
