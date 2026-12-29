import type { TFunction } from "i18next";
import type { AgentAction, Message, StrategyChange, StrategyVersion, StrategyView } from "../api/types";
import { formatDayMonth } from "./format";

/**
 * The strategy's cards in the chat (docs/adr/doug-0173-strategy-in-force.md), the rules both apps share: a swap drawn
 * from its receipt (`strategy.changed`) and "which one holds?" drawn from the reply (`meta.strategies`). Both draw
 * whole at once from what the message carries; `useStrategies` only corrects them when another took the place since.
 */

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v : "");
const strOrNull = (v: unknown) => (typeof v === "string" && v ? v : null);

const MONEY_SPACE = /(\p{Sc}) (?=\d)/gu;

/** Money stays in one piece ("R$ 300"): the line never breaks between the sign and the number. */
export const wholeMoney = (text: string) => text.replace(MONEY_SPACE, "$1 ");

/** A receipt's `params.change`, checked: null for any other receipt. */
export function strategyChangeOf(a: Pick<AgentAction, "params">): StrategyChange | null {
  const raw: unknown = a.params.change;
  if (!isObject(raw) || !str(raw.about) || !str(raw.headline)) return null;
  const was = isObject(raw.previous) && str(raw.previous.headline) ? raw.previous : null;
  return {
    about: str(raw.about),
    headline: wholeMoney(str(raw.headline)),
    why: wholeMoney(str(raw.why)),
    by: strOrNull(raw.by),
    previous: was ? { headline: wholeMoney(str(was.headline)), since: str(was.since) } : null,
    parts: (Array.isArray(raw.parts) ? raw.parts : []).flatMap((p) =>
      isObject(p) && str(p.label) && (str(p.before) || str(p.after))
        ? [
            {
              label: str(p.label),
              before: strOrNull(wholeMoney(str(p.before))),
              after: strOrNull(wholeMoney(str(p.after))),
            },
          ]
        : [],
    ),
  };
}

function versionOf(raw: unknown): StrategyVersion | null {
  if (!isObject(raw) || !str(raw.id) || !str(raw.headline)) return null;
  return {
    id: str(raw.id),
    headline: wholeMoney(str(raw.headline)),
    parts: (Array.isArray(raw.parts) ? raw.parts : []).flatMap((p) =>
      isObject(p) && str(p.label) && str(p.value) ? [{ label: str(p.label), value: wholeMoney(str(p.value)) }] : [],
    ),
    why: wholeMoney(str(raw.why)),
    by: strOrNull(raw.by),
    since: str(raw.since),
    until: strOrNull(raw.until),
    endedBecause: wholeMoney(str(raw.endedBecause)),
  };
}

const viewOf = (raw: unknown): StrategyView | null =>
  isObject(raw) && str(raw.key) && str(raw.about)
    ? {
        key: str(raw.key),
        about: str(raw.about),
        current: versionOf(raw.current),
        history: (Array.isArray(raw.history) ? raw.history : []).flatMap((v) => versionOf(v) ?? []),
      }
    : null;

/** A swap a reply made, with its receipt (whose Desfazer undoes it). */
export interface StrategySwap {
  action: AgentAction;
  change: StrategyChange;
}

const normalizeAbout = (value: string) => value.trim().toLocaleLowerCase();

/**
 * The strategy cards of a message: its swaps, and what it was asked to show. One swapped in the same reply isn't shown
 * a second time, and one that holds nothing (undone since) neither.
 */
export function strategyCardsOf(m: Pick<Message, "actions" | "meta" | "author">): {
  swaps: StrategySwap[];
  views: StrategyView[];
} {
  if (m.author.type !== "agent") return { swaps: [], views: [] };
  const actions = m.actions;
  let swaps: StrategySwap[] | null = null;
  if (actions && actions.length > 0) {
    for (let i = 0; i < actions.length; i++) {
      const action = actions[i] as AgentAction;
      if (action.kind === "strategy.changed") {
        const change = strategyChangeOf(action);
        if (change) {
          swaps ??= [];
          swaps.push({ action, change });
        }
      }
    }
  }
  const shown: unknown = (m.meta as Record<string, unknown> | null | undefined)?.strategies;
  if (!Array.isArray(shown) || shown.length === 0) return { swaps: swaps ?? [], views: [] };
  const swapAbouts = swaps ? swaps.map((s) => normalizeAbout(s.change.about)) : null;
  const views: StrategyView[] = [];
  for (let i = 0; i < shown.length; i++) {
    const v = viewOf(shown[i]);
    if (!v || (!v.current && v.history.length === 0)) continue;
    if (swapAbouts?.includes(normalizeAbout(v.about))) continue;
    views.push(v);
  }
  return { swaps: swaps ?? [], views };
}

/** The strategy as it stands now, for a card drawn from an older reading. */
export const liveStrategy = (view: StrategyView, live: readonly StrategyView[] | undefined): StrategyView =>
  viewOf(live?.find((v) => v.key === view.key)) ?? view;

/**
 * `first`: none before it. `parts`: the same strategy with a detail changed (the budget), said in a compact card.
 * `swap`: another strategy took the place.
 */
