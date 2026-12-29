import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema, sql } from "@dougbot/db";
import {
  linkRunToIssue,
  moveInQueue,
  openTasksBrief,
  portalAgentWork,
  portalTaskRefs,
  portalTaskWaitsBehind,
  portalTaskWork,
  queueJoin,
  queueOrder,
  requeueTask,
  setAssignees,
} from "../src";
import { setupEach } from "./fixtures";

const setup = setupEach(afterEach);
const id = (n: number) => `01612345-1234-4123-a123-${String(n).padStart(12, "0")}`;
async function board(n: number) {
  const f = await setup();
  const { db, org, owner, agent } = f;
  const orgId = org.id;
  const tasks = Array.from({ length: n }, (_, i) => ({
    id: id(i),
    orgId,
    number: i + 1,
    title: "Post",
    createdByType: "person",
    createdById: owner.id,
    source: { type: "portal", cardId: `card-${i}` },
  }));
  await db.insert(schema.issues).values(tasks);
  await db.insert(schema.issueAssignees).values(
    tasks.flatMap(({ id: issueId }, i) => [
      { orgId, issueId, assigneeType: "agent", assigneeId: agent.id, position: 0, queuePosition: i + 1 },
      { orgId, issueId, assigneeType: "person", assigneeId: owner.id, position: 1, queuePosition: n - i },
    ]),
  );
  return f;
}

test("906b1cf95e a689a49523: every move persists the same permutation, including gaps that round to an endpoint", async () => {
  const { db, org, owner, agent } = await board(5);
  const assignee = { type: "agent" as const, id: agent.id };
  const order = async (who: string) =>
    (
      await db
        .select({ id: schema.issues.id })
        .from(schema.issues)
        .innerJoin(schema.issueAssignees, queueJoin)
        .where(eq(schema.issueAssignees.assigneeId, who))
        .orderBy(...queueOrder())
    ).map((r) => r.id);
  for (const initial of [
    [1, 2, 3, 4, 5],
    [1, 1, 1, 1, 1],
    [1, 1.0000001, 2, 3, 4],
    [null, null, null, null, null],
    [2 ** 53, 2 ** 53 + 2, 2 ** 53 + 4, 2 ** 53 + 6, 2 ** 53 + 8],
  ]) {
    const reset = async () => {
      await db.execute(sql`update issue_assignees a set queue_position = p.v
        from issues i, unnest(${`{${initial.map((x) => x ?? "NULL").join(",")}}`}::float8[]) with ordinality p(v,n)
        where i.id=a.issue_id and i.number=p.n and a.assignee_id=${agent.id}`);
    };
    for (let i = 0; i < 5; i++)
      for (let j = 0; j < 5; j++) {
        await reset();
        const expected = [0, 1, 2, 3, 4].map(id);
        expected.splice(i, 1);
        const afterId = expected[j - 1] ?? null;
        expected.splice(j, 0, id(i));
        const moved = await moveInQueue({ db }, owner.id, org.id, assignee, { taskId: id(i), afterId });
        expect(moved).toEqual(expected);
        expect(await order(agent.id)).toEqual(expected);
        expect(await order(owner.id)).toEqual([4, 3, 2, 1, 0].map(id));
      }
  }
});

test("renumbering has the same query bound for short and long queues", async () => {
  const { db, org, owner, agent } = await board(64);
  const counts = [];
  for (const n of [4, 64]) {
    await db.execute(sql`update issues set status=case when number<=${n} then 'todo' else 'done' end::issue_status`);
    await db.execute(sql`update issue_assignees set queue_position=null`);
    const moved = await countQueries(() =>
      moveInQueue({ db }, owner.id, org.id, { type: "agent", id: agent.id }, { taskId: id(n - 1), afterId: null }),
    );
    counts.push(moved.queries);
    expect(moved.result).toEqual([id(n - 1), ...Array.from({ length: n - 1 }, (_, i) => id(i))]);
  }
  expect(counts[1]).toBe(counts[0]);
});

