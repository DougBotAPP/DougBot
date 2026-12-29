import type { TFunction } from "i18next";
import type { Agent, MailAccount, Routine } from "../api/types";
import { createsRoutinesFor } from "./audience";
import type { RunStatus } from "./calendar";
import { cronSentence } from "./cron-words";
import { capitalize, nextLabel, relativeTime, routineZone, whenAt } from "./format";
import { fromApiRule, ruleSentence } from "./recurrence";
import { isInbox } from "./routine-form";
import {
  hasFired,
  isEventDriven,
  isRunning,
  pausedFix,
  type RoutineFix,
  RUN_SLOTS,
  runPixelStatus,
  runPixels,
} from "./routine-view";
import { onceParts, timezoneName } from "./routines";
import { rowLookup } from "./row-lookup";

type Address = Pick<MailAccount, "id" | "address">;
const mailbox = rowLookup<Address>((m) => m.id, "first");

/** One formatter per language, local day, zone and immutable mailbox query. */
export function routineWhen(
  t: TFunction,
  language: string,
  myZone: string,
  today: string,
  mailboxes: readonly Address[] | undefined,
) {
  const labels = new WeakMap<Routine["trigger"], string>();
  function describe(r: Pick<Routine, "trigger">) {
    if (r.trigger.type === "email") {
      const { accountId, folder } = r.trigger;
      const address = mailbox(mailboxes, accountId)?.address ?? t("mail.routine.unknownMailbox");
      return folder && !isInbox(folder)
        ? t("mail.routine.whenFolder", { address, folder })
        : t("mail.routine.when", { address });
    }
    if (r.trigger.type === "event") return t(`routines.event.${r.trigger.event}`);
    if (r.trigger.type === "webhook") return t("routines.webhook.when");
    if (r.trigger.type === "connector") {
      const to = r.trigger.filter.to;
      return to ? t("mail.routine.when", { address: to }) : t("mail.routine.whenMillionSend");
    }
    const zone = r.trigger.timezone || "UTC";
    const zoneNote = zone !== myZone ? ` (${timezoneName(zone, language)})` : "";
    if (r.trigger.type === "once")
      return t("routines.once", { ...onceParts(language, r.trigger.at, zone), zone: zoneNote });
    const sentence = r.trigger.rule
      ? ruleSentence(t, language, fromApiRule(r.trigger.rule, today), new Date(), false)
      : cronSentence(t, r.trigger.cron);
    return `${sentence}${zoneNote}`;
  }
  return (r: Pick<Routine, "trigger">) => {
    const cached = labels.get(r.trigger);
    if (cached !== undefined) return cached;
    const value = describe(r);
    labels.set(r.trigger, value);
    return value;
  };
}

/**
 * The one-tap fix a paused routine offers me (`pausedFix`), for who changes it (`canManage`). "Take over" makes it
 * mine, the server's create check (`takeOverRoutine`, ADR 0053 §6.2): only where I may make one for its agent
 * (`createsRoutinesFor`, its entry in the directory; ADR 0085 addendum of 2026-11-17).
 */
export function fixFor(
  r: Pick<Routine, "active" | "pausedReason" | "target" | "canManage">,
  agent: Pick<Agent, "canManageRoutines" | "canTalk"> | undefined,
): RoutineFix | null {
  const fix = r.canManage ? pausedFix(r) : null;
  return fix === "take_over" && !createsRoutinesFor(agent) ? null : fix;
}

// ── What the row says under the "when" ──────────────────────────────────────

/**
 * The line under the "when": working now, fired at (a one-off), paused, an event's or an email's week, or the
 * next run (in minutes within the hour, hours and minutes within 20 hours, else the day and time).
 */
export type NextLine =
  | { kind: "running" }
  | { kind: "fired"; at: string }
  | { kind: "canceled" }
  | { kind: "paused" }
  | { kind: "event" | "email" | "webhook"; week: number }
  | { kind: "none" }
  | { kind: "soon" }
  | { kind: "minutes"; minutes: number }
  | { kind: "hours"; h: number; m: number }
  | { kind: "at"; iso: string };

