import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema, sql } from "@dougbot/db";
import { createOrganization, drainOutbox, postPersonMessage } from "../src";
import { DATA_RULES, dataBreaches } from "../src/data-invariants";
import { addUser, type Fixture, setup } from "./fixtures";
import { channelRoutine, routineRow } from "./routine-fixtures";

/**
 * The rules `bun run check:data` asks of a server's stored rows: a workspace that worked keeps all of them, and each
 * kind of damage is named by its own rule and by no other.
 */

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const { agentRuns, approvals, driveFolders, routines, issues } = schema;

/** A workspace where a person asked and an agent answered. */
async function worked() {
  f = await setup({ reply: () => ({ chunks: ["Pronto."] }) });
  await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, { body: "@dev oi" });
  await drainOutbox(f.db, f.handlers);
  const [run] = await f.db.select().from(agentRuns);
  if (!run) throw Error("no run was made");
  return run;
}
const broken = async () => (await dataBreaches(f.db)).breaches;

describe("what the stored rows must keep", () => {
  test("a workspace that worked breaks no rule, and the links between tenant tables are all checked", async () => {
    await worked();
    const { checked, breaches } = await dataBreaches(f.db);
    expect(breaches).toEqual([]);
    expect(checked).toBeGreaterThan(Object.keys(DATA_RULES).length + 200);
  });

  test("each damage is named by its own rule, with how many rows it has", async () => {
    const run = await worked();
    await f.db.update(agentRuns).set({ finishedAt: null }).where(eq(agentRuns.id, run.id));
    expect(await broken()).toEqual([{ rule: "a run that ended says when", rows: 1 }]);
    await f.db.update(agentRuns).set({ finishedAt: run.finishedAt }).where(eq(agentRuns.id, run.id));

    const made = await channelRoutine(f);
    await f.db.update(routines).set({ nextRunAt: null }).where(eq(routines.id, made.id));
    expect((await routineRow(f, made.id)).active).toBe(true);
    expect(await broken()).toEqual([{ rule: "a routine that is on and has a time knows its next one", rows: 1 }]);
    await f.db.update(routines).set({ active: false }).where(eq(routines.id, made.id));

    const [a, b] = await f.db
      .insert(driveFolders)
      .values(
        ["A", "B"].map((name) => ({
          orgId: f.org.id,
          name,
          createdByType: "person" as const,
          createdById: f.owner.id,
        })),
      )
      .returning();
    if (!a || !b) throw Error("no folders were made");
    await f.db.update(driveFolders).set({ parentId: b.id }).where(eq(driveFolders.id, a.id));
    expect(await broken()).toEqual([]);
    await f.db.update(driveFolders).set({ parentId: a.id }).where(eq(driveFolders.id, b.id));
    expect(await broken()).toEqual([{ rule: "no folder is inside itself", rows: 2 }]);
    await f.db.delete(driveFolders);

    await f.db.insert(approvals).values({
      orgId: f.org.id,
      agentId: run.agentId,
      runId: run.id,
      channelId: f.general.id,
      threadRootId: run.threadRootId,
      toolUseId: "toolu_1",
      tool: "x",
      scope: "x:y",
      title: "x",
      params: {},
      actionHash: "x",
      status: "refused",
      decidedAt: new Date(),
      executedAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect(await broken()).toEqual([{ rule: "nothing refused was carried out", rows: 1 }]);
  });

  test("a row that points into another workspace is found by its link", async () => {
    await worked();
    const { organization: other } = await createOrganization(f.db, (await addUser(f.db, "Bia")).id, { name: "Outra" });
    const [theirs] = await f.db
      .insert(issues)
      .values({ orgId: other.id, number: 1, title: "x", createdByType: "person", createdById: f.owner.id })
      .returning();
    await f.db.insert(issues).values({
      orgId: f.org.id,
      number: 1,
      title: "y",
      createdByType: "person",
      createdById: f.owner.id,
      parentIssueId: theirs?.id,
    });
    expect(await broken()).toEqual([{ rule: "issues.parent_issue_id stays in its workspace", rows: 1 }]);
  });

  test("every rule only reads", async () => {
    f = await setup({});
    await f.db.transaction(async (tx) => {
      await tx.execute(sql`set transaction read only`);
      for (const query of Object.values(DATA_RULES)) await tx.execute(sql.raw(query));
    });
  });
});
