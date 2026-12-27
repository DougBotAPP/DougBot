import type { TFunction } from "i18next";
import { modelLimitWords, usageWhen } from "../lib/plan-usage";
import type { WidgetWait } from "./types";

const WAIT_CODES: readonly string[] = ["usage_pause", "plan_limit", "budget", "computer", "busy", "outage"];
const WAIT_SCOPES: readonly string[] = ["model", "region", "off", "inactive"];
const textOf = (v: unknown) => (typeof v === "string" && v ? v : null);

/** A wait as the server sends it (`Widget.wait`, the params of a `widget.waiting` refusal); null when it isn't one. */
export function widgetWaitOf(raw: unknown): WidgetWait | null {
  const w = raw as Partial<Record<keyof WidgetWait, unknown>> | null | undefined;
  if (!w || typeof w.code !== "string" || !WAIT_CODES.includes(w.code)) return null;
  return {
    code: w.code as WidgetWait["code"],
    source: w.source === "plan" || w.source === "budget" ? w.source : null,
    resetsAt: textOf(w.resetsAt),
    scope: typeof w.scope === "string" && WAIT_SCOPES.includes(w.scope) ? (w.scope as WidgetWait["scope"]) : null,
    model: textOf(w.model),
    ...(w.auto === true ? { auto: true } : {}),
    since: textOf(w.since),
    canContinue: w.canContinue === true,
  };
}

/**
 * A wait in the reader's words, on the widget and when Update now can't go sooner: "Waiting for Theo's plan to reset
 * at 13:00", "Waiting for Theo's budget to renew on December 1", its model's own limit as the brain card says it,
 * "Waiting for room on Theo's computer", "Waiting for Theo's AI provider, next try at 13:05".
 */
export function widgetWaitText(t: TFunction, locale: string, wait: WidgetWait, name: string, now = new Date()) {
  const when = (iso: string) => usageWhen(t, locale, iso, now);
  if (wait.code === "computer") return t("widgets.wait.computer", { name });
  if (wait.code === "busy") return t("widgets.wait.busy", { name });
  if (wait.code === "outage")
    return wait.resetsAt
      ? t("widgets.wait.provider", { name, when: when(wait.resetsAt) })
      : t("presence.agent.provider_down");
  // "Automático"'s pick is never named: its own limit reads as the plan's wait, with when it resets.
  if (wait.auto && wait.scope === "region") return t("taskManager.wait.autoModelRegion");
  if (wait.auto && wait.scope === "off") return t("taskManager.wait.autoModelOff");
  if (wait.scope && wait.model && !(wait.auto && wait.scope === "model")) {
    const { scope } = wait;
    const until = wait.resetsAt ? Date.parse(wait.resetsAt) : null;
    const limit = { until, region: scope === "region", off: scope === "off", inactive: scope === "inactive" };
    return modelLimitWords(t, locale, limit, wait.model, now);
  }
  const budget = wait.source === "budget";
  if (!wait.resetsAt) return t(budget ? "widgets.wait.budgetSoon" : "widgets.wait.planUnknown", { name });
  return t(budget ? "widgets.wait.budget" : "widgets.wait.plan", { name, when: when(wait.resetsAt) });
}
