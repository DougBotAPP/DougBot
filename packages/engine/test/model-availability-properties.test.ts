import { expect, test } from "bun:test";
import type { PlanUsage, PlanWindow } from "@dougbot/adapters";
import { listedModels, siblingModels } from "@dougbot/providers";
import { ANTIGRAVITY_MODELS, MODEL_LIMIT_HOLD_MS, OPENCODE_FREE_MODELS } from "@dougbot/providers/plans";
import { planState } from "@dougbot/ui/plan-state";
import { ceilingWindow } from "../src/account-policy";
import {
  apiFailureKey,
  bindingReset,
  clearProviderFailure,
  noteProviderFailure,
  planLimitOf,
  providerFailureHeld,
  storedPlanLimit,
  UNKNOWN_LIMIT_MS,
} from "../src/brains/select";
import { forgetFreeLimits, freeTierLimit, nextFreeModel, noteSpentFreeModel } from "../src/free-model-rotation";

const now = Date.UTC(2026, 11, 21);
const iso = (delta: number) => new Date(now + delta).toISOString();
const at = iso(-2);
const models = OPENCODE_FREE_MODELS;

test("dcc8bb7c2a: each circular prefix of refusals skips only the exhausted models on that account", () => {
  for (const [index, from] of models.entries()) {
    const order = [...models.slice(index), ...models.slice(0, index)];
    try {
      for (const [i, model] of order.entries()) {
        noteSpentFreeModel("machine", "key", model.id, iso(order.length - i), now);
        expect(nextFreeModel("machine", "key", from.id, models, now)).toEqual(order[i + 1] ?? null);
        expect(freeTierLimit("machine", "key", from.id, now)).toEqual(
          i + 1 === models.length ? { until: now + 1 } : null,
        );
        expect(nextFreeModel("machine", "other", from.id, models, now)).toEqual(order[1] ?? null);
        expect(nextFreeModel("other", "key", from.id, models, now)).toEqual(order[1] ?? null);
      }
      expect(freeTierLimit("machine", "key", from.id, now + 1)).toBeNull();
      expect(nextFreeModel("machine", "key", from.id, models, now + 1)).toEqual(order.at(-1) ?? null);
    } finally {
      forgetFreeLimits("machine", "key");
    }
  }
});

test("dcc8bb7c2a: the first free model to renew reopens the tier even when its deadline survived a restart", () => {
  for (const [i, first] of models.entries()) {
    const from = models[(i + 1) % models.length];
    if (!from) throw new Error("Missing next free model");
    const usage: PlanUsage = {
      at,
      source: "turn",
      windows: [],
      models: Object.fromEntries(
        models.filter((m) => m !== from).map((m) => [m.id, { at, until: iso(m === first ? 1 : 3) }]),
      ),
    };
    try {
      noteSpentFreeModel("machine", "key", from.id, iso(2), now);
      expect(nextFreeModel("machine", "key", from.id, models, now, usage)).toBeNull();
      for (const { id } of models) {
        expect(planLimitOf("machine", "opencode", "key", usage, now, id)).toEqual({ until: now + 1 });
      }
      for (const { id } of models) {
        expect(planLimitOf("machine", "opencode", "key", usage, now + 1, id)).toBeNull();
      }
      expect(nextFreeModel("machine", "key", from.id, models, now + 1, usage)).toEqual(first);
    } finally {
      forgetFreeLimits("machine", "key");
    }
  }
});

