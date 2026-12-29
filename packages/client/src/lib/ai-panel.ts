import { dateFormat, perLocale } from "@dougbot/i18n/format";
import type { ModelTier } from "@dougbot/providers/catalog";
import { planState } from "@dougbot/ui/plan-state";
import type { TFunction } from "i18next";
import type { AgentBrain, AiAccounts, MachineAccount, Model, PlanUsage, PlanWindow } from "../api/types";
import { breakableEmail, titledPlan } from "./ai-accounts";
import { type EffortLevel, effortOf } from "./brain-advanced";
import {
  modelPickerModels,
  modelPickerTiles,
  type PickerAccount,
  type PickerModel,
  type PickerTile,
  planRow,
} from "./brain-picker";
import { isContextLimit } from "./context-limits";
import { PLAN_ALIASES, type PlanAlias, planOf } from "./plans";
import { apiProviderOf, modelById as byId, isAuto, type ModelChoice } from "./providers";
import { rowLookup } from "./row-lookup";

/*
 * The phone's Painel de IA (the accounts the person pays for and which agent thinks with what) and its sheet that
 * changes an agent's AI by intent: "Mais inteligente", "Equilíbrio", "Mais rápida e econômica". Pure, so it is
 * unit-tested; the screens only draw what this decides.
 */

// ── The accounts ──

/** How an account stands, as its card's pill says it. */
export type AccountStanding = "ok" | "almost" | "limited" | "signed_out";

/** One bar of an account's card: how much of a window is used, and when it renews. */
export interface AccountBar {
  window: PlanWindow["kind"];
  /** The provider's own name for an `other` window. */
  label?: string;
  used: number;
  /** When it renews; absent: not known, or already passed (then it reads as empty). */
  resetsAt?: string;
}

/** An account as the panel's card shows it. */
export interface AccountCard {
  key: string;
  /** A `ProviderLogo` id. */
  mark: string;
  /** "Claude Max", "ChatGPT Pro", "GLM Coding". */
  title: string;
  /** Whose it is, by first name; null: nobody's. */
  owner: string | null;
  /** Its own sign-in for its owner (`accountLogin`: email, key's end), which tells two "Claude Max" apart; else null. */
  login: string | null;
  /** The computer it is on; null for a computer's own sign-in (its title names it). */
  computer: string | null;
  standing: AccountStanding;
  /** The window that renews first (the 5 hours where there is one); null: no reading yet. */
  main: AccountBar | null;
  /** The week, under it, thinner; null: the plan has none. */
  week: AccountBar | null;
  /** The account itself, for its actions; null for a computer's own sign-in. */
  account: AiAccounts["accounts"][number] | null;
}

/** The account's name with its plan as people say it ("Claude Max"), once: the label may already carry it. */
export const accountCardTitle = (a: Pick<MachineAccount, "label" | "plan">) => titledPlan(a, " ");

const passed = (iso: string | undefined, now: number) => iso !== undefined && Date.parse(iso) <= now;

const barOf = (w: PlanWindow, now: number): AccountBar => {
  const expired = passed(w.resetsAt, now);
  return {
    window: w.kind,
    ...(w.label ? { label: w.label } : {}),
    used: expired ? 0 : Math.round(w.usedPercent),
    ...(w.resetsAt && !expired ? { resetsAt: w.resetsAt } : {}),
  };
};

/**
 * An account's two bars: the plan window that renews first (the 5 hours; a coding plan with only a month, that) and the
 * week under it. A model's own window never stands for the account's.
 */
export function accountBars(usage: PlanUsage | null | undefined, now = Date.now()): Pick<AccountCard, "main" | "week"> {
  const windows = usage?.windows;
  const week = windows?.find((w) => w.kind === "seven_day");
  const first = windows?.find((w) => w.kind === "five_hour") ?? week ?? windows?.find((w) => w.kind === "monthly");
  return {
    main: first ? barOf(first, now) : null,
    week: week && week !== first ? barOf(week, now) : null,
  };
}

/** Where an account stands: signed out, at its limit, almost (from 80%), or fine. */
export function standingOf(
  a: { status?: string; usage: PlanUsage | null } | { usage: PlanUsage | null },
  now = Date.now(),
): AccountStanding {
  if ("status" in a && a.status === "signed_out") return "signed_out";
  if (!a.usage) return "ok";
  const { state } = planState(a.usage, now);
  return state === "limited" ? "limited" : state === "almost" ? "almost" : "ok";
}

