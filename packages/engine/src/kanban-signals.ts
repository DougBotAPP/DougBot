import { type Database, rowsOf, sql } from "@dougbot/db";

/** The same active cards feed the personal digest and time-based routine events.
 * A digest also reports recent changes to finished work, including won and lost deals. */
export async function kanbanSignals(
  db: Database,
  scope: { orgId: string; boards: readonly string[] } | { orgs: string[] },
) {
  const closed = sql`(c.done or coalesce(l.stage_kind in ('won','lost'), false))`;
  const filter =
    "boards" in scope
      ? sql`c.org_id = ${scope.orgId} and c.board_id = any(${`{${scope.boards.join(",")}}`}::uuid[]) order by c.updated_at desc limit 400`
      : sql`c.org_id = any(${`{${scope.orgs.join(",")}}`}::uuid[]) and not ${closed}`;
  return rowsOf<{
    id: string;
    org_id: string;
    board_id: string;
    board_name: string;
    list_id: string;
    list_name: string;
    title: string;
    due: string | null;
    done: boolean;
    created_at: string | Date;
    updated_at: string | Date;
    stage_entered_at: string | Date;
    stale_after_hours: number | null;
  }>(
    await db.execute(sql`
    select c.id,c.org_id,c.board_id,b.name as board_name,c.list_id,l.name as list_name,
           c.title,c.due,${closed} as done,c.created_at,c.updated_at,c.stage_entered_at,l.stale_after_hours
    from kanban_cards c
    join kanban_lists l on l.id = c.list_id and l.board_id = c.board_id
    join kanban_boards b on b.id = c.board_id
    where c.archived_at is null and ${filter}`),
  );
}
