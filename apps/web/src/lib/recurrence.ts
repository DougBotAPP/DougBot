import { dayMonth } from "@dougbot/client/lib/recurrence";
import { type RecurrenceLabels, type RecurrenceRule, WEEKDAYS } from "@dougbot/ui";
import type { TFunction } from "i18next";

export {
  defaultRule,
  fromApiRule,
  proposedRoutineWhen,
  ruleSentence,
  toApiRule,
  upcomingLabels,
} from "@dougbot/client/lib/recurrence";

/** Labels of the picker, in the UI language. */
export function recurrenceLabels(t: TFunction, locale: string, rule: RecurrenceRule): RecurrenceLabels {
  const weekdays = Object.fromEntries(
    WEEKDAYS.map((wd) => [wd, { short: t(`recurrence.wd.${wd}.short`), long: t(`recurrence.wd.${wd}.long`) }]),
  ) as RecurrenceLabels["weekdays"];
  return {
    frequency: t("recurrence.frequency"),
    modes: {
      once: t("recurrence.mode.once"),
      daily: t("recurrence.mode.daily"),
      weekly: t("recurrence.mode.weekly"),
      monthly: t("recurrence.mode.monthly"),
      yearly: t("recurrence.mode.yearly"),
      custom: t("recurrence.mode.custom"),
    },
    every: t("recurrence.every"),
    units: {
      hourly: t("recurrence.unit.hourly"),
      daily: t("recurrence.unit.daily"),
      weekly: t("recurrence.unit.weekly"),
      monthly: t("recurrence.unit.monthly"),
      yearly: t("recurrence.unit.yearly"),
    },
    interval: t("recurrence.interval"),
    unit: t("recurrence.unitLabel"),
    businessDays: t("recurrence.businessDays"),
    weekdaysLabel: t("recurrence.weekdays"),
    weekdays,
    onDay: t("recurrence.onDay"),
    onThe: t("recurrence.onThe"),
    nth: (n) => (n === -1 ? t("recurrence.last") : t("recurrence.nth", { n })),
    lastBusinessDay: t("recurrence.lastBusinessDay"),
    yearlyOn: t("recurrence.yearlyOn", { date: dayMonth(locale, rule.start) }),
    times: t("recurrence.times"),
    addTime: t("recurrence.addTime"),
    removeTime: t("recurrence.removeTime"),
    from: t("recurrence.from"),
    period: t("recurrence.period"),
    starts: t("recurrence.starts"),
    ends: t("recurrence.ends"),
    endsNever: t("recurrence.endsNever"),
    endsOn: t("recurrence.endsOn"),
    endsAfter: t("recurrence.endsAfter"),
    occurrences: t("recurrence.occurrences"),
    timezone: t("recurrence.timezone"),
    upcoming: t("recurrence.upcoming"),
    date: {
      previousMonth: t("common.previousMonth"),
      nextMonth: t("common.nextMonth"),
      choose: t("common.chooseDate"),
    },
  };
}