/**
 * "Suas contas": the viewer's accounts on the workspace's computers, then the computers' own sign-ins, each as a card.
 * `ownTitle` names a computer's own sign-in (its plan, else "Conta deste computador").
 */
export function accountCards(
  ai: Pick<AiAccounts, "accounts" | "computers"> | null | undefined,
  ownTitle: (kind: string, plan: string | null) => string,
  now = Date.now(),
  login: (a: AiAccounts["accounts"][number]) => string | null = (a) =>
    a.mine && a.email ? breakableEmail(a.email) : null,
): AccountCard[] {
  const accounts = (ai?.accounts ?? []).map(
    (a): AccountCard => ({
      key: a.id,
      mark: a.provider ?? a.kind,
      title: accountCardTitle(a),
      owner: a.ownerName?.split(" ")[0] ?? null,
      login: login(a),
      computer: a.computer || null,
      standing: standingOf(a, now),
      ...accountBars(a.usage, now),
      account: a,
    }),
  );
  const own = (ai?.computers ?? []).flatMap((c) =>
    (["claude_code", "codex", "cursor"] as const).flatMap((kind): AccountCard[] => {
      const o = c.own?.[kind];
      if (!o) return [];
      const usage = o.usage ?? null;
      return [
        {
          key: `${c.machineId}:${kind}`,
          mark: kind,
          title: ownTitle(kind, o.plan ?? null),
          owner: null,
          login: null,
          computer: null,
          standing: standingOf({ usage }, now),
          ...accountBars(usage, now),
          account: null,
        },
      ];
    }),
  );
  return [...accounts, ...own];
}

/** "15h", "15h40" in Portuguese; "3 PM", "3:40 PM" elsewhere: the hour a limit renews, in the reader's zone. */
export function hourWords(locale: string, iso: string): string {
  const d = new Date(iso);
  if (locale.startsWith("pt")) {
    const h = d.getHours();
    const m = d.getMinutes();
    return m === 0 ? `${h}h` : `${h}h${String(m).padStart(2, "0")}`;
  }
  return dateFormat(locale, {
    hour: "numeric",
    ...(d.getMinutes() === 0 ? {} : { minute: "2-digit" }),
  }).format(d);
}

/**
 * When a bar renews, in words: today its hour, another day that day's short name too ("sáb"). Null when the reading
 * didn't say.
 */
export function renewsWhen(locale: string, bar: Pick<AccountBar, "resetsAt">, now = new Date()) {
  if (!bar.resetsAt) return null;
  const at = new Date(bar.resetsAt);
  const sameDay = at.toDateString() === now.toDateString();
  const hour = hourWords(locale, bar.resetsAt);
  if (sameDay) return { day: null, hour };
  const day = dateFormat(locale, { weekday: "short" }).format(at).replace(/\.$/, "");
  return { day, hour };
}

// ── Who uses what ──

/** A model by its full name: a computer brain names it without its maker ("Opus 5.5"), the catalog with it. */
export const fullModelName = (label: string, models: readonly Pick<Model, "label">[]) =>
  models.find((m) => m.label === label || m.label.endsWith(` ${label}`))?.label ?? label;

/**
 * The model an agent thinks with as its chip says it, by its full name ("Claude Opus 5.5"): a computer brain's model
 * is named without its maker ("Opus 5.5"), which the catalog's label completes; nobody chose one: `auto`
 * (Automático's word), never the model it picked (docs/adr/doug-0122, addendum 2026-12-04).
 */
export function agentModelChip(
  agent: { model: string; brain?: { kind: string; model: string | null } | null },
  models: readonly Pick<Model, "id" | "label">[],
  auto: string,
): string {
  const brain = agent.brain;
  if (brain && brain.kind !== "model") {
    return brain.model && !isAuto(brain.model) ? fullModelName(brain.model, models) : auto;
  }
  if (isAuto(agent.model)) return auto;
  return models.find((m) => m.id === agent.model)?.label ?? agent.model;
}

// ── The sheet: three intents ──

export type Intent = "smart" | "balanced" | "fast";
export const INTENTS: readonly Intent[] = ["smart", "balanced", "fast"];

/** The size each intent asks for: the catalog's tiers, which Automático picks between too. */
export const INTENT_TIER: Record<Intent, ModelTier> = { smart: "large", balanced: "medium", fast: "small" };

