import { expect, test } from "bun:test";
import { array, bool, forAll, int, pick, record } from "@dougbot/ui/testing/property";
import type { TFunction } from "i18next";
import type { AiAccounts, Credential, EndpointModel, Model } from "../src/api/types";
import {
  buildFallbackCandidates,
  fallbackReasonLabel,
  fallbackSlotDisplay,
  fallbackSlotKey,
  fallbackSlotPrimaryKey,
} from "../src/lib/agent-fallback";
import { newAgentStart, newAgentStartText } from "../src/lib/agent-setup";
import { agentThinks } from "../src/lib/brain";
import {
  apiModelName,
  apiProviderOf,
  autoMakerOf,
  hasUsableModel,
  keyName,
  keyRuns,
  keySource,
  modelChoices,
  modelOnKey,
  savedKeyReach,
  usableModels,
} from "../src/lib/providers";

const t = ((k: string) => k) as TFunction;
const a = "11111111-1111-1111-1111-111111111111";
const b = "22222222-2222-2222-2222-222222222222";
const checks = pick(["failed", "no_tools", undefined, "ok"] as const);
function endpoint(id: string, models: EndpointModel[]): Credential {
  return {
    id,
    label: `Gateway ${id[0]}`,
    provider: "custom",
    keyHint: "",
    createdAt: "",
    revokedAt: null,
    endpoint: { baseURL: "https://example.org/v1", style: "openai", models },
  };
}
function catalog(key: Credential): Model[] {
  return (key.endpoint?.models ?? []).map(({ id }) => ({
    id: `custom:${key.id}:${id}`,
    label: id,
    provider: key.provider,
    inputUsdPerMTok: 0,
    outputUsdPerMTok: 0,
    endpoint: { credentialId: key.id, name: key.label },
  }));
}
const view = {
  brain: "model" as const,
  model: null,
  account: null,
  computer: null,
  accounts: [],
  machines: [],
  ownSignIn: true,
};
const own = array(checks, { min: 1, max: 15 });
const rows = (states: ReturnType<typeof own.make>) =>
  states.map((check, i) => ({ id: `m:${i}`, ...(check ? { check } : {}) }));
const best = (models: EndpointModel[]) =>
  ["ok", undefined, "no_tools", "failed"].map((check) => models.find((m) => m.check === check)).find(Boolean)?.id;

test("b0caa62921 0c602de70d b36405d310 endpoint auto follows the strongest test, ties stay in admin order and pins follow the model", () => {
  forAll(own, (states) => {
    const models = rows(states);
    const key = endpoint(a, models);
    const listed = catalog(key);
    expect(keyRuns(key, "auto", listed)).toBe(false);
    expect(modelOnKey(key, "auto", listed)).toEqual({ model: `custom:${a}:${best(models)}` });
    for (const row of models) {
      const pinned = `custom:${a}:${row.id}`;
      expect(modelOnKey(key, pinned, listed)).toEqual({});
      expect(modelOnKey(key, `custom:${b}:${row.id}`, listed)).toEqual({ model: pinned });
    }
  });
});

test("fallback defaults agree with endpoint selection even when the first test failed", () => {
  forAll(own, (states) => {
    const models = [{ id: "bad", check: "failed" as const }, ...rows(states), { id: "good", check: "ok" as const }];
    const key = endpoint(a, models);
    const listed = catalog(key);
    const { apis } = buildFallbackCandidates(t, { view, currentSlots: [], models: listed, credentials: [key] });
    expect(apis[0]?.slot.model).toBe(modelOnKey(key, "auto", listed).model);
  });
});

test("5e0a0d9cbd 4fb7644a48 only a newly usable endpoint replaces an unusable default, and custom keys keep name and host", () => {
  forAll(record({ previous: own, next: own, revoked: bool }), ({ previous, next, revoked }) => {
    const current = { ...endpoint(a, rows(previous)), revokedAt: revoked ? "yesterday" : null };
    const saved = endpoint(b, rows(next));
    const thinks = (v: typeof previous) => v.includes("ok") || v.includes("no_tools");
    expect(savedKeyReach(saved, [current, saved], a)).toEqual(
      revoked ? { kind: "all" } : { kind: !thinks(previous) && thinks(next) ? "make" : "other", other: current.label },
    );
    expect(savedKeyReach(saved, [current, saved], b)).toEqual({ kind: "all" });
    expect(keyName(saved)).toBe(saved.label);
    expect(keySource(saved)).toBe("example.org");
  });
});

