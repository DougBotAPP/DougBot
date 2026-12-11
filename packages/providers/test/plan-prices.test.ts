import { expect, test } from "bun:test";
import { planModelCostNanoUsd, planModelPricesOf, planModelPriceText } from "../src";

/**
 * The OpenCode Go list prices (models.dev, OpenCode 1.18.34, 2026-12-10): a plan's tokens are priced only where the
 * provider publishes a price, and the conversion keeps OpenCode's own reported cost exact.
 */
test("hy4-flash's prices convert from US$ per million tokens to nano-USD per token", () => {
  expect(planModelPricesOf("opencode-go/hy4-flash")).toEqual({
    input: 70,
    output: 281,
    cacheRead: 3,
    cacheWrite: 70,
  });
  expect(planModelPricesOf("hy4-flash")).toEqual(planModelPricesOf("opencode-go/hy4-flash"));
});

test("a turn costs what OpenCode reported for the same tokens", () => {
  // OpenCode's own turn: 7,605 input, 14 output (3 answer + 11 reasoning), no cache, US$ 0.000536284.
  expect(
    planModelCostNanoUsd("opencode-go/hy4-flash", {
      inputTokens: 7605,
      outputTokens: 14,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    }),
  ).toBe(536_284);
});

test("a free model is priced at zero, not unknown", () => {
  expect(
    planModelCostNanoUsd("opencode-go/beam-free", {
      inputTokens: 1000,
      outputTokens: 10,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    }),
  ).toBe(0);
});

test("another provider's model and an unknown one have no plan price", () => {
  expect(planModelPricesOf("claude-sonnet-5-5")).toBeNull();
  expect(planModelPricesOf("opencode-go/not-a-model")).toBeNull();
  expect(planModelPriceText("opencode-go/hy4-flash")).toEqual({ input: 0.07, output: 0.281 });
});