const ALIAS_TIER: Record<PlanAlias, ModelTier> = { opus: "large", sonnet: "medium", haiku: "small" };
const TAG_TIER = { smart: "large", fast: "small", cheap: "small" } as const;

/** Where a model runs: a plan on the agent's computer with one account (or its own sign-in), or a workspace's key. */
export interface IntentPlace {
  tile: PickerTile;
  /** Undefined on a key. */
  account: PickerAccount | undefined;
}

/** A model the sheet could put the agent on, with what the rule reads of it. */
export interface IntentOption extends IntentPlace {
  model: PickerModel;
  /** Its full name ("Claude Opus 5.5"). */
  label: string;
  tier: ModelTier;
  /** A key's list prices in US$ per million tokens (the catalog's); null on a plan, which already pays for it. */
  prices: { input: number; output: number } | null;
  /** The agent thinks with exactly this now. */
  current: boolean;
  /** Its size came from the catalog or the plan, not from its price alone. */
  sized: boolean;
  /** Its list price (input and output per million tokens, US$) where the catalog knows it, to rank within a size. */
  cost: number;
}

const samePlace = (a: IntentPlace, b: IntentPlace) =>
  a.tile.key === b.tile.key && (a.account?.id ?? null) === (b.account?.id ?? null);

/** Two options are the same pick: the same AI, account and model. */
export const samePick = (a: IntentOption, b: IntentOption) => samePlace(a, b) && a.model.value === b.model.value;

/** A place the agent thinks on now. */
const isCurrentPlace = (view: Pick<AgentBrain, "brain" | "account">, p: IntentPlace) =>
  p.tile.current &&
  (p.tile.kind === "model" || (view.brain === p.tile.kind && (p.account?.id ?? null) === view.account));

const limitedNow = (p: IntentPlace, now: number) =>
  p.account?.usage ? planState(p.account.usage, now).state === "limited" : false;

const byValue = rowLookup<AgentBrain["options"][number]["models"][number]>((m) => m.value, "first");
const catalogLabels = new WeakMap<readonly Model[], (label: string) => string>();

/** Preserve catalog order even when a short label matches an earlier suffix and a later exact name. */
function labelLookup(models: readonly Model[]) {
  const cached = catalogLabels.get(models);
  if (cached) return cached;
  const labels = new Map<string, string>();
  for (const { label } of models) {
    for (let start = 0; ; ) {
      const key = label.slice(start);
      if (!labels.has(key)) labels.set(key, label);
      const space = label.indexOf(" ", start);
      if (space < 0) break;
      start = space + 1;
    }
  }
  const lookup = (key: string) => labels.get(key) ?? key;
  catalogLabels.set(models, lookup);
  return lookup;
}

/** A catalog model by id, where a dated or `[1m]` id or a thinking level's slug (`gemini-4-argon-high`) names its base. */
function catalogModel(models: readonly Model[], id: string | undefined) {
  if (!id) return undefined;
  const exact = byId(models, id);
  if (exact) return exact;
  const base = id.replace(/\[[^\]]*\]$/, "").replace(/-\d{8}$/, "");
  return byId(models, base) ?? models.find((m) => base.startsWith(`${m.id}-`));
}

/**
 * A model's size and list prices: a key's from the catalog; a plan's by Claude's alias (Opus large, Sonnet medium,
 * Haiku small), a coding plan's alias or what its maker sells it as, else its catalog row (Codex and Gemini name one).
 */
function modelFacts(
  view: Pick<AgentBrain, "options">,
  place: IntentPlace,
  value: string,
  models: readonly Model[],
): { tier: ModelTier | undefined; price: number | undefined } {
  if (place.tile.kind === "model") {
    const m = byId(models, value);
    return { tier: m?.tier, price: m ? m.inputUsdPerMTok + m.outputUsdPerMTok : undefined };
  }
  const plan = planOf(place.account?.provider);
  if (plan) {
    const m = planRow(plan.claudeCode.models, value);
    const tier = m?.alias ? ALIAS_TIER[m.alias] : m?.tag ? TAG_TIER[m.tag] : undefined;
    return { tier, price: undefined };
  }
  const option = byValue(view.options.find((o) => o.kind === place.tile.kind)?.models, value);
  const row = catalogModel(models, option?.modelId ?? value);
  const alias = PLAN_ALIASES.find((a) => a === value);
  return {
    tier: alias && place.tile.kind === "claude_code" ? ALIAS_TIER[alias] : row?.tier,
    price: row ? row.inputUsdPerMTok + row.outputUsdPerMTok : undefined,
  };
}

