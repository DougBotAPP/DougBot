import type { PlanMeterWindow as MeterWindow, PlanMeterText } from "@dougbot/ui/plan-state";
import type { TFunction } from "i18next";
import type {
  Agent,
  AgentBrainLine,
  AgentUsageSource,
  AiAccounts,
  AiStatus,
  PlanAccountInfo,
  PlanAccountUsage,
  PlanUsage,
  PlanUseKind,
  PlanWindowParts,
} from "../api/types";
import { accountTitle, groupPlans, ownSignInName, ownSignIns, ownSignInTitle } from "./ai-accounts";
import {
  dateFormat,
  daysBetween,
  firstName,
  formatPercent,
  formatShortDate,
  formatTime,
  formatTokensShort,
  relativeTime,
} from "./format";
import { brainName } from "./outages";
import { modelLimitOf, ownLimitsModel, planOf, planTerms } from "./plans";

/**
 * The words of the plan usage views (ADR 0063), shared by the web and the phone: a plan meter's text, an
 * account's windows with whose use they are, and where an agent's tokens went. Pure, no React.
 */

export type { MeterSegment, PlanMeterWindow as MeterWindow } from "@dougbot/ui/plan-state";

const WINDOW_NAMES = ["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet", "monthly"] as const;
/** `other` windows the runner labels in English (apps/server/runner/plan-usage.ts); any other label shows as is. */
const LABEL_NAMES = new Map<string, "extraUsage" | "oauthApps">([
  ["Extra usage", "extraUsage"],
  ["OAuth apps", "oauthApps"],
]);

/** When a window resets, in the viewer's time zone: the time today, the weekday this week, else the date. */
export function resetWhen(locale: string, iso: string, now: Date): { day: string | null; time: string } {
  const time = formatTime(locale, iso);
  const ahead = -daysBetween(iso, now);
  if (ahead <= 0) return { day: null, time };
  const day =
    ahead < 7
      ? dateFormat(locale, { weekday: "short" }).format(new Date(iso)).replace(/\.$/, "")
      : formatShortDate(locale, iso);
  return { day, time };
}

/**
 * When a waiting agent goes on, in the reader's zone, as a note says it ("às 15:40", "sexta às 10:00",
 * "em 1º de dezembro"): the time today, the weekday this week, else the date.
 */
export function usageWhen(t: TFunction, locale: string | undefined, iso: string, now = new Date()): string {
  const loc = locale ?? "en";
  const ahead = -daysBetween(iso, now);
  const time = formatTime(loc, iso);
  if (ahead <= 0) return t("chat.usageWhen.at", { time });
  if (ahead < 7) {
    const day = dateFormat(loc, { weekday: "long" })
      .format(new Date(iso))
      .replace(/-feira$/, "");
    return t("chat.usageWhen.on", { day, time });
  }
  const date = dateFormat(loc, { day: "numeric", month: "long" }).format(new Date(iso));
  return t("chat.usageWhen.date", { date: loc.startsWith("pt") ? date.replace(/^1 /, "1º ") : date });
}

/** `usageWhen` where room is short: "às 18:00", "sáb às 18:00", "3 de dez. às 18:00". */
export function usageWhenShort(t: TFunction, locale: string | undefined, iso: string, now = new Date()): string {
  const { day, time } = resetWhen(locale ?? "en", iso, now);
  return day ? t("chat.usageWhen.on", { day, time }) : t("chat.usageWhen.at", { time });
}

/**
 * The brain card's line when the agent's model is at a limit of its own on its plan (`PlanUsage.models`), so the
 * account's meters don't read as room for it: when it resets, the region it needs, or that the plan refused it.
 * Null: none now.
 */
export function modelLimitText(
  t: TFunction,
  locale: string | undefined,
  usage: Pick<PlanUsage, "models"> | null | undefined,
  provider: string | null | undefined,
  value: string | null | undefined,
  now = new Date(),
): string | null {
  const model = ownLimitsModel(provider, value);
  const limit = model ? modelLimitOf(usage?.models, model.id, now.getTime()) : null;
  return model && limit ? modelLimitWords(t, locale, limit, model.label, now) : null;
}

