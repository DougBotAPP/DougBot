import { cutText } from "./format";
import { maskCredentials } from "./tool-detail";
import type { ToolDefinition, ToolSource } from "./tools/types";

/**
 * The goal of the work (docs/adr/doug-0042-goal-of-the-work.md): before work of more than two steps, the agent writes
 * down what the person wants and how anyone would know it is done, one to three things one can check. The run keeps it
 * (`Transcript.goal`), the turn-end judge reads it beside what the run tried and delivered (`continuationVerdict`), and
 * a nudge to go on reminds it of the checks it set itself (`goalReminder`). The means stay hypotheses: the goal is the
 * end, the checks are the judge.
 */
export const SET_GOAL_TOOL = "set_goal";

/** A call of `set_goal`, by its name as a computer brain's bridge or the gateway records it. */
export const isSetGoal = (name: string) => name === SET_GOAL_TOOL || name.endsWith(`__${SET_GOAL_TOOL}`);

/** What the run aims at: the end in the person's words and the checks that tell it is reached. */
export interface RunGoal {
  goal: string;
  doneWhen: string[];
}

export const GOAL_MAX = 300;
export const CHECK_MAX = 200;
export const CHECKS_MAX = 3;

/** One line of plain text: no secret, no line breaks, cut to `max`. */
const lineOf = (raw: unknown, max: number) =>
  cutText(
    maskCredentials(typeof raw === "string" ? raw : "")
      .replace(/\s+/g, " ")
      .trim(),
    max,
  );

/** A goal as the run keeps it, or null when it has no end or no check. Checks repeated or empty are dropped. */
export function goalOf(raw: unknown): RunGoal | null {
  if (!raw || typeof raw !== "object") return null;
  const input = raw as { goal?: unknown; done_when?: unknown; doneWhen?: unknown };
  const goal = lineOf(input.goal, GOAL_MAX);
  const list = Array.isArray(input.done_when) ? input.done_when : Array.isArray(input.doneWhen) ? input.doneWhen : [];
  const seen = new Set<string>();
  const doneWhen: string[] = [];
  for (const item of list) {
    const check = lineOf(item, CHECK_MAX);
    const key = check.toLowerCase();
    if (!check || seen.has(key)) continue;
    seen.add(key);
    doneWhen.push(check);
    if (doneWhen.length === CHECKS_MAX) break;
  }
  return goal && doneWhen.length > 0 ? { goal, doneWhen } : null;
}

/** The goal as the turn-end judge reads it (`state.goal`). */
export const goalForJudge = (g: RunGoal) => ({ goal: g.goal, done_when: g.doneWhen });

/**
 * What a nudge to go on adds when the run set a goal: its own checks, so the next round works toward the one still
 * open instead of the last thing it did.
 */
export function goalReminder(g: RunGoal): string {
  return `Your goal here: ${g.goal}. You said it is done when:\n${g.doneWhen.map((c) => `- ${c}`).join("\n")}\nWork toward the check still open, and in your answer show each one met (what you opened, ran or compared), or say plainly which one couldn't be and why.`;
}

/**
 * The line of "How you work" for a run with `set_goal` listed: written before the work, revised when the person
 * changes what they want, never for a quick answer.
 */
export const SET_GOAL_LINE =
  "- Before work of more than two steps, first write down the goal (set_goal): what the person wants, in a line, and one to three things anyone could check to know it's done (a file in the Drive, a message sent to someone, a number that matches). Treat each way of doing it as a try, not the goal: when one fails, switch, the goal stays. Before you say it's done, check each of those things against what you really did. Never for a quick answer; call it again only if the person changes what they want.";

/**
 * `set_goal`: built in for every run with an id, routines included. It changes nothing outside the run (`self` in the
 * run policy): the goal goes back on the call's data and the run keeps it (`absorbToolData`).
 */
export function createGoalToolSource(): ToolSource {
  const tool: ToolDefinition = {
    name: SET_GOAL_TOOL,
    description:
      "Writes down, before work of more than two steps, what the person wants and how anyone would know it's done: 1 to 3 checks about the result itself (a file saved in the Drive, the email sent to Ana, the total matches the bank statement), never the steps you'll take. Call it again only when the person changes what they want: it replaces the goal.",
    scope: "",
    inputSchema: {
      type: "object",
      properties: {
        goal: { type: "string", minLength: 1, maxLength: GOAL_MAX, description: "What the person wants, in one line." },
        done_when: {
          type: "array",
          minItems: 1,
          maxItems: CHECKS_MAX,
          items: { type: "string", minLength: 1, maxLength: CHECK_MAX },
          description: "Things one can check on the result that say it's done.",
        },
      },
      required: ["goal", "done_when"],
      additionalProperties: false,
    },
    describe: () => ({ title: "Set the goal" }),
    async execute(input) {
      const goal = goalOf(input);
      if (!goal)
        return {
          content: "Not set: give the goal in one line and at least one thing one can check on the result.",
          isError: true,
        };
      return {
        content: `Goal set. Done when: ${goal.doneWhen.join("; ")}. Now do the work, and check each one before you say it's done.`,
        data: { goal },
      };
    },
  };
  return {
    name: "goal",
    async tools(ctx) {
      return ctx.runId ? [tool] : [];
    },
  };
}
