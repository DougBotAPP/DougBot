import { afterEach, describe, expect, test } from "bun:test";
import { countQueries, desc, eq, schema } from "@dougbot/db";
import {
  createIssue,
  createIssueColumn,
  deleteIssueColumn,
  ForbiddenError,
  listIssueColumns,
  updateIssue,
  updateIssueColumn,
  ValidationError,
} from "../src";
import { addMember, setupEach } from "./fixtures";

const setup = setupEach(afterEach);

const person = (userId: string) => ({ type: "person" as const, userId });
const must = <T>(v: T | undefined): T => {
  if (v === undefined) throw new Error("missing");
  return v;
};

describe("board columns", () => {
  test("one column per stage at first; custom columns sit in a stage; the status moves to the stage's first column", async () => {
    const f = await setup();
    const deps = { db: f.db, pubsub: f.pubsub };
    const ana = person(f.owner.id);
    const first = await listIssueColumns(f.db, f.owner.id, f.org.id);
    expect(first.map((c) => [c.stage, c.name])).toEqual([
      ["todo", null],
      ["in_progress", null],
      ["in_review", null],
      ["done", null],
      ["canceled", null],
    ]);
    const todo = must(first[0]).id;
    let cols = await createIssueColumn(deps, f.owner.id, f.org.id, { name: "Esta semana", stage: "todo" });
    cols = await createIssueColumn(deps, f.owner.id, f.org.id, { name: "Ideias", stage: "todo", afterId: todo });
    expect(cols.filter((c) => c.stage === "todo").map((c) => c.name)).toEqual([null, "Ideias", "Esta semana"]);
    cols = await createIssueColumn(deps, f.owner.id, f.org.id, { name: "Design", stage: "in_progress" });
    const thisWeek = must(cols.find((c) => c.name === "Esta semana"));
    const design = must(cols.find((c) => c.name === "Design"));

    const issue = await createIssue(deps, ana, f.org.id, { title: "Tela nova" });
    expect(issue.columnId).toBe(todo);
    // A column moves the issue to its stage.
    const moved = await updateIssue(deps, ana, f.org.id, issue.id, { columnId: thisWeek.id, boardRank: 5 });
    expect(moved).toMatchObject({ status: "todo", columnId: thisWeek.id, boardRank: 5 });
    const working = await updateIssue(deps, ana, f.org.id, issue.id, { columnId: design.id });
    expect(working).toMatchObject({ status: "in_progress", columnId: design.id });
    // A bare status change (as the system does) lands in the stage's first column, on top.
    const review = await updateIssue(deps, ana, f.org.id, issue.id, { status: "in_review" });
    const reviewCol = must(cols.find((c) => c.stage === "in_review"));
    expect(review.columnId).toBe(reviewCol.id);
    expect(review.boardRank).toBeLessThan(0);

    // Reorder inside the stage, rename.
    cols = await updateIssueColumn(deps, f.owner.id, f.org.id, thisWeek.id, { index: 0, name: "Semana" });
    expect(cols.filter((c) => c.stage === "todo").map((c) => c.name)).toEqual(["Semana", null, "Ideias"]);
  });

  test("a stage holds at most 10 columns: the eleventh is refused with a code the apps word", async () => {
    const f = await setup();
    const deps = { db: f.db, pubsub: f.pubsub };
    for (let i = 1; i < 10; i++) await createIssueColumn(deps, f.owner.id, f.org.id, { name: `C${i}`, stage: "todo" });
    const refused = await createIssueColumn(deps, f.owner.id, f.org.id, { name: "C10", stage: "todo" }).catch(
      (e: unknown) => e,
    );
    expect(refused).toBeInstanceOf(ValidationError);
    expect(refused).toMatchObject({ code: "issue_column.stage_full", params: { max: 10 } });
  });

  test("deleting a column moves its tasks; a stage keeps one column; members only", async () => {
    const f = await setup();
    const deps = { db: f.db, pubsub: f.pubsub };
    const ana = person(f.owner.id);
    const cols = await listIssueColumns(f.db, f.owner.id, f.org.id);
    const todo = must(cols[0]);
    const progress = must(cols[1]);
    await expect(deleteIssueColumn(deps, f.owner.id, f.org.id, todo.id, progress.id)).rejects.toBeInstanceOf(
      ValidationError,
    );
    const withQa = await createIssueColumn(deps, f.owner.id, f.org.id, { name: "QA", stage: "todo" });
    const qa = must(withQa.find((c) => c.name === "QA"));
    const issue = await createIssue(deps, ana, f.org.id, { title: "Bug" });
    await updateIssue(deps, ana, f.org.id, issue.id, { columnId: qa.id });
    // The first column goes away: tasks with no column (here none) and the QA ones go to "in progress".
    const left = await deleteIssueColumn(deps, f.owner.id, f.org.id, qa.id, progress.id);
    expect(left.some((c) => c.id === qa.id)).toBe(false);
    const after = await updateIssue(deps, ana, f.org.id, issue.id, {});
    expect(after).toMatchObject({ status: "in_progress", columnId: progress.id });

    await expect(listIssueColumns(f.db, "someone-else", f.org.id)).rejects.toBeInstanceOf(ForbiddenError);
  });
});