/**
 * Where a model's own quota stands, in a few words for its line in an account's models (`modelLimitOf`'s): filled
 * up and when it resets, the region it needs, its key's plan with no subscription, or the plan refusing it. Without
 * the model's name: the line already has it.
 */
export function modelRemainingWords(
  t: TFunction,
  locale: string | undefined,
  limit: { until: number | null; region: boolean; off: boolean; inactive: boolean },
  now = new Date(),
): string {
  if (limit.region) return t("usageViews.models.region");
  if (limit.inactive) return t("usageViews.models.inactive");
  if (limit.off) return t("usageViews.models.off");
  return limit.until === null
    ? t("usageViews.models.exhaustedUnknown")
    : t("usageViews.models.exhausted", { when: usageWhen(t, locale, new Date(limit.until).toISOString(), now) });
}

/** A plan model at a limit of its own, as the usage views list it: one line each, its name and where it stands. */
export interface PlanModelUsageLine {
  /** Its id in the plan (`PlanUsage.models`' key). */
  id: string;
  label: string;
  /** `modelRemainingWords`: no quota left and when it resets, off, the region it needs, or no subscription. */
  text: string;
}

/**
 * The plan's models at a limit of their own that hold now (`PlanUsage.models`, `modelLimitOf`), one line each, in the
 * plan's order: the quota per model that the account's windows can't show (OpenCode Go's caps for each model). Empty
 * for a plan whose models share the account's windows, and until a reading says something about one.
 */
export function planModelUsage(
  t: TFunction,
  locale: string | undefined,
  usage: Pick<PlanUsage, "models"> | null | undefined,
  provider: string | null | undefined,
  now = new Date(),
): PlanModelUsageLine[] {
  const plan = planOf(provider);
  if (!plan?.limitsPerModel) return [];
  const order = new Map(plan.claudeCode.models.map(({ id, label }, index) => [id, { index, label }]));
  return Object.keys(usage?.models ?? {})
    .flatMap((id) => {
      const limit = modelLimitOf(usage?.models, id, now.getTime());
      const model = order.get(id);
      return limit ? [{ id, label: model?.label ?? id, text: modelRemainingWords(t, locale, limit, now) }] : [];
    })
    .sort(
      (a, b) =>
        (order.get(a.id)?.index ?? order.size) - (order.get(b.id)?.index ?? order.size) ||
        a.label.localeCompare(b.label),
    );
}

/**
 * "MiniMax não mostra o uso por aqui": the plan's maker has no usage endpoint we can read (`plans.ts` `usage`). Null
 * for a plan we read, and for no plan at all (a computer's own sign-in, which its CLI reports).
 */
export function notSharedText(t: TFunction, provider: string | null | undefined): string | null {
  const plan = planOf(provider);
  return plan && !plan.usage ? t("aiAccounts.usage.notShared", { maker: plan.maker }) : null;
}

/**
 * A model at a limit of its own, in words (`modelLimitOf`'s): the region it needs, its account with no subscription,
 * the plan refusing it, or when it resets. The brain card and a widget's wait say it alike.
 */
export function modelLimitWords(
  t: TFunction,
  locale: string | undefined,
  limit: { until: number | null; region: boolean; off: boolean; inactive: boolean },
  model: string,
  now = new Date(),
): string {
  if (limit.region) return t("brain.modelRegion", { model });
  if (limit.inactive) return t("brain.planInactive");
  if (limit.off) return t("brain.modelOff", { model });
  return limit.until === null
    ? t("brain.modelLimitUnknown", { model })
    : t("brain.modelLimit", { model, when: usageWhen(t, locale, new Date(limit.until).toISOString(), now) });
}

/**
 * The line under a reply given with another model than the one refused (`meta.modelStandIn`); null on any other reply.
 * A computer's stand-in is "Automático"'s (`auto`; an older reply says it by the computer it ran on): neither model is
 * named. A fixed model the key lacks names the person's pick and the one that answered (docs/adr/doug-0122), as does
 * one of OpenCode's free models at its limit (`free`).
 */
