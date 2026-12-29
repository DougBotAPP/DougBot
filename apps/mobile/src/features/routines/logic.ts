import type { Routine, RoutineTarget } from "@dougbot/client";

export { type NextLine, nextLine, type RunCaption, runCaption } from "@dougbot/client/lib/routine-labels";
export { horizonPos, horizonRange, horizonTicks } from "@dougbot/client/lib/routine-view";

import {
  foldRoutineSearch,
  groupRoutines,
  HORIZON_AHEAD,
  hasFired,
  isDoneOnce,
  isEventDriven,
  isPaused,
  isRunning,
  type RoutineFix,
  routineTitle as titleOf,
} from "@dougbot/client/lib/routine-view";
import type { IconName } from "@/ui";

export * from "@dougbot/client/lib/routine-form";
export { HORIZON_BACK, isAtWork, RUN_SLOTS, routineMailTrouble as mailTrouble } from "@dougbot/client/lib/routine-view";
export { HORIZON_AHEAD, hasFired, isDoneOnce, isEventDriven, isPaused, isRunning };

/**
 * Rotinas on the phone, as pure rules (the web's `RoutinesPage` says the same): which routines are live,
 * paused or done, what the list shows under each filter, what the "next" and the runs' lines say, the icons,
 * and the form's draft turned into what the API takes (a new routine, or only what changed). No React Native,
 * no i18n: the screens turn the answers into words.
 */

/** A plain reminder from the chat: the agent's own message at a time, no run (nothing to run or stop). */
export const isReminder = (r: Pick<Routine, "target">) =>
  r.target.type === "conversation" && r.target.reminder === true;

/**
 * A title for the row: a routine made from a chat message may be named with its whole prompt; a widget's routine is
 * its widget's title (ADR 0135).
 */
export function routineTitle(r: Pick<Routine, "name" | "prompt"> & Partial<Pick<Routine, "widget">>): string {
  return r.widget?.title || titleOf(r);
}

/** Every N minutes for a routine kept as a cron (`*\/N * * * *`, no rule); null otherwise. */
export { everyMinutes } from "@dougbot/client/lib/cron-words";

// ── The list ────────────────────────────────────────────────────────────────

export const STATUS_FILTERS = ["all", "attention", "active", "paused", "event"] as const;
export type StatusFilter = (typeof STATUS_FILTERS)[number];
/** Todas, Rotinas, Tarefas únicas, Concluídas (docs/adr/doug-0153-one-off-scheduled-tasks.md). */
export const KIND_FILTERS = ["all", "recurring", "once", "done"] as const;
export type KindFilter = (typeof KIND_FILTERS)[number];

export interface RoutineSections<T> {
  /** "No ar" (or "Pausadas" when that is the filter). */
  live: T[];
  paused: T[];
  /** One-offs that already ran: "Concluídos (n)", folded, only under "Todas". */
  done: T[];
  counts: Record<StatusFilter, number>;
  /** A search, an agent or a status narrows the list (nothing left says "Nenhuma rotina com esses filtros"). */
  filtered: boolean;
}

/**
 * The list under the search, the agent and the status, in the server's order: the counts are of what the
 * search and the agent leave (done one-offs apart), as on the web. `whenOf` is the "when" in words (searched).
 */
export function routineSections<T extends Routine>(
  list: readonly T[],
  filter: { status: StatusFilter; kind?: KindFilter; agentId: string | null; query: string },
  whenOf: (r: T) => string,
): RoutineSections<T> {
  const kind = filter.kind ?? "all";
  const query = foldRoutineSearch(filter.query.trim());
  const shown = list.filter(
    (r) =>
      (!filter.agentId || r.agentId === filter.agentId) &&
      (!query ||
        foldRoutineSearch(`${r.name} ${r.prompt ?? ""} ${r.widget?.title ?? ""}`).includes(query) ||
        (r.trigger.type === "schedule" && r.trigger.cron.includes(query)) ||
        foldRoutineSearch(whenOf(r)).includes(query)),
  );
  const { live, paused, done, counts } = groupRoutines(shown, kind, filter.status);
  return {
    live,
    paused,
    done,
    counts,
    filtered: Boolean(filter.agentId) || query.length > 0 || filter.status !== "all" || kind !== "all",
  };
}

/** The agents with routines, in the order they first appear (the agent filter, only with two or more). */
export function routineAgents(list: readonly Pick<Routine, "agentId">[]): string[] {
  return [...new Set(list.map((r) => r.agentId))];
}

// ── Icons (the phone's set) ─────────────────────────────────────────────────

/** Where it delivers: a DM, a thread, a channel, the Drive. */
export function targetIcon(target: RoutineTarget): IconName {
  switch (target.type) {
    case "dm":
      return "chat";
    case "conversation":
      return target.threadId ? "reply" : "hash";
    case "artifact":
      return "doc";
    case "widget":
      return "chart";
    default:
      return "hash";
  }
}

/** What starts it: an event, an email, a reminder, the clock. */
export function whenIcon(r: Pick<Routine, "trigger" | "target">): IconName {
  if (r.trigger.type === "event") return "bolt";
  if (r.trigger.type === "email" || r.trigger.type === "connector") return "mail";
  if (r.trigger.type === "webhook") return "globe";
  if (r.trigger.type === "once" && isReminder(r)) return "bell";
  return "clock";
}

/** The state chip's icon (`routineStateWords`' names in the phone's set; running shows the agent's orbit). */
export const STATE_ICON: Record<"repeat" | "pause" | "alert" | "computer" | "waiting" | "spinner", IconName> = {
  repeat: "clock",
  pause: "pause",
  alert: "x",
  computer: "laptop",
  waiting: "wait",
  spinner: "clock",
};

/** A one-tap fix's icon. */
export const FIX_ICON: Record<RoutineFix, IconName> = { add_agent: "plus", take_over: "join", resume: "play" };

/** The routines with a lane: active, on the clock, not a one-off that already ran. */
export const horizonLanes = <T extends Routine>(list: readonly T[]) =>
  list.filter((r) => r.active && !isDoneOnce(r) && !isEventDriven(r));

/**
 * The next run's tag on a lane: in minutes within the hour, else its time. None while it runs, and for an hourly
 * routine only within the hour (its tags would crowd the lane).
 */
export function laneTag(
  r: Pick<Routine, "state" | "trigger">,
  future: readonly string[],
  now: Date,
): { kind: "soon"; minutes: number; at: string } | { kind: "at"; at: string } | null {
  const next = future[0];
  if (!next || isRunning(r)) return null;
  const ms = new Date(next).getTime() - now.getTime();
  const soon = ms < 3_600_000;
  if (!soon && r.trigger.type === "schedule" && r.trigger.rule?.freq === "hourly") return null;
  return soon ? { kind: "soon", minutes: Math.max(1, Math.floor(ms / 60_000)), at: next } : { kind: "at", at: next };
}

/** A long toast in two parts: its first sentence as the title, the rest under it (the title takes one line). */
export function toastParts(text: string): { title: string; subtitle?: string } {
  const at = text.indexOf(". ");
  if (at < 0 || at + 2 >= text.length) return { title: text };
  return { title: text.slice(0, at + 1), subtitle: text.slice(at + 2) };
}
