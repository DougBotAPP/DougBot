import type { RecurrenceRule } from "@dougbot/ui/recurrence";
import type { TFunction } from "i18next";
import { useDeferredValue, useState } from "react";
import type { Routine } from "../api/types";
import { useRuleDescribe, useRuleParse, useScheduleParse } from "../api/work-queries";
import { errorText } from "./errors";
import { fromApiRule, toApiRule, upcomingRuns } from "./recurrence";
import { draftOf, onceRule, phraseOf, type RoutineDraft, ruleOf, wasUtc, zoneOf } from "./routine-form";
import { type RoutineTemplateOption, templateRule } from "./routine-templates";

/** The picked rule is a fallback. Only a reply for the current text, zone and task type may replace it. */
export function useRoutineEditor(
  t: TFunction,
  orgId: string,
  routine: Routine | undefined,
  myZone: string,
  open = true,
  initial = ruleOf,
) {
  const utc = wasUtc(routine);
  const savedZone = zoneOf(routine) || myZone;
  const [base, setD] = useState(() => {
    const zone = utc ? myZone : savedZone;
    const draft = draftOf(routine, zone);
    return initial === ruleOf ? draft : { ...draft, rule: initial(routine, zone) };
  });
  const [savedRule] = useState(() => JSON.stringify(toApiRule(initial(routine, savedZone))));
  const [zoneTouched, touch] = useState(false);
  const [picked, markPicked] = useState(false);
  const [originalPhrase] = useState(() => phraseOf(routine));
  const [input, typePhrase] = useState<string | null>(null);
  const [template, setTemplate] = useState<RoutineTemplateOption>();
  const set = (patch: Partial<RoutineDraft>) => setD((x) => ({ ...x, ...patch }));
  const zone = (!routine || utc) && !zoneTouched ? myZone : base.rule.timezone;
  const schedule = base.kind === "schedule";
  const once = base.rule.freq === "once";
  const oneOff = schedule && once;
  const text = input?.trim() ?? "";
  const typed = useDeferredValue(text);
  const reading = open && schedule && !!text;
  const enabled = reading && typed === text;
  const recurring = useRuleParse(orgId, typed, enabled && !once, zone);
  const single = useScheduleParse(orgId, typed, enabled && once, zone, true);
  const query = once ? single : recurring;
  const answer = enabled && !query.isPlaceholderData && !query.isFetching && !query.isError ? query.data : undefined;
  const parsed = answer?.ok
    ? "rule" in answer
      ? { ...fromApiRule(answer.rule, base.rule.start), timezone: zone }
      : answer.once
        ? onceRule(answer.at, zone)
        : null
    : null;
  const rule = parsed ?? (zone === base.rule.timezone ? base.rule : { ...base.rule, timezone: zone });
  const valid = !reading || !!parsed;
  const describe = open && schedule && !once && valid;
  const described = useRuleDescribe(orgId, describe ? toApiRule(rule) : null);
  const upcoming =
    open && schedule && valid
      ? upcomingRuns(
          rule,
          describe && !described.isPlaceholderData && described.data?.ok ? described.data.nextRuns : undefined,
        )
      : [];
  const phraseError = () => {
    if (!enabled) return;
    if (query.isError) return errorText(t, query.error);
    if (!answer) return;
    if (answer.ok) return parsed ? undefined : t("routines.form.onceRepeats");
    const say = t as unknown as (key: string, options: { defaultValue: string }) => string;
    return answer.code
      ? say(`routines.form.parseError.${answer.code.replaceAll(".", "_")}`, { defaultValue: answer.error })
      : answer.error;
  };
  const pickRule = (rule: RecurrenceRule) => {
    markPicked(true);
    typePhrase("");
    set({ rule });
  };
  const applyTemplate = (o: RoutineTemplateOption) => {
    const choice = o.template;
    setTemplate(o);
    typePhrase("");
    set({
      name: o.label,
      prompt: o.prompt,
      report: o.report,
      kind: choice.kind,
      ...(choice.kind === "event" ? { event: choice.event } : {}),
    });
    if (choice.kind === "schedule") pickRule(templateRule(choice, rule));
  };
  const pickTaskType = (next: "once" | "recurring", recurringRule: () => RecurrenceRule) => {
    if (next === (oneOff ? "once" : "recurring")) return;
    if (next === "once") setTemplate(undefined);
    set({ kind: "schedule", report: next === "once" ? "always" : (routine?.report ?? "when_new") });
    pickRule(next === "once" ? onceRule(new Date(Date.now() + 3600000).toISOString(), zone) : recurringRule());
  };
  return {
    d: { ...base, rule },
    setD,
    set,
    zone,
    utc,
    zoneTouched,
    setZone: (timezone: string) => {
      touch(true);
      set({ rule: { ...base.rule, timezone } });
    },
    savedRule,
    rulePicked: picked || !!parsed,
    phrase: input ?? originalPhrase,
    typePhrase,
    phraseError: phraseError(),
    schedule,
    once,
    oneOff,
    valid,
    upcoming,
    pickRule,
    pickTaskType,
    template,
    setTemplate,
    applyTemplate,
  };
}