export function modelStandInText(t: TFunction, meta: Record<string, unknown> | null | undefined): string | null {
  const s = meta?.modelStandIn as Record<string, unknown> | undefined;
  if (!s || typeof s.plan !== "string") return null;
  if (s.auto === true || typeof s.machineId === "string") return t("chat.modelStandIn.auto", { plan: s.plan });
  if (typeof s.from !== "string" || typeof s.to !== "string") return null;
  // One of OpenCode's free models at its limit, another free one answered (docs/adr/doug-0122, addendum 2026-12-10).
  if (s.free === true) return t("chat.modelStandIn.free", { plan: s.plan, from: s.from, to: s.to });
  return t("chat.modelStandIn.text", { plan: s.plan, from: s.from, to: s.to });
}

/**
 * The key a stand-in reply ran on and the model that answered (`meta.modelStandIn`), for its "use it for all", which
 * opens the key's models on that one; null on any other reply, or one too old to say.
 */
export function modelStandInKey(
  meta: Record<string, unknown> | null | undefined,
): { machineId: string; account: string; model: string } | null {
  const s = meta?.modelStandIn as Record<string, unknown> | undefined;
  if (!s) return null;
  const { machineId, account, model } = s;
  return typeof machineId === "string" && typeof account === "string" && typeof model === "string"
    ? { machineId, account, model }
    : null;
}

/** When the next month starts (UTC): an agent's monthly budget renews then. */
export function nextMonthIso(now = new Date()): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
}

function limitedText(t: TFunction, locale: string, now: Date, until: string | null) {
  if (!until) return t("aiAccounts.usage.limited");
  const { day, time } = resetWhen(locale, until, now);
  return t("aiAccounts.usage.limitedUntil", { when: day ? `${day} ${time}` : time });
}

type WindowName = Pick<MeterWindow, "kind" | "label">;
type MeterWords = Omit<Required<PlanMeterText>, "window" | "short"> &
  Record<"window" | "short", (w: WindowName) => string>;
/** What `PlanMeter` says, in the viewer's language. */
export function planMeterText(t: TFunction, locale: string, now = new Date()): MeterWords {
  const named = (w: WindowName, words: "window" | "short") => {
    const kind = WINDOW_NAMES.find((k) => k === w.kind) ?? LABEL_NAMES.get(w.label ?? "");
    return kind ? t(`aiAccounts.usage.${words}.${kind}`) : (w.label ?? t(`aiAccounts.usage.${words}.other`));
  };
  return {
    window: (w) => named(w, "window"),
    short: (w) => named(w, "short"),
    resets: (iso) => {
      const { day, time } = resetWhen(locale, iso, now);
      return day ? t("aiAccounts.usage.resetsOn", { day, time }) : t("aiAccounts.usage.resetsAt", { time });
    },
    almost: t("aiAccounts.usage.almost"),
    limited: (until) => limitedText(t, locale, now, until),
    updated: (iso) => t("aiAccounts.usage.updated", { ago: relativeTime(t, locale, iso, now) }),
    ago: (iso) => t("aiAccounts.usage.ago", { ago: relativeTime(t, locale, iso, now) }),
    stale: (iso) => t("aiAccounts.usage.stale", { ago: relativeTime(t, locale, iso, now) }),
    // Only Antigravity's report has groups (ADR 0143): the plan's own windows are its Gemini group's, a pool apart
    // from Claude and GPT's, never "all models".
    group: (name) => t("aiAccounts.usage.onlyModels", { name: name ?? "Gemini" }),
  };
}

/**
 * The plan's state (the UI kit's `planState`) in a few words, for a line that has no room for the meter; null when it
 * is fine.
 */
export function planWord(
  t: TFunction,
  locale: string,
  plan: { state: "ok" | "almost" | "limited"; until: string | null } | null,
  now = new Date(),
) {
  if (!plan || plan.state === "ok") return null;
  return plan.state === "limited" ? limitedText(t, locale, now, plan.until) : t("aiAccounts.usage.almost");
}

/** A plan's limits are worth a line once a window is known or the plan refused a request: unknown is nothing. */
const knownLimits = (usage: PlanUsage | null | undefined): usage is PlanUsage =>
  usage != null && (usage.windows.length > 0 || usage.limited === true);

