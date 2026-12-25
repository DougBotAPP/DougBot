import { expect, test } from "bun:test";
import type { TFunction } from "i18next";
import { waitsForComputer } from "../src/lib/machine-outages";
import { serverBody } from "../src/lib/message-body";
import { modelLimitText, modelStandInKey, modelStandInText, usageWhen } from "../src/lib/plan-usage";
import { accountMovedText, chainWaitText, planLimitNote, usageCheckedText, usageWaitFix } from "../src/lib/usage-pause";

/** Says the key and its values, so a test reads which words were picked. */
const t = ((key: string, values: Record<string, unknown> = {}) => {
  const { defaultValue: _, ...rest } = values;
  return `${key} ${JSON.stringify(rest)}`;
}) as unknown as TFunction;

test("the cap note translates the binding window and keeps the configured percentage", () => {
  const meta = { bodyCode: "plan_ceiling_wait", bodyParams: { plan: "Claude", percent: "80", window: "seven_day" } };
  expect(planLimitNote(meta)).toBe(true);
  expect(serverBody(t, "fallback", meta, "en")).toContain("usageCard.window.seven_day");
  expect(serverBody(t, "fallback", meta, "en")).toContain('"percent":"80"');
});

test("a note about a plan's limit or the budget says when, in the reader's zone", () => {
  const now = new Date();
  const soon = new Date(now.getTime() + 60_000).toISOString();
  const body = serverBody(
    t,
    "fallback",
    { bodyCode: "plan_limit_cut", bodyParams: { plan: "Claude" }, usageWait: { code: "plan_limit", resetsAt: soon } },
    "en",
  );
  expect(body.startsWith("chat.body.plan_limit_cut ")).toBe(true);
  expect(body).toContain('"plan":"Claude"');
  expect(body).toContain("chat.usageWhen.");
  // Not known: the note's own words, with no time.
  expect(serverBody(t, "x", { bodyCode: "plan_limit_wait_unknown", bodyParams: { plan: "Kimi" } }, "en")).toBe(
    'chat.body.plan_limit_wait_unknown {"plan":"Kimi","when":""}',
  );
  // A key's spent quota (naming no model) says when it renews too, in the reader's time.
  const quota = serverBody(
    t,
    "x",
    { bodyCode: "provider_wait_daily_quota_key", bodyParams: { provider: "Gemini", until: soon } },
    "en",
  );
  expect(quota.startsWith("chat.body.provider_wait_daily_quota_key ")).toBe(true);
  expect(quota).toContain("chat.usageWhen.");
  // An older note about the limit, sent as the computer being unavailable, says the plan's words.
  expect(
    serverBody(t, "x", {
      bodyCode: "brain_unavailable",
      bodyParams: { brain: "Codex" },
      brainUnavailable: { code: "plan_limit" },
    }),
  ).toBe('chat.body.plan_limit_wait_unknown {"plan":"ChatGPT"}');
});

test("usageWhen: the time today, the weekday this week, else the date", () => {
  // In the reader's zone, whatever the machine's: the same day and hour wherever the test runs.
  const local = (month: number, day: number, hour: number, minute = 0) => new Date(2026, month - 1, day, hour, minute);
  const now = local(11, 4, 12);
  expect(usageWhen(t, "en", local(11, 4, 15, 40).toISOString(), now)).toStartWith("chat.usageWhen.at");
  expect(usageWhen(t, "pt-BR", local(11, 6, 13).toISOString(), now)).toStartWith("chat.usageWhen.on");
  expect(usageWhen(t, "pt-BR", local(11, 6, 13).toISOString(), now)).not.toContain("-feira");
  expect(usageWhen(t, "pt-BR", local(12, 1, 12).toISOString(), now)).toContain("1º de dezembro");
});

test("a plan's limit never becomes the waiting card that says the computer is back", () => {
  expect(waitsForComputer({ machineId: "m1", code: "machine_offline" })).toBe(true);
  expect(waitsForComputer({ machineId: "m1", code: "plan_limit" })).toBe(false);
  expect(waitsForComputer({ machineId: "m1", code: "busy" })).toBe(false);
  expect(waitsForComputer({ machineId: null, code: "machine_offline" })).toBe(false);
});

test("a catch-up skipped as already handled says why in place of its promise, and who asked for an answer anyway", () => {
  const usageWait = {
    code: "plan_limit",
    runId: "r1",
    ended: true,
    closed: { reason: "solved", who: { name: "Nina" }, askers: ["u1"], at: new Date().toISOString() },
  };
  const meta = { bodyCode: "plan_limit_wait", bodyParams: { plan: "Claude" }, usageWait };
  expect(serverBody(t, "x", meta, "en")).toBe('chat.body.usage_wait_closed_solved {"name":"Nina"}');
  expect(
    serverBody(t, "x", { ...meta, usageWait: { ...usageWait, continuedByUserId: "u1", continuedByName: "Ana" } }, "en"),
  ).toBe('chat.body.usage_wait_closed_solved {"name":"Nina"}\n\n_chat.body.usage_wait_anyway {"name":"Ana"}_');
  // A reason the app doesn't know: the note keeps its own words.
  const odd = { ...meta, usageWait: { ...usageWait, closed: { reason: "weird" } } };
  expect(serverBody(t, "x", odd, "en").startsWith("chat.body.plan_limit_wait ")).toBe(true);
});

