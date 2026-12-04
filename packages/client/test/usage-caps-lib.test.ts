import { describe, expect, test } from "bun:test";
import type { TFunction } from "i18next";
import type { AppNotification, UsageCapState } from "../src/api/types";
import {
  capFormFromLimits,
  capLevelOf,
  capPeriodLabel,
  capProgressLine,
  capsShowMoney,
  capTotalsSummary,
  parseCapForm,
  sameCapForm,
  usageCapNoticeLine,
} from "../src/lib/usage-caps";

const t = ((key: string, opts?: Record<string, unknown>) =>
  opts ? `${key}:${JSON.stringify(opts)}` : key) as unknown as TFunction;

describe("usage-caps client helpers", () => {
  test("dollars show only to who sees money, where work uses the API or a dollar cap is already set", () => {
    expect(capsShowMoney(true, true, {}, [])).toBe(true);
    expect(capsShowMoney(true, false, { dailyTokens: 10 }, [{ unit: "tokens" }])).toBe(false);
    expect(capsShowMoney(true, false, { monthlyUsd: 5 }, [])).toBe(true);
    expect(capsShowMoney(true, false, undefined, [{ unit: "usd" }])).toBe(true);
    expect(capsShowMoney(false, true, { monthlyUsd: 5 }, [{ unit: "usd" }])).toBe(false);
  });

  test("parses cap form values, enforces integer tokens, and hides/preserves money without view_usage", () => {
    const form = capFormFromLimits({ dailyUsd: 10.5, dailyTokens: 25000 });
    expect(form).toEqual({ dailyUsd: "10.5", monthlyUsd: "", dailyTokens: "25000", monthlyTokens: "" });
    expect(sameCapForm(form, { ...form })).toBe(true);

    expect(parseCapForm({ ...form, dailyTokens: "12.5" }, true)).toEqual({
      valid: false,
      limits: { dailyUsd: 10.5 },
      invalidFields: { dailyTokens: true },
    });

    expect(
      parseCapForm({ dailyUsd: "99", monthlyUsd: "", dailyTokens: "50000", monthlyTokens: "0" }, false, {
        dailyUsd: 10.5,
      }),
    ).toEqual({
      valid: true,
      limits: { dailyUsd: 10.5, dailyTokens: 50000 },
      invalidFields: {},
    });
  });

  test("formats meters, levels, totals, and notice lines without leaking money to members", () => {
    const usdState: UsageCapState = {
      id: "workspace:dailyUsd",
      scope: "workspace",
      agentId: null,
      period: "day",
      periodKey: "2026-12-04",
      unit: "usd",
      used: 8.5,
      limit: 10,
      percent: 85,
      warn: true,
      reached: false,
      resetsAt: "2026-12-05T00:00:00.000Z",
    };
    expect(capLevelOf(usdState)).toBe("almost");
    expect(capLevelOf({ warn: true, reached: true })).toBe("limited");
    expect(capLevelOf({ warn: false, reached: false })).toBe("ok");

    expect(capPeriodLabel(t, "day", "usd")).toBe("usageCaps.periodDailyUsd");
    expect(capProgressLine(t, "en", usdState, true)).toBe("$8.50 / $10.00 · 85%");
    expect(capProgressLine(t, "en", usdState, false)).toBe("85%");

    const summaryWithMoney = capTotalsSummary(
      t,
      "en",
      { today: { usd: 4, tokens: 1200 }, month: { usd: 18, tokens: 34000 } },
      true,
    );
    expect(summaryWithMoney.today).toContain("$4.00");
    const summaryNoMoney = capTotalsSummary(t, "en", { today: { tokens: 1200 }, month: { tokens: 34000 } }, false);
    expect(summaryNoMoney.today).not.toContain("$");

    const notice = {
      latest: {
        reason: "workspace_day_usd",
        limitUsd: 10,
        expiresAt: "2026-12-05T00:00:00.000Z",
      },
    } as Pick<AppNotification, "latest">;
    expect(usageCapNoticeLine(t, "en", notice)).toContain("$10.00");
    expect(usageCapNoticeLine(t, "en", notice)).toContain("usageCaps.periodDailyUsd");
    expect(usageCapNoticeLine(t, "en", notice)).toContain("usageCaps.notice.resets");
  });
});