/**
 * What shows of an agent's month where its budget used to (ADR 0063 §5): on a plan, its account's limits while a
 * window is known or the plan refused a request, and its budget only once it spent through the API this month; on
 * the API, its budget.
 */
export function usageShown(
  brain: Pick<AgentBrainLine, "kind" | "account" | "usage"> | undefined,
  budgetUsedPercent: number,
): { plan: { account: string | undefined; usage: PlanUsage } | null; budget: boolean } {
  if (!brain || brain.kind === "model") return { plan: null, budget: true };
  const usage = brain.usage;
  return {
    plan: knownLimits(usage) ? { account: brain.account, usage } : null,
    budget: budgetUsedPercent > 0,
  };
}

/**
 * The workspace's budget is worth a line (the Uso tile, the phone's workspace page) when its agents spent through the
 * API this month or one of them thinks through it: the model brain with a key (`ai-status` ready). On plans alone, no
 * 0% budget (ADR 0063 §5).
 */
export function workspaceUsesApi(
  agents: readonly Pick<Agent, "id" | "brain">[],
  ai: Pick<AiStatus, "agents"> | undefined,
  budgetUsedPercent: number,
) {
  if (budgetUsedPercent > 0) return true;
  const ready = new Set(ai?.agents.filter((a) => a.state === "ready").map((a) => a.agentId));
  return agents.some((a) => (a.brain?.kind ?? "model") === "model" && ready.has(a.id));
}

/** One of the viewer's plans with its limits: its maker's mark (`ProviderLogo`), its name and its usage. */
export interface OwnPlanLine {
  key: string;
  logo: string;
  name: string;
  usage: PlanUsage;
}

/**
 * The viewer's plans that an agent thinks with and whose limits are known (Sua conta, and the profile menu near a
 * limit, ADR 0063 §5): their computers' own sign-ins, then their accounts, as "Seus planos" orders and names them.
 * An account names its agents (`usedBy`) and thinks for nobody once signed out everywhere; a computer's own sign-in
 * thinks for the pairer's agents there that have no account (ADR 0059 §3). Two of one name say which, as "Seus planos"
 * tells them apart: their computers, or on the same computer an account's email (or its key's end).
 */
export function ownPlanLines(
  t: TFunction,
  view: AiAccounts | undefined,
  agents: readonly Pick<Agent, "name" | "ownerUserId" | "brain">[],
  me: string,
): OwnPlanLine[] {
  return planLines(t, view, agents, me, false).filter((p): p is OwnPlanLine => knownLimits(p.usage));
}

/** One of the viewer's connected plans, its limits when known. */
export interface ConnectedPlanLine extends Omit<OwnPlanLine, "usage"> {
  usage: PlanUsage | null;
}

/**
 * Every plan the viewer connected (the lab's rail, "todas as IAs conectadas"): as `ownPlanLines`, also those whose
 * limits nobody told yet, an account of theirs no agent thinks with yet, and a computer of theirs' own sign-in
 * before an agent uses it. Signed out everywhere, it thinks for nobody and shows nowhere.
 */
export function connectedPlanLines(
  t: TFunction,
  view: AiAccounts | undefined,
  agents: readonly Pick<Agent, "name" | "ownerUserId" | "brain">[],
  me: string,
  groups = groupPlans(view?.accounts ?? []),
): ConnectedPlanLine[] {
  return planLines(t, view, agents, me, true, groups);
}