test("63af83be75: board, task and parked wake agree even for submillisecond starts and undated tasks", async () => {
  const { db, org, owner, agent, general } = await board(7);
  const orgId = org.id,
    agentId = agent.id;
  const rows = [0, 1, 2, 3, 4, 5, 6].map((i) => ({
    id: id(20 + i),
    orgId,
    issueId: id(i),
    kind: "event",
    authorType: "person",
    authorId: owner.id,
    text: "asked",
    event: "agent_asked",
    data: { agentId, channelId: general.id, messageId: id(100 + i) },
  }));
  await db.insert(schema.issueActivity).values(rows);
  await db
    .insert(schema.outbox)
    .values(rows.map(({ data }) => ({ orgId, kind: "agent_inbox.deliver", payload: data })));
  await db.execute(
    sql`update issue_activity a set created_at='2025-01-01'::timestamptz+(10-i.number)*interval '1 microsecond' from issues i where i.id=a.issue_id`,
  );
  await db.execute(sql`update issues set due_date='2025-02-01' where number<=3`);
  await db.execute(sql`update issues set status='done' where number=5`);
  await db.execute(sql`update issue_assignees set position=-1 where issue_id=${id(5)} and assignee_type='person'`);
  for (const busy of [true, false]) {
    await db.insert(schema.agentRuns).values({
      orgId,
      agentId,
      channelId: general.id,
      threadRootId: id(106),
      triggerMessageId: crypto.randomUUID(),
      trigger: "mention",
      hop: 1,
      status: "queued",
      transcript: busy ? { waitingForBrain: { code: "busy" } } : {},
    });
    const work = await portalAgentWork(db, orgId);
    const queued = [2, 1, 0, ...(busy ? [6] : []), 3];
    expect(work.size).toBe(5);
    for (const [place, i] of queued.entries()) {
      expect(work.get(id(i))).toEqual({ agentId, state: "queued", place: place + 1 });
      expect(await portalTaskWork(db, orgId, id(i))).toEqual(work.get(id(i)) ?? null);
      expect(await portalTaskWaitsBehind(db, orgId, agentId, id(100 + i))).toBe(place > 0);
    }
    if (!busy) expect(work.get(id(6))).toEqual({ agentId, state: "working", place: null });
    expect(work.has(id(4)) || work.has(id(5))).toBe(false);
  }
  const refs = await countQueries(() => portalTaskRefs(db, orgId));
  expect(refs.result.get("card-5")?.assignee).toEqual({ type: "person", id: owner.id });
  expect(refs.queries).toBe(1);
});

test("only the current lead's latest pending start can hold the next wake, even at an exact tie", async () => {
  const { db, org, owner, agent, general } = await board(4);
  const orgId = org.id,
    agentId = agent.id;
  const other = id(99);
  const asks = [0, 1, 2, 3, 0].map((task, i) => ({
    id: id(20 + i),
    orgId,
    issueId: id(task),
    kind: "event",
    authorType: "person",
    authorId: owner.id,
    text: "asked",
    event: "agent_asked",
    createdAt: new Date("2025-01-01"),
    data: { agentId: task === 2 ? other : agentId, channelId: general.id, messageId: id(100 + i) },
  }));
  await db.insert(schema.issueActivity).values(asks);
  await db.execute(
    sql`update issue_assignees set assignee_id=${other} where issue_id=${id(2)} and assignee_type='agent'`,
  );
  const jobs = asks.map(({ data }) => ({ orgId, kind: "agent_inbox.deliver", payload: data }));
  await db.insert(schema.outbox).values([...jobs, ...jobs]);
  const waits = (i: number, who = agentId) => portalTaskWaitsBehind(db, orgId, who, id(100 + i));
  expect(await waits(4)).toBe(false);
  expect(await waits(1)).toBe(true);
  expect(await waits(2, other)).toBe(false);
  expect(await waits(3)).toBe(true);
  expect(await waits(5)).toBe(false);
  expect(await waits(3, other)).toBe(false);
  const work = await portalAgentWork(db, orgId);
  expect([0, 1, 2, 3].map((i) => work.get(id(i))?.place)).toEqual([1, 2, 1, 3]);
  await db.execute(sql`update outbox set status='processing' where payload->>'messageId'=${id(104)}`);
  expect(await waits(1)).toBe(false);
  expect(await portalTaskWork(db, orgId, id(0))).toEqual(work.get(id(0)) ?? null);
  await db.execute(sql`delete from outbox where payload->>'messageId'=${id(104)}`);
  expect(await portalTaskWork(db, orgId, id(0))).toBeNull();
  await db.execute(
    sql`update issue_assignees set position=-1, assignee_id=${agentId} where issue_id=${id(1)} and assignee_type='person'`,
  );
  expect(await waits(3)).toBe(false);
  expect(await portalTaskWork(db, orgId, id(1))).toBeNull();
  await db.execute(sql`delete from issue_assignees where issue_id=${id(3)}`);
  const all = await portalTaskRefs(db, orgId);
  expect(all.get("card-3")?.assignee).toBeNull();
  for (const key of [...all.keys(), "missing"]) {
    const one = await portalTaskRefs(db, orgId, key);
    expect([...one]).toEqual([...all].filter(([card]) => card === key));
  }
});