export type SwapLook = "first" | "parts" | "swap";
export const swapLook = (c: StrategyChange): SwapLook =>
  !c.previous ? "first" : c.previous.headline === c.headline && changedParts(c).length > 0 ? "parts" : "swap";

export const changedParts = (c: StrategyChange) => c.parts.filter((p) => p.before !== p.after);

/** "Ver o que muda" opens only what the card doesn't say already: the details of a swap. */
export const hasComparison = (c: StrategyChange) => swapLook(c) !== "parts" && c.parts.length > 0;

/** Where a swap stands now: undone, in force, or replaced by a later one (`until`). */
export type SwapState = { kind: "undone" } | { kind: "now" } | { kind: "past"; until: string };

export function swapState({ action, change }: StrategySwap, live: readonly StrategyView[] | undefined): SwapState {
  if (action.undoneAt) return { kind: "undone" };
  if (live && live.length > 0) {
    const targetId = action.target.id;
    for (let i = 0; i < live.length; i++) {
      const v = live[i] as StrategyView;
      if (v.current?.id === targetId) {
        return v.current.until ? { kind: "past", until: v.current.until } : { kind: "now" };
      }
      for (let j = 0; j < v.history.length; j++) {
        const h = v.history[j] as StrategyVersion;
        if (h.id === targetId) return h.until ? { kind: "past", until: h.until } : { kind: "now" };
      }
    }
    // Older than the history it keeps: another holds since. A list read before this swap says nothing about it.
    const targetAbout = normalizeAbout(change.about);
    for (let i = 0; i < live.length; i++) {
      const v = live[i] as StrategyView;
      if (normalizeAbout(v.about) === targetAbout) {
        const later = v.current;
        return later && later.since > action.createdAt ? { kind: "past", until: later.since } : { kind: "now" };
      }
    }
  }
  return { kind: "now" };
}

/** Desfazer while it holds, Refazer once undone, each while its time lasts; null: no button. */
export function swapAct({ action }: StrategySwap, state: SwapState, now = Date.now()): "undo" | "redo" | null {
  if (state.kind === "past" || Date.parse(action.undoableUntil) <= now) return null;
  return state.kind === "undone" ? "redo" : "undo";
}

/** Who may take it back here: who decided it, and who manages the agent (the server checks again). */
export const mayActOnSwap = (
  { action }: StrategySwap,
  viewerId: string | null | undefined,
  agent: { canManage?: boolean; ownerUserId?: string | null } | undefined,
) =>
  Boolean(viewerId) &&
  (action.requestedByUserId === viewerId || agent?.canManage === true || agent?.ownerUserId === viewerId);

/** A swap's words, in the reader's language. */
export function swapWords(
  t: TFunction,
  locale: string,
  swap: StrategySwap,
  state: SwapState,
  who: { viewerId: string | null | undefined; undoneBy: string | null },
) {
  const { action, change } = swap;
  const look = swapLook(change);
  const undone = state.kind === "undone";
  const title = undone
    ? t(look === "first" ? "strategyCard.firstUndone" : "strategyCard.changedUndone")
    : t(look === "first" ? "strategyCard.first" : look === "parts" ? "strategyCard.adjusted" : "strategyCard.changed");
  const decided =
    action.requestedByUserId && action.requestedByUserId === who.viewerId
      ? t("strategyCard.byYou")
      : change.by
        ? t("strategyCard.by", { name: change.by })
        : null;
  return {
    title,
    /** Over the one before. */
    before: undone
      ? t("strategyCard.back")
      : change.previous?.since
        ? t("strategyCard.left", { date: formatDayMonth(locale, change.previous.since) })
        : t("strategyCard.out"),
    /** Over the new one. */
    after: undone
      ? t("strategyCard.out")
      : state.kind === "past"
        ? t("strategyCard.until", { date: formatDayMonth(locale, state.until) })
        : t("strategyCard.now"),
    why: change.why ? t("strategyCard.reason", { why: change.why }) : null,
    foot: undone ? (who.undoneBy ? t("agentActions.undoneBy", { name: who.undoneBy }) : null) : decided,
  };
}

/** One line of "which one holds?": the day span over the headline, and why it left. */
export interface TimelineEntry {
  id: string;
  now: boolean;
  when: string;
  headline: string;
  parts: { label: string; value: string }[];
  why: string | null;
}

/** The one in force, its details with it, then the ones before, each with its days and the reason it left. */
export function strategyTimeline(t: TFunction, locale: string, view: StrategyView): TimelineEntry[] {
  const day = (iso: string) => formatDayMonth(locale, iso);
  const span = (v: StrategyVersion) => {
    const [from, to] = [day(v.since), day(v.until ?? v.since)];
    return from === to ? from : t("strategyCard.span", { from, to });
  };
  return [
    ...(view.current
      ? [
          {
            id: view.current.id,
            now: true,
            when: t("strategyCard.nowSince", { date: day(view.current.since) }),
            headline: view.current.headline,
            parts: view.current.parts,
            why: null,
          },
        ]
      : []),
    ...view.history.map((v) => ({
      id: v.id,
      now: false,
      when: span(v),
      headline: v.headline,
      parts: [],
      why: v.endedBecause ? t("strategyCard.reason", { why: v.endedBecause }) : null,
    })),
  ];
}