const tasks = async (f: Awaited<ReturnType<typeof setup>>, n: number, columnId: string | null, offset = 0) =>
  f.db
    .insert(schema.issues)
    .values(
      Array.from({ length: n }, (_, i) => ({
        orgId: f.org.id,
        number: offset + i + 1,
        title: String(i),
        columnId,
        boardRank: i,
        createdByType: "person",
        createdById: f.owner.id,
      })),
    )
    .returning();

test("board invariant: a stage with one remaining place admits one concurrent create and one final survivor", async () => {
  const f = await setup();
  const args = [{ db: f.db }, f.owner.id, f.org.id] as const;
  const add = (name: string) => createIssueColumn(...args, { stage: "todo", name });
  const stage = async () => (await listIssueColumns(f.db, f.owner.id, f.org.id)).filter((c) => c.stage === "todo");
  for (let i = 0; i < 8; i++) await add(String(i));
  const results = await Promise.allSettled(["A", "B", "C", "D"].map(add));
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  for (const r of results)
    if (r.status === "rejected")
      expect(r.reason).toMatchObject({ code: "issue_column.stage_full", params: { max: 10 } });
  const cols = await stage();
  expect(cols).toHaveLength(10);
  const target = must((await listIssueColumns(f.db, f.owner.id, f.org.id)).find((c) => c.stage === "in_review"));
  const deletes = await Promise.allSettled(cols.map((c) => deleteIssueColumn(...args, c.id, target.id)));
  expect(deletes.filter((r) => r.status === "fulfilled")).toHaveLength(9);
  expect(await stage()).toHaveLength(1);
});

test("board invariant: column deletion has bounded SQL and one event per changed status including implicit first-column tasks", async () => {
  const f = await setup();
  const args = [{ db: f.db }, f.owner.id, f.org.id] as const;
  const cols = await createIssueColumn(...args, { name: "Also", stage: "todo" });
  const [first, other] = cols.filter((c) => c.stage === "todo").map((c) => c.id);
  const target = must(cols.find((c) => c.stage === "in_progress"));
  const rows = await tasks(f, 48, null);
  const explicit = await tasks(f, 17, must(first), 48);
  const retained = await tasks(f, 3, must(other), 65);
  const { queries } = await countQueries(() => deleteIssueColumn(...args, must(first), target.id));
  const saved = await f.db
    .select()
    .from(schema.issues)
    .where(eq(schema.issues.orgId, f.org.id))
    .orderBy(schema.issues.number);
  const events = await f.db.select().from(schema.issueActivity).where(eq(schema.issueActivity.orgId, f.org.id));
  expect(saved.slice(-3)).toEqual(retained);
  expect(events).toHaveLength(65);
  const byId = new Map(events.map((r) => [r.issueId, r]));
  for (const [i, row] of [...rows, ...explicit].entries()) {
    expect(saved[i]).toMatchObject({ id: row.id, columnId: target.id, status: target.stage, boardRank: row.boardRank });
    expect(byId.get(row.id)).toMatchObject({
      event: "status_changed",
      kind: "event",
      authorType: "person",
      authorId: f.owner.id,
      data: { from: "todo", to: "in_progress" },
      text: "moved to in_progress (its column was deleted)",
    });
  }
  expect(queries).toBeLessThan(16);
});

