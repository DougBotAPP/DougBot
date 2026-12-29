import type { Issue, IssueColumn, IssueConversationRef, IssueStatus, IssueWork } from "@dougbot/client";
import { toYmd } from "@dougbot/client/lib/format";
import { BOARD, byBoard, columnsOf, groupByColumn, isAssignee, isOpen, isStalled } from "@dougbot/client/lib/issues";
import { foldSteps, shownSteps, stepPhrase } from "@dougbot/client/lib/work";
import type { TFunction } from "i18next";
import { chatHref } from "../links/logic";

/**
 * Tasks ("Tarefas", internally issues) on the phone: the list by stage
 * and board column, its filters and counts, the row's state line, the column picker, and the new task's due
 * date choices. The status follows the web's rules: nobody marks an issue
 * "committed"; it moves by itself (in progress when an agent starts, in review when it links a PR),
 * "trabalhando" comes from the agent's live run, and in progress with no run alive is stalled.
 */

/** What a row shows as its state (the chip). */
export type IssueState = "running" | "waiting" | "stalled" | "review" | "progress" | "todo" | "done" | "canceled";

export function issueState(i: Pick<Issue, "status" | "work">): IssueState {
  if (i.status === "done") return "done";
  if (i.status === "canceled") return "canceled";
  const w = i.work;
  if (w?.state === "running") return "running";
  if (w?.state === "waiting_approval" || w?.state === "waiting_input") return "waiting";
  if (isStalled(i)) return "stalled";
  if (i.status === "in_review") return "review";
  if (i.status === "in_progress") return "progress";
  return "todo";
}

/**
 * The state a row in the list still says. The list is grouped by status, so "A fazer", "Em andamento",
 * "Em revisão", "Feita" and "Cancelada" are already its section; only what happens inside one shows
 * (working, waiting on you, stalled, a PR in review).
 */
export function listState(i: Pick<Issue, "status" | "work" | "pullRequests">): IssueState | null {
  const state = issueState(i);
  if (state === "running" || state === "waiting" || state === "stalled") return state;
  if (state === "review" && latestPr(i)) return state;
  return null;
}

/** The agent on it waits on a person (an approval, an answer): the dark strip on top and "Com você". */
export const waitsOnYou = (i: Pick<Issue, "status" | "work">) => issueState(i) === "waiting";

export type IssueFilter = "open" | "mine" | "agents" | "done";

export function passesFilter(
  i: Pick<Issue, "status" | "work" | "assignees">,
  filter: IssueFilter,
  meId: string | null,
): boolean {
  switch (filter) {
    case "open":
      return isOpen(i);
    case "mine":
      return isOpen(i) && ((meId !== null && isAssignee(i, "person", meId)) || waitsOnYou(i));
    case "agents":
      return isOpen(i) && i.assignees.some((a) => a.type === "agent");
    case "done":
      return !isOpen(i);
  }
}

/** The list's stages: what is moving first, then what waits to start; closed ones under "Concluídas". */
const OPEN_STAGES: IssueStatus[] = ["in_progress", "in_review", "todo"];
const CLOSED_STAGES: IssueStatus[] = ["done", "canceled"];

/** A column's tasks inside a stage; `column` null when the board's columns aren't known yet. */
export interface IssueColumnGroup<T> {
  key: string;
  column: IssueColumn | null;
  items: T[];
}

export interface IssueSection<T> {
  /** The stage (the issue status). */
  key: IssueStatus;
  count: number;
  /** Show each column's name: the stage has more than one column, or a named one. */
  showColumns: boolean;
  groups: IssueColumnGroup<T>[];
}

export { columnChoices, columnOfIssue } from "@dougbot/client/lib/issues";

/** Group and sort each task once. Only a customized todo keeps empty columns for their add buttons. */
function sectionsFor(list: Issue[], columns: IssueColumn[], board: boolean) {
  const loose = new Map<IssueStatus, Issue[]>();
  const byColumn = groupByColumn(list, columns, board ? rank : byBoard, loose);
  return (key: IssueStatus): IssueSection<Issue> => {
    const cols = columnsOf(columns, key);
    const custom = cols.length > 1 || cols.some((c) => c.name?.trim());
    const keepEmpty = board && key === "todo" && custom;
    const groups: IssueColumnGroup<Issue>[] = [];
    const items = loose.get(key);
    if (items) groups.push({ key: `${key}:none`, column: null, items });
    for (const column of cols) {
      const tasks = byColumn.get(column.id) ?? [];
      if (tasks.length || keepEmpty) groups.push({ key: column.id, column, items: tasks });
    }
    const count = groups.reduce((n, g) => n + g.items.length, 0);
    return { key, count, showColumns: custom && groups.length > 0, groups };
  };
}

export function issueSections(
  list: Issue[],
  filter: IssueFilter,
  meId: string | null,
  columns: IssueColumn[] = [],
): IssueSection<Issue>[] {
  const section = sectionsFor(
    list.filter((i) => passesFilter(i, filter, meId)),
    columns,
    false,
  );
  return (filter === "done" ? CLOSED_STAGES : OPEN_STAGES).map(section).filter((s) => s.count);
}

/** The list's sections on the phone, in order: what waits on you, what moves, what waits to start, done today. */
export type TaskListKey = "mine" | "in_progress" | "in_review" | "todo" | "doneToday";

/**
 * Tarefas as one list (the board is the other view): "Para você" first (what waits on you, then what is yours), then
 * each open stage without what is already above, then what was finished today; each task once, empty sections left
 * out. In a section, what waits on someone comes first, then what moves, then the board's order.
 */
