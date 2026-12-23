import type { TFunction } from "i18next";
import type { Message, RondaSchedule } from "../api/types";
import {
  type Initiative,
  PROACTIVE_SOURCES,
  PROACTIVE_TOPICS,
  type ProactivityPatch,
  type ProactivityPrefs,
  type ProactivityView,
} from "./proactivity";

export const schedules = ["off", "daily", "three_daily", "hourly"] as const satisfies readonly RondaSchedule[];

// A follow-up can have more than one reminder in the same DM. Only its current message has live controls.
export function currentInitiative(
  items: readonly Initiative[],
  message: Pick<Message, "id" | "channelId" | "author" | "meta">,
) {
  const id = message.meta?.proactiveId;
  return message.author.type === "agent" && typeof id === "string"
    ? items.find(
        (item) =>
          item.id === id &&
          item.messageId === message.id &&
          item.channelId === message.channelId &&
          item.agentId === message.author.id,
      )
    : undefined;
}

export const canResume = (item: Initiative) => item.status === "paused" || item.status === "snoozed";

export function initiativeStatus(t: TFunction, locale: string, item: Initiative) {
  if (item.status === "snoozed" && item.until) {
    const when = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(
      new Date(item.until),
    );
    return t("proactivity.until", { when });
  }
  return t(`proactivity.status.${item.status}`);
}

export function validSnooze(at: Date, now = Date.now()) {
  const wait = at.getTime() - now;
  return wait > 0 && wait <= 365 * 86_400_000;
}

export function tomorrowMorning(now = new Date()) {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 9);
}

export interface Choice {
  label: string;
  value: string;
  options: { label: string; value: string }[];
  patch: (value: string) => ProactivityPatch;
}

export function proactivityChoices(t: TFunction, prefs: ProactivityPrefs) {
  const modes = (["instant", "digest", "off"] as const).map((value) => ({
    value,
    label: t(`proactivity.mode.${value}`),
  }));
  const topics = PROACTIVE_TOPICS.map(
    (topic): Choice => ({
      label: t(`proactivity.topics.${topic}`),
      value: prefs.topics[topic],
      options: modes,
      patch: (value) => ({ topics: { ...prefs.topics, [topic]: value } }),
    }),
  );
  const hours = Array.from({ length: 24 }, (_, i) => ({ value: String(i), label: `${String(i).padStart(2, "0")}:00` }));
  const limits = Array.from({ length: 20 }, (_, i) => ({ value: String(i + 1), label: String(i + 1) }));
  const timing = (["startHour", "endHour", "dailyLimit"] as const).map(
    (field): Choice => ({
      label: t(`proactivity.${field}`),
      value: String(prefs[field]),
      options: field === "dailyLimit" ? limits : hours,
      patch: (value) => ({ [field]: Number(value) }),
    }),
  );
  const sources = PROACTIVE_SOURCES.map((source) => {
    const on = prefs.sources.includes(source);
    const label =
      source === "approvals"
        ? t("governance.tabs.approvals")
        : source === "drive"
          ? t("shell.drive")
          : source === "routines"
            ? t("shell.routines")
            : t(`ronda.sectors.${source}`);
    return {
      source,
      label,
      on,
      patch: { sources: on ? prefs.sources.filter((s) => s !== source) : [...prefs.sources, source] },
    };
  });
  return { topics, timing, sources };
}

export function proactivityStats(t: TFunction, locale: string, stats: ProactivityView["stats"]) {
  const numbers = (["sent", "accepted", "dismissed", "ignored", "snoozed"] as const).map((key) => ({
    label: t(`proactivity.stats.${key}`),
    value: String(stats[key]),
  }));
  const usd = new Intl.NumberFormat(locale, { style: "currency", currency: "USD", maximumFractionDigits: 4 });
  return [
    ...numbers,
    {
      label: t("runUsage.columns.cost"),
      value: usd.format(stats.costUsd),
    },
    {
      label: t("proactivity.stats.costPerAcceptance"),
      value: stats.accepted ? usd.format(stats.costUsd / stats.accepted) : "—",
    },
  ];
}
