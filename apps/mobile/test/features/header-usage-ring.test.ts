import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RailAiRow } from "@dougbot/client/lib/rail-usage";
import { ringToneColor, USAGE_DOT_SIZE, usageButtonLabel } from "../../src/features/shell/usage-ring";
import { translator } from "./fixtures";

const src = (rel: string) => readFileSync(join(import.meta.dir, "../../src", rel), "utf8");
const NOW = Date.parse("2026-12-04T18:00:00Z");

describe("HeaderUsageRing usage icon button, corner dot, and Liquid Glass plate invariants", () => {
  test("renders the chart usage icon inside IconButton plate instead of a provider logo or concentric SVG ring", () => {
    const source = src("features/shell/HeaderUsageRing.tsx");
    expect(source).toContain(
      '<IconButton plate icon="chart" label={label} onPress={() => router.push("/usage-sheet")} />',
    );
    expect(source).not.toContain("<ProviderLogo");
    expect(source).not.toContain("<Svg");
    expect(source).not.toContain("boxShadow");
    expect(source).not.toContain("BlurView");
    expect(source).not.toMatch(/\bhaptics\b/);
    expect(source).toContain('level !== "ok"');
    expect(USAGE_DOT_SIZE).toBe(10);
  });

  test("matches NoticesButton 40 pt IconButton geometry without overlapping hitSlop", () => {
    const iconButton = src("ui/IconButton.tsx");
    expect(iconButton).toContain("export const ICON_BUTTON_SIZE = 40;");
    expect(iconButton).toContain("to={0.9}");
    expect(iconButton).toContain("<Glass");

    const tabScreen = src("features/shell/TabScreen.tsx");
    const rightMatch = /right:\s*\{[^}]*\bgap:\s*(\d+)/.exec(tabScreen);
    expect(rightMatch).not.toBeNull();
    const headerGap = Number(rightMatch?.[1]);

    const hitSlopMatch = /hitSlop=\{small \? [^:]+ : (\d+)\}/.exec(iconButton);
    expect(hitSlopMatch).not.toBeNull();
    const buttonHitSlop = Number(hitSlopMatch?.[1]);

    // Adjacent IconButtons meet cleanly at the gap midpoint with zero overlap.
    expect(buttonHitSlop + buttonHitSlop).toBeLessThanOrEqual(headerGap);
  });

  test("formats accessible label with all connected AIs, API spend fallback, or plain usage title", async () => {
    const t = await translator("pt-BR");
    const rows: RailAiRow[] = [
      {
        key: "c1",
        logo: "claude_code",
        provider: "claude_code",
        name: "Claude Ultra",
        plan: "ultra",
        usage: {
          source: "turn",
          at: new Date(NOW).toISOString(),
          windows: [{ kind: "five_hour", usedPercent: 40, resetsAt: new Date(NOW + 90 * 60_000).toISOString() }],
        },
        apiKey: false,
      },
      {
        key: "key:k1",
        logo: "deepseek",
        provider: "deepseek",
        name: "DeepSeek",
        plan: null,
        usage: null,
        apiKey: true,
      },
    ];

    const withRows = usageButtonLabel(t, "pt-BR", { rows, apiSummary: null, now: NOW });
    expect(withRows).toContain("Claude Ultra");
    expect(withRows).toContain("60% restante");
    expect(withRows).toContain("DeepSeek");
    expect(withRows).toContain("Sem dados de uso");

    const apiOnly = usageButtonLabel(t, "pt-BR", {
      rows: [],
      apiSummary: { tokens: 1000, maxBudgetPercent: 42, agentCount: 1 },
      now: NOW,
    });
    expect(apiOnly).toContain("API do workspace");

    const creditsOnly = usageButtonLabel(t, "pt-BR", { rows: [], apiSummary: null, now: NOW });
    expect(creditsOnly).toBe("Uso");
  });

  test("maps status dot colors cleanly in dark and light themes", () => {
    expect(ringToneColor("ok", "dark")).toBe("#9CFA05");
    expect(ringToneColor("almost", "dark")).toBe("#F59E0B");
    expect(ringToneColor("critical", "dark")).toBe("#FF5A5F");
    expect(ringToneColor("limited", "light")).toBe("#DC2626");
  });
});