/**
 * Every model the agent could switch to in one pick (the model picker's own tiles and lists), with its size. A model
 * the catalog gives no size to counts as large when it costs more than that place's medium one: a maker's flagship,
 * which people choose (Fable, GPT-6 Astra). Automático and models the plan refused are left out.
 */
export function intentMenu(
  t: TFunction,
  locale: string,
  view: Parameters<typeof modelPickerTiles>[1] & Pick<AgentBrain, "effectiveModel" | "lackedModels">,
  ownerUserId: string | null,
  api: [string, ModelChoice[]][],
  apiModel: string | null,
  models: readonly Model[],
  now = Date.now(),
) {
  const places = intentPlaces(t, view, ownerUserId, api, apiModel, models);
  const stuck = limitedHere(view, places, now);
  const stuckPlace = stuck ? places.find((p) => p.account === stuck) : undefined;
  const autoPlace =
    places.find((p) => isCurrentPlace(view, p)) ??
    (view.brain === "model" ? places.find((p) => p.tile.kind === "model") : undefined);
  const label = labelLookup(models);
  let auto: AutoOption | null = null;
  const options: IntentOption[] = [];
  // Direct sign-ins on the same tile share its CLI list. Only the current account
  // has a checked row. Key accounts have their own model lists and refusals.
  let direct: { tile: PickerTile; rows: IntentOption[] } | undefined;
  for (const place of places) {
    const { tile, account } = place;
    if (account?.signedOut) continue;
    const shared = account && account.provider === null && place !== autoPlace;
    if (shared && direct?.tile === tile) {
      for (const o of direct.rows) options.push({ ...o, account, model: { ...o.model } });
      continue;
    }
    const start = options.length;
    const rows = modelPickerModels(t, locale, view, tile, account, api, apiModel, now);
    if (place === autoPlace && !stuck) {
      const model = rows.find((m) => m.auto);
      if (model) auto = { ...place, model, current: tile.kind === "model" ? isAuto(apiModel) : model.checked };
    }
    const facts = rows
      .filter((m) => !m.auto && !m.refused)
      .map((m) => ({ m, ...modelFacts(view, place, m.value, models) }));
    const medium = facts.find((f) => f.tier === "medium")?.price;
    for (const f of facts) {
      const tier = f.tier ?? (medium !== undefined && f.price !== undefined && f.price > medium ? "large" : undefined);
      if (!tier) continue;
      const key = tile.kind === "model" ? byId(models, f.m.value) : undefined;
      options.push({
        ...place,
        model: f.m,
        label: label(f.m.label),
        tier,
        prices: key ? { input: key.inputUsdPerMTok, output: key.outputUsdPerMTok } : null,
        current: f.m.checked,
        sized: f.tier !== undefined,
        cost: f.price ?? 0,
      });
    }
    if (shared && tile.accounts.length > 1) direct = { tile, rows: options.slice(start) };
  }
  return { options, places, auto, stuck, stuckPlace, picks: intentChoices(view, options, now, stuck !== null) };
}

export const intentOptions = (...args: Parameters<typeof intentMenu>) => intentMenu(...args).options;
export const autoOption = (...args: Parameters<typeof intentMenu>) => intentMenu(...args).auto;

/**
 * Of one place's models of a size, the one an intent takes: one the catalog or the plan sized before one only its price
 * called large (Opus before Fable), then the costliest for the smartest and the cheapest otherwise, then the list's order.
 */
const better = (a: IntentOption, b: IntentOption, intent: Intent) =>
  a.sized !== b.sized ? a.sized : intent === "smart" ? a.cost > b.cost : a.cost < b.cost;

/**
 * Every account and key the picker lists, models aside: `limitedHere` reads the current one from here, since a place at
 * its limit may list no model the intents size (every one refused, or none in the catalog) and so be absent from
 * `intentOptions`.
 */
export function intentPlaces(
  t: TFunction,
  view: Parameters<typeof modelPickerTiles>[1],
  ownerUserId: string | null,
  api: [string, ModelChoice[]][],
  apiModel: string | null,
  models: readonly Model[],
): IntentPlace[] {
  return modelPickerTiles(t, view, ownerUserId, api, apiModel, models).flatMap((tile): IntentPlace[] =>
    tile.kind === "model" ? [{ tile, account: undefined }] : tile.accounts.map((account) => ({ tile, account })),
  );
}

