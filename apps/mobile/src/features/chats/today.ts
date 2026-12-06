import type { HomeWidget } from "../home/widgets";

/** The most the closed "Hoje" says, so its one line stays one line. */
export const TODAY_PARTS_MAX = 3;

/** One thing the closed "Hoje" says: what stopped work in its notice's words, or a widget's count. */
export type TodayPart =
  | { kind: "stopped"; text: string }
  | { kind: "decisions" | "changes" | "working"; count: number };

/**
 * What Conversas' "Hoje" says on its line (the owner, 4 December 2026: "● 4 decisões · 1 alteração ⌄"): what stopped
 * work first, then the counts of the person's own widgets that count something here, in their order, only the ones
 * above zero, at most `TODAY_PARTS_MAX`. `open`: the card is open, where what stopped is a row of its own under the
 * line, so the line leaves it to the row and nothing is read twice. `calls`: something stopped or waits on the person
 * (its dot is amber). Pure, so the order is unit-tested.
 */
export function todaySummary(input: {
  shown: readonly HomeWidget[];
  stopped: readonly string[];
  decisions: number;
  changes: number;
  working: number;
  open?: boolean;
}): { parts: TodayPart[]; calls: boolean } {
  const parts: TodayPart[] = input.open ? [] : input.stopped.map((text) => ({ kind: "stopped", text }));
  for (const id of input.shown) {
    if (id === "decisions" && input.decisions > 0) parts.push({ kind: "decisions", count: input.decisions });
    else if (id === "changes" && input.changes > 0) parts.push({ kind: "changes", count: input.changes });
    else if (id === "working" && input.working > 0) parts.push({ kind: "working", count: input.working });
  }
  const waits = input.shown.includes("decisions") && input.decisions > 0;
  return { parts: parts.slice(0, TODAY_PARTS_MAX), calls: input.stopped.length > 0 || waits };
}
