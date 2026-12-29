import {
  clampColumnWidth,
  ISSUE_CARD_FIELDS,
  ISSUE_COLUMN_WIDTHS,
  ISSUES_VIEW_DEFAULT,
} from "@dougbot/tokens/issues-view";
import type { IssueListColumn, IssuePriority, IssuesView } from "../api/types";

export {
  clampColumnWidth,
  ISSUE_CARD_FIELDS,
  ISSUE_COLUMN_WIDTHS,
  ISSUES_DONE,
  ISSUES_GROUPS,
  ISSUES_SORTS,
  ISSUES_VIEW_DEFAULT,
  ISSUES_VIEW_PRIORITIES as PRIORITY_ORDER,
} from "@dougbot/tokens/issues-view";

export const DONE_RECENT_DAYS = 7;

/**
 * The view's widths with `column` at `width` (held between its least and most), or back at its own with `null`. Only
 * the columns a person changed are kept, so one dragged back to its own width is not.
 */
export function withColumnWidth(
  widths: IssuesView["widths"],
  column: IssueListColumn,
  width: number | null,
): IssuesView["widths"] {
  const { [column]: _was, ...rest } = widths;
  if (width === null) return rest;
  const next = clampColumnWidth(column, width);
  // The title has no width of its own to go back to: it takes the room left over until it is given one.
  return column !== "title" && next === ISSUE_COLUMN_WIDTHS[column].base ? rest : { ...rest, [column]: next };
}

/** A change to a view: any of its parts, the fields one by one. */
export type IssuesViewChange = Partial<Omit<IssuesView, "fields">> & { fields?: Partial<IssuesView["fields"]> };

/** `view` with `change` applied; what a server of before a part doesn't send is at its default. */
export const withIssuesView = (view: Partial<IssuesView>, change: IssuesViewChange): IssuesView => ({
  ...ISSUES_VIEW_DEFAULT,
  ...view,
  ...change,
  fields: { ...ISSUES_VIEW_DEFAULT.fields, ...view.fields, ...change.fields },
});

/** Whether the view is the one everybody starts with ("Voltar ao padrão" only shows when it isn't). */
export function isDefaultIssuesView(view: IssuesView) {
  const d = ISSUES_VIEW_DEFAULT;
  return (
    view.layout === d.layout &&
    view.group === d.group &&
    view.sort === d.sort &&
    view.showCanceled === d.showCanceled &&
    view.done === d.done &&
    view.hideEmpty === d.hideEmpty &&
    view.assignees.length === 0 &&
    view.priorities.length === 0 &&
    view.labels.length === 0 &&
    view.collapsed.length === 0 &&
    Object.keys(view.widths).length === 0 &&
    ISSUE_CARD_FIELDS.every((f) => view.fields[f] === d.fields[f])
  );
}

const PRIORITY_RANK: Record<IssuePriority, number> = { high: 0, normal: 1, low: 2 };

/**
 * A group's cards in the view's order: as they are (`manual`, the board's own order), most urgent first, soonest
 * due first, or last changed first. Ties keep the order they came in.
 */
export function sortIssues<T extends { priority: IssuePriority; dueDate: string | null; updatedAt: string }>(
  list: T[],
  sort: IssuesView["sort"],
): T[] {
  if (sort === "updated") return [...list].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  if (sort === "priority") return [...list].sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]);
  if (sort === "due")
    return [...list].sort((a, b) => {
      if (a.dueDate === b.dueDate) return 0;
      if (a.dueDate === null) return 1;
      if (b.dueDate === null) return -1;
      return a.dueDate.localeCompare(b.dueDate);
    });
  return list;
}

/** A task's assignees as the view's filter and its groups name them: `agent:<id>`, `person:<id>`, or `none` alone. */
export const issueAssigneeKeys = (issue: { assignees: readonly { type: string; id: string }[] }): string[] =>
  issue.assignees.length === 0 ? ["none"] : issue.assignees.map((a) => `${a.type}:${a.id}`);

/** Build every lane in one pass. Each task appears once per distinct assignee, in input order. */
export function issuesByAssignee<T extends Parameters<typeof issueAssigneeKeys>[0]>(issues: readonly T[]) {
  const lanes = new Map<string, T[]>();
  for (const issue of issues) {
    const keys = issueAssigneeKeys(issue);
    for (const key of keys.length > 1 ? new Set(keys) : keys) {
      const lane = lanes.get(key);
      if (lane) lane.push(issue);
      else lanes.set(key, [issue]);
    }
  }
  return lanes;
}

/**
 * Whether the view shows this task, by its filters and by what it hides: an assignee, a priority or a label filter
 * it doesn't match, a canceled task unless asked, a finished one hidden or (`recent`) last changed more than
 * `DONE_RECENT_DAYS` days ago. `assigneeKeys`: the task's assignees as the filter names them (`issueAssigneeKeys`);
 * one of them matching is enough.
 */
export function issueInView(
  issue: { status: string; priority: IssuePriority; labels: string[]; updatedAt: string },
  assigneeKeys: readonly string[],
  view: IssuesView,
  now = Date.now(),
) {
  if (view.assignees.length > 0 && !assigneeKeys.some((k) => view.assignees.includes(k))) return false;
  if (view.priorities.length > 0 && !view.priorities.includes(issue.priority)) return false;
  if (view.labels.length > 0 && !issue.labels.some((l) => view.labels.includes(l))) return false;
  if (issue.status === "canceled") return view.showCanceled;
  if (issue.status !== "done" || view.done === "all") return true;
  if (view.done === "hidden") return false;
  return now - Date.parse(issue.updatedAt) <= DONE_RECENT_DAYS * 86_400_000;
}
