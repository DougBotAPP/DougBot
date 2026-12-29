import { and, type Database, eq, schema } from "@dougbot/db";
import {
  clampColumnWidth,
  ISSUE_CARD_FIELDS,
  ISSUE_LIST_COLUMNS,
  ISSUES_DONE,
  ISSUES_GROUPS,
  ISSUES_LAYOUTS,
  ISSUES_SORTS,
  ISSUES_VIEW_ASSIGNEE,
  ISSUES_VIEW_DEFAULT,
  ISSUES_VIEW_GROUP,
  ISSUES_VIEW_LABEL_MAX,
  ISSUES_VIEW_MAX_ASSIGNEES,
  ISSUES_VIEW_MAX_COLLAPSED,
  ISSUES_VIEW_MAX_LABELS,
  ISSUES_VIEW_PRIORITIES,
  type IssuesView,
} from "@dougbot/tokens/issues-view";
import { requirePermission } from "./organizations";

export * from "@dougbot/tokens/issues-view";

const { organizationMembers } = schema;

const pick = <T extends string>(list: readonly T[], value: unknown, fallback: T): T =>
  typeof value === "string" && (list as readonly string[]).includes(value) ? (value as T) : fallback;

const record = (raw: unknown): Record<string, unknown> =>
  raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};

/**
 * The widths a view keeps: known columns only, each a whole number of pixels held between its column's least and
 * most; anything that is not a number is dropped.
 */
function widthsOf(raw: unknown): IssuesView["widths"] {
  const given = record(raw);
  const widths: IssuesView["widths"] = {};
  for (const column of ISSUE_LIST_COLUMNS) {
    const value = given[column];
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    widths[column] = clampColumnWidth(column, value);
  }
  return widths;
}

/**
 * A view from what a row (or a request) holds: known keys with known values only, each missing or unknown one at its
 * default, filters without repeats. What is stored is never trusted as is.
 */
export function issuesViewOf(raw: unknown): IssuesView {
  const v = record(raw);
  const fields = record(v.fields);
  const assignees = Array.isArray(v.assignees) ? v.assignees : [];
  const priorities = Array.isArray(v.priorities) ? v.priorities : [];
  const labels = Array.isArray(v.labels) ? v.labels : [];
  const collapsed = Array.isArray(v.collapsed) ? v.collapsed : [];
  return {
    layout: pick(ISSUES_LAYOUTS, v.layout, ISSUES_VIEW_DEFAULT.layout),
    group: pick(ISSUES_GROUPS, v.group, ISSUES_VIEW_DEFAULT.group),
    sort: pick(ISSUES_SORTS, v.sort, ISSUES_VIEW_DEFAULT.sort),
    fields: Object.fromEntries(
      ISSUE_CARD_FIELDS.map((f) => [f, typeof fields[f] === "boolean" ? fields[f] : ISSUES_VIEW_DEFAULT.fields[f]]),
    ) as IssuesView["fields"],
    assignees: [
      ...new Set(assignees.filter((a): a is string => typeof a === "string" && ISSUES_VIEW_ASSIGNEE.test(a))),
    ].slice(0, ISSUES_VIEW_MAX_ASSIGNEES),
    priorities: ISSUES_VIEW_PRIORITIES.filter((p) => priorities.includes(p)),
    labels: [
      ...new Set(
        labels
          .filter((l): l is string => typeof l === "string")
          .map((l) => l.trim())
          .filter((l) => l.length > 0 && l.length <= ISSUES_VIEW_LABEL_MAX),
      ),
    ].slice(0, ISSUES_VIEW_MAX_LABELS),
    done: pick(ISSUES_DONE, v.done, ISSUES_VIEW_DEFAULT.done),
    showCanceled: typeof v.showCanceled === "boolean" ? v.showCanceled : ISSUES_VIEW_DEFAULT.showCanceled,
    hideEmpty: typeof v.hideEmpty === "boolean" ? v.hideEmpty : ISSUES_VIEW_DEFAULT.hideEmpty,
    collapsed: [
      ...new Set(collapsed.filter((g): g is string => typeof g === "string" && ISSUES_VIEW_GROUP.test(g))),
    ].slice(0, ISSUES_VIEW_MAX_COLLAPSED),
    widths: widthsOf(v.widths),
  };
}

const mine = (orgId: string, userId: string) =>
  and(eq(organizationMembers.orgId, orgId), eq(organizationMembers.userId, userId));

/** How the person left Tarefas in this workspace (the default when they never changed it). */
export async function myIssuesView(db: Database, orgId: string, userId: string): Promise<IssuesView> {
  await requirePermission(db, userId, orgId, "read");
  const [row] = await db
    .select({ view: organizationMembers.issuesView })
    .from(organizationMembers)
    .where(mine(orgId, userId));
  return issuesViewOf(row?.view);
}

/** Saves how the person looks at Tarefas in this workspace, cleaned first; answers with what was kept. */
export async function setMyIssuesView(db: Database, orgId: string, userId: string, view: unknown): Promise<IssuesView> {
  await requirePermission(db, userId, orgId, "read");
  const clean = issuesViewOf(view);
  await db.update(organizationMembers).set({ issuesView: clean }).where(mine(orgId, userId));
  return clean;
}