test("a model's own limit: the note names the model and the way out, the brain card says it under the plan's meters", () => {
  const now = new Date("2026-11-04T12:00:00Z");
  const until = "2026-11-05T05:44:00.000Z";
  const note = serverBody(
    t,
    "x",
    {
      bodyCode: "plan_model_limit_wait",
      bodyParams: { plan: "OpenCode Go", model: "DeepSeek V4.1 Flash", agent: "Lia" },
      usageWait: { code: "plan_limit", resetsAt: until },
    },
    "en",
  );
  expect(note.startsWith("chat.body.plan_model_limit_wait ")).toBe(true);
  expect(note).toContain('"model":"DeepSeek V4.1 Flash","agent":"Lia"');
  expect(serverBody(t, "x", { bodyCode: "plan_model_region_wait", bodyParams: { model: "DeepSeek V4.1 Flash" } })).toBe(
    'chat.body.plan_model_region_wait {"model":"DeepSeek V4.1 Flash","when":""}',
  );
  const at = now.toISOString();
  const models = { "deepseek-v4.1-flash": { at, until } };
  const usage = { models };
  expect(modelLimitText(t, "en", usage, "opencode", "deepseek-v4.1-flash", now)).toStartWith("brain.modelLimit ");
  expect(modelLimitText(t, "en", usage, "opencode", "glm-5.3", now)).toBeNull();
  // Only a plan whose models have their own limits, and only while the limit holds.
  expect(modelLimitText(t, "en", usage, "zai", "deepseek-v4.1-flash", now)).toBeNull();
  expect(modelLimitText(t, "en", usage, "opencode", "deepseek-v4.1-flash", new Date(until))).toBeNull();
  const region = { models: { "deepseek-v4.1-flash": { at, region: true as const } } };
  expect(modelLimitText(t, "en", region, "opencode", "deepseek-v4.1-flash", now)).toBe(
    'brain.modelRegion {"model":"DeepSeek V4.1 Flash 1214"}',
  );
  // The region holds until something changes: the key, the model chosen again, a turn on it going through.
  expect(modelLimitText(t, "en", region, "opencode", "deepseek-v4.1-flash", new Date(now.getTime() + 86_400_000))).toBe(
    'brain.modelRegion {"model":"DeepSeek V4.1 Flash 1214"}',
  );
  // Refused for the key: the model or the account switched off in OpenCode.
  const off = { models: { "minimax-m3": { at, off: true as const } } };
  expect(modelLimitText(t, "en", off, "opencode", "sonnet", now)).toBe('brain.modelOff {"model":"MiniMax M3"}');
  expect(
    serverBody(t, "x", { bodyCode: "plan_model_off_wait", bodyParams: { model: "MiniMax M3", agent: "Lia" } }),
  ).toBe('chat.body.plan_model_off_wait {"model":"MiniMax M3","agent":"Lia","when":""}');
  // No active Go subscription on the key's account: the account's words, and no other model offered.
  const inactive = { models: { "minimax-m3": { at, inactive: true as const } } };
  expect(modelLimitText(t, "en", inactive, "opencode", "sonnet", now)).toBe("brain.planInactive {}");
  expect(serverBody(t, "x", { bodyCode: "plan_inactive_wait", bodyParams: { model: "MiniMax M3" } })).toBe(
    'chat.body.plan_inactive_wait {"model":"MiniMax M3","when":""}',
  );
  expect(usageWaitFix({ bodyCode: "plan_inactive_wait" }, { admin: true, owner: true })).toBeNull();
  // A fixed model the key lacks: the line under the reply names the person's pick and the one that answered.
  const fixed = { modelStandIn: { plan: "Gemini", from: "Gemini 4 Argon", to: "Gemini 4 Hydrogen" } };
  expect(modelStandInText(t, fixed)).toBe(
    'chat.modelStandIn.text {"plan":"Gemini","from":"Gemini 4 Argon","to":"Gemini 4 Hydrogen"}',
  );
  expect(modelStandInText(t, { modelStandIn: { plan: "x", from: 1, to: "y" } })).toBeNull();
  // One of OpenCode's free models at its limit: both free models are named.
  const free = { modelStandIn: { plan: "OpenCode", from: "Flint 40B Free", to: "MiMo V2.6 Flash Free", free: true } };
  expect(modelStandInText(t, free)).toBe(
    'chat.modelStandIn.free {"plan":"OpenCode","from":"Flint 40B Free","to":"MiMo V2.6 Flash Free"}',
  );
  expect(modelStandInKey(free)).toBeNull();
  expect(modelStandInText(t, {})).toBeNull();
  // A computer's "Automático" gave way: neither model is named, on a new reply or an older one that stored them.
  const auto = { auto: true, plan: "OpenCode Go", model: "glm-5.3", machineId: "m1", account: "a1" };
  const older = { plan: "OpenCode Go", from: "MiniMax M3", to: "GLM-5.3", model: "glm-5.3", machineId: "m1" };
  for (const modelStandIn of [auto, older])
    expect(modelStandInText(t, { modelStandIn })).toBe('chat.modelStandIn.auto {"plan":"OpenCode Go"}');
  // Its key, for "use the one that answered for all": only where it says which computer and account it ran on.
  expect(modelStandInKey(fixed)).toBeNull();
  expect(modelStandInKey({ modelStandIn: auto })).toEqual({ machineId: "m1", account: "a1", model: "glm-5.3" });
});

