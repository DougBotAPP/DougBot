import type { RoutineTriggerInput } from "./routines";
import { CHECK_MAX, CHECKS_MAX, GOAL_MAX, goalOf } from "./run-goal";

/**
 * A goal that outlives its run (docs/adr/doug-0257-goals-that-last.md): a routine that ends itself
 * (docs/adr/doug-0128-finite-routines-and-cooldown.md) with the end, how anyone would know it is reached, and a last
 * day. Each firing takes one step and leaves its record to the next.
 */

/** The longest a goal is pursued before people are asked again. */
export const GOAL_DAYS_MAX = 60;

export const LASTING_GOAL_SCHEMA = {
  type: "object",
  description:
    "Instead of `schedule` or `trigger`, for a result that takes days (get the three approvals, bring the supplier's answer, publish the series): you look at it once each day, take the next step, and stop by yourself when it is done or on `until`. `prompt` then holds what you know so far: who, where, links, what was tried.",
  properties: {
    result: {
      type: "string",
      minLength: 1,
      maxLength: GOAL_MAX,
      description: "The end, in one line, in their language.",
    },
    done_when: {
      type: "array",
      minItems: 1,
      maxItems: CHECKS_MAX,
      items: { type: "string", minLength: 1, maxLength: CHECK_MAX },
      description: "What one can check at the source that says it is reached.",
    },
    until: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Last day (YYYY-MM-DD), within 60 days." },
    weekends: { type: "boolean", description: "Look on Saturday and Sunday too. Default: weekdays only." },
    time: { type: "string", pattern: "^([01]\\d|2[0-3]):[0-5]\\d$", description: "Time of the look. Default 09:00." },
  },
  required: ["result", "done_when", "until"],
  additionalProperties: false,
} as const;

export interface LastingGoal {
  prompt: string;
  trigger: RoutineTriggerInput;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The routine of a goal, or what is wrong with it. `today`: the day in the person's zone ("YYYY-MM-DD"). */
export function lastingGoalOf(raw: unknown, context: string, today: string): LastingGoal | { error: string } {
  const input = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const goal = goalOf({ goal: input.result, done_when: input.done_when });
  if (!goal)
    return { error: "Give the goal's `result` in one line and at least one thing one can check in `done_when`." };
  const until = typeof input.until === "string" ? input.until : "";
  const days = DAY.test(until) ? Math.round((Date.parse(until) - Date.parse(today)) / 86_400_000) : Number.NaN;
  if (!(days >= 1 && days <= GOAL_DAYS_MAX))
    return {
      error: `\`until\` is a day from tomorrow to ${GOAL_DAYS_MAX} days ahead (YYYY-MM-DD). Today is ${today}.`,
    };
  const time = typeof input.time === "string" ? input.time : "09:00";
  return {
    prompt: [
      `Goal: ${goal.goal}`,
      `Done when:\n${goal.doneWhen.map((c) => `- ${c}`).join("\n")}`,
      `Last day: ${until}`,
      `What is known:\n${context.trim()}`,
      "Each run: check every point above at its source. Then take the one next step that moves the goal and that you may do yourself; prepare what needs a person and ask for one yes. If the same step failed in your last run, try another way.",
      "Speak only when something moved, someone has to act, or the last day is near and a point is still open. Your record says what is met, what is open, what you tried and the next step.",
      "When every point is met, tell them the result with its proof and finish this routine: that is the finite goal it was set for. On the last day with a point still open, say what is missing and what you recommend, and finish it too.",
    ].join("\n\n"),
    trigger: {
      type: "schedule",
      rule: {
        freq: input.weekends === true ? "daily" : "weekly",
        ...(input.weekends === true ? {} : { byWeekday: ["MO", "TU", "WE", "TH", "FR"] }),
        time,
        until,
      } as NonNullable<Extract<RoutineTriggerInput, { type: "schedule" }>["rule"]>,
    },
  };
}
