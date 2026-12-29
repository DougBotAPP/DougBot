import { describe, expect, test } from "bun:test";
import { array, exhaust, forAll, int, pick, product, tuple } from "@dougbot/ui/testing/property";
import { QueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import type { ApiClient } from "../src/api/client";
import { keys as cacheKeys } from "../src/api/keys";
import type { AgentBrain, BrainOption, MachineAccount, Model, PlanUsage } from "../src/api/types";
import {
  accountBars,
  accountCards,
  accountCardTitle,
  agentModelChip,
  agentNow,
  autoOption,
  hourWords,
  intentChoices,
  intentMenu,
  intentOptions,
  intentPlaces,
  limitedHere,
  movesAccount,
  placesFor,
  pricesInReais,
  renewsWhen,
  selectedIntent,
  standInFor,
  standInOrderWith,
  standingOf,
} from "../src/lib/ai-panel";
import { changeAi } from "../src/lib/change-ai";
import { AUTO, modelChoices } from "../src/lib/providers";

const t = ((key: string, o?: Record<string, unknown>) => (o ? `${key}${JSON.stringify(o)}` : key)) as TFunction;
const NOW = Date.parse("2026-11-17T12:00:00Z");
const at = new Date(NOW).toISOString();

const model = (id: string, provider: string, price: number, tier?: Model["tier"], label = id): Model => ({
  id,
  label,
  provider,
  inputUsdPerMTok: price,
  outputUsdPerMTok: price * 5,
  ...(tier ? { tier } : {}),
});
/** The catalog as the server lists it (`GET /models`). */
const MODELS: Model[] = [
  model("claude-fable-5-1", "anthropic", 10, undefined, "Claude Fable 5.1"),
  model("claude-opus-5-5", "anthropic", 4, "large", "Claude Opus 5.5"),
  model("claude-sonnet-5-5", "anthropic", 2, "medium", "Claude Sonnet 5.5"),
  model("claude-haiku-5-5", "anthropic", 0.1, "small", "Claude Haiku 5.5"),
  model("gpt-6-astra", "openai", 10, undefined, "GPT-6 Astra"),
  model("gpt-6.1-sol", "openai", 2, "medium", "GPT-6.1 Sol"),
  model("gpt-6-luna", "openai", 0.1, "small", "GPT-6 Luna"),
  model("gemini-4-argon", "gemini", 4, "large", "Gemini 4 Argon"),
  model("gemini-4-hydrogen", "gemini", 1.5, "medium", "Gemini 4 Hydrogen"),
];

const claudeCode: BrainOption = {
  kind: "claude_code",
  available: true,
  models: [
    { value: "opus", label: "Opus 5.5", modelId: "claude-opus-5-5" },
    { value: "sonnet", label: "Sonnet 5.5", modelId: "claude-sonnet-5-5", recommended: true },
    { value: "haiku", label: "Haiku 5.5", modelId: "claude-haiku-5-5" },
  ],
  defaultModel: "sonnet",
};
const codex: BrainOption = {
  kind: "codex",
  available: true,
  models: [
    { value: "gpt-6-astra", label: "GPT-6 Astra", modelId: "gpt-6-astra" },
    { value: "gpt-6.1-sol", label: "GPT-6.1 Sol", modelId: "gpt-6.1-sol", recommended: true },
    { value: "gpt-6-luna", label: "GPT-6 Luna", modelId: "gpt-6-luna" },
  ],
  defaultModel: "gpt-6.1-sol",
};
const gemini: BrainOption = {
  kind: "antigravity",
  available: true,
  models: [
    { value: "gemini-4-argon-high", label: "Gemini 4 Argon", modelId: "gemini-4-argon" },
    { value: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", modelId: "gemini-4-hydrogen" },
  ],
  defaultModel: null,
};

const usage = (used: number, resetsAt?: string): PlanUsage => ({
  windows: [
    { kind: "five_hour", usedPercent: used, ...(resetsAt ? { resetsAt } : {}) },
    { kind: "seven_day", usedPercent: Math.round(used / 2) },
  ],
  source: "probe",
  at,
});
const account = (id: string, kind: MachineAccount["kind"], over: Partial<MachineAccount> = {}): MachineAccount => ({
  id,
  kind,
  label: id,
  email: null,
  plan: null,
  status: "active",
  ownerId: "u1",
  ownerName: "Ana Ribeiro",
  mine: true,
  usedBy: [],
  usage: usage(10),
  provider: null,
  keyHint: null,
  ...over,
});
const MAX = account("claude-max", "claude_code", { label: "Claude", plan: "max", usage: usage(62) });
const PRO = account("chatgpt-pro", "codex", { label: "ChatGPT", plan: "pro", usage: usage(88) });
const GEM = account("gemini", "antigravity", { label: "Gemini", usage: usage(12) });

type View = Parameters<typeof intentOptions>[2] & Pick<AgentBrain, "brain" | "account">;
const view = (over: Partial<View> = {}): View => ({
  brain: "claude_code",
  model: "opus",
  effectiveModel: "opus",
  options: [claudeCode, codex, gemini],
  accounts: [MAX, PRO, GEM],
  account: "claude-max",
  ownSignIn: false,
  ownUsage: {},
  ...over,
});
const keys = (providers: string[]) =>
  modelChoices(
    MODELS,
    providers.map((provider, i) => ({ id: `k${i}`, provider }) as never),
    false,
  );
const choose = (v: View, providers: string[] = [], apiModel: string | null = "claude-sonnet-5-5") => {
  const options = intentOptions(t, "pt-BR", v, "u1", keys(providers), apiModel, MODELS);
  return {
    options,
    picks: intentChoices(v, options, NOW).map(({ intent, option }) => [
      intent,
      option.tile.key,
      option.account?.id ?? null,
      option.model.value,
      option.current,
    ]),
  };
};

describe("the three intents", () => {
  test("on Opus with Claude Max: Opus is the current smartest, Sonnet and Haiku stay on the same account", () => {
    expect(choose(view()).picks).toEqual([
      ["smart", "claude", "claude-max", "opus", true],
      ["balanced", "claude", "claude-max", "sonnet", false],
      ["fast", "claude", "claude-max", "haiku", false],
    ]);
  });

  test("ChatGPT's flagship has no size in the catalog: dearer than its medium one, it is the smartest", () => {
    const v = view({ brain: "codex", model: "gpt-6.1-sol", effectiveModel: "gpt-6.1-sol", account: "chatgpt-pro" });
    expect(choose(v).picks).toEqual([
      ["smart", "chatgpt", "chatgpt-pro", "gpt-6-astra", false],
      ["balanced", "chatgpt", "chatgpt-pro", "gpt-6.1-sol", true],
      ["fast", "chatgpt", "chatgpt-pro", "gpt-6-luna", false],
    ]);
  });

  test("a size the account lacks goes to another account: plans before keys, the most room first", () => {
    const v = view({
      brain: "antigravity",
      model: "gemini-4-hydrogen",
      effectiveModel: "gemini-4-hydrogen",
      account: "gemini",
    });
    // Gemini has no small model: the fast one is Claude Max's Haiku (62% used) over ChatGPT's Luna (88%), and a key's
    // Haiku comes last.
    expect(choose(v, ["anthropic"]).picks).toEqual([
      ["smart", "gemini", "gemini", "gemini-4-argon-high", false],
      ["balanced", "gemini", "gemini", "gemini-4-hydrogen", true],
      ["fast", "claude", "claude-max", "haiku", false],
    ]);
  });

  test("an account at its limit is never offered, not even the one the agent thinks with", () => {
    const full = { ...MAX, usage: usage(100) };
    const v = view({
      brain: "antigravity",
      model: "gemini-4-hydrogen",
      effectiveModel: "gemini-4-hydrogen",
      account: "gemini",
      accounts: [full, PRO, GEM],
    });
    expect(choose(v).picks.at(-1)).toEqual(["fast", "chatgpt", "chatgpt-pro", "gpt-6-luna", false]);
    // Its own account at the limit: every intent moves it elsewhere, the most room first.
    const onIt = view({ accounts: [full, PRO, GEM] });
    expect(choose(onIt).picks).toEqual([
      ["smart", "gemini", "gemini", "gemini-4-argon-high", false],
      ["balanced", "gemini", "gemini", "gemini-4-hydrogen", false],
      ["fast", "chatgpt", "chatgpt-pro", "gpt-6-luna", false],
    ]);
  });

  test("out of quota with a second Claude account: the same models move to it, and the sheet knows why", () => {
    const full = { ...MAX, usage: usage(100) };
    const second = account("claude-max-2", "claude_code", {
      label: "Claude 2",
      plan: "max",
      email: "ana@estudio.com",
      usage: usage(30),
    });
    const v = view({ accounts: [full, second, PRO] });
    const { options, picks } = choose(v);
    expect(picks).toEqual([
      ["smart", "claude", "claude-max-2", "opus", false],
      ["balanced", "claude", "claude-max-2", "sonnet", false],
      ["fast", "claude", "claude-max-2", "haiku", false],
    ]);
    expect(limitedHere(v, options, NOW)?.id).toBe("claude-max");
    const smart = intentChoices(v, options, NOW)[0]?.option;
    if (!smart) throw new Error("no smart choice");
    expect(movesAccount(v, smart)).toBe(true);
    // Each place says who it is: the second account by its email.
    expect(smart.account?.who).toBe("ana\u200B@estudio.com");
    // With room again, nothing is at its limit and the agent stays where it is.
    expect(limitedHere(view(), choose(view()).options, NOW)).toBeNull();
  });

  test("an exhausted account that lists no model the intents size is still seen as at its limit", () => {
    // Its only model is unknown to the catalog and has no size, so it is absent from the intents' options.
    const odd: BrainOption = {
      ...codex,
      models: [{ value: "x", label: "X 1", modelId: "unknown-x-1" }],
      defaultModel: null,
    };
    const v = view({
      brain: "codex",
      account: "chatgpt-pro",
      model: "x",
      effectiveModel: "x",
      options: [claudeCode, odd, gemini],
      accounts: [MAX, { ...PRO, usage: usage(100) }, GEM],
    });
    const options = intentOptions(t, "pt-BR", v, "u1", keys([]), null, MODELS);
    expect(options.some((o) => o.account?.id === "chatgpt-pro")).toBe(false);
    expect(limitedHere(v, options, NOW)).toBeNull();
    expect(limitedHere(v, intentPlaces(t, v, "u1", keys([]), null, MODELS), NOW)?.id).toBe("chatgpt-pro");
  });

  test("Roda na conta never offers the account at its limit once the sheet is about it", () => {
    const onIt = view({
      model: "sonnet",
      effectiveModel: "sonnet",
      accounts: [{ ...MAX, usage: usage(100) }, PRO, GEM],
    });
    const { options } = choose(onIt, ["anthropic"]);
    const balanced = intentChoices(onIt, options, NOW, true).find((c) => c.intent === "balanced")?.option;
    if (!balanced) throw new Error("no balanced choice");
    const ids = (stuck: boolean) =>
      placesFor(options, balanced, "balanced", NOW, stuck).map((o) => o.account?.id ?? o.tile.key);
    expect(ids(false)).toContain("claude-max");
    expect(ids(true)).not.toContain("claude-max");
  });

  test("on a key: the catalog's sizes, Opus before the dearer Fable, and the prices come with it", () => {
    const v = view({ brain: "model", account: null, accounts: [] });
    const { options, picks } = choose(v, ["anthropic"], "claude-sonnet-5-5");
    expect(picks).toEqual([
      ["smart", "api:anthropic", null, "claude-opus-5-5", false],
      ["balanced", "api:anthropic", null, "claude-sonnet-5-5", true],
      ["fast", "api:anthropic", null, "claude-haiku-5-5", false],
    ]);
    expect(options.find((o) => o.model.value === "claude-opus-5-5")?.prices).toEqual({ input: 4, output: 20 });
    expect(options.find((o) => o.tile.kind !== "model")?.prices ?? null).toBeNull();
  });

  test("the agent's current flagship stays its smartest choice", () => {
    const v = view({ brain: "model", account: null, accounts: [] });
    expect(choose(v, ["anthropic"], "claude-fable-5-1").picks[0]).toEqual([
      "smart",
      "api:anthropic",
      null,
      "claude-fable-5-1",
      true,
    ]);
  });

  test("on Automático nothing is current: each intent still names its model", () => {
    const v = view({ model: AUTO, effectiveModel: AUTO });
    expect(choose(v).picks.map((p) => p[4])).toEqual([false, false, false]);
    expect(choose(v).picks.map((p) => p[3])).toEqual(["opus", "sonnet", "haiku"]);
  });

  test("Roda na conta: every account with that size, the chosen one first", () => {
    const v = view();
    const { options } = choose(v, ["anthropic"]);
    const fast = intentChoices(v, options, NOW).find((c) => c.intent === "fast")?.option;
    if (!fast) throw new Error("no fast choice");
    expect(
      placesFor(options, fast, "fast", NOW).map((o) => [o.tile.key, o.account?.id ?? null, o.model.value]),
    ).toEqual([
      ["claude", "claude-max", "haiku"],
      ["chatgpt", "chatgpt-pro", "gpt-6-luna"],
      ["api:anthropic", null, "claude-haiku-5-5"],
    ]);
  });
});

describe("Automático and the facts of now", () => {
  const auto = (v: View, providers: string[] = [], apiModel: string | null = "claude-sonnet-5-5") =>
    autoOption(t, "pt-BR", v, "u1", keys(providers), apiModel, MODELS);

  test("Automático stays on the account the agent thinks with", () => {
    const a = auto(view());
    expect([a?.tile.key, a?.account?.id, a?.model.value, a?.current]).toEqual(["claude", "claude-max", AUTO, false]);
    expect(auto(view({ model: AUTO, effectiveModel: AUTO }))?.current).toBe(true);
  });

  test("on a key: the key's own Automático", () => {
    const a = auto(view({ brain: "model", account: null, accounts: [] }), ["anthropic"], AUTO);
    expect([a?.tile.key, a?.account, a?.model.value, a?.current]).toEqual(["api:anthropic", undefined, AUTO, true]);
  });

  test("Agora: the account by plan and login, the model's effort and context", () => {
    const now = agentNow(
      {
        ...view(),
        accounts: [{ ...MAX, email: "info@farol.example" }, PRO, GEM],
        effort: "high",
        contextTokens: 400_000,
      },
      null,
      MODELS,
    );
    expect(now).toEqual({
      account: {
        mark: "claude_code",
        title: "Claude Max",
        login: "info\u200B@farol.example",
        owner: "Ana",
        mine: true,
      },
      ownSignIn: false,
      keyProvider: null,
      auto: false,
      effort: "high",
      contextTokens: 400_000,
    });
  });

  test("Agora on Automático: the effort is picked per task too; on a key, its maker", () => {
    const now = agentNow(
      { ...view({ model: AUTO, effectiveModel: AUTO }), effort: "medium", contextTokens: null },
      null,
      MODELS,
    );
    expect([now.auto, now.effort, now.contextTokens]).toEqual([true, "auto", null]);
    const key = agentNow(
      { ...view({ brain: "model", account: null, accounts: [] }), effort: null, contextTokens: null },
      "claude-opus-5-5",
      MODELS,
    );
    expect([key.account, key.ownSignIn, key.keyProvider, key.auto, key.effort]).toEqual([
      null,
      false,
      "anthropic",
      false,
      null,
    ]);
  });
});

describe("the accounts' cards", () => {
  test("the title carries the plan once", () => {
    expect(accountCardTitle({ label: "Claude", plan: "max" })).toBe("Claude Max");
    expect(accountCardTitle({ label: "Claude Max", plan: "max" })).toBe("Claude Max");
    expect(accountCardTitle({ label: "GLM Coding", plan: null })).toBe("GLM Coding");
  });

  test("the 5 hours on top, the week under it; a passed reset reads empty", () => {
    const u: PlanUsage = {
      windows: [
        { kind: "seven_day", usedPercent: 41 },
        { kind: "five_hour", usedPercent: 62.4, resetsAt: "2026-11-17T15:00:00Z" },
        { kind: "other", label: "Opus", usedPercent: 99 },
      ],
      source: "probe",
      at,
    };
    expect(accountBars(u, NOW)).toEqual({
      main: { window: "five_hour", used: 62, resetsAt: "2026-11-17T15:00:00Z" },
      week: { window: "seven_day", used: 41 },
    });
    expect(accountBars(u, Date.parse("2026-11-17T16:00:00Z")).main).toEqual({ window: "five_hour", used: 0 });
    // A coding plan with a month only.
    expect(accountBars({ windows: [{ kind: "monthly", usedPercent: 5 }], source: "probe", at }, NOW)).toEqual({
      main: { window: "monthly", used: 5 },
      week: null,
    });
    expect(accountBars(null)).toEqual({ main: null, week: null });
  });

  test("standing: signed out, at the limit, almost from 80%, fine", () => {
    expect(standingOf({ status: "signed_out", usage: usage(10) }, NOW)).toBe("signed_out");
    expect(standingOf({ usage: usage(100) }, NOW)).toBe("limited");
    expect(standingOf({ usage: usage(88) }, NOW)).toBe("almost");
    expect(standingOf({ usage: usage(62) }, NOW)).toBe("ok");
    expect(standingOf({ usage: null }, NOW)).toBe("ok");
  });

  test("cards: the accounts with their owner, then the computers' own sign-ins", () => {
    const cards = accountCards(
      {
        accounts: [{ ...MAX, machineId: "m1", computer: "Mac" }],
        computers: [
          {
            machineId: "m1",
            name: "Mac",
            online: true,
            mine: true,
            canAdd: true,
            keys: true,
            brains: { claude_code: true, codex: true },
            own: { codex: { plan: "plus" } },
          },
        ],
      },
      (kind, plan) => `${kind}:${plan}`,
      NOW,
    );
    expect(cards.map((c) => [c.key, c.mark, c.title, c.owner, c.standing])).toEqual([
      ["claude-max", "claude_code", "Claude Max", "Ana", "ok"],
      ["m1:codex", "codex", "codex:plus", null, "ok"],
    ]);
    // Its computer, and no login where the server sent no email.
    expect(cards.map((c) => [c.login, c.computer])).toEqual([
      [null, "Mac"],
      [null, null],
    ]);
  });

  test("two Claude Max cards are told apart by their own sign-in", () => {
    const one = { ...MAX, email: "ana@estudio.com", machineId: "m1", computer: "Mac" };
    const two = {
      ...MAX,
      id: "claude-max-2",
      label: "Claude 2",
      email: "ana.pessoal@gmail.com",
      machineId: "m1",
      computer: "Mac",
    };
    const theirs = {
      ...MAX,
      id: "x",
      mine: false,
      email: null,
      ownerName: "Bruno Lima",
      machineId: "m1",
      computer: "Mac",
    };
    const cards = accountCards({ accounts: [one, two, theirs], computers: [] }, () => "", NOW);
    expect(cards.map((c) => c.login)).toEqual(["ana\u200B@estudio.com", "ana.\u200Bpessoal\u200B@gmail.com", null]);
  });

  test("the hour a limit renews, as each language says it", () => {
    const local = (h: number, m = 0) => new Date(2026, 10, 17, h, m).toISOString();
    expect(hourWords("pt-BR", local(15))).toBe("15h");
    expect(hourWords("pt-BR", local(9, 5))).toBe("9h05");
    expect(hourWords("en-US", local(15))).toBe("3 PM");
    expect(renewsWhen("pt-BR", { resetsAt: local(15) }, new Date(2026, 10, 17, 12))).toEqual({
      day: null,
      hour: "15h",
    });
    expect(renewsWhen("pt-BR", { resetsAt: local(15) }, new Date(2026, 10, 16, 12))?.day).toBe("ter");
    expect(renewsWhen("pt-BR", {})).toBeNull();
  });
});

describe("who uses what, the reserve and the prices", () => {
  test("the chip names the model in full", () => {
    expect(
      agentModelChip({ model: AUTO, brain: { kind: "claude_code", model: "Opus 5.5" } }, MODELS, "Automático"),
    ).toBe("Claude Opus 5.5");
    expect(agentModelChip({ model: "gpt-6.1-sol", brain: { kind: "model", model: null } }, MODELS, "Auto")).toBe(
      "GPT-6.1 Sol",
    );
    expect(agentModelChip({ model: AUTO, brain: { kind: "model", model: null } }, MODELS, "Automático")).toBe(
      "Automático",
    );
    // Nobody chose it: the word, never a model that answered (which an older server may still send).
    const older = { kind: "antigravity", model: null, answered: "Gemini 4 Hydrogen" };
    expect(agentModelChip({ model: AUTO, brain: older }, MODELS, "Auto")).toBe("Auto");
    const key = { kind: "model", model: null, answered: "Gemini 4 Hydrogen" };
    expect(agentModelChip({ model: AUTO, brain: key }, MODELS, "Auto")).toBe("Auto");
    expect(agentModelChip({ model: AUTO, brain: { kind: "claude_code", model: "auto" } }, MODELS, "Auto")).toBe("Auto");
  });

  test("the stand-in is the first of the person's order that isn't the agent's own account", () => {
    const list = [
      { ...MAX, useOrder: 1 },
      { ...PRO, useOrder: 2 },
      { ...GEM, useOrder: null },
    ];
    expect(standInFor(list, "claude-max")?.id).toBe("chatgpt-pro");
    expect(standInFor(list, "gemini")?.id).toBe("claude-max");
    expect(standInFor([{ ...PRO, useOrder: 1, status: "signed_out" as const }], "x")).toBeNull();
    expect(standInFor([{ ...PRO, useOrder: 1, mine: false }], "x")).toBeNull();
    expect(standInOrderWith(list, "gemini")).toEqual(["gemini", "claude-max", "chatgpt-pro"]);
    expect(standInOrderWith(list, "chatgpt-pro")).toEqual(["chatgpt-pro", "claude-max"]);
  });

  test("a key's prices in reais", () => {
    expect(pricesInReais({ input: 2, output: 10 })).toEqual({ input: "R$ 11", output: "R$ 54" });
    expect(pricesInReais({ input: 0.1, output: 0.5 })).toEqual({ input: "R$ 0,54", output: "R$ 2,70" });
  });
});

test("neither automatic nor sized choices can switch onto a known signed-out login", () => {
  for (const account of ["claude-max", null]) {
    const v = view({
      account,
      ownSignIn: account === null,
      ownSignedOut: ["claude_code"],
      accounts: account ? [{ ...MAX, status: "signed_out" }] : [],
    });
    expect(autoOption(t, "pt-BR", v, "u1", [], null, MODELS)).toBeNull();
    expect(choose(v).options.filter((o) => o.tile.kind === "claude_code")).toEqual([]);
  }
});

test("an own sign-in is prioritized only for its actual brain", () => {
  const v = view({
    brain: "codex",
    account: null,
    ownSignIn: true,
    ownUsage: { claude_code: usage(0) },
    accounts: [MAX],
  });
  const places = intentPlaces(t, v, "u1", [], null, MODELS);
  expect(places.filter((p) => p.tile.key === "claude").map((p) => p.account?.id)).toEqual([MAX.id, null]);
});

test("39dade9f93 231b3d9fcd an OpenCode refusal affects just that key and model, while inactive expires", () => {
  exhaust(
    product(["off", "region", "inactive"] as const, [0, 1799999, 1800000, 3600000], ["opencode", "opencode-go"]),
    ([reason, age, prefix]) => {
      const value = `${prefix}/foo`;
      const models = [model(value, "opencode", 1, "medium"), model("opencode/bar", "opencode", 1, "medium")];
      const v = view({
        brain: "model",
        account: null,
        options: [
          {
            kind: "opencode",
            available: true,
            models: models.map(({ id, label }) => ({ value: id, label })),
            defaultModel: null,
          },
        ],
        accounts: ["a", "b"].map((id) =>
          account(id, "opencode", {
            provider: "zen",
            usage: { ...usage(10), models: id === "a" ? { [value]: { at, [reason]: true } } : {} },
          }),
        ),
      });
      const menu = intentMenu(t, "en", v, "u1", [], null, models, NOW + age);
      const visible = (id: string, name: string) =>
        menu.options.some((o) => o.account?.id === id && o.model.value === name);
      expect(visible("b", value)).toBe(true);
      expect(visible("a", "opencode/bar")).toBe(true);
      expect(visible("a", value)).toBe(reason === "inactive" && age >= 1800000);
    },
  );
});

test("suggestions honor usage and ties, and refresh a manual choice only while available", () => {
  forAll(
    tuple(array(int(0, 4), { min: 2, max: 12 }), pick(["removed", "limited", "renamed", "signed_out"])),
    ([levels, change]) => {
      const accounts = levels.map((level, i) => account(String(i), "claude_code", { usage: usage(level * 20) }));
      const build = (rows: MachineAccount[]) =>
        intentMenu(t, "en", view({ brain: "model", account: null, accounts: rows }), "u1", [], null, MODELS, NOW);
      const menu = build(accounts);
      const first = String(levels.indexOf(Math.min(...levels)));
      expect(menu.picks.map((p) => p.option.account?.id)).toEqual([first, first, first]);
      const moved = menu.options.find((o) => o.tier === "large" && o.account?.id !== first);
      if (!moved) throw Error("missing alternative");
      const ordered = placesFor(menu.options, moved, "smart", NOW);
      expect(ordered[0]).toBe(moved);
      expect(ordered.map((o) => o.account?.id)).toEqual([
        moved.account?.id,
        ...accounts
          .map((a) => a.id)
          .filter((id) => id !== moved.account?.id)
          .sort((a, b) => Number(levels[Number(a)]) - Number(levels[Number(b)])),
      ]);
      const next = build(
        accounts.flatMap((a): MachineAccount[] =>
          a.id !== moved.account?.id
            ? [a]
            : change === "removed"
              ? []
              : [
                  {
                    ...a,
                    label: "Other",
                    usage: usage(change === "limited" ? 100 : 10),
                    status: change === "signed_out" ? "signed_out" : "active",
                  },
                ],
        ),
      );
      const pick = selectedIntent(next, "smart", moved, NOW);
      expect(pick).not.toBe(moved);
      if (change === "renamed") expect(pick?.account?.label).toBe("Other");
      else expect(pick).toBe(next.picks[0]?.option);
    },
  );
});

test("83f5df2492 changing AI and undo keep scope and refresh even on partial failures", async () => {
  const v = { ...view(), effort: "high" as const };
  const chosen = intentMenu(t, "en", v, "u1", keys(["openai"]), null, MODELS, NOW).options.find(
    (o) => o.tile.kind === "model",
  );
  if (!chosen) throw Error("missing API model");
  for (const builtin of [null, "right_hand"] as const) {
    for (const fail of [0, 1, 2, 3, 4]) {
      const qc = new QueryClient();
      const queries = [
        cacheKeys.agentBrain("org", "id"),
        cacheKeys.agents("org"),
        cacheKeys.aiStatus("org"),
        cacheKeys.aiAccounts("org"),
      ];
      const fresh = () => {
        for (const q of queries) qc.setQueryData(q, "fresh");
      };
      const refreshed = () => {
        for (const q of queries) expect(qc.getQueryState(q)?.isInvalidated).toBe(true);
      };
      const calls: unknown[] = [];
      const write = async (...args: unknown[]) => {
        calls.push(args);
        if (calls.length === fail) throw Error("write failed");
      };
      const api = { agents: { setBrain: write, update: write } } as unknown as ApiClient;
      const scope = builtin ? { scope: "workspace" } : {};
      fresh();
      const save = changeAi(api, qc, "org", { id: "id", model: "old", builtin }, v, chosen);
      if (fail === 1 || fail === 2) await expect(save).rejects.toThrow("write failed");
      else {
        const undo = await save;
        refreshed();
        fresh();
        if (fail) await expect(undo()).rejects.toThrow("write failed");
        else await undo();
      }
      refreshed();
      expect(calls).toEqual(
        [
          ["org", "id", { brain: "model", ...scope }],
          ["org", "id", { model: chosen.model.value }],
          ["org", "id", { brain: v.brain, account: v.account, model: v.model, effort: v.effort, ...scope }],
          ["org", "id", { model: "old" }],
        ].slice(0, fail || 4),
      );
      qc.clear();
    }
  }
});

test("a4e1529d6b 01fdab6083 a checked or rejected model never leaks to another sign-in", () => {
  forAll(tuple(int(3, 10), int(0, 9), pick(["opus", "haiku", "sonnet"])), ([count, index, value]) => {
    const accounts = Array.from({ length: count }, (_, i) => account(String(i), "claude_code"));
    const current = String(index % count);
    const v = view({
      account: current,
      accounts,
      model: value,
      effectiveModel: value,
      ownSignIn: true,
      ownUsage: { claude_code: usage(1) },
      ownSignedOut: ["claude_code"],
      lackedModels: ["claude-opus-5-5"],
    });
    const menu = intentMenu(t, "en", v, "u1", keys(["anthropic"]), "auto", MODELS, NOW);
    const direct = menu.options.filter((o) => o.tile.kind === "claude_code");
    expect(direct).toHaveLength(3 * count);
    expect(direct.every((o) => o.account?.id)).toBe(true);
    expect(direct.filter((o) => o.model.checked).map((o) => [o.account?.id, o.model.value])).toEqual([
      [current, value],
    ]);
    expect(menu.options.some((o) => o.model.value === "claude-opus-5-5")).toBe(false);
    expect(menu.picks.every((p) => p.option.account?.id === current)).toBe(true);
  });
});