function planLines(
  t: TFunction,
  view: AiAccounts | undefined,
  agents: readonly Pick<Agent, "name" | "ownerUserId" | "brain">[],
  me: string,
  all: boolean,
  groups = groupPlans(view?.accounts ?? []),
): ConnectedPlanLine[] {
  const mine = new Set((view?.computers ?? []).filter((c) => c.mine).map((c) => c.machineId));
  const terminals = ownSignIns(view);
  const used = new Set<string>();
  if (terminals.some((o) => !all || !mine.has(o.machineId))) {
    const onAccounts = new Set(groups.flatMap((g) => g.usedBy));
    for (const { name, ownerUserId, brain } of agents) {
      if (ownerUserId === me && brain && !brain.provider && brain.computer != null && !onAccounts.has(name))
        used.add(`${brain.kind}:${brain.computer}`);
    }
  }
  const own = terminals
    .filter((o) => (all && mine.has(o.machineId)) || used.has(`${o.kind}:${o.computer}`))
    .map((o) => ({
      key: o.key,
      logo: o.kind,
      name: ownSignInTitle(t, o),
      usage: o.usage,
      computer: o.computer,
      detail: null,
    }));
  const accounts = groups.flatMap(({ key, logins, usedBy, usage, signedOut }) => {
    const a = logins[0];
    return a && (usedBy.length > 0 || (all && a.mine)) && signedOut.length < logins.length
      ? [
          {
            key,
            logo: a.provider ?? a.kind,
            name: accountTitle(a),
            usage,
            computer: a.computer,
            detail: a.email ?? (a.keyHint ? t("aiAccounts.page.keyEnds", { hint: a.keyHint }) : null),
          },
        ]
      : [];
  });
  const lines = [...own, ...accounts].filter((p) => all || knownLimits(p.usage));
  const names = planNames(t, lines);
  return lines.map(({ key, logo, usage }, i) => ({ key, logo, usage, name: names[i] ?? "" }));
}

/** Distinguish matching names by computer, then by a detail the viewer may see. */
export function planNames(
  t: TFunction,
  rows: readonly { name: string; computer: string; machineId?: string; detail: string | null }[],
) {
  const counts = new Map<string, Map<string, number>>();
  for (const { name, computer, machineId } of rows) {
    const group = counts.get(name) ?? new Map<string, number>();
    const id = machineId ?? computer;
    group.set(id, (group.get(id) ?? 0) + 1);
    counts.set(name, group);
  }
  return rows.map(({ name, computer, machineId, detail }) => {
    const group = counts.get(name);
    const here = (group?.get(machineId ?? computer) ?? 0) > 1;
    if (!here && group?.size === 1) return name;
    if (detail && (here || !computer)) return `${name} · ${detail}`;
    return computer ? `${name} ${t("aiAccounts.page.on", { computer })}` : name;
  });
}

/**
 * An account's windows for `PlanMeter` with whose use they are (the usage views): `note` says each
 * window's parts in words; `focus` draws that agent's part in full ink (none where it has no estimate).
 */
export function partedUsage(
  usage: Omit<PlanUsage, "windows"> & { windows: PlanWindowParts[] },
  note: (parts: NonNullable<PlanWindowParts["agents"]>) => string | undefined,
  focus?: string,
): Omit<PlanUsage, "windows"> & { windows: MeterWindow[] } {
  return {
    ...usage,
    windows: usage.windows.map(({ agents, ...w }) => ({
      ...w,
      ...(agents && agents.length > 0 ? { note: note(agents) } : {}),
      ...(agents && focus ? { part: agents.find((a) => a.agentId === focus)?.percent ?? 0 } : {}),
    })),
  };
}

/** How many agents an account's list shows before the rest fold into one row. */
export const SHARES_SHOWN = 5;

/** The rows a list shows before the fold; a single row left over shows as itself, its row costs the same. */
const unfolded = <T>(rows: T[]) => (rows.length > SHARES_SHOWN + 1 ? rows.slice(0, SHARES_SHOWN) : rows);

/**
 * An account's windows with the bar split by agent: the biggest parts (as many as the list shows) each in its
 * agent's colours (`tone`: light, deep), the rest of the use plain, so many small agents never fill more of the bar
 * than they used. A window of unknown length has no parts.
 */
export function splitUsage(
  usage: Omit<PlanUsage, "windows"> & { windows: PlanWindowParts[] },
  tone: (agentId: string) => readonly [string, string],
): Omit<PlanUsage, "windows"> & { windows: MeterWindow[] } {
  return {
    ...usage,
    windows: usage.windows.map(({ agents, ...w }) => {
      if (!agents?.length) return w;
      const limit = agents.length > SHARES_SHOWN + 1 ? SHARES_SHOWN : agents.length;
      const shown: typeof agents = [];
      let total = 0;
      for (const a of agents) {
        total += a.percent;
        let i = shown.length;
        while (i > 0 && (shown[i - 1]?.percent ?? 0) < a.percent) i--;
        if (i >= limit) continue;
        shown.splice(i, 0, a);
        if (shown.length > limit) shown.pop();
      }
      // Logins can each estimate the entire window. Keep relative widths without painting past the bar.
      // Folded agents still occupy their share of the plain part of the bar.
      const scale = total > w.usedPercent ? Math.max(0, w.usedPercent) / total : 1;
      const segments = shown.map((a) => {
        const [light, deep] = tone(a.agentId);
        return { key: a.agentId, value: a.percent * scale, light, deep };
      });
      return { ...w, segments };
    }),
  };
}

