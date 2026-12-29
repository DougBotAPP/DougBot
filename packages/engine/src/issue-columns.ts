import type { PubSub } from "@dougbot/adapters";
import {
  and,
  asc,
  type Database,
  desc,
  eq,
  isNull,
  ne,
  notInArray,
  or,
  type SQL,
  schema,
  sql,
  type Transaction,
} from "@dougbot/db";
import { issuePlacement } from "@dougbot/ui/issue-rank";
import { ForbiddenError, NotFoundError, ValidationError } from "./errors";
import { publishOrgEvent } from "./events";
import type { IssueStatus } from "./issues";
import { can, requireActiveMembership } from "./organizations";
import { arrange, placeAt, writePositions } from "./positions";

const { issueColumns, issues } = schema;

/** The stages a board column can sit in, in board order (canceled stays out of the board). */
export const BOARD_STAGES: readonly IssueStatus[] = ["todo", "in_progress", "in_review", "done", "canceled"];

/** A board column. `name` null: the stage's own name, in the reader's language. */
export type IssueColumnView = Pick<ColumnRow, "id" | "stage" | "name" | "position">;

type ColumnRow = typeof issueColumns.$inferSelect;

const view = (c: ColumnRow): IssueColumnView => ({ id: c.id, stage: c.stage, name: c.name, position: c.position });
const stageOrder = (s: IssueStatus) => BOARD_STAGES.indexOf(s);
const sortColumns = (rows: ColumnRow[]) =>
  [...rows].sort(
    (a, b) => stageOrder(a.stage) - stageOrder(b.stage) || a.position - b.position || a.id.localeCompare(b.id),
  );

/** The org's columns, board order; the first use creates one per stage. */
export async function boardColumns(db: Database, orgId: string): Promise<ColumnRow[]> {
  const rows = await db.select().from(issueColumns).where(eq(issueColumns.orgId, orgId));
  if (rows.length > 0) return sortColumns(rows);
  // Two first readers at once must not both seed: the lock serializes them.
  const seeded = await arrange(db, orgId, "issue_columns", async (tx) => {
    const again = await tx.select().from(issueColumns).where(eq(issueColumns.orgId, orgId));
    if (again.length > 0) return again;
    return tx
      .insert(issueColumns)
      .values(BOARD_STAGES.map((stage) => ({ orgId, stage, name: null, position: 0 })))
      .returning();
  });
  return sortColumns(seeded);
}

/** Where an issue sits on the board: its column, or the first column of its stage. */
export function columnOf(columns: ColumnRow[], issue: { status: IssueStatus; columnId: string | null }) {
  const own = issue.columnId ? columns.find((c) => c.id === issue.columnId && c.stage === issue.status) : undefined;
  return own ?? columns.find((c) => c.stage === issue.status) ?? null;
}

/** On top of a column: lower ranks come first, and later moves get lower ranks. */
export const topRank = () => -Date.now();

export interface ColumnDeps {
  db: Database;
  pubsub?: PubSub;
}

async function requirePoster(db: Database, userId: string, orgId: string) {
  const membership = await requireActiveMembership(db, userId, orgId);
  if (!can(membership, "post")) throw new ForbiddenError();
}

export async function announceIssueColumns(deps: ColumnDeps, orgId: string) {
  const columns = (await boardColumns(deps.db, orgId)).map(view);
  await publishOrgEvent(deps.pubsub, { type: "org.broadcast", orgId, event: { type: "issue.columns", columns } });
  return columns;
}

/** Check limits and act on the same board snapshot, including the first concurrent edits. */
async function editColumns(
  deps: ColumnDeps,
  userId: string,
  orgId: string,
  edit: (tx: Transaction, columns: ColumnRow[]) => Promise<void>,
) {
  await requirePoster(deps.db, userId, orgId);
  await arrange(deps.db, orgId, "issue_columns", async (tx) => {
    const columns = await boardColumns(tx, orgId);
    await edit(tx, columns);
  });
  return announceIssueColumns(deps, orgId);
}

const cleanName = (name: string) => {
  const n = name.trim().slice(0, 40);
  if (!n) throw new ValidationError("name is required");
  return n;
};

export async function listIssueColumns(db: Database, userId: string, orgId: string): Promise<IssueColumnView[]> {
  await requireActiveMembership(db, userId, orgId);
  return (await boardColumns(db, orgId)).map(view);
}

/** Columns a stage holds at most (the board's add dialog mirrors it: packages/client/src/lib/issues.ts). */
const STAGE_COLUMNS_MAX = 10;

/** Adds a column to a stage: right after `afterId` when it is in the same stage, else at the stage's end. */
export async function createIssueColumn(
  deps: ColumnDeps,
  userId: string,
  orgId: string,
  input: { name: string; stage: IssueStatus; afterId?: string | null },
): Promise<IssueColumnView[]> {
  return editColumns(deps, userId, orgId, async (tx, columns) => {
    if (!BOARD_STAGES.includes(input.stage)) throw new ValidationError("invalid stage");
    const name = cleanName(input.name);
    const stage = columns.filter((c) => c.stage === input.stage);
    if (stage.length >= STAGE_COLUMNS_MAX)
      throw new ValidationError(`A stage holds at most ${STAGE_COLUMNS_MAX} columns`, "issue_column.stage_full", {
        max: STAGE_COLUMNS_MAX,
      });
    const at = stage.findIndex((c) => c.id === input.afterId);
    const [added] = await tx
      .insert(issueColumns)
      .values({ orgId, stage: input.stage, name, position: (stage.at(-1)?.position ?? -1) + 1 })
      .returning({ id: issueColumns.id });
    if (added && at >= 0 && at < stage.length - 1)
      await writePositions(
        tx,
        issueColumns,
        orgId,
        placeAt(
          stage.map((c) => c.id),
          added.id,
          at + 1,
        ),
      );
  });
}