test("92a5e896bf: only an assigned agent's open work links, and hidden tasks never use up the brief", async () => {
  const { db, org, agent, general } = await board(16);
  const orgId = org.id,
    agentId = agent.id;
  for (const status of ["todo", "in_progress", "in_review", "done", "canceled"] as const) {
    for (const assigned of [false, true]) {
      await db
        .update(schema.issues)
        .set({ status })
        .where(eq(schema.issues.id, id(0)));
      await db.execute(sql`update issue_assignees set assignee_id=${assigned ? agentId : id(40)}
        where issue_id=${id(0)} and assignee_type='agent'`);
      const run = { id: crypto.randomUUID(), orgId, agentId };
      await db.insert(schema.agentRuns).values({
        ...run,
        threadRootId: crypto.randomUUID(),
        channelId: general.id,
        triggerMessageId: crypto.randomUUID(),
        trigger: "mention",
        hop: 1,
        status: "queued",
      });
      await linkRunToIssue({ db }, run, id(0));
      const [row] = await db
        .select({ task: schema.agentRuns.issueId })
        .from(schema.agentRuns)
        .where(eq(schema.agentRuns.id, run.id));
      expect(row?.task).toBe(assigned && status !== "done" && status !== "canceled" ? id(0) : null);
    }
  }
  for (const hidden of [0, 1, 6, 11]) {
    await db.execute(sql`update issues set restricted=number<=${hidden},status='todo',title='Task-'||number`);
    for (const updates of [true, false]) {
      const brief = (await openTasksBrief(db, orgId, agentId, general.id, updates)) ?? "";
      expect([...(brief.match(/Task-\d+/g) ?? [])]).toEqual(
        Array.from({ length: 5 }, (_, i) => `Task-${i + 1 + hidden}`),
      );
      expect(brief.includes("update_issue")).toBe(updates);
    }
  }
});

test("new assignments and reopened tasks go last even when the previous tail cannot be incremented", async () => {
  const { db, org, agent, owner } = await board(3);
  const issue = { id: id(0), orgId: org.id };
  const person = { type: "person" as const, id: owner.id };
  const assignee = { type: "agent" as const, id: agent.id };
  for (const tail of [2 ** 53, -(2 ** 54), Number.MAX_VALUE, null, 2]) {
    for (const reopen of [true, false]) {
      await db.execute(sql`update issue_assignees set queue_position=${tail}::float8 where assignee_id=${agent.id}`);
      await db.transaction(async (tx) => {
        if (reopen) await requeueTask(tx, issue);
        else {
          await setAssignees(tx, issue, [person]);
          await setAssignees(tx, issue, [person, assignee]);
        }
      });
      const order = await db
        .select({ id: schema.issues.id, position: schema.issueAssignees.queuePosition })
        .from(schema.issues)
        .innerJoin(schema.issueAssignees, queueJoin)
        .where(eq(schema.issueAssignees.assigneeId, agent.id))
        .orderBy(...queueOrder());
      expect(order.map((x) => x.id)).toEqual([id(1), id(2), id(0)]);
      expect(order.every((x) => Number.isFinite(x.position))).toBe(true);
    }
  }
});