test("board invariant: two final columns cannot both disappear and a same-stage transfer has no status events", async () => {
  const f = await setup();
  const args = [{ db: f.db }, f.owner.id, f.org.id] as const;
  const cols = await createIssueColumn(...args, { name: "Other", stage: "todo" });
  const a = must(cols[0]),
    b = must(cols[1]);
  await tasks(f, 3, null);
  await tasks(f, 4, b.id, 3);
  const results = await Promise.allSettled([
    deleteIssueColumn(...args, a.id, b.id),
    deleteIssueColumn(...args, b.id, a.id),
  ]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  const live = (await listIssueColumns(f.db, f.owner.id, f.org.id)).filter((c) => c.stage === "todo");
  expect(live).toHaveLength(1);
  const all = await f.db.select().from(schema.issues).where(eq(schema.issues.orgId, f.org.id));
  expect(all.every((r) => !r.columnId || r.columnId === live[0]?.id)).toBe(true);
  expect(await f.db.select().from(schema.issueActivity).where(eq(schema.issueActivity.orgId, f.org.id))).toHaveLength(
    0,
  );
});

test("board invariant: a move between adjacent doubles survives reload without changing the other tasks' dates", async () => {
  const f = await setup();
  const column = must((await listIssueColumns(f.db, f.owner.id, f.org.id))[0]);
  const rows = await tasks(f, 6, null);
  const ranks = [-1.7e12 - 5000, -1.7e12, -1.7e12 + 2 ** -12, -1.7e12 + 1000, 1, 2];
  for (const [k, row] of rows.entries())
    await f.db.update(schema.issues).set({ boardRank: ranks[k] }).where(eq(schema.issues.id, row.id));
  const move = must(rows[5]);
  const target = must(rows[2]);
  const patch = { columnId: column.id, boardRank: ranks[1], boardBeforeId: target.id };
  const moved = await updateIssue({ db: f.db }, person(f.owner.id), f.org.id, move.id, patch);
  const ordered = await f.db
    .select()
    .from(schema.issues)
    .where(eq(schema.issues.orgId, f.org.id))
    .orderBy(schema.issues.boardRank, desc(schema.issues.number));
  expect(ordered.map((r) => r.number)).toEqual([1, 2, 6, 3, 4, 5]);
  expect(moved.boardRank).toBe(must(ordered[2]).boardRank);
  expect(ordered.every((r, i) => !i || r.boardRank > must(ordered[i - 1]).boardRank)).toBe(true);
  for (const row of ordered)
    if (row.id !== move.id) expect(row.updatedAt).toEqual(must(rows[row.number - 1]).updatedAt);
  expect(ordered[0]?.boardRank).toBe(ranks[0]);
  expect(ordered.at(-1)?.boardRank).toBe(ranks[4]);
  expect(await f.db.select().from(schema.issueActivity).where(eq(schema.issueActivity.orgId, f.org.id))).toHaveLength(
    0,
  );
});

test("board invariant: stale, self, hidden or foreign anchors cannot move a visible card", async () => {
  const f = await setup();
  const member = await addMember(f.db, f.org.id, "member", "guest");
  const cols = await listIssueColumns(f.db, f.owner.id, f.org.id);
  const a = must(cols[0]);
  const [visible, hidden] = await tasks(f, 2, null);
  const m = must(visible),
    other = must(hidden);
  await f.db
    .update(schema.issues)
    .set({ restricted: true, audienceUserIds: [f.owner.id] })
    .where(eq(schema.issues.id, other.id));
  const outside = must((await tasks(f, 1, null, 2))[0]);
  await f.db.update(schema.issues).set({ status: "done" }).where(eq(schema.issues.id, outside.id));
  for (const anchor of [Bun.randomUUIDv7(), m.id, other.id, outside.id]) {
    const patch = { columnId: a.id, boardRank: 42, boardBeforeId: anchor };
    await expect(updateIssue({ db: f.db }, person(member.id), f.org.id, m.id, patch)).rejects.toBeInstanceOf(
      ValidationError,
    );
  }
  expect((await f.db.select().from(schema.issues).where(eq(schema.issues.id, m.id)))[0]).toEqual(m);
});

test("board invariant: concurrent drops at the same anchor keep both cards in the gap", async () => {
  const f = await setup();
  const column = must((await listIssueColumns(f.db, f.owner.id, f.org.id))[0]);
  const rows = await tasks(f, 4, null);
  const anchor = must(rows[1]);
  await f.db.update(schema.issues).set({ boardRank: Number.MIN_VALUE }).where(eq(schema.issues.id, anchor.id));
  await Promise.all(
    rows.slice(2).map((row) =>
      updateIssue({ db: f.db }, person(f.owner.id), f.org.id, row.id, {
        columnId: column.id,
        boardBeforeId: anchor.id,
      }),
    ),
  );
  const ordered = await f.db
    .select()
    .from(schema.issues)
    .where(eq(schema.issues.orgId, f.org.id))
    .orderBy(schema.issues.boardRank, desc(schema.issues.number));
  expect(
    ordered
      .slice(1, 3)
      .map((r) => r.number)
      .sort(),
  ).toEqual([3, 4]);
  expect(ordered.map((r) => r.number)).toMatchObject([1, expect.any(Number), expect.any(Number), 2]);
  expect(new Set(ordered.map((r) => r.boardRank)).size).toBe(4);
});