/**
 * An account's one list of agents: each one's estimated share of the window its bar splits (the week, else the
 * first window with parts; null while none has them or it already renewed) and its tokens this month, biggest share
 * first, then tokens. Past `SHARES_SHOWN` the rest fold into one row with their summed share and tokens; a single
 * agent left over shows as itself, its row costs the same.
 */
export function accountShares(account: Pick<PlanAccountUsage, "usage" | "agents">, now = Date.now()) {
  const windows = account.usage?.windows ?? [];
  const parted = (w: PlanWindowParts) =>
    (w.agents?.length ?? 0) > 0 && !(w.resetsAt !== undefined && Date.parse(w.resetsAt) <= now);
  const window = windows.find((w) => w.kind === "seven_day" && parted(w)) ?? windows.find(parted) ?? null;
  const parts = new Map(window?.agents?.map((a) => [a.agentId, a]));
  const rows = account.agents.map((a) => {
    const share = parts.get(a.agentId)?.percent ?? 0;
    parts.delete(a.agentId);
    return { ...a, share };
  });
  for (const { agentId, name, percent } of parts.values())
    rows.push({ agentId, name, tokens: 0, now: false, share: percent });
  rows.sort((a, b) => b.share - a.share || b.tokens - a.tokens);
  const shown = unfolded(rows);
  const rest = rows.slice(shown.length);
  return {
    window,
    shown,
    rest,
    restShare: rest.reduce((sum, r) => sum + r.share, 0),
    restTokens: rest.reduce((sum, r) => sum + r.tokens, 0),
  };
}

/**
 * What follows an agent's name on its line under an account's bars: " · semana 48% · 4,8 mi tokens". The share only
 * while a window has parts (`window`, its short name); with no tokens yet, "usa agora" for an agent on it right now.
 */
export function shareFacts(
  t: TFunction,
  lang: string,
  window: string | null,
  row: { share: number; tokens: number; now?: boolean },
) {
  return [
    window ? `${window} ${formatPercent(lang, row.share)}` : null,
    row.tokens > 0
      ? t("usageViews.tokens", { tokens: formatTokensShort(t, lang, row.tokens) })
      : row.now
        ? t("usageViews.usesNow")
        : null,
  ]
    .filter(Boolean)
    .map((fact) => ` · ${fact}`)
    .join("");
}

const KIND_ORDER: readonly PlanUseKind[] = ["handoffs", "people", "routines"];

/**
 * An account's use by kind, in a fixed order (handoffs, people, routines), the kinds with neither tokens this month
 * nor a part of the window left out: early in a month the week still holds last month's use, as the agents' list does.
 */
export const accountKinds = (account: Pick<PlanAccountUsage, "kinds">) =>
  KIND_ORDER.flatMap(
    (kind) => account.kinds?.find((k) => k.kind === kind && (k.tokens > 0 || (k.percent ?? 0) > 0)) ?? [],
  );

/** `shareFacts` for a kind's line, each fact whole ("week\u00a037%"), so a narrow row never parts a number from its unit. */
export const kindFacts = (
  t: TFunction,
  lang: string,
  window: string | null,
  row: { percent: number | null; tokens: number },
) =>
  shareFacts(t, lang, row.percent === null ? null : window, { share: row.percent ?? 0, tokens: row.tokens })
    .split(" · ")
    .map((fact) => fact.replaceAll(" ", "\u00a0"))
    .join(" · ");

/** Whose a plan account is, in words: "de Ana" (the first name); null where the server names no owner. */
export const accountOwner = (t: TFunction, a: Pick<PlanAccountInfo, "ownerName">) =>
  a.ownerName ? t("usageViews.whose", { name: firstName(a.ownerName) }) : null;

