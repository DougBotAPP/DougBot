import { describe, expect, test } from "bun:test";
import type { AiAccounts, Credential, OrgPlanUsage, PlanAccountUsage, PlanUsage } from "@dougbot/client";
import type { TFunction } from "i18next";
import {
  apiBudgetLevel,
  apiSpendSummary,
  buildRailUsageRows,
  paceOf,
  type RailAiRow,
  worstRowLevel,
} from "../src/components/lab/rail-usage-model";

const t = ((key: string, o?: Record<string, string>) =>
  o?.computer ? `${key}:${o.computer}` : key) as unknown as TFunction;

const NOW = Date.parse("2026-12-01T12:00:00.000Z");
const LATER = "2026-12-01T14:30:00.000Z";
const WEEK_LATER = "2026-12-05T00:00:00.000Z";
const PAST = "2026-12-01T11:00:00.000Z";

const makeUsage = (windows: PlanUsage["windows"], extra: Partial<PlanUsage> = {}): PlanUsage => ({
  source: "turn",
  at: "2026-12-01T11:55:00.000Z",
  windows,
  ...extra,
});

const makePartsUsage = (
  windows: PlanUsage["windows"],
  extra: Partial<PlanAccountUsage["usage"] & object> = {},
): NonNullable<PlanAccountUsage["usage"]> => ({
  source: "turn",
  at: "2026-12-01T11:55:00.000Z",
  windows: windows.map((w) => ({ ...w, agents: [] })),
  ...extra,
});

const makeAccount = (over: Partial<PlanAccountUsage> = {}): PlanAccountUsage => ({
  key: "acct-1",
  accountId: "acct-1",
  machineId: "m1",
  machineName: "MacBook",
  kind: "claude_code",
  provider: "claude_code",
  plan: "team",
  label: "Claude Team",
  email: "ana@acme.com",
  ownerName: "Ana",
  mine: true,
  serves: "everyone",
  signedOut: false,
  usage: makePartsUsage([
    { kind: "five_hour", usedPercent: 30, resetsAt: LATER },
    { kind: "seven_day", usedPercent: 55, resetsAt: WEEK_LATER },
  ]),
  monthTokens: 120_000,
  equivalentUsd: 14.5,
  agents: [],
  ...over,
});

const makeRow = (key: string, logo: string, windows: PlanUsage["windows"], limited = false): RailAiRow => ({
  key,
  logo,
  provider: logo,
  name: key,
  plan: "pro",
  usage: makeUsage(windows, { limited }),
  apiKey: false,
});

