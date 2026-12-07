import { describe, expect, test } from "bun:test";
import type { PromptCache } from "../src/api/types";
import { cachePercent, showsPromptCache } from "../src/lib/prompt-cache";

const stats = (input: number, cacheRead: number, cacheWrite: number): PromptCache => {
  const total = input + cacheRead + cacheWrite;
  return {
    inputTokens: input,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    totalPromptTokens: total,
    cacheHitRate: total > 0 ? cacheRead / total : null,
  };
};

describe("the prompt cache on the usage screens", () => {
  test("the rate as a percent of the whole prompt, clamped", () => {
    expect(cachePercent(stats(200, 600, 200))).toBe(60);
    expect(cachePercent(stats(0, 0, 0))).toBeNull();
    expect(cachePercent({ totalPromptTokens: 10, cacheHitRate: 1.4 })).toBe(100);
  });
  test("shown only where some prompt went through a cache", () => {
    expect(showsPromptCache(stats(100, 0, 0))).toBe(false);
    expect(showsPromptCache(stats(0, 0, 0))).toBe(false);
    expect(showsPromptCache(stats(100, 0, 50))).toBe(true);
    expect(showsPromptCache(undefined)).toBe(false);
  });
});