export function nextLine(
  r: Pick<Routine, "state" | "trigger" | "active" | "lastRun" | "recentRuns" | "nextRunAt">,
  now: Date,
  appointment?: string,
): NextLine {
  if (!appointment) {
    if (isRunning(r)) return { kind: "running" };
    if (hasFired(r)) return r.lastRun ? { kind: "fired", at: r.lastRun.at } : { kind: "canceled" };
    if (!r.active) return { kind: "paused" };
    if (isEventDriven(r)) {
      let week = 0;
      for (const x of r.recentRuns) {
        const age = now.getTime() - Date.parse(x.at);
        if (age >= 0 && age < 7 * 86_400_000) week++;
      }
      const kind = r.trigger.type === "connector" ? "email" : r.trigger.type;
      return { kind: kind === "email" || kind === "webhook" ? kind : "event", week };
    }
  }
  const at = appointment ?? r.nextRunAt;
  if (!at) return { kind: "none" };
  const ms = Date.parse(at) - now.getTime();
  if (ms <= 60_000) return { kind: "soon" };
  if (ms < 3_600_000) return { kind: "minutes", minutes: Math.floor(ms / 60_000) };
  if (ms < 20 * 3_600_000)
    return { kind: "hours", h: Math.floor(ms / 3_600_000), m: Math.floor((ms % 3_600_000) / 60_000) };
  return { kind: "at", iso: at };
}

/** The runs' caption beside the strip: working, never ran, silent in N of M, stopped, or the last one. */
export type RunCaption =
  | { kind: "running" }
  | { kind: "never" }
  | { kind: "silentOf"; count: number; total: number }
  | { kind: "stopped"; at: string }
  | { kind: "last"; status: RunStatus; at: string };

type RunHistory = Pick<Routine, "state" | "recentRuns" | "lastRun">;
export function recentOf(r: RunHistory) {
  return r.recentRuns.length ? r.recentRuns : r.lastRun ? [r.lastRun] : [];
}

export function runCaption(r: RunHistory, runs = runPixels(recentOf(r))): RunCaption {
  if (isRunning(r)) return { kind: "running" };
  // The finished runs (one at work is the strip's own "running").
  const last = runs[0];
  if (!last) return { kind: "never" };
  const silent = runs.filter((x) => x.status === "silent").length;
  if (last.status === "silent" && silent > 1) return { kind: "silentOf", count: silent, total: runs.length };
  // A person stopped it: that's no skipped slot (the strip draws both alike).
  if (last.status === "skipped" && recentOf(r).find((x) => runPixelStatus(x.status))?.status === "canceled")
    return { kind: "stopped", at: last.at };
  return { kind: "last", status: last.status, at: last.at };
}

export function nextText(t: TFunction, language: string) {
  return (r: Routine, now: Date, appointment?: string): string => {
    const n = nextLine(r, now, appointment);
    switch (n.kind) {
      case "running":
        return t("routines.runningNow");
      case "fired":
        return t("routines.firedAt", { when: whenAt(t, language, n.at, now) });
      case "canceled":
        return t("routines.canceled");
      case "paused":
        return t("routines.paused");
      case "email":
        return n.week > 0 ? t("mail.routine.thisWeek", { count: n.week }) : t("mail.routine.waiting");
      case "event":
        return n.week > 0 ? t("routines.eventThisWeek", { count: n.week }) : t("routines.waitingEvent");
      case "webhook":
        return n.week > 0 ? t("routines.eventThisWeek", { count: n.week }) : t("routines.webhook.waiting");
      case "none":
        return "";
      case "soon":
        return t("routines.nextSoon");
      case "minutes":
        return t("routines.nextIn", { when: t("format.inMinutes", { count: n.minutes }) });
      case "hours":
        return t("routines.nextIn", {
          when: n.m ? t("routines.hoursMinutes", { h: n.h, m: n.m }) : t("format.inHours", { count: n.h }),
        });
      case "at":
        return t("routines.next", {
          when: nextLabel(language, n.iso, appointment ? undefined : routineZone(r.trigger)),
        });
    }
  };
}

export function runWords(t: TFunction, language: string) {
  return {
    status: (s: RunStatus) => t(`routines.statusWord.${s}`),
    caption: (r: Routine, now: Date, runs: ReturnType<typeof runPixels>) => {
      const c = runCaption(r, runs);
      switch (c.kind) {
        case "running":
          return t("routines.runningNow");
        case "never":
          return t("routines.neverRan");
        case "silentOf":
          return t("routines.silentOf", { count: c.count, total: c.total });
        case "stopped":
          return t("routines.lastRun.stopped", { when: relativeTime(t, language, c.at, now) });
        case "last":
          return t(`routines.lastRun.${c.status}`, { when: relativeTime(t, language, c.at, now) });
      }
    },
    label: (pixels: ReturnType<typeof runPixels>) => {
      const runs = pixels.slice(0, RUN_SLOTS);
      if (runs.length === 0) return t("routines.stripNone");
      // A sentence per run. The first follows the label's colon, so only the others start with a capital.
      const list = runs.map((x, i) => {
        const when = whenAt(t, language, x.at);
        return `${i > 0 ? capitalize(when, language) : when}: ${t(`routines.statusWord.${x.status}`)}`;
      });
      return t("routines.stripLabel", { list: list.join(". ") });
    },
  };
}