test("aa1cb2ffd9 a616a6128b automatic model names use the first matching agent's maker", () => {
  forAll(array(pick(["openai", "anthropic", undefined]), { max: 100 }), (providers) => {
    const agents = providers.map((provider, i) => ({ agentId: String(i % 27), ...(provider ? { provider } : {}) }));
    for (const id of ["1", "19", "26", "missing"]) {
      const maker = autoMakerOf({ agents }, id);
      expect(maker).toBe(agents.find((r) => r.agentId === id)?.provider);
      expect(apiModelName(t, "auto", "unused", maker)).toBe(
        maker === "anthropic" ? "Claude" : maker === "openai" ? "OpenAI" : "brain.auto.label",
      );
    }
  });
});

test("95eeb70631 equal logins have stable numbered labels, stay on their machine and survive selection", () => {
  forAll(array(int(0, 3), { max: 32 }), (ids) => {
    const aiAccounts = ids.map(
      (machine, i) =>
        ({
          id: String(i),
          machineId: String(machine),
          kind: "codex",
          label: "Team",
          plan: "plus",
          provider: null,
        }) as AiAccounts["accounts"][number],
    );
    const machines = Array.from({ length: 4 }, (_, i) => ({
      machineId: String(i),
      name: String(i),
      online: true,
      options: [{ kind: "codex" as const, available: true, models: [], defaultModel: null }],
    }));
    const params = { view: { ...view, machines }, currentSlots: [], models: [], aiAccounts };
    const { plans } = buildFallbackCandidates(t, params);
    const { accounts, plans: rest } = buildFallbackCandidates(t, {
      ...params,
      aiAccounts: [...aiAccounts].reverse(),
      currentSlots: plans.slice(0, 2).map((p) => p.slot),
    });
    expect(rest).toHaveLength(plans.length - 2);
    for (const m of machines) {
      const on = plans.filter((p) => p.slot.machineId === m.machineId);
      expect(on.map((p) => p.slot.machineAccountId)).toEqual([
        ...aiAccounts.filter((x) => x.machineId === m.machineId).map((x) => x.id),
        null,
      ]);
      expect(new Set(on.map((p) => p.label)).size).toBe(on.length);
      for (const p of on) expect(fallbackSlotDisplay(t, p.slot, null, accounts).title).toBe(p.label);
    }
  });
});

test("an unknown reason stays a string even when its spelling is inherited", () => {
  forAll(pick(["constructor", "toString", "__proto__", "future"]), (reason) =>
    expect(fallbackReasonLabel(t, reason)).toBe(reason),
  );
});

test("catalog availability honors explicit overrides, live keys, platform and shortlist without reordering", () => {
  forAll(
    record({
      platform: bool,
      live: bool,
      list: array(
        record({ provider: pick(["openai", "anthropic"]), pick: bool, flag: pick([true, false, undefined]) }),
        { max: 100 },
      ),
    }),
    ({ list, platform, live }) => {
      const models = list.map(({ provider, pick, flag }, i) => ({
        provider,
        pick,
        id: String(i),
        label: String(i),
        inputUsdPerMTok: 1,
        outputUsdPerMTok: 2,
        ...(flag === undefined ? {} : { available: flag }),
      }));
      const choices = modelChoices(models, [{ id: a, provider: "openai", revokedAt: live ? null : "gone" }], platform);
      const available = (m: Model) => m.available ?? (m.provider === "openai" ? live : platform);
      const kept = models.filter((m) => m.pick || available(m));
      expect(choices.map(([g]) => g)).toEqual([...new Set(kept.map((m) => m.provider))]);
      for (const [g, items] of choices)
        expect(items).toEqual(
          kept.filter((m) => m.provider === g).map((model) => ({ model, available: available(model) })),
        );
      expect(usableModels(choices)).toEqual(new Set(models.filter(available).map((m) => m.id)));
      expect(hasUsableModel(models, [{ id: a, provider: "openai", revokedAt: live ? null : "gone" }], platform)).toBe(
        models.some(available),
      );
    },
  );
});

