import { planMeterText } from "@dougbot/client/lib/plan-usage";
import { type ApiSpendSummary, hasModelLimits, leftOf, type RailAiRow, resetIn } from "@dougbot/client/lib/rail-usage";
import { type PlanLevel, planWindows } from "@dougbot/ui/plan-state";
import type { TFunction } from "i18next";
import type { Scheme } from "@/ui/palette";

/** Pure presentation helpers for the header AI usage button (`HeaderUsageRing`). */

/** Corner status dot diameter when any connected AI or API budget runs low. */
export const USAGE_DOT_SIZE = 10;

export function ringToneColor(level: PlanLevel, scheme: Scheme): string {
  const dark = scheme === "dark";
  if (level === "limited" || level === "critical") return dark ? "#FF5A5F" : "#DC2626";
  if (level === "almost") return dark ? "#F59E0B" : "#B45309";
  return dark ? "#9CFA05" : "#4A8C00";
}

/** Accessible label for the header usage icon button, mirroring the web rail's `RailUsage`. */
export function usageButtonLabel(
  t: TFunction,
  locale: string,
  {
    rows,
    apiSummary,
    now = Date.now(),
  }: {
    rows: readonly RailAiRow[];
    apiSummary: ApiSpendSummary | null;
    now?: number;
  },
): string {
  if (rows.length > 0) {
    const text = planMeterText(t, locale, new Date(now));
    const parts: string[] = [];
    for (const r of rows) {
      parts.push(r.name);
      const windows = r.usage ? planWindows(r.usage, now) : null;
      if (windows && windows.length > 0) {
        for (const w of windows) {
          const reset = resetIn(t, w.resetsAt, now);
          const pct = t("lab.aiUsageLeft", { percent: leftOf(w.used) });
          parts.push(reset ? `${text.window(w)} ${pct} (${reset})` : `${text.window(w)} ${pct}`);
        }
      } else {
        parts.push(
          r.apiKey
            ? t("lab.aiUsageNoReading")
            : r.usage?.limited || hasModelLimits(r.usage, r.provider, now)
              ? text.limited(null)
              : t("lab.aiUsageNoLimit"),
        );
      }
    }
    return `${t("lab.usage")} · ${t("lab.aiUsageOf", { plans: parts.join(", ") })}`;
  }
  if (apiSummary !== null) return `${t("lab.usage")} · ${t("usageViews.api.title")}`;
  return t("lab.usage");
}