/**
 * Who uses a plan (ADR 0059 §3), in a few words for its row: "Todos usam", "Só você usa", "Só Ana usa". Null for the
 * computer's own sign-in, which thinks for its pairer's agents, or an older server that doesn't say.
 */
export function servesText(t: TFunction, a: Pick<PlanAccountInfo, "serves" | "ownerName" | "mine">) {
  if (!a.serves) return null;
  if (a.serves === "everyone") return t("usageViews.serves.everyone");
  return a.mine
    ? t("usageViews.serves.onlyYou")
    : t("usageViews.serves.only", { name: firstName(a.ownerName ?? "") || t("usageViews.serves.someone") });
}

/** "2 logins" where one row stands for several logins of one account (`groupUsageAccounts`); null for one. */
export const loginsText = (t: TFunction, a: Pick<PlanAccountInfo, "logins">) =>
  (a.logins ?? 1) > 1 ? t("usageViews.logins", { count: a.logins }) : null;

/** The ⓘ of "Quem usa": what the plan's terms say about letting other people use it (`planTerms`). */
export const servesTerms = (t: TFunction, a: Pick<PlanAccountInfo, "kind" | "plan" | "provider">) => {
  const coding = planOf(a.provider);
  return planTerms(t, { brain: a.kind, plan: a.plan, ...(coding ? { coding } : {}) });
};

type Parts = NonNullable<PlanWindowParts["agents"]>;
type WindowParts = { front: Parts[]; back: Parts[] };

/** New readings lead, older readings fill in missing agents. Drop a window as soon as the newest reading omits it. */
function mergedWindows(rows: PlanAccountUsage[], lead: PlanAccountUsage) {
  let usage: PlanAccountUsage["usage"] = null;
  let parts = new Map<string, WindowParts>();
  const key = (w: PlanWindowParts) => (w.label === undefined ? w.kind : `${w.kind}:${w.label}`);
  for (const row of rows) {
    const reading = row.usage;
    if (!reading) continue;
    const delta = usage ? Date.parse(reading.at) - Date.parse(usage.at) : 1;
    const newer = delta > 0 || (row === lead && !(delta < 0));
    const next = newer ? new Map<string, WindowParts>() : parts;
    for (const w of reading.windows) {
      const id = key(w);
      const group = parts.get(id) ?? { front: [], back: [] };
      if (newer) next.set(id, group);
      if (w.agents?.length) (newer ? group.front : group.back).push(w.agents);
    }
    parts = next;
    if (newer) usage = reading;
  }
  if (!usage) return null;
  const windows = usage.windows.map((w) => {
    const group = parts.get(key(w));
    if (!group) return w;
    const agents = new Map<string, Parts[number]>();
    for (const list of [...group.front.reverse(), ...group.back])
      for (const a of list) if (!agents.has(a.agentId)) agents.set(a.agentId, a);
    return agents.size ? { ...w, agents: [...agents.values()] } : w;
  });
  return { ...usage, windows };
}

function mergeLogins(first: PlanAccountUsage, rows: PlanAccountUsage[]): PlanAccountUsage {
  const lead = rows.find((a) => a.mine) ?? first;
  const agents = new Map<string, PlanAccountUsage["agents"][number]>();
  const kinds = new Map<PlanUseKind, number>();
  const reports = rows.filter((a) => a.kinds?.some((k) => k.percent != null));
  // Percentages and the handoff hint can be reused only for a single source of window shares.
  const source = reports.length === 1 ? reports[0] : undefined;
  let logins = 0,
    monthTokens = 0,
    equivalentUsd: number | undefined;
  for (const a of lead === first ? rows : [lead, ...rows.filter((a) => a !== lead)]) {
    logins += a.logins ?? 1;
    monthTokens += a.monthTokens;
    if (typeof a.equivalentUsd === "number") equivalentUsd = (equivalentUsd ?? 0) + a.equivalentUsd;
    for (const x of a.agents) {
      const old = agents.get(x.agentId);
      if (old) {
        old.tokens += x.tokens;
        old.now ||= x.now;
      } else agents.set(x.agentId, { ...x });
    }
    // Per-login percentages use different price weights. Only the monthly token counts are additive.
    for (const k of a.kinds ?? []) {
      kinds.set(k.kind, (kinds.get(k.kind) ?? 0) + k.tokens);
    }
  }
  return {
    ...lead,
    logins,
    monthTokens,
    signedOut: rows.every((a) => a.signedOut),
    usage: mergedWindows(rows, lead),
    agents: [...agents.values()],
    ...(kinds.size
      ? {
          kinds: Array.from(kinds, ([kind, tokens]) => ({
            kind,
            tokens,
            percent: source?.kinds?.find((k) => k.kind === kind)?.percent ?? null,
          })),
          hint: source === lead ? (lead.hint ?? null) : null,
        }
      : {}),
    ...(equivalentUsd === undefined ? {} : { equivalentUsd }),
  };
}