test("the quota switch and the picker agree across endpoint scopes, revoked keys and server overrides", () => {
  forAll(record({ live: bool, flag: pick([true, false, undefined]), same: bool }), ({ live, flag, same }) => {
    const key = endpoint(a, [{ id: "x" }]);
    const models = catalog(key).map((m) => (flag === undefined ? m : { ...m, available: flag }));
    const keys = [{ id: same ? a : b, provider: "custom", revokedAt: live ? null : "gone" }];
    const expected = flag ?? (live && same);
    expect(hasUsableModel(models, keys, true)).toBe(expected);
    expect(usableModels(modelChoices(models, keys, true)).size).toBe(Number(expected));
  });
});

test("primary and fallback keys keep the persisted model and account, including automatic and legacy choices", () => {
  forAll(
    record({ model: pick([null, "", "auto", "x/y", "vendor:v", "x:y:z"]), account: pick([null, a, b]) }),
    ({ model, account }) => {
      const api = { model, credentialId: account };
      const provider = !model || model === "auto" ? "auto" : model.includes("/") ? "openrouter" : "unknown";
      expect(fallbackSlotPrimaryKey(view, api)).toBe(`api:${provider}:${account ?? "default"}:${model || "auto"}`);
      expect(fallbackSlotKey({ ...api, kind: "api", provider })).toBe(fallbackSlotPrimaryKey(view, api));
      const plan = fallbackSlotPrimaryKey({ ...view, brain: "codex", model, account });
      expect(plan).toBe(`plan:codex:none:${account ?? "default"}:${model || "auto"}`);
      expect(fallbackSlotKey({ kind: "codex", machineAccountId: account, model })).toBe(plan);
    },
  );
});

test("1f87693095 a new agent keeps only a visible key, its context and the first model label in catalog order", () => {
  forAll(
    record({ visible: bool, contextTokens: int(1, 1000000), n: int(22, 120), i: int(0, 40) }),
    ({ visible, contextTokens, n, i }) => {
      const model = String(i);
      const models = Array.from({ length: n }, (_, j) => ({
        id: String(j % 37),
        label: `Model ${j}`,
        provider: "openai",
        inputUsdPerMTok: 1,
        outputUsdPerMTok: 2,
        available: true,
      }));
      const keys = visible ? [{ id: a }] : [];
      const start = newAgentStart(
        { brain: "model", model, key: a, contextTokens },
        { ownerIsMe: true, keys, usable: usableModels(modelChoices(models, [], false)) },
      );
      const row = models.find((m) => m.id === model);
      if (!row) return expect(start).toBeNull();
      expect(start).toEqual({ brain: "model", model, key: visible ? a : null, contextTokens });
      if (!start) throw Error("missing start");
      expect(newAgentStartText(t, "en", start, { models, machines: [] })).toBe(row.label);
      const agent = { id: a, model };
      expect(agentThinks(t, agent, { models }).text).toBe(row.label);
      expect(agentThinks(t, agent, { models: [...models].reverse() }).text).toBe(
        models.findLast((m) => m.id === model)?.label ?? model,
      );
    },
  );
});

test("the computer is named only if visible and the roster names at least two distinct computers", () => {
  forAll(record({ computer: pick(["A", "B", ""]), names: array(pick(["A", "B", "", "C"])) }), ({ computer, names }) => {
    const agents = names.map((computer) => ({ brain: { computer } }));
    const agent = { id: a, model: "auto", brain: { kind: "codex" as const, model: null, computer } };
    expect(agentThinks(t, agent, { agents }).text === "brain.line.on").toBe(
      !!computer && new Set(names.filter(Boolean)).size > 1,
    );
  });
});

test("automatic provider follows each new catalog, including no choices, a sole maker or several", () => {
  forAll(array(pick(["openai", "anthropic", null]), { max: 80 }), (names) => {
    const models = names.map((p, i) => ({
      provider: p ?? "unknown",
      available: p !== null,
      id: String(i),
      label: String(i),
      inputUsdPerMTok: 0,
      outputUsdPerMTok: 0,
    }));
    for (const rows of [models, models.slice(0, 1), models.map((m) => ({ ...m, available: false }))]) {
      const choices = [...new Set(rows.filter((m) => m.available).map((m) => m.provider))];
      for (let i = 0; i < 2; i++)
        expect(apiProviderOf("auto", rows)).toBe(choices.length === 1 ? choices[0] : undefined);
    }
  });
});