/** Renames a column, or moves it inside its stage (`index`: its place among the stage's columns). */
export async function updateIssueColumn(
  deps: ColumnDeps,
  userId: string,
  orgId: string,
  columnId: string,
  patch: { name?: string; index?: number },
): Promise<IssueColumnView[]> {
  return editColumns(deps, userId, orgId, async (tx, columns) => {
    const column = columns.find((c) => c.id === columnId);
    if (!column) throw new NotFoundError("Column not found");
    if (patch.name !== undefined) {
      await tx
        .update(issueColumns)
        .set({ name: cleanName(patch.name) })
        .where(eq(issueColumns.id, column.id));
    }
    if (patch.index !== undefined) {
      const stage = columns.filter((c) => c.stage === column.stage).map((c) => c.id);
      await writePositions(tx, issueColumns, orgId, placeAt(stage, column.id, patch.index));
    }
  });
}

/**
 * Deletes a column; its issues go to `moveTo` (and to that column's stage,
 * which is an event in each one's activity). A stage keeps at least one column.
 */
export async function deleteIssueColumn(
  deps: ColumnDeps,
  userId: string,
  orgId: string,
  columnId: string,
  moveTo: string,
): Promise<IssueColumnView[]> {
  return editColumns(deps, userId, orgId, async (tx, columns) => {
    const column = columns.find((c) => c.id === columnId);
    const target = columns.find((c) => c.id === moveTo);
    if (!column) throw new NotFoundError("Column not found");
    if (!target || target.id === column.id) throw new ValidationError("Choose another column for its tasks");
    const stage = columns.filter((c) => c.stage === column.stage);
    if (stage.length === 1) throw new ValidationError("Each stage keeps at least one column");
    // Serialize against moves into the retiring column before selecting its tasks.
    await columnForMove(tx, orgId, column.id, "update");
    const implicit = stage[0]?.id === column.id;
    const text = `moved to ${target.name ?? target.stage} (its column was deleted)`;
    await tx.execute(sql`
      with moving as (
        select id,org_id,status from issues where org_id=${orgId} and
          (column_id=${column.id} or (${implicit} and column_id is null and status=${column.stage}))
        order by id for update
      ), moved as (
        update issues i set column_id=${target.id},status=${target.stage},updated_at=now()
        from moving m where i.id=m.id and i.org_id=m.org_id
        returning i.id,m.status as previous,i.status
      )
      insert into issue_activity (id,org_id,issue_id,kind,author_type,author_id,text,event,data)
      select gen_random_uuid(),${orgId},id,'event','person',${userId},${text},'status_changed',
        jsonb_build_object('from',previous,'to',status) from moved where previous<>status
    `);
    await tx.delete(issueColumns).where(eq(issueColumns.id, column.id));
  });
}

/** Validates a column of the org for an issue move. */
export async function columnForMove(db: Database, orgId: string, columnId: string, lock?: "update" | "key share") {
  const query = db
    .select()
    .from(issueColumns)
    .where(and(eq(issueColumns.id, columnId), eq(issueColumns.orgId, orgId)));
  const [column] = await (lock ? query.for(lock) : query);
  if (!column) throw new ValidationError("That column does not exist");
  return column;
}

/** On an exhausted gap, resolve the visible anchor again under the column lock. Never trust ranks for other cards from a client. */
export async function placeBefore(
  tx: Transaction,
  column: ColumnRow,
  issueId: string,
  beforeId: string | null,
  seen: SQL | undefined,
) {
  const { orgId, stage } = column;
  const siblings = (await boardColumns(tx, orgId)).filter((c) => c.stage === stage);
  const scope =
    siblings[0]?.id === column.id
      ? or(
          isNull(issues.columnId),
          notInArray(
            issues.columnId,
            siblings.slice(1).map((c) => c.id),
          ),
        )
      : eq(issues.columnId, column.id);
  const others = await tx
    .select({ id: issues.id, boardRank: issues.boardRank })
    .from(issues)
    .where(and(eq(issues.orgId, orgId), eq(issues.status, stage), ne(issues.id, issueId), scope, seen))
    .orderBy(asc(issues.boardRank), desc(issues.number))
    .for("update");
  const index = beforeId === null ? others.length : others.findIndex((r) => r.id === beforeId.toLowerCase());
  if (index < 0) throw new ValidationError("The destination task is no longer in this column");
  const placement = issuePlacement(others, index);
  if (placement.changes?.size)
    await tx.execute(sql`
    update issues i set board_rank = r.rank
    from jsonb_to_recordset(${JSON.stringify([...placement.changes].map(([id, rank]) => ({ id, rank })))}::jsonb) r(id uuid,rank double precision)
    where i.org_id=${orgId} and i.id=r.id
  `);
  return placement.boardRank;
}
