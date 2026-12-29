import { notifyManager, type QueryClient, type QueryKey } from "@tanstack/react-query";
import { firstRow, revise, rowLookup } from "../lib/row-lookup";
import { keys } from "./keys";
import type { Issue, UnreadTask } from "./types";

const taskRow = rowLookup<UnreadTask>((row) => row.issueId, "first");

/** The sidebar needs only totals. Build a lookup once per immutable response when the board asks for rows. */
export function taskMarks(list: readonly UnreadTask[] | undefined, issueId?: string) {
  if (!list?.length) return { unread: 0, mentions: 0 };
  if (issueId === undefined) {
    let unread = 0,
      mentions = 0;
    for (const row of list) {
      if (row.unread > 0) unread++;
      mentions += row.mentions;
    }
    return { unread, mentions };
  }
  const found = taskRow(list, issueId);
  return { unread: found?.unread ?? 0, mentions: found?.mentions ?? 0 };
}

/**
 * The task lists of a workspace this app holds (its board's own read and every search of it): the ones a change writes
 * into, so a task that changed shows at once instead of after a read of every task in the workspace.
 */
export const issueListsOf = (orgId: string) => ({
  queryKey: [...keys.issues(orgId), "list"] as const,
});

/**
 * Whether a board's list takes a task: the whole workspace's and the task's own project's do, another project's and
 * the no-project one don't. A search's list is the server's answer (a new title may not match it): `null`, unknown.
 */
function boardTakes(key: readonly unknown[], issue: Issue): boolean | null {
  const q = key[4];
  if (typeof q === "string" && q) return null;
  const project = key[5];
  if (typeof project !== "string" || !project) return true;
  return project === "none" ? !issue.project : issue.project?.id === project;
}

/** Whether a board's list would show a task it doesn't hold yet (a search's is the server's: no). */
export const listTakes = (key: readonly unknown[], issue: Issue) => boardTakes(key, issue) === true;

/** Whether an answer or an event carries a task's whole view (and not, say, a comment of its conversation). */
export function isIssue(value: unknown): value is Issue {
  if (!value || typeof value !== "object") return false;
  const i = value as Record<string, unknown>;
  return typeof i.id === "string" && typeof i.number === "number" && typeof i.status === "string";
}

const detailsOf = (orgId: string) => ({ queryKey: [...keys.issues(orgId), "one"] as const });
type IssuePage = Issue | Issue[];
type Scope = { queryKey: QueryKey };

// Use the actual query, including when several entries have the same key and different custom hashes.
function editPages<Page = IssuePage>(
  qc: QueryClient,
  scopes: Scope[],
  change: (page: Page, key: QueryKey) => Page | undefined,
  undo?: (() => void)[],
) {
  const cache = qc.getQueryCache();
  notifyManager.batch(() => {
    for (const scope of scopes)
      for (const q of cache.findAll(scope)) {
        const old = q.state.data as Page | undefined;
        if (!old || cache.get(q.queryHash) !== q) continue;
        const next = change(old, q.queryKey);
        if (!next || next === old) continue;
        if (!undo) {
          q.setData(next, { manual: true });
          continue;
        }
        // A preview is not a successful fetch. Keep the server timestamp and any invalidation.
        const version = q.state.dataUpdateCount + 1;
        q.setState({ data: next, dataUpdateCount: version });
        undo.push(() => {
          if (cache.get(q.queryHash) !== q) return;
          // A later event or another preview owns this page. Reconcile with the server on conflict.
          if (q.state.data === next && q.state.dataUpdateCount === version)
            q.setState({ data: old, dataUpdateCount: version + 1 });
          else void qc.invalidateQueries({ ...scope, predicate: (current) => current === q });
        });
      }
  });
}

/** Preview only the affected rows. A failed operation restores only pages it wrote. */
export function previewIssues(
  qc: QueryClient,
  orgId: string,
  scope: "list" | "one" | "both",
  change: (row: Issue) => Issue | undefined,
) {
  const scopes: Scope[] = [issueListsOf(orgId), detailsOf(orgId)].filter(
    (s) => scope === "both" || s.queryKey[3] === scope,
  );
  return previewPages<IssuePage>(qc, scopes, (page) => (Array.isArray(page) ? revise(page, change) : change(page)));
}

export async function previewPages<T>(qc: QueryClient, scopes: Scope[], change: (page: T) => T | undefined) {
  await Promise.all(scopes.map((filter) => qc.cancelQueries(filter)));
  const undo: (() => void)[] = [];
  editPages<T>(qc, scopes, change, undo);
  return () =>
    notifyManager.batch(() => {
      for (const restore of undo) restore();
    });
}

/** One event or a batch of distinct tasks. Keep detail-only fields such as sub-issues. */
export function writeIssues(qc: QueryClient, orgId: string, rows: readonly Issue[]) {
  if (!rows.length) return;
  const single = rows.length === 1 ? rows[0] : undefined;
  const incoming = single ? null : new Map(rows.map((row) => [row.id, row]));
  editPages(qc, [issueListsOf(orgId), detailsOf(orgId)], (page, key) => {
    if (!Array.isArray(page)) {
      const row = single?.id === page.id ? single : incoming?.get(page.id);
      return row && { ...page, ...row };
    }
    if (single) {
      const at = firstRow(page, single.id);
      if (at === page.length) return listTakes(key, single) ? [single, ...page] : page;
      if (boardTakes(key, single) === false) return page.filter((t) => t.id !== single.id);
      if (page[at] === single) return page;
      const next = page.slice();
      next[at] = single;
      return next;
    }
    const missing = new Map(incoming);
    const kept = revise(page, (old) => {
      const row = missing.get(old.id);
      if (!row) return old;
      missing.delete(old.id);
      return boardTakes(key, row) === false ? undefined : row;
    });
    // Prepending one card at a time puts new cards in reverse response order.
    const added = [...missing.values()].filter((row) => listTakes(key, row));
    return added.length ? added.reverse().concat(kept) : kept;
  });
}

export function dropIssueFromLists(qc: QueryClient, orgId: string, id: string) {
  editPages(qc, [issueListsOf(orgId)], (page) =>
    Array.isArray(page) ? revise(page, (row) => (row.id === id ? undefined : row), id) : page,
  );
}
