import type { OrgSummary, ScreenKind } from "../api/types";
import { isScreenTool } from "../browser";
import {
  quietLine,
  quietWork,
  savedOneLine,
  showsActivity,
  type ToolItem,
  toolCalls,
  workMeta,
  workSteps,
} from "./work";

/**
 * How an agent's reply shows the work behind it (docs/adr/doug-0038-conversation-without-technique.md):
 * - `shown`: its steps under it, as before, for a person who turned them on (`showActivity`);
 * - `folded`: a discreet "Ver detalhes" under the reply, closed, that opens the same steps;
 * - `none`: nothing behind the reply worth a link.
 * What is for the person (approvals, files, live blocks, polls, questions, the messages it read) never folds.
 */
export type ReplyWork = "shown" | "folded" | "none";

export interface ReplyWorkInput {
  /** The reply's `meta` (its `meta.work`, when the steps come from the saved run). */
  meta?: Record<string, unknown> | undefined;
  /** The run's own steps, when the app still holds them (live, kept a moment after, or a stopped run's row). */
  items?: ToolItem[] | null | undefined;
  /** Steps on a screen's own card (where it browsed, its desktop): how many. */
  trails?: number;
  /** Screens whose calls those cards show, left out of the steps. */
  skipScreens?: readonly ScreenKind[];
}

/** Whether a reply has steps or screen trails to show behind it (a lone quick read that fed the answer has none). */
export function replyHasWork({ meta, items, trails = 0, skipScreens = [] }: ReplyWorkInput): boolean {
  if (trails > 0) return true;
  if (items) return toolCalls(items) > 0 && !quietWork(items);
  const compact = workMeta(meta);
  if (!compact) return false;
  const onCard = (name: string) => skipScreens.some((screen) => isScreenTool(name, screen));
  if (workSteps(compact, onCard) === 0) return false;
  const lone = savedOneLine(meta, onCard);
  return !(lone && lone.ms !== null && quietLine(lone));
}

export function replyWork(org: Pick<OrgSummary, "showActivity"> | null | undefined, input: ReplyWorkInput): ReplyWork {
  if (showsActivity(org)) return "shown";
  return replyHasWork(input) ? "folded" : "none";
}
