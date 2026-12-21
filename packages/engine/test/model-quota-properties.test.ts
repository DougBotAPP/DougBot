import { expect, test } from "bun:test";
import { listedModels, siblingModels } from "@dougbot/providers";
import { apiFailureKey } from "../src/brains/select";
import {
  forgetSpentModels,
  lackedModelsOf,
  modelsRenewing,
  modelsStillInQuota,
  noteOverloadedModel,
  noteSpentModel,
  OVERLOADED_MODEL_MS,
  SPENT_MODEL_MS,
  unspentModel,
} from "../src/model-quota";

const org = "quota-properties";
const key = (model: string) => apiFailureKey(org, "first", model);
const catalog = listedModels();

test("a4e1529d6b: only a refusal on every live key of the model's provider can remove it from the picker", () => {
  const now = Date.now();
  for (const [model, { provider }] of catalog) {
    const first = { id: "first", provider };
    const second = { id: "second", provider };
    const pair = [first, second];
    try {
      noteSpentModel(key(model), { status: 404 }, now);
      expect(lackedModelsOf(org, [first], now)).toEqual([model]);
      expect(lackedModelsOf(org, pair, now)).toEqual([]);
      expect(lackedModelsOf(org, [second], now)).toEqual([]);
      expect(lackedModelsOf(org, [], now)).toEqual([]);
      noteSpentModel(apiFailureKey(org, null, model), { status: 404 }, now);
      expect(lackedModelsOf(org, [], now)).toEqual([model]);
      expect(lackedModelsOf(org, [second], now)).toEqual([]);
      noteSpentModel(apiFailureKey(org, second.id, model), { status: 429, quota: { none: true } }, now);
      expect(lackedModelsOf(org, pair, now)).toEqual([model]);
      expect(lackedModelsOf(org, [...pair].reverse(), now)).toEqual([model]);
      expect(lackedModelsOf(`${org}2`, pair, now)).toEqual([]);
      expect(lackedModelsOf(org, pair, now + SPENT_MODEL_MS)).toEqual([]);
    } finally {
      forgetSpentModels(org);
    }
  }
});

test("c179d64738, ed6b41d968, 02e9ef829d: prefer a busy sibling to waiting, then renewals in order, never a missing model", () => {
  const now = Date.now();
  for (const [model] of catalog) {
    const siblings = siblingModels(model);
    if (!siblings.length) continue;
    const pool = [model, ...siblings];
    try {
      noteSpentModel(key(model), { status: 404 }, now);
      for (const [i, sibling] of siblings.entries()) {
        expect(unspentModel(model, key, () => false)).toBe(sibling);
        noteSpentModel(key(sibling), { status: 429, quota: { retryAt: now + SPENT_MODEL_MS - i } }, now);
        noteOverloadedModel(key(sibling), now);
      }
      expect(modelsStillInQuota(pool, key)).toEqual([]);
      expect(modelsRenewing(pool, key)).toEqual([...siblings].reverse());
      expect(unspentModel(model, key, () => false)).toBe(siblings.at(-1) ?? model);
      forgetSpentModels(org);
      noteSpentModel(key(model), { status: 429, quota: {} }, now);
      for (const [i, sibling] of siblings.entries()) noteOverloadedModel(key(sibling), now - i);
      expect(modelsRenewing(pool, key)).toEqual([model]);
      expect(modelsStillInQuota(pool, key)).toEqual([...siblings].reverse());
      expect(unspentModel(model, key, () => false)).toBe(siblings.at(-1) ?? model);
      expect(modelsStillInQuota(pool, key, () => now + OVERLOADED_MODEL_MS)).toEqual(siblings);
    } finally {
      forgetSpentModels(org);
    }
  }
});
