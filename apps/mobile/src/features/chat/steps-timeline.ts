import type { ToolItem, ToolLine } from "@dougbot/client/lib/work";

/** One step on the steps sheet's line (rule 12 of the redesign): its words, a quiet line under them, where it stands. */
export interface TimelineStep {
  key: string;
  label: string;
  hint: string | null;
  state: "done" | "now" | "next";
}

/**
 * A run's calls as the sheet's timeline, in order, pure so it is unit-tested: a call that finished (or failed and the
 * run moved on) is done, the one running is now. What it said between them and the messages it read stay out: the
 * line is what it did. `hint` gives a step its quiet line (how many times it ran, its app).
 */
export function stepsTimeline(
  items: readonly ToolItem[],
  label: (line: ToolLine) => string,
  hint: (line: ToolLine) => string | null = () => null,
): TimelineStep[] {
  return items.flatMap((i) =>
    i.kind === "call"
      ? [
          {
            key: i.key,
            label: label(i.line),
            hint: hint(i.line),
            state: i.line.state === "run" ? "now" : "done",
          } as const,
        ]
      : [],
  );
}
