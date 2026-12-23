import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  applyModelFeed,
  CATALOG_REVISION,
  CLAUDE_CODE_ALIASES,
  costNanoUsd,
  isKnownModel,
  MODEL_CATALOG,
  MODEL_FEED_LEVEL,
  modelForTier,
  modelListRevision,
  ownModelFeed,
  readModelRow,
  resetModelFeed,
  withoutModelNames,
} from "../src/index";

afterEach(resetModelFeed);

const row = {
  provider: "anthropic",
  label: "Claude Opus 9",
  prices: { input: 4000, output: 20000, cacheRead: 200, cacheWrite: 5000 },
  contextWindow: 1_000_000,
  serverSideFallback: true,
  tier: "large",
};
/** What a newer server would serve: today's list with a new model first in its line. */
const newer = (over: object = {}) => {
  const own = JSON.parse(JSON.stringify(ownModelFeed()));
  return {
    ...own,
    revision: CATALOG_REVISION.number + 1,
    models: [["claude-opus-9", row], ...own.models],
    claudeCode: { ...own.claudeCode, opus: "claude-opus-9" },
    ...over,
  };
};

test("a change to the catalog raises its number, so other servers take it", () => {
  const { models, claudeCode } = ownModelFeed();
  const hash = createHash("sha256")
    .update(JSON.stringify([models, claudeCode]))
    .digest("hex")
    .slice(0, 16);
  if (hash !== CATALOG_REVISION.hash)
    throw new Error(
      `The catalog changed. In packages/providers/src/model-feed.ts set CATALOG_REVISION to { number: ${CATALOG_REVISION.number + 1}, hash: "${hash}" }`,
    );
});

test("every row of this catalog is read back as it is, so nothing is lost on the way", () => {
  for (const [id, info] of ownModelFeed().models) {
    if ((info.needs ?? 1) > MODEL_FEED_LEVEL) throw new Error(`${id} needs more than this code`);
    const { needs: _, ...rest } = info;
    expect(readModelRow(id, JSON.parse(JSON.stringify(info))), id).toEqual(rest);
  }
});

test("a new model is there at once: priced, picked by Automático and behind Claude Code's alias", () => {
  expect(isKnownModel("claude-opus-9")).toBe(false);
  expect(withoutModelNames("Claude Opus 9 is busy")).toContain("Claude Opus 9");
  expect(applyModelFeed(newer())).toBe("applied");
  expect(modelListRevision()).toBe(CATALOG_REVISION.number + 1);
  expect(modelForTier("anthropic", "large")).toBe("claude-opus-9");
  expect(CLAUDE_CODE_ALIASES.opus).toBe("claude-opus-9");
  expect(withoutModelNames("Claude Opus 9 is busy")).not.toContain("Claude Opus 9");
  const usage = { inputTokens: 10, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };
  expect(costNanoUsd("claude-opus-9", usage)).toBe(60_000);
});

test("the same number or an older one changes nothing", () => {
  expect(applyModelFeed(newer({ revision: CATALOG_REVISION.number }))).toBe("older");
  expect(applyModelFeed(newer({ revision: CATALOG_REVISION.number + 5 }))).toBe("applied");
  expect(applyModelFeed(newer({ revision: CATALOG_REVISION.number + 4 }))).toBe("older");
});

test("a model the newer list dropped stays, after the list's own", () => {
  const [last] = Object.keys(MODEL_CATALOG).slice(-1);
  const feed = newer();
  feed.models = feed.models.slice(0, 1);
  expect(applyModelFeed(feed)).toBe("applied");
  expect(Object.keys(MODEL_CATALOG)[0]).toBe("claude-opus-9");
  expect(isKnownModel(last as string)).toBe(true);
});

test("a row that needs newer code, an unknown maker or a broken price is left out", () => {
  expect(readModelRow("m", { ...row, needs: MODEL_FEED_LEVEL })).not.toBeNull();
  for (const bad of [
    { ...row, needs: MODEL_FEED_LEVEL + 1 },
    { ...row, provider: "nobody" },
    { ...row, provider: "openrouter" },
    { ...row, provider: "custom" },
    { ...row, prices: { ...row.prices, output: -1 } },
    { ...row, prices: { ...row.prices, output: "1" } },
    { ...row, longContext: { aboveInputTokens: 1 } },
    { ...row, tier: "huge" },
    { ...row, label: "" },
    null,
  ])
    expect(readModelRow("m", bad)).toBeNull();
  expect(readModelRow("__proto__", row)).toBeNull();
  // An alias never points at a model this server left out.
  const feed = newer();
  feed.models[0][1] = { ...row, needs: MODEL_FEED_LEVEL + 1 };
  expect(applyModelFeed(feed)).toBe("applied");
  expect(CLAUDE_CODE_ALIASES.opus).toBe(ownModelFeed().claudeCode.opus as string);
});

test("something else is refused and the list in use stays", () => {
  const before = Object.keys(MODEL_CATALOG);
  for (const bad of [
    null,
    [],
    {},
    newer({ kind: "link" }),
    newer({ format: 2 }),
    newer({ models: [] }),
    newer({ models: {} }),
  ])
    expect(applyModelFeed(bad)).toBe("invalid");
  expect(Object.keys(MODEL_CATALOG)).toEqual(before);
});
