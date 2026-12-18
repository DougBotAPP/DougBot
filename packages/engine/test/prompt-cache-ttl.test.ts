import { expect, test } from "bun:test";
import { cacheLifeMs, promptCacheTtl } from "../src/prompt-cache-ttl";

test("an hour only where a person may answer after a pause, unless the server says otherwise", () => {
  expect(promptCacheTtl(undefined, false)).toBe("1h");
  expect(promptCacheTtl("auto", false)).toBe("1h");
  expect(promptCacheTtl("auto", true)).toBeUndefined();
  expect(promptCacheTtl("1h", true)).toBe("1h");
  expect(promptCacheTtl("5m", false)).toBeUndefined();
});

test("a model's cache lives what its provider keeps", () => {
  const MIN = 60_000;
  expect(cacheLifeMs("claude-opus-5-5", "1h")).toBe(60 * MIN);
  expect(cacheLifeMs("claude-opus-5-5", undefined)).toBe(5 * MIN);
  expect(cacheLifeMs("gpt-6.2-sol", "1h")).toBe(30 * MIN);
  expect(cacheLifeMs(undefined, "1h")).toBe(5 * MIN);
});
