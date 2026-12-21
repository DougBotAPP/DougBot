import { describe, expect, test } from "bun:test";
import type { GoogleDocPassages } from "@dougbot/client";
import { passageMatches } from "@/components/google-doc/passage-match";

const doc = (text: string): GoogleDocPassages => ({
  connectionId: "c1",
  revisionId: "r1",
  agents: [],
  tabs: [{ id: "t.0", title: "", blocks: [{ start: 1, text }] }],
});

describe("passageMatches context", () => {
  test("short context stays whole, with no ellipsis", () => {
    const [m] = passageMatches(doc("Os prazos definidos na reunião valem."), "na reunião");
    expect(m?.lead).toBe("Os prazos definidos ");
    expect(m?.tail).toBe(" valem.");
  });

  test("long context is cut at whole words and marked with an ellipsis", () => {
    const before = "Conforme combinado ontem com a equipe, os prazos definidos ";
    const after = " valem para todos os contratos assinados a partir de janeiro próximo.";
    const [m] = passageMatches(doc(`${before}na reunião${after}`), "na reunião");
    expect(m?.lead.startsWith("…")).toBe(true);
    expect(m?.tail.endsWith("…")).toBe(true);
    const leadWords = m?.lead.slice(1).trim().split(/\s+/) ?? [];
    const tailWords = m?.tail.slice(0, -1).trim().split(/\s+/) ?? [];
    for (const w of leadWords) expect(before.split(/\s+/)).toContain(w);
    for (const w of tailWords) expect(after.split(/\s+/)).toContain(w);
    expect(m?.lead.length).toBeLessThanOrEqual(50);
    expect(m?.tail.length).toBeLessThanOrEqual(50);
  });

  test("a single word longer than the window shows only the ellipsis", () => {
    const long = "x".repeat(80);
    const [m] = passageMatches(doc(`${long} alvo ${long}`), "alvo");
    expect(m?.lead).toBe("…");
    expect(m?.tail).toBe("…");
  });
});