test("a wait's way out: another model or another AI for its owner or an admin, a higher budget for an admin", () => {
  const anyone = { admin: false, owner: false };
  const owner = { admin: false, owner: true };
  const admin = { admin: true, owner: false };
  for (const bodyCode of [
    "plan_model_limit_wait",
    "plan_model_limit_wait_unknown",
    "plan_model_region_wait",
    "plan_model_off_wait",
  ]) {
    expect(usageWaitFix({ bodyCode }, owner)).toBe("changeModel");
    expect(usageWaitFix({ bodyCode }, admin)).toBe("changeModel");
    expect(usageWaitFix({ bodyCode }, anyone)).toBeNull();
  }
  expect(usageWaitFix({ bodyCode: "budget_wait" }, admin)).toBe("raiseBudget");
  expect(usageWaitFix({ bodyCode: "budget_wait" }, owner)).toBeNull();
  // A whole plan at its limit: "Trocar IA" for whoever may change the agent's AI, on every note of that wait.
  for (const bodyCode of ["plan_limit_wait", "plan_limit_wait_unknown", "plan_limit_all_wait", "plan_limit_cut"]) {
    expect(usageWaitFix({ bodyCode }, owner)).toBe("changeAi");
    expect(usageWaitFix({ bodyCode }, admin)).toBe("changeAi");
    expect(usageWaitFix({ bodyCode }, anyone)).toBeNull();
  }
});

test("a plan limit's note says when the plan was last checked; no other note does", () => {
  const now = Date.parse("2030-01-01T12:00:00.000Z");
  const four = new Date(now - 4 * 60_000).toISOString();
  expect(usageCheckedText(t, { bodyCode: "plan_limit_wait" }, four, now)).toBe(
    'usageCard.checked {"when":"format.minutesAgo {\\"count\\":4}"}',
  );
  expect(usageCheckedText(t, { bodyCode: "plan_model_off_wait" }, four, now)).toBeNull();
  expect(usageCheckedText(t, { bodyCode: "plan_limit_wait" }, null, now)).toBeNull();
  expect(planLimitNote({ bodyCode: "plan_limit_cut_unknown" })).toBe(true);
  expect(planLimitNote({ bodyCode: "budget_wait" })).toBe(false);
});

test("every account of the order at its limit: how many and when the first resets, as a plan limit's note", () => {
  const soon = new Date(Date.now() + 60_000).toISOString();
  const body = serverBody(
    t,
    "fallback",
    {
      bodyCode: "plan_limit_all_wait",
      bodyParams: { plan: "Claude", accounts: "3" },
      usageWait: { code: "plan_limit", resetsAt: soon },
    },
    "en",
  );
  expect(body.startsWith("chat.body.plan_limit_all_wait ")).toBe(true);
  expect(body).toContain('"accounts":"3"');
  expect(body).toContain("chat.usageWhen.");
  expect(planLimitNote({ bodyCode: "plan_limit_all_wait_unknown" })).toBe(true);
  // The line of a move says which accounts, in the reader's words.
  expect(serverBody(t, "x", { bodyCode: "plan_account_moved", bodyParams: { from: "Trabalho", to: "Pessoal" } })).toBe(
    'chat.body.plan_account_moved {"from":"Trabalho","to":"Pessoal"}',
  );
});

test("an agent's line with every account of the order at its limit: the note's words, with when the first resets", () => {
  const now = new Date();
  const soon = new Date(now.getTime() + 60_000).toISOString();
  const all = chainWaitText(t, "en", { plan: "Claude", resetsAt: soon, chain: 3 }, now);
  expect(all?.startsWith('chat.body.plan_limit_all_wait {"accounts":"3","plan":"Claude","when":"chat.usageWhen.')).toBe(
    true,
  );
  expect(chainWaitText(t, "en", { plan: "Claude", resetsAt: null, chain: 2 })).toBe(
    'chat.body.plan_limit_all_wait_unknown {"accounts":"2","plan":"Claude"}',
  );
  // One account waiting, or an older server: nothing to say about the order.
  expect(chainWaitText(t, "en", { plan: "Claude", resetsAt: soon, chain: null })).toBeNull();
  expect(chainWaitText(t, "en", { plan: "Claude", resetsAt: soon })).toBeNull();
  expect(accountMovedText(t, { from: "Trabalho", to: "Pessoal" })).toBe(
    'chat.body.plan_account_moved {"from":"Trabalho","to":"Pessoal"}',
  );
});