/**
 * The sheet's three choices, one per intent, by one rule:
 *
 * 1. The model the agent runs now, when it has the intent's size: that intent shows it, marked "Atual".
 * 2. Else a model of that size where the agent thinks now (its account, or its key): changing how smart it is
 *    never moves it to another account by itself.
 * 3. Else that size on another of the agent's accounts or keys: plans before keys (a plan is already paid for),
 *    the one with the most room first, then the picker's order. An account at its limit is never offered.
 *
 * Where the agent thinks now is at its limit (`limitedHere`), it is left out like any other at its limit: the person
 * opened the sheet to get the agent going again, so each intent moves it to another account or key (ADR doug-0003,
 * addendum 2026-11-28). An intent with nothing of its size anywhere is left out.
 */
export function intentChoices(
  view: Pick<AgentBrain, "brain" | "account">,
  options: readonly IntentOption[],
  now = Date.now(),
  stuck = limitedHere(view, options, now) !== null,
): { intent: Intent; option: IntentOption }[] {
  return INTENTS.flatMap((intent) => {
    const tier = INTENT_TIER[intent];
    let pick: IntentOption | undefined;
    let rank = Infinity;
    for (const o of options) {
      if (o.tier !== tier) continue;
      const here = isCurrentPlace(view, o);
      const usage = o.account?.usage;
      const state = usage ? planState(usage, now) : null;
      if ((stuck || !here) && state?.state === "limited") continue;
      if (o.current) return [{ intent, option: o }];
      // Strict improvement preserves picker order across places with equal use.
      const next = here ? -1 : o.tile.kind === "model" ? Infinity : (state?.used ?? 0);
      if (!pick || next < rank || (samePlace(o, pick) && better(o, pick, intent))) {
        pick = o;
        rank = next;
      }
    }
    return pick ? [{ intent, option: pick }] : [];
  });
}

/**
 * The account the agent thinks with, when it is at its plan's limit now: "Trocar a IA" says so and moves it elsewhere.
 * Null on a key, on an account with room, or with nothing known of its use.
 */
export function limitedHere(
  view: Pick<AgentBrain, "brain" | "account">,
  options: readonly IntentPlace[],
  now = Date.now(),
): PickerAccount | null {
  const here = options.find((o) => isCurrentPlace(view, o) && o.account);
  return here?.account && limitedNow(here, now) ? here.account : null;
}

/** A manual choice can outlive a refresh. Return only a current, available row of this size. */
export function selectedIntent(
  menu: Pick<ReturnType<typeof intentMenu>, "options" | "picks">,
  intent: Intent,
  moved?: IntentOption,
  now = Date.now(),
) {
  const suggested = menu.picks.find((p) => p.intent === intent)?.option;
  if (!suggested || !moved) return suggested;
  return menu.options.find((o) => o.tier === suggested.tier && samePick(o, moved) && !limitedNow(o, now)) ?? suggested;
}

/** An option thinks somewhere else than the agent does now: its line names the account it would move to. */
export const movesAccount = (view: Pick<AgentBrain, "brain" | "account">, o: IntentPlace) => !isCurrentPlace(view, o);

/**
 * The other places a chosen size runs on ("Roda na conta"): every account or key with a model of that size, the
 * chosen one first, each with the model the rule would take there; with `stuck` (`limitedHere`), never the account at
 * its limit.
 */
export function placesFor(
  options: readonly IntentOption[],
  chosen: IntentOption,
  intent: Intent,
  now = Date.now(),
  stuck = false,
): IntentOption[] {
  // The current account stays listed while it has room or its limit is not what the sheet is about; never once it is.
  const sized = options.filter((o) => o.tier === chosen.tier && ((!stuck && o.current) || !limitedNow(o, now)));
  if (sized.length < 2) return sized;
  const best = new Map<string, IntentOption>();
  const priority = (o: IntentOption) => (samePick(o, chosen) ? 2 : o.current ? 1 : 0);
  for (const o of sized) {
    const key = `${o.tile.key}|${o.account?.id ?? ""}`;
    const old = best.get(key);
    if (!old || priority(o) > priority(old) || (!priority(old) && better(o, old, intent))) best.set(key, o);
  }
  const picks = [...best.values()];
  const index = picks.findIndex((o) => samePick(o, chosen));
  if (index > 0) picks.unshift(...picks.splice(index, 1));
  return picks;
}

