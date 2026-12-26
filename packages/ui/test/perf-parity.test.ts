import { describe, expect, test } from "bun:test";
import { fitView } from "../src/answer/map";
import { wrapSelection } from "../src/format";
import { modelQuota, type PlanMeterUsage, planBinding, usageForModel } from "../src/plan-state";
import { isVoiceFact, voiceFacts } from "../src/voice-facts";

describe("voice-facts parity and performance", () => {
  test("finds known multi-word, punctuated, and capitalized names without overlap", () => {
    const text = "Fala com a Marina Silva e com C++ amanhã às 15h sobre R$ 350,00 com Ana Paula da Silva.";
    const facts = voiceFacts(text, { names: ["marina silva", "Marina Silva", "C++", "@doug"] });
    expect(facts.map((f) => `${f.kind}:${f.text}`)).toEqual([
      "name:Marina Silva",
      "name:C++",
      "date:amanhã",
      "time:15h",
      "price:R$ 350,00",
      "name:Ana Paula da Silva",
    ]);
    expect(isVoiceFact("name", "Ana Paula")).toBe(true);
    expect(isVoiceFact("time", "15:30")).toBe(true);
    expect(isVoiceFact("price", "R$ 42,00")).toBe(true);
  });

  test("handles long dictations with many known names quickly", () => {
    const dict = Array.from(
      { length: 300 },
      (_, i) => `A equipe conversou com Marina Silva e Pedro Augusto sobre o Projeto Alpha na sala ${i + 1}.`,
    ).join(" ");
    const names = Array.from({ length: 200 }, (_, i) => (i === 5 ? "Marina Silva" : `Pessoa_${i} Nome_${i}`));
    const t0 = performance.now();
    const facts = voiceFacts(dict, { names });
    expect(facts.length).toBeGreaterThan(600);
    expect(performance.now() - t0).toBeLessThan(300);
  });
});

describe("answer/map.fitView", () => {
  test("handles empty, single, multi-place, extreme latitude, and large arrays", () => {
    const empty = fitView([], 400, 320);
    expect(empty.zoom).toBe(17);
    expect(Number.isNaN(empty.cx)).toBe(true);

    const single = fitView([{ lat: -23.55, lng: -46.63 }], 400, 320);
    expect(single.zoom).toBe(15);

    const spread = fitView(
      [
        { lat: -90, lng: -180 },
        { lat: 90, lng: 180 },
      ],
      400,
      320,
    );
    expect(spread.zoom).toBe(1);

    const many = Array.from({ length: 500 }, (_, i) => ({
      lat: -23.55 + ((i * 37) % 100) * 0.01,
      lng: -46.63 + ((i * 53) % 100) * 0.01,
    }));
    const view = fitView(many, 800, 600);
    expect(view.zoom).toBeGreaterThanOrEqual(1);
    expect(view.zoom).toBeLessThanOrEqual(17);
  });
});

describe("format.wrapSelection", () => {
  test("wraps, unwraps, preserves outer spaces, and handles huge whitespace selections", () => {
    expect(wrapSelection("hello world", 5, 11, "**")).toEqual({
      value: "hello **world**",
      start: 8,
      end: 13,
    });
    expect(wrapSelection("hello **world**", 8, 13, "**")).toEqual({
      value: "hello world",
      start: 6,
      end: 11,
    });
    expect(wrapSelection("   ", 0, 3, "**", "texto")).toEqual({
      value: "   **texto**",
      start: 5,
      end: 10,
    });

    const bad = `prefix word${" ".repeat(30_000)}x suffix`;
    const t0 = performance.now();
    const edit = wrapSelection(bad, 7, bad.length - 7, "**");
    expect(edit.value.startsWith("prefix **word")).toBe(true);
    expect(edit.value.endsWith("x** suffix")).toBe(true);
    expect(performance.now() - t0).toBeLessThan(100);
  });
});

describe("plan-state.modelQuota and quotaOfModel", () => {
  test("parses normal and edge model quota labels and avoids ReDoS", () => {
    expect(modelQuota({ kind: "other", label: "Claude and GPT models · 7d" })).toEqual({
      group: "Claude and GPT",
      kind: "seven_day",
    });
    expect(modelQuota({ kind: "other", label: "Claude model · 5h" })).toEqual({
      group: "Claude",
      kind: "five_hour",
    });
    expect(modelQuota({ kind: "other", label: "models · 5h" })).toEqual({
      group: "models",
      kind: "five_hour",
    });
    expect(modelQuota({ kind: "other", label: "   models · 5h" })).toBeNull();
    expect(modelQuota({ kind: "other", label: "A\nB · 5h" })).toBeNull();
    expect(modelQuota({ kind: "other", label: "Extra usage" })).toBeNull();

    const usage: PlanMeterUsage = {
      at: "2026-12-01T00:00:00.000Z",
      windows: [
        { kind: "other", label: "Claude and GPT models · 7d", usedPercent: 45 },
        { kind: "other", label: `Model${" ".repeat(30_000)}other`, usedPercent: 90 },
      ],
    };
    const t0 = performance.now();
    expect(modelQuota({ kind: "other", label: `Model${" ".repeat(30_000)}other` })).toBeNull();
    expect(usageForModel(usage, "antigravity", "claude-sonnet-4").windows).toEqual([
      { kind: "seven_day", usedPercent: 45 },
    ]);
    expect(planBinding(usage, { model: "claude-sonnet-4", now: Date.parse("2026-12-01T01:00:00.000Z") })).toEqual({
      kind: "other",
      used: 45,
    });
    expect(performance.now() - t0).toBeLessThan(150);
  });
});