export function taskListSections(
  list: Issue[],
  meId: string | null,
  now = new Date(),
): { key: TaskListKey; items: Issue[] }[] {
  const mine = list.filter((i) => passesFilter(i, "mine", meId));
  const taken = new Set(mine.map((i) => i.id));
  const stage = (status: IssueStatus) => list.filter((i) => i.status === status && !taken.has(i.id)).sort(rank);
  const today = toYmd(now);
  const doneToday = list.filter((i) => i.status === "done" && toYmd(new Date(i.updatedAt)) === today);
  const out: { key: TaskListKey; items: Issue[] }[] = [
    { key: "mine", items: mine.sort(rank) },
    { key: "in_progress", items: stage("in_progress") },
    { key: "in_review", items: stage("in_review") },
    { key: "todo", items: stage("todo") },
    { key: "doneToday", items: doneToday },
  ];
  return out.filter((s) => s.items.length > 0);
}

/** What needs someone comes first in a column, then what is moving. */
const urgency = (i: Issue) => {
  const state = issueState(i);
  return state === "waiting" ? 0 : state === "running" ? 1 : state === "stalled" ? 2 : 3;
};

const rank = (a: Issue, b: Issue) => urgency(a) - urgency(b) || byBoard(a, b);

export interface BoardColumn {
  stage: IssueStatus;
  count: number;
  showColumns: boolean;
  groups: IssueColumnGroup<Issue>[];
}

/**
 * The board: each stage with its tasks, canceled ones in "Feito"; a stage with nothing stays as an empty column. A
 * customized A fazer shows each of its columns, empty ones too, since each takes a new task from its "+".
 */
export function issueBoard(list: Issue[], columns: IssueColumn[] = []): BoardColumn[] {
  const section = sectionsFor(list, columns, true);
  return BOARD.map((stage) => {
    const { count, showColumns, groups } = section(stage);
    if (stage !== "done") return { stage, count, showColumns, groups };
    const canceled = section("canceled");
    return {
      stage,
      count: count + canceled.count,
      showColumns: showColumns || canceled.showColumns,
      groups: groups.concat(canceled.groups),
    };
  });
}

/** Criteria checked and in all ("2/4"); null without criteria. */
export function criteriaProgress(i: Pick<Issue, "criteria">): { done: number; total: number } | null {
  if (i.criteria.length === 0) return null;
  return { done: i.criteria.filter((c) => c.done).length, total: i.criteria.length };
}

/** The last PR linked (in review shows "PR #212"). */
export const latestPr = (i: Pick<Issue, "pullRequests">) => i.pullRequests.at(-1) ?? null;

/** The step the agent is on now (its last tool call), only while it works. */
export const currentStep = (w: Pick<IssueWork, "steps" | "state"> | null | undefined) =>
  w && w.state !== "stalled" ? (shownSteps(w.steps).at(-1) ?? null) : null;

/**
 * The work card's steps as its lines: the same words in a row once, with how many ("Rodou: npm test ×3") and the
 * last one's time. The last line is the step the agent is on while the run works (`going`), and reads as going on
 * ("…") unless its command was refused or waits on a person.
 */
export function workLines(t: TFunction, steps: IssueWork["steps"], running: boolean, locale?: string) {
  const lines = foldSteps(shownSteps(steps), (s) => stepPhrase(t, s, locale));
  return lines.map(({ step, text, count }, k) => {
    const last = k === lines.length - 1;
    const going = last && running;
    const dots = going && !step.outcome ? "…" : "";
    const times = count > 1 ? ` ${t("chat.work.times", { count })}` : "";
    return { key: `${step.at}-${step.tool}-${k}`, step, text: `${text}${dots}${times}`, last, going };
  });
}

/** Whole minutes since the run started ("trabalhando há 6 min"), at least 0. */
export const minutesSince = (iso: string, now = Date.now()) =>
  Math.max(0, Math.floor((now - new Date(iso).getTime()) / 60_000));

/** Late: the due date passed while the issue is open. */
export const isLate = (i: Pick<Issue, "dueDate" | "status">, now = new Date()) =>
  Boolean(i.dueDate && isOpen(i) && i.dueDate < toYmd(now));

/** "Prazo" in the new issue sheet: simple choices (no date picker in the app). */
export type DueChoice = "none" | "today" | "tomorrow" | "friday" | "nextWeek";
export const DUE_CHOICES: DueChoice[] = ["none", "today", "tomorrow", "friday", "nextWeek"];

/** The day a choice means, `YYYY-MM-DD` (null for none). "Sexta" is this week's, or next week's from Friday on. */
export function dueDateOf(choice: DueChoice, now = new Date()): string | null {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12);
  switch (choice) {
    case "none":
      return null;
    case "today":
      break;
    case "tomorrow":
      d.setDate(d.getDate() + 1);
      break;
    case "friday": {
      const ahead = (5 - d.getDay() + 7) % 7 || 7;
      d.setDate(d.getDate() + ahead);
      break;
    }
    case "nextWeek":
      d.setDate(d.getDate() + 7);
      break;
  }
  return toYmd(d);
}

/**
 * Where "Conversar" goes: the task's own conversation (ADR 0145), the phone's thread screen, at `messageId` when a
 * notice or a link named one.
 */
export const taskConversationHref = (at: IssueConversationRef, messageId?: string | null) =>
  chatHref(at.channelId, at.rootId, messageId ?? null);

/** The issue number from a route param ("134"); null when it isn't one. */
export function issueNumberOf(raw: unknown): number | null {
  if (typeof raw !== "string" || !/^\d{1,9}$/.test(raw)) return null;
  const n = Number(raw);
  return n >= 1 ? n : null;
}
