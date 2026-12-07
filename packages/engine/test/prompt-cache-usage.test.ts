import { describe, expect, test } from "bun:test";
import { promptCacheBy, promptCacheOf } from "../src/prompt-cache-usage";

/** The prompt cache on the usage screens: `input` leaves the cache out, so the whole prompt is the three summed. */
describe("prompt cache stats", () => {
  test("the whole prompt is input + cache read + cache write; the rate is the share read", () => {
    expect(
      promptCacheOf([
        { input: 100, cacheRead: 300, cacheWrite: 100 },
        { input: 100, cacheRead: 300, cacheWrite: 100 },
      ]),
    ).toEqual({
      inputTokens: 200,
      cacheReadTokens: 600,
      cacheWriteTokens: 200,
      totalPromptTokens: 1000,
      cacheHitRate: 0.6,
    });
  });
  test("nothing sent: no rate, never a division by zero; bad counts count as none", () => {
    expect(promptCacheOf([]).cacheHitRate).toBeNull();
    expect(promptCacheOf([{ input: Number.NaN, cacheRead: -5, cacheWrite: 0 }])).toMatchObject({
      totalPromptTokens: 0,
      cacheHitRate: null,
    });
  });
  test("grouped by a key, the biggest prompt first, empty groups and null keys left out", () => {
    const rows = [
      { model: "a", input: 10, cacheRead: 0, cacheWrite: 0 },
      { model: "b", input: 10, cacheRead: 80, cacheWrite: 10 },
      { model: "a", input: 10, cacheRead: 10, cacheWrite: 0 },
      { model: "c", input: 0, cacheRead: 0, cacheWrite: 0 },
      { model: null, input: 999, cacheRead: 0, cacheWrite: 0 },
    ];
    const groups = promptCacheBy(rows, (r) => r.model);
    expect(groups.map((g) => [g.key, g.cache.totalPromptTokens, g.cache.cacheHitRate])).toEqual([
      ["b", 100, 0.8],
      ["a", 30, 10 / 30],
    ]);
  });
});
