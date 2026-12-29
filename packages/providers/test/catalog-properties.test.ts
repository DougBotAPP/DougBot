import { afterEach, expect, test } from "bun:test";
import {
  applyModelFeed,
  CATALOG_REVISION,
  catalogModelOf,
  cheapModelOf,
  costNanoUsd,
  listedModels,
  MODEL_CATALOG,
  MODEL_TIERS,
  type ModelInfo,
  maxCostNanoUsd,
  modelForTier,
  modelInfo,
  outputTokensWithin,
  ownModelFeed,
  parseOpenRouterModels,
  resetModelFeed,
  routerModelOf,
  setListedModels,
  siblingModels,
} from "../src";

afterEach(() => {
  setListedModels({});
  resetModelFeed();
});
const sample: ModelInfo = {
  provider: "openrouter",
  label: "Sample",
  serverSideFallback: false,
  prices: { input: 1, output: 2, cacheRead: 1, cacheWrite: 1 },
};
const id = "sample/chat";
const usage = (inputTokens: number, cacheReadTokens = 0, cacheWriteTokens = 0, outputTokens = 1) => ({
  inputTokens,
  outputTokens,
  cacheReadTokens,
  cacheWriteTokens,
});

test("40af56a3d6: replacing and delisting models preserves the first pick and tier fallback order", () => {
  const orders = {
    small: ["small", "medium", "large"],
    medium: ["medium", "small", "large"],
    large: ["large", "medium", "small"],
  };
  for (const reverse of [false, true])
    for (let mask = 15; mask >= 0; mask--) {
      const rows: [string, ModelInfo][] = [];
      for (const [i, tier] of [...MODEL_TIERS, "medium" as const].entries()) {
        if (mask & (1 << i))
          rows.push([`sample/${i}`, { ...sample, tier, cheap: i === 2, router: i === 3, recommended: i === 1 }]);
      }
      if (reverse) rows.reverse();
      setListedModels(Object.fromEntries(rows));
      expect(cheapModelOf("openrouter")).toBe(mask & 4 ? "sample/2" : mask & 2 ? "sample/1" : null);
      expect(routerModelOf("openrouter")).toBe(mask & 8 ? "sample/3" : null);
      for (const tier of MODEL_TIERS) {
        const order = orders[tier].flatMap((t) => rows.filter(([, m]) => m.tier === t).map(([key]) => key));
        expect(modelForTier("openrouter", tier)).toBe(order[0] ?? null);
        for (const [key, m] of rows)
          if (m.tier === tier) {
            const siblings = siblingModels(key);
            expect(siblings).toEqual(order.filter((other) => other !== key));
            siblings.length = 0;
            expect(siblingModels(key)).toHaveLength(rows.length - 1);
          }
      }
    }
});

test("catalog overlays never expose an id twice or route a shadowed entry to its old provider", () => {
  const dynamic = { ...sample, tier: "large" as const, router: true, cheap: true };
  const overlay = { ...dynamic, provider: "anthropic" as const };
  for (const first of [true, false]) {
    const list = () => setListedModels({ [id]: dynamic });
    if (first) list();
    expect(modelForTier("openrouter", "large")).toBe(first ? id : null);
    expect(applyModelFeed({ ...ownModelFeed(), revision: CATALOG_REVISION.number + 1, models: [[id, overlay]] })).toBe(
      "applied",
    );
    if (!first) list();
    expect(modelInfo(id)).toEqual(overlay);
    expect(listedModels().filter(([key]) => key === id)).toEqual([[id, overlay]]);
    expect(modelForTier("anthropic", "large")).toBe(id);
    expect([cheapModelOf("openrouter"), routerModelOf("openrouter"), modelForTier("openrouter", "large")]).toEqual([
      null,
      null,
      null,
    ]);
    resetModelFeed();
    expect(modelForTier("openrouter", "large")).toBe(id);
    expect(modelForTier("anthropic", "large")).not.toBe(id);
    setListedModels({});
  }
});

test("reservations and their inverse bound all prompt categories and applicable price schedules", () => {
  for (const prices of [
    { input: 1, output: 2, cacheRead: 8, cacheWrite: 3 },
    { input: 7, output: 3, cacheRead: 2, cacheWrite: 1 },
  ])
    for (const schedule of [
      { prices },
      { intro: { until: "2030-01-01", prices } },
      { offPeak: { peakHoursUtc: [], prices } },
      { longContext: { aboveInputTokens: 2, prices } },
    ]) {
      setListedModels({ [id]: { ...sample, ...schedule } });
      for (let a = 0; a <= 3; a++)
        for (let r = 0; r <= 3; r++)
          for (let w = 0; w <= 3; w++)
            for (const long of [false, true]) {
              const count = a + r + w;
              const reserved = maxCostNanoUsd(id, count, 5, long);
              const billed = costNanoUsd(
                id,
                { ...usage(a, r, w, 5), cacheWriteLongTokens: long ? w : 0 },
                new Date("2026-01-01"),
              );
              expect(reserved).toBeGreaterThanOrEqual(billed);
              expect(outputTokensWithin(id, count, reserved, long)).toBe(5);
              expect(outputTokensWithin(id, count, reserved - 1, long)).toBe(4);
            }
    }
});

