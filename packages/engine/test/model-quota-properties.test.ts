import { expect, test } from "bun:test";
import { keyLacksModel, listedModels, ProviderError, siblingModels } from "@dougbot/providers";
import { apiFailureKey } from "../src/brains/select";
import { OUTAGE_PARK, outageWakeAt } from "../src/executor";
import {
  forgetSpentModels,
  lackedModelsOf,
  modelsRenewing,
  modelsStillInQuota,
  noteOverloadedModel,
  noteSpentModel,
  OVERLOADED_MODEL_MS,
  quotaToWaitFor,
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

test("ed6b41d968: ordering and duplicate keys never make a missing model decide the wait", () => {
  const now = Date.now();
  const states = ["missing", "zero", "unknown", "later", "earlier"] as const;
  const limits = {
    earlier: now + 30 * 60_000,
    later: now + 60 * 60_000,
    unknown: Infinity,
    missing: null,
    zero: null,
  };
  for (const a of states)
    for (const b of states)
      for (const c of states) {
        const team = [a, b, c];
        const keys = team.map((_, i) => key(String(i)));
        try {
          const errors = team.map((s, i) => {
            const error = new ProviderError(s, true, s === "missing" ? 404 : 429);
            if (s === "zero") error.quota = { none: true };
            if (s === "unknown") error.quota = {};
            if (s === "earlier" || s === "later") error.quota = { retryAt: limits[s] };
            noteSpentModel(key(String(i)), error, now);
            return error;
          });
          const renewals = team.map((s) => limits[s]).filter((n) => n !== null);
          const expected = renewals.length ? Math.min(...renewals) : null;
          for (const last of errors)
            for (const asked of [keys, [...keys].reverse(), [...keys, ...keys]]) {
              const wait = quotaToWaitFor(last, keyLacksModel(last), asked);
              expect(wait ? (wait.quota?.retryAt ?? Infinity) : null).toBe(expected);
              expect(wait?.quota?.none).toBeUndefined();
            }
        } finally {
          forgetSpentModels(org);
        }
      }
});

test("648b8a1685, aa54291237: every wake advances within the day and honors a known renewal up to the deadline", () => {
  const since = Date.now();
  const end = since + OUTAGE_PARK.maxMs;
  for (const left of [0, 1, 59_999, 60_000, 60_001, 120_000, 900_001, 3600_001, OUTAGE_PARK.maxMs]) {
    const now = end - left;
    for (const n of [0, 1, 2, 3, 4, 50])
      for (const person of [false, true]) {
        for (const reset of [undefined, now - 1, now, now + 1, end - 1, end, end + 1]) {
          const at = outageWakeAt(now, since, n, person, reset);
          if (!left) {
            expect(at).toBeNull();
            continue;
          }
          expect(at).toBeGreaterThan(now);
          expect(at).toBeLessThanOrEqual(end);
          if (reset && reset > now) expect(at).toBe(Math.min(end, reset));
          else {
            const step = [2, 15, 30][n] ?? 60;
            const minutes = person ? Math.min(15, step) : step;
            expect(at).toBe(now + Math.min(left, minutes * 60_000));
          }
        }
      }
  }
});
