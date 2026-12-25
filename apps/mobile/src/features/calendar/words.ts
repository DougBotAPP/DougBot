import type { AgendaEvent, AgendaTask, TaskRepeat } from "@dougbot/client";
import { placeLink, shortLength, taskMinutes } from "@dougbot/client/lib/agenda";
import { lateWords, repeatRule } from "@dougbot/client/lib/agenda-words";
import { shortDay } from "@dougbot/client/lib/calendar";
import { dateOnly, toYmd } from "@dougbot/client/lib/format";
import type { TFunction } from "i18next";
import { type RecurrenceRule, ruleSentence } from "../routines/rule";

/** "Toda semana, sex": a repeat as the routines say theirs. */
export const repeatText = (t: TFunction, locale: string, rule: TaskRepeat) =>
  ruleSentence(t, locale, repeatRule(rule) as unknown as RecurrenceRule, new Date(), false);

/** A task's facts in one line, as the web's `TaskFacts`: `late` apart, so it can stand out. */
export function taskFacts(t: TFunction, locale: string, task: AgendaTask, now: Date, until?: string) {
  const due = task.dueDate && task.dueDate > toYmd(now) && task.dueDate !== task.day ? task.dueDate : null;
  return {
    late: [lateWords(t, locale, task, now), task.blocked && t("agenda.day.blocked")].filter(Boolean).join(" · "),
    rest: [
      task.priority === "high" && t("agenda.write.high"),
      due && t("agenda.day.due", { date: shortDay(locale, dateOnly(due)) }),
      task.repeat && repeatText(t, locale, task.repeat),
      task.project?.name,
      until ? t("agenda.day.until", { time: until }) : shortLength(taskMinutes(task)),
    ]
      .filter(Boolean)
      .join(" · "),
  };
}

const CALLS = { google_meet: "Google Meet", microsoft_teams: "Microsoft Teams" } as const;

export function eventFacts(t: TFunction, event: AgendaEvent, until: string) {
  const place = event.location && !placeLink(event.location) ? event.location : null;
  return [
    t("agenda.day.until", { time: until }),
    event.call ? CALLS[event.call] : place,
    event.others > 0 && t("agenda.day.others", { count: event.others }),
  ]
    .filter(Boolean)
    .join(" · ");
}