test("free output fits when the last unit pays for the prompt", () => {
  setListedModels({ [id]: { ...sample, prices: { ...sample.prices, output: 0 } } });
  for (const n of [1, 2, 100]) {
    expect(outputTokensWithin(id, n, n - 1)).toBe(0);
    expect(outputTokensWithin(id, n, n)).toBe(Infinity);
  }
});

test("an OpenRouter alias covers both sources' long prices starting at the earliest threshold", () => {
  const raw = (name: string, from: number, rate: number) => ({
    id: name,
    name,
    context_length: 100000,
    supported_parameters: ["tools"],
    endpoints: ["/api/v1/chat/completions"],
    architecture: { output_modalities: ["text"] },
    pricing: {
      prompt: 1e-9,
      completion: 2e-9,
      overrides: [{ min_prompt_tokens: from, prompt: rate * 1e-9, completion: (20 - rate) * 1e-9 }],
    },
  });
  for (const a of [1, 4, 8])
    for (const b of [1, 4, 8]) {
      const target = raw(id, b, 12);
      const alias = { ...raw("~sample/latest", a, 5), alias_target: { slug: id } };
      for (const data of [
        [target, alias],
        [alias, target],
      ]) {
        const row = parseOpenRouterModels({ data })[alias.id];
        expect(row?.longContext).toEqual({
          aboveInputTokens: Math.min(a, b) - 1,
          prices: { input: 12, output: 15, cacheRead: 12, cacheWrite: 12 },
        });
      }
    }
});

test("e8e6a07e90: every Command Code GPT and Claude charges its maker's price across cache and prompt boundaries", () => {
  expect(modelInfo("commandcode:deepseek/deepseek-v4-flash-vision-exp")).toBeUndefined();
  for (const key of Object.keys(MODEL_CATALOG).filter((k) => /^commandcode:(claude|gpt)-/.test(k))) {
    const maker = key.slice("commandcode:".length);
    for (const n of [99999, 100000, 100001, 271999, 272000, 272001]) {
      for (const u of [usage(n), usage(0, n), usage(0, 0, n), usage(1, n - 2, 1)]) {
        expect(costNanoUsd(key, u)).toBe(costNanoUsd(maker, u));
      }
    }
  }
});

test("d16e70d601: every discounted DeepSeek rate follows both UTC intervals over the whole week", () => {
  for (const name of ["v4-pro", "v4.1-flash", "v4.1-flash-fast"]) {
    const key = `commandcode:deepseek/deepseek-${name}`;
    for (let hour = 0; hour < 168; hour++) {
      const at = new Date(Date.UTC(2026, 0, 5, hour));
      const h = hour % 24;
      const peak = hour < 120 && ((h >= 1 && h < 4) || (h >= 6 && h < 10));
      const base = modelInfo(key)?.prices;
      if (!base) throw Error(key);
      for (const [u, value] of [
        [usage(1, 0, 0, 0), base.input],
        [usage(0), base.output],
        [usage(0, 1, 0, 0), base.cacheRead],
        [usage(0, 0, 1, 0), base.cacheWrite],
      ] as const) {
        expect(costNanoUsd(key, u, at)).toBe(peak ? value : value / 2);
      }
    }
  }
});

test("dcb24f8542: date and CLI suffix normalization composes for every priced catalog id", () => {
  for (const key of Object.keys(MODEL_CATALOG))
    for (const date of ["", "-20261113"])
      for (const suffix of ["", "[]", "[1m]", "[[extra]"]) {
        const normalized = catalogModelOf(key + date + suffix);
        expect(normalized).toBe(key);
        expect(catalogModelOf(normalized)).toBe(normalized);
      }
});

test("a model without structured output stays available for conversation only", () => {
  for (const cheap of [true, false])
    for (const recommended of [true, false]) {
      setListedModels({
        [id]: { ...sample, cheap, recommended, router: true, structuredOutput: false, tier: "medium" },
      });
      expect(modelForTier("openrouter", "medium")).toBe(id);
      expect(cheapModelOf("openrouter")).toBeNull();
      expect(routerModelOf("openrouter")).toBeNull();
    }
});

test("repeated selections never inspect unrelated rows between catalog updates", () => {
  for (const size of [1, 32, 2000]) {
    let reads = 0;
    const unrelated: ModelInfo = {
      ...sample,
      get provider() {
        reads++;
        return "openrouter" as const;
      },
    };
    const rows = Object.fromEntries(Array.from({ length: size }, (_, i) => [`other/${i}`, unrelated]));
    setListedModels({ ...rows, [id]: { ...sample, cheap: true, router: true, tier: "small" } });
    reads = 0;
    for (const tier of MODEL_TIERS) {
      expect(modelForTier("openrouter", tier)).toBe(id);
      expect(cheapModelOf("openrouter")).toBe(id);
      expect(routerModelOf("openrouter")).toBe(id);
      expect(siblingModels(id)).toEqual([]);
    }
    expect(reads).toBe(0);
  }
});