/** "Automático" where the agent thinks now: a pick of the same account or key, with no size of its own. */
export interface AutoOption extends IntentPlace {
  model: PickerModel;
  /** The agent is on Automático there now. */
  current: boolean;
}

/** How the agent thinks now, as the sheet's "Agora" lists it, each fact one row. */
export interface AgentNow {
  /** On a plan: the account by its card's title, its login (its owner's eyes only) and whose it is; null on a key. */
  account: { mark: string; title: string; login: string | null; owner: string | null; mine: boolean } | null;
  /** On a plan with no account chosen: the computer's own sign-in. */
  ownSignIn: boolean;
  /** On a key: its maker (a `ProviderLogo` id). */
  keyProvider: string | null;
  /** The model is picked per task. */
  auto: boolean;
  /** `auto` with Automático (or chosen so); null: the model's own default (a key with none chosen). */
  effort: EffortLevel | "auto" | null;
  /** The context limit; null: the model's whole window. */
  contextTokens: number | null;
}

export function agentNow(
  view: Pick<AgentBrain, "brain" | "account" | "accounts" | "effectiveModel" | "effort" | "contextTokens">,
  apiModel: string | null,
  models: readonly Model[],
): AgentNow {
  const onKey = view.brain === "model";
  const a = onKey ? undefined : view.accounts.find((x) => x.id === view.account);
  const auto = isAuto(onKey ? apiModel : view.effectiveModel);
  return {
    account: a
      ? {
          mark: a.provider ?? a.kind,
          title: accountCardTitle(a),
          login: a.email ? breakableEmail(a.email) : null,
          owner: a.ownerName?.split(" ")[0] ?? null,
          mine: a.mine,
        }
      : null,
    ownSignIn: !onKey && !a,
    keyProvider: onKey ? (apiProviderOf(apiModel, models) ?? null) : null,
    auto,
    effort: auto || isAuto(view.effort) ? "auto" : effortOf(view.brain, view.effort),
    contextTokens: isContextLimit(view.contextTokens) ? view.contextTokens : null,
  };
}

/** A rough dollar in reais for list prices (a fixed rate, read 2026-11-17): the line says "≈". */
export const BRL_PER_USD = 5.4;

const brl = (digits: number) =>
  perLocale(
    (locale) =>
      new Intl.NumberFormat(locale, {
        style: "currency",
        currency: "BRL",
        minimumFractionDigits: digits,
        maximumFractionDigits: digits,
      }),
  );
const reais = brl(0),
  cents = brl(2);

/** A key's list prices in reais per million tokens, input and output: cents under R$ 10 ("R$ 2,70"), whole above ("R$ 54"). */
export function pricesInReais(prices: { input: number; output: number }, locale = "pt-BR") {
  const fmt = (usd: number) =>
    (usd * BRL_PER_USD < 10 ? cents : reais)(locale)
      .format(usd * BRL_PER_USD)
      .replace(/\u00a0/g, " ");
  return { input: fmt(prices.input), output: fmt(prices.output) };
}

// ── "Se a cota acabar, usar" ──

/**
 * The account an agent's turn goes to when its own reaches 90% (ADR doug-0003, addendum 2026-11-14): the first of the
 * viewer's stand-in order on the agent's computer that isn't the one it thinks with and is signed in. Null: none.
 */
export function standInFor<A extends Pick<MachineAccount, "id" | "mine" | "status" | "useOrder">>(
  accounts: readonly A[],
  thinksWith: string | null | undefined,
): A | null {
  let best: A | null = null;
  for (const a of accounts) {
    if (
      a.mine &&
      a.id !== thinksWith &&
      a.status === "active" &&
      typeof a.useOrder === "number" &&
      (!best || a.useOrder < (best.useOrder ?? Infinity))
    )
      best = a;
  }
  return best;
}

/**
 * The viewer's order after making `first` its first stand-in, the rest kept after it in their order. The order is the
 * person's, for every agent of theirs, as Contas reserva sets it.
 */
export function standInOrderWith(
  accounts: readonly Pick<MachineAccount, "id" | "mine" | "useOrder">[],
  first: string,
): string[] {
  const order = accounts
    .filter((a) => a.mine && typeof a.useOrder === "number")
    .sort((a, b) => (a.useOrder ?? 0) - (b.useOrder ?? 0))
    .map((a) => a.id);
  return [first, ...order.filter((id) => id !== first)];
}