test("59730938e1: usage meters, ceilings and the scheduler agree on the last binding reset in either order", () => {
  const cases: PlanWindow[] = [];
  for (const kind of ["five_hour", "seven_day", "monthly", "other"] as const) {
    for (const usedPercent of [79, 80, 99, 100]) {
      for (const time of [undefined, -1, 0, 1, 2])
        cases.push({ kind, usedPercent, ...(time === undefined ? {} : { resetsAt: iso(time) }) });
    }
  }
  for (const a of cases)
    for (const b of cases) {
      const usage: PlanUsage = { at, source: "turn", windows: [a, b] };
      for (const threshold of [80, 100]) {
        const blocks = usage.windows.filter(
          (w) => w.kind !== "other" && w.usedPercent >= threshold && (!w.resetsAt || w.resetsAt > iso(0)),
        );
        const until =
          blocks.length && blocks.every((w) => w.resetsAt)
            ? blocks
                .map((w) => w.resetsAt)
                .sort()
                .at(-1)
            : undefined;
        const ceiling = ceilingWindow(usage, threshold, now);
        expect(!!ceiling).toBe(blocks.length > 0);
        expect(ceiling?.resetsAt).toBe(until);
        if (threshold === 100) {
          const state = planState(usage, now);
          expect(state.state === "limited").toBe(blocks.length > 0);
          expect(state.until).toBe(until ?? null);
          if (blocks.length) expect(bindingReset(usage, now)).toBe(until ? Date.parse(until) : null);
        }
      }
    }
});

test("614a25775d: Gemini and the Claude/GPT pool cannot exhaust each other", () => {
  const other = listedModels()
    .map(([id]) => id)
    .filter((id) => /^(claude-|gpt-)/.test(id));
  expect(other.length).toBeGreaterThan(0);
  for (const gemini of [0, 99, 100])
    for (const shared of [0, 99, 100]) {
      const usage: PlanUsage = {
        at,
        source: "turn",
        limited: gemini === 100,
        windows: [
          { kind: "five_hour", usedPercent: gemini, resetsAt: iso(1) },
          { kind: "other", label: "Claude and GPT models · 7d", usedPercent: shared, resetsAt: iso(2) },
        ],
      };
      const limit = (model: string) => planLimitOf("machine", "antigravity", "key", usage, now, model);
      for (const { id } of ANTIGRAVITY_MODELS) expect(limit(id)).toEqual(gemini === 100 ? { until: now + 1 } : null);
      for (const id of other) expect(limit(id)).toEqual(shared === 100 ? { until: now + 2 } : null);
    }
});

test("466b8cd811: every model's quota fallback stays within its provider and exhausts cheaper tiers before upgrades", () => {
  const catalog = listedModels();
  const tiers = {
    small: ["small", "medium", "large"],
    medium: ["medium", "small", "large"],
    large: ["large", "medium", "small"],
  };
  for (const [model, info] of catalog) {
    const order = info.tier ? tiers[info.tier] : [];
    const expected = catalog
      .filter(([id, m]) => id !== model && m.provider === info.provider && m.tier && order.includes(m.tier))
      .sort(([, a], [, b]) => order.indexOf(a.tier ?? "") - order.indexOf(b.tier ?? ""))
      .map(([id]) => id);
    expect(siblingModels(model)).toEqual(expected);
  }
});

test("137a699f1c: refusal backoff is bounded and scoped to one workspace, credential and model", () => {
  const catalog = listedModels();
  for (const [i, [model]] of catalog.entries()) {
    const key = apiFailureKey("org", "key", model);
    const other = catalog[(i + 1) % catalog.length]?.[0];
    if (!other) throw new Error("Missing next model");
    let time = now;
    try {
      for (const minutes of [5, 10, 20, 40, 60, 60]) {
        const end = time + minutes * 60_000;
        expect(noteProviderFailure(key, "authentication", time)).toBe(end);
        expect(providerFailureHeld(key, end - 1)?.until).toBe(end);
        expect(providerFailureHeld(apiFailureKey("org", null, model), time)).toBeNull();
        expect(providerFailureHeld(apiFailureKey("other", "key", model), time)).toBeNull();
        expect(providerFailureHeld(apiFailureKey("org", "key", other), time)).toBeNull();
        expect(providerFailureHeld(key, end)).toBeNull();
        time = end;
      }
      clearProviderFailure(key);
      expect(noteProviderFailure(key, "authentication", time)).toBe(time + 5 * 60_000);
      expect(noteProviderFailure(key, "network", time)).toBe(time + 10 * 60_000);
    } finally {
      clearProviderFailure(key);
    }
  }
});

