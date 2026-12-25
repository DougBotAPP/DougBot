import type { TaskRepeat } from "@dougbot/client";
import { repeatRule } from "@dougbot/client/lib/agenda-words";
import type { RecurrenceRule } from "@dougbot/ui";
import type { TFunction } from "i18next";
import { ruleSentence } from "@/lib/recurrence";

export { dayWords, lateWords, whenWords } from "@dougbot/client/lib/agenda-words";

/** "Toda semana, sex": a repeat as the routines say theirs. */
export const repeatWords = (t: TFunction, locale: string, rule: TaskRepeat) =>
  ruleSentence(t, locale, repeatRule(rule) as unknown as RecurrenceRule, new Date(), false);
