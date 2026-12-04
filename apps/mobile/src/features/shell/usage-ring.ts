import type { PlanAccountUsage } from "@dougbot/client";
import { brandOf } from "@dougbot/client/lib/plan-usage";
import { type PlanLevel, planLevel, planState, planWindows } from "@dougbot/ui/plan-state";
import type { Scheme } from "@/ui/palette";

/** Pure selection and concentric-ring arc geometry for `HeaderUsageRing`. */

export interface HeaderUsageSummary {
  markId: string;
  brand: string;
  outerPercent: number;
  innerPercent: number | null;
  level: PlanLevel;
}

export interface UsageRingWords {
  a11y: (brand: string, percent: number) => string;
}

const WORDS: Record<"pt" | "en", UsageRingWords> = {
  pt: { a11y: (brand, percent) => `Uso de IA: ${brand}, ${percent}%` },
  en: { a11y: (brand, percent) => `AI usage: ${brand}, ${percent}%` },
};

export function usageRingWords(lang: string | undefined): UsageRingWords {
  return lang?.toLowerCase().startsWith("pt") ? WORDS.pt : WORDS.en;
}

function clampPercent(v: number): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(100, v));
}

const LEVEL_RANK: Record<PlanLevel, number> = {
  ok: 0,
  almost: 1,
  critical: 2,
  limited: 3,
};

/**
 * Picks the tightest signed-in AI plan account with active usage windows and returns its primary + optional
 * secondary window percentages for concentric rings. Returns `null` when no usage data is present.
 */
export function selectHeaderUsage(accounts: readonly PlanAccountUsage[], now = Date.now()): HeaderUsageSummary | null {
  let best: { summary: HeaderUsageSummary; rank: number } | null = null;

  for (const account of accounts) {
    if (account.signedOut || !account.usage) continue;
    const windows = planWindows(account.usage, now);
    if (windows.length === 0) continue;

    const first = windows[0];
    if (!first) continue;
    const outerPercent = clampPercent(first.used);
    const second = windows.length > 1 ? windows[1] : undefined;
    const innerPercent = second ? clampPercent(second.used) : null;

    const st = planState(account.usage, now);
    const level = planLevel(outerPercent, st.state === "limited");
    const rank = LEVEL_RANK[level];
    const summary: HeaderUsageSummary = {
      markId: account.provider ?? account.kind,
      brand: brandOf(account),
      outerPercent,
      innerPercent,
      level,
    };

    if (!best || rank > best.rank || (rank === best.rank && summary.outerPercent > best.summary.outerPercent)) {
      best = { summary, rank };
    }
  }

  return best?.summary ?? null;
}

export function ringStrokeDashoffset(percent: number, radius: number): { circumference: number; dashOffset: number } {
  const r = typeof radius === "number" && Number.isFinite(radius) && radius > 0 ? radius : 1;
  const pct = clampPercent(percent);
  const circumference = 2 * Math.PI * r;
  const dashOffset = circumference * (1 - pct / 100);
  return { circumference, dashOffset };
}

export function ringToneColor(level: PlanLevel, scheme: Scheme): string {
  const dark = scheme === "dark";
  if (level === "limited" || level === "critical") return dark ? "#FF5A5F" : "#DC2626";
  if (level === "almost") return dark ? "#F59E0B" : "#B45309";
  return dark ? "#9CFA05" : "#4A8C00";
}