test("dcc8bb7c2a: overlapping holds clear at the later deadline per model, then the earliest across models", () => {
  const [from, to, newModel] = models;
  if (!from || !to || !newModel) throw new Error("Too few free models");
  const pair = [from, to];
  for (const local of [1, 2, 3])
    for (const saved of [1, 2, 3])
      for (const alternate of [1, 2, 3]) {
        const usage: PlanUsage = {
          at,
          source: "turn",
          windows: [],
          models: {
            [from.id]: { at, until: iso(saved) },
            [to.id]: { at, until: iso(alternate) },
          },
        };
        try {
          noteSpentFreeModel("machine", "key", from.id, iso(local), now);
          expect(nextFreeModel("machine", "key", from.id, pair, now, usage)).toBeNull();
          const until = now + Math.min(Math.max(local, saved), alternate);
          expect(freeTierLimit("machine", "key", from.id, now, usage)).toEqual({ until });
          expect(nextFreeModel("machine", "key", from.id, [...pair, newModel], now, usage)).toEqual(newModel);
          expect(freeTierLimit("machine", "key", from.id, now, usage)).toBeNull();
        } finally {
          forgetFreeLimits("machine", "key");
        }
      }
});

test("a stored refusal with no time reopens on its original probe deadline, unless the model is disabled", () => {
  const [from, to] = models;
  if (!from || !to) throw new Error("Too few free models");
  for (const flags of [{}, { off: true }, { region: true }] as const) {
    const usage: PlanUsage = { at, source: "turn", windows: [], models: { [to.id]: { at, ...flags } } };
    try {
      noteSpentFreeModel("machine", "key", from.id, iso(MODEL_LIMIT_HOLD_MS), now);
      expect(nextFreeModel("machine", "key", from.id, [from, to], now, usage)).toBeNull();
      const fixed = "off" in flags || "region" in flags;
      expect(freeTierLimit("machine", "key", from.id, now, usage)).toEqual({
        until: fixed ? now + MODEL_LIMIT_HOLD_MS : null,
      });
      const probe = Date.parse(at) + MODEL_LIMIT_HOLD_MS;
      expect(nextFreeModel("machine", "key", from.id, [from, to], probe, usage)).toEqual(fixed ? null : to);
    } finally {
      forgetFreeLimits("machine", "key");
    }
  }
});

test("7f44687cb4 — a refusal alone expires at the first reset after the reading or its unknown-limit timeout", () => {
  for (const a of [-1, 0, 1, 4, undefined])
    for (const b of [undefined, 0, 3, 6])
      for (const reverse of [false, true]) {
        const windows = [a, b].map(
          (time, i): PlanWindow => ({
            kind: i ? "seven_day" : "five_hour",
            usedPercent: 99 - i,
            resetsAt: time === undefined ? undefined : iso(time),
          }),
        );
        const u: PlanUsage = {
          at: iso(0),
          source: "turn",
          limited: true,
          windows: reverse ? windows.reverse() : windows,
        };
        const first = Math.min(...[a, b].flatMap((t) => (t !== undefined && t > 0 ? [t] : [])));
        for (const age of [0, 1, 2, 3, 4, 5, 6, UNKNOWN_LIMIT_MS - 1, UNKNOWN_LIMIT_MS]) {
          const until = first > age && Number.isFinite(first) ? now + first : null;
          expect(bindingReset(u, now + age)).toBe(until);
          expect(storedPlanLimit(u, now + age)).toEqual(
            age < (Number.isFinite(first) ? first : UNKNOWN_LIMIT_MS) ? { until } : null,
          );
        }
      }
});