/** One row at the first login's position per seat, or per group of the viewer's own keys where no seat is known. */
export function groupUsageAccounts(
  accounts: readonly PlanAccountUsage[],
  mine: Pick<AiAccounts, "accounts"> | undefined,
  groups = groupPlans(mine?.accounts ?? []),
): PlanAccountUsage[] {
  if (accounts.length < 2) return [...accounts];
  const groupOf = new Map<string, string>();
  for (const g of groups) for (const l of g.logins) groupOf.set(`${l.machineId}:${l.id}`, g.key);
  const grouped = new Map<string | number, [PlanAccountUsage, ...PlanAccountUsage[]]>();
  for (const [index, a] of accounts.entries()) {
    const key = a.seat ? `seat:${a.seat}` : a.accountId ? groupOf.get(`${a.machineId}:${a.accountId}`) : undefined;
    const group = grouped.get(key ?? index);
    if (group) group.push(a);
    else grouped.set(key ?? index, [a]);
  }
  return Array.from(grouped.values(), (rows) => (rows.length === 1 ? rows[0] : mergeLogins(rows[0], rows)));
}

/** What people call a plan account: its label, or the computer's own sign-in's name (`ownSignInName`). */
export const accountName = (t: TFunction, a: Pick<PlanAccountInfo, "label" | "machineName" | "mine" | "kind">) =>
  a.label ?? ownSignInName(t, a.mine, a.machineName, a.kind);

/** Who makes what an account thinks with: a coding plan's maker, else Claude Code or Codex. */
export const brandOf = (a: Pick<PlanAccountInfo, "kind" | "provider">) =>
  planOf(a.provider)?.maker ?? brainName(a.kind);

/** Why an account shows no windows: its maker doesn't tell them here, nobody used it yet, or nobody uses it. */
export function noWindowsText(t: TFunction, account: Pick<PlanAccountUsage, "provider" | "agents">) {
  return (
    notSharedText(t, account.provider) ?? (account.agents.length ? t("usageViews.noWindows") : t("usageViews.unused"))
  );
}

/** Where an agent's tokens went, by name: the account, "API", a removed account or the plan before accounts were recorded. */
export function usageSourceName(t: TFunction, s: AgentUsageSource) {
  if (s.type === "api") return t("usageViews.agent.api");
  if (s.account) return accountName(t, s.account);
  if (s.removed) return t("usageViews.agent.removed");
  return t("usageViews.agent.old", { brand: brandOf({ kind: s.kind ?? "claude_code", provider: null }) });
}

/** A source's share of the agent's month in a sentence: "97% na conta que os seus agentes dividem", "3% pela API". */
export function usageSourcePart(t: TFunction, locale: string, s: AgentUsageSource) {
  const percent = formatPercent(locale, s.share);
  if (s.type === "api") return t("usageViews.agent.apiPart", { percent });
  if (s.account?.accountId === null && s.account.kind !== "opencode") {
    return s.account.mine
      ? t("usageViews.agent.sharedPart", { percent })
      : t("usageViews.agent.computerPart", { percent, computer: s.account.machineName });
  }
  if (s.account) return t("usageViews.agent.accountPart", { percent, account: accountName(t, s.account) });
  if (s.removed) return t("usageViews.agent.removedPart", { percent });
  return t("usageViews.agent.oldPart", { percent, brand: brandOf({ kind: s.kind ?? "claude_code", provider: null }) });
}