describe("rail-usage-model", () => {
  test("buildRailUsageRows merges planUsage, deduplicates personal accounts, and lists API keys last", () => {
    const planAccount = makeAccount({
      key: "acct_1",
      accountId: "acct_1",
      kind: "claude_code",
      provider: "claude_code",
      label: "Claude Team",
    });
    const ownUsage = makeUsage([{ kind: "five_hour", usedPercent: 10, resetsAt: LATER }]);
    const ownInPlanUsage = makeAccount({
      key: "m1:codex",
      accountId: null,
      kind: "codex",
      provider: "codex",
      label: null,
      plan: "plus",
      usage: makePartsUsage([{ kind: "five_hour", usedPercent: 10, resetsAt: LATER }]),
    });
    const planUsage: OrgPlanUsage = {
      month: "2026-12",
      money: false,
      accounts: [planAccount, ownInPlanUsage],
      api: [],
    };
    const mine: AiAccounts = {
      computers: [
        {
          machineId: "m1",
          name: "MacBook",
          online: true,
          mine: true,
          canAdd: true,
          keys: true,
          brains: { claude_code: true, codex: true },
          own: {
            codex: { plan: "plus", usage: ownUsage },
          },
        },
      ],
      accounts: [
        {
          id: "acct_1",
          kind: "claude_code",
          label: "Claude Team",
          email: "ana@acme.com",
          plan: "team",
          status: "active",
          ownerId: "u1",
          ownerName: "Ana",
          mine: true,
          usedBy: ["Doug"],
          usage: planAccount.usage,
          provider: null,
          keyHint: null,
          machineId: "m1",
          computer: "MacBook",
        },
        {
          id: "acct_extra",
          kind: "antigravity",
          label: "Antigravity Personal",
          email: "ana@acme.com",
          plan: "pro",
          status: "active",
          ownerId: "u1",
          ownerName: "Ana",
          mine: true,
          usedBy: ["Atlas"],
          usage: makeUsage([{ kind: "other", label: "Claude and GPT models · 5h", usedPercent: 42, resetsAt: LATER }]),
          provider: "antigravity",
          keyHint: null,
          machineId: "m1",
          computer: "MacBook",
        },
      ],
    };
    const credentials: Credential[] = [
      {
        id: "cred-1",
        provider: "deepseek",
        label: "DeepSeek",
        keyHint: "9999",
        createdAt: "2026-12-01T00:00:00.000Z",
        revokedAt: null,
      },
    ];

    const built = buildRailUsageRows({
      t,
      planUsage,
      mine,
      agents: [
        {
          name: "Atlas",
          ownerUserId: "u1",
          brain: { kind: "antigravity", model: "Claude", account: "Antigravity Personal" },
        },
      ],
      meUserId: "u1",
      credentials,
    });

    expect(built.map((r) => r.key)).toEqual(["acct_1", "m1:codex", "acct_extra", "key:cred-1"]);
  });

  test("worstRowLevel is the tightest account's, a window already renewed counting as free", () => {
    const roomy = makeRow("claude-roomy", "claude_code", [{ kind: "five_hour", usedPercent: 10, resetsAt: LATER }]);
    const almost = makeRow("codex", "codex", [{ kind: "seven_day", usedPercent: 80, resetsAt: WEEK_LATER }]);
    const group = makeRow("ag", "antigravity", [
      { kind: "other", label: "Claude and GPT models · 5h", usedPercent: 95, resetsAt: LATER },
    ]);
    const full = makeRow("claude-full", "anthropic", [{ kind: "five_hour", usedPercent: 100, resetsAt: LATER }]);
    const renewed = makeRow("expired", "codex", [{ kind: "five_hour", usedPercent: 100, resetsAt: PAST }]);
    expect(worstRowLevel([], NOW)).toBe("ok");
    expect(worstRowLevel([roomy, renewed], NOW)).toBe("ok");
    expect(worstRowLevel([roomy, almost], NOW)).toBe("almost");
    expect(worstRowLevel([group, almost], NOW)).toBe("critical");
    expect(worstRowLevel([almost, full, roomy], NOW)).toBe("limited");
  });

  test("paceOf is the share of the window still to come", () => {
    expect(paceOf({ kind: "five_hour", resetsAt: LATER }, NOW)).toBeCloseTo(50, 5);
    expect(
      paceOf({ kind: "other", label: "Claude and GPT models · 7d", resetsAt: "2026-12-05T00:00:00.000Z" }, NOW),
    ).toBeCloseTo(50, 5);
    expect(paceOf({ kind: "five_hour", resetsAt: PAST }, NOW)).toBeNull();
  });

  test("apiSpendSummary hides costs when money is false, includes them when true, and maps budget levels", () => {
    const baseApi = [
      {
        agentId: "a1",
        name: "Atlas",
        model: "Claude",
        tokens: 600_000,
        budgetPercent: 25,
        costUsd: 4.5,
        budgetUsd: 20,
      },
      { agentId: "a2", name: "Nova", model: "GPT", tokens: 500_000, budgetPercent: 92, costUsd: 18.4, budgetUsd: 20 },
    ];
    const hiddenMoney = apiSpendSummary({ month: "2026-12", money: false, accounts: [], api: baseApi });
    expect(hiddenMoney).toEqual({ tokens: 1_100_000, maxBudgetPercent: 92, agentCount: 2 });
    expect(apiBudgetLevel(hiddenMoney)).toBe("critical");

    const withMoney = apiSpendSummary({ month: "2026-12", money: true, accounts: [], api: baseApi });
    expect(withMoney).toEqual({
      tokens: 1_100_000,
      maxBudgetPercent: 92,
      agentCount: 2,
      costUsd: 22.9,
      budgetUsd: 40,
    });
    expect(apiBudgetLevel(null)).toBe("ok");
  });
});
