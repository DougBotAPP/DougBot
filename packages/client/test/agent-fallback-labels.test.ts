import { expect, test } from "bun:test";
import { modelProvider as providerModelProvider } from "@dougbot/providers";
import { customModelId, MODEL_CATALOG } from "@dougbot/providers/catalog";
import type { TFunction } from "i18next";
import type { AgentFallbackSlot, AiAccounts, BrainMachine } from "../src/api/types";
import {
  buildFallbackCandidates,
  draftSlotFromCandidate,
  fallbackPlanDisplay,
  fallbackSlotDisplay,
  fallbackSlotKey,
  fallbackSlotPrimaryKey,
  fallbackToInputs,
  modelProvider,
} from "../src/lib/agent-fallback";

const words: Record<string, string> = {
  "aiAccounts.connect.codex": "ChatGPT",
  "aiAccounts.connect.claude_code": "Claude",
  "brain.picker.ownSignIn": "This computer's account",
};
const t = ((key: string) => words[key] ?? key) as TFunction;
type Login = AiAccounts["accounts"][number];
const login = (id: string, plan: string | null, label = "ChatGPT"): Login => ({
  id,
  plan,
  label,
  kind: "codex",
  machineId: "m",
  computer: "Desktop",
  status: "active",
  email: "private@example.invalid",
  ownerId: "owner",
  ownerName: "Private",
  mine: true,
  usedBy: [],
  usage: null,
  provider: null,
  keyHint: null,
});
const machine: BrainMachine = {
  machineId: "m",
  name: "Desktop",
  online: true,
  options: [{ kind: "codex", available: true, models: [], defaultModel: null }],
};
const build = (aiAccounts: Login[], accounts: Login[] = [], currentSlots: AgentFallbackSlot[] = []) =>
  buildFallbackCandidates(t, {
    view: {
      brain: "model",
      model: null,
      account: null,
      computer: null,
      machines: [machine],
      accounts,
      ownSignIn: true,
    },
    aiAccounts,
    currentSlots,
    models: [],
  });

test("the plan identifies each login, separately from the computer's own sign-in", () => {
  const { plans } = build([login("a", "plus"), login("b", "business")]);
  expect(plans.map((c) => c.label)).toEqual([
    "ChatGPT · Plus",
    "ChatGPT · Business",
    "ChatGPT · This computer's account",
  ]);
  expect(plans.map((c) => c.slot.machineAccountId)).toEqual(["a", "b", null]);
  expect(plans.map((c) => c.description)).toEqual(["Desktop", "Desktop", "Desktop"]);
});

test("keep aliases, avoid repeating an existing plan, and leave unknown tiers unknown", () => {
  const { plans } = build([], [login("a", "plus", "Personal"), login("b", "team", "ChatGPT Team"), login("c", null)]);
  expect(plans.slice(0, 3).map((c) => c.label)).toEqual(["ChatGPT · Personal · Plus", "ChatGPT Team", "ChatGPT"]);
});

test("identical plans stay distinct when one is selected and the account list changes order", () => {
  const a = login("a", "plus");
  const b = login("b", "plus");
  const { plans } = build([b, a]);
  expect(plans.slice(0, 2).map((c) => c.label)).toEqual(["ChatGPT · Plus (2)", "ChatGPT · Plus (1)"]);
  const first = plans[0];
  if (!first) throw new Error("Expected a connected plan");
  const draft = draftSlotFromCandidate(first, 0);
  expect(build([a, b], [], [draft]).plans[0]?.label).toBe("ChatGPT · Plus (1)");
  expect(fallbackToInputs([draft])).toEqual([
    {
      kind: "codex",
      provider: null,
      credentialId: null,
      machineId: "m",
      machineAccountId: "b",
      model: null,
      effort: null,
    },
  ]);
});

test("primary, draft and saved rows resolve the same title even when that login is no longer offered", () => {
  const a = login("a", "plus");
  const candidate = build([a]).plans[0];
  if (!candidate) throw new Error("Expected a connected plan");
  const slot = draftSlotFromCandidate(candidate, 0);
  const { accounts, plans } = build([a], [a], [slot]);
  expect(plans.map((c) => c.slot.machineAccountId)).toEqual([null]);
  expect(fallbackPlanDisplay(t, "codex", "a", accounts).title).toBe("ChatGPT · Plus");
  expect(fallbackSlotDisplay(t, slot, null, accounts).title).toBe(candidate.label);
  expect(fallbackSlotDisplay(t, { ...slot, accountLabel: "Old" }, null, accounts).title).toBe(candidate.label);
  expect(fallbackSlotDisplay(t, slot, null, new Map()).title).toBe("ChatGPT");
});

test("API keys keep their own names and never receive a plan or computer label", () => {
  const display = fallbackSlotDisplay(t, {
    kind: "api",
    provider: "openai",
    credentialLabel: "Test key",
    machineName: null,
    accountLabel: null,
    machineAccountId: null,
  });
  expect(display.title).toBe("OpenAI");
  expect(display.subtitle).toBe("Test key");
});

test("modelProvider matches @dougbot/providers across catalog, custom, OpenRouter and commandcode models", () => {
  const custom1 = customModelId("00000000-0000-0000-0000-000000000001", "llama-3");
  const custom2 = customModelId("00000000-0000-0000-0000-000000000002", "org/model-v2");
  const samples = [
    ...Object.keys(MODEL_CATALOG),
    custom1,
    custom2,
    "custom:not-a-uuid:org/model",
    "z-ai/glm-5.3",
    "~z-ai/glm-latest",
    "anthropic/claude-sonnet-4",
    "openai/gpt-4o",
    "commandcode:anthropic/claude-sonnet",
    "commandcode:unknown-model",
    "auto",
    "unknown-bare-model",
    "",
  ];
  for (const model of samples) {
    expect(modelProvider(model)).toBe(providerModelProvider(model));
  }
  expect(modelProvider(custom1)).toBe("custom");
  expect(modelProvider(custom2)).toBe("custom");
  expect(
    fallbackSlotKey({
      kind: "api",
      provider: null,
      credentialId: "cred-1",
      machineId: null,
      machineAccountId: null,
      model: "z-ai/glm-5.3",
    }),
  ).toBe("api:openrouter:cred-1:z-ai/glm-5.3");
  expect(
    fallbackSlotPrimaryKey(
      { brain: "model", model: null, account: null, computer: null },
      { model: custom2, credentialId: "00000000-0000-0000-0000-000000000002" },
    ),
  ).toBe(`api:custom:00000000-0000-0000-0000-000000000002:${custom2}`);
});
