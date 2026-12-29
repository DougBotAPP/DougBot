import { afterEach, expect, test } from "bun:test";
import { eq, schema, sql } from "@dougbot/db";
import {
  brakeWakes,
  dispatchMentions,
  INBOX_JOB,
  insertMessage,
  kickParkedWakes,
  LATER_JOB,
  LATER_LOOK_MS,
  LATER_LOOKS,
  LATER_MAX_LOOKS,
  LATER_SLOW_LOOK_MS,
  type Message,
  type OutboxJob,
  sendNote,
  startNoteRun,
  startOrJoinRun,
} from "../src";
import { agentInGeneral, alertFrom, workingRun } from "./autonomy-fixtures";
import { setupEach } from "./fixtures";
import { waitForWriter } from "./wait-for-writer";

const setup = setupEach(afterEach);
const { agents, agentRuns, autonomySignals, outbox } = schema;

async function workspace() {
  const f = await setup();
  const { db, owner, org, general, agent } = f;
  const orgId = org.id,
    channelId = general.id;
  const { id: agentId } = await agentInGeneral(f, "Ada", "ada");
  const settings = (maxUnrequested?: number, taskLimit = 10) =>
    db
      .update(agents)
      .set({ autonomyBrakes: maxUnrequested === undefined ? {} : { maxUnrequested }, taskLimit })
      .where(eq(agents.id, agentId));
  await settings(1);
  let issue = 0;
  const report = () => alertFrom(f, agent.id, `@ada Error on https://alerts.example.org/issues/${++issue}`);
  const check = async (m: Message, look = 0) =>
    (await brakeWakes(f, m, [agentId], { triage: false, look })).wake.length;
  const dispatch = async (m: Message, brakeLook = 0) => {
    const options = { maxHops: 8, onlyAgentIds: [agentId], brakeLook };
    return (await dispatchMentions(db, { orgId, messageId: m.id }, options)).runs.length;
  };
  const runs = () => db.select().from(agentRuns).where(eq(agentRuns.agentId, agentId));
  const jobs = async (m: Message) =>
    (await db.select().from(outbox)).filter(
      (j) => (j.kind === INBOX_JOB || j.kind === LATER_JOB) && j.payload.messageId === m.id,
    );
  const retry = async (job: OutboxJob) => {
    const handler = f.handlers[job.kind];
    if (!handler) throw Error("missing retry handler");
    await handler(job, { finalAttempt: false });
  };
  return {
    f,
    db,
    orgId,
    agentId,
    channelId,
    sender: agent.id,
    owner,
    settings,
    report,
    check,
    dispatch,
    runs,
    jobs,
    retry,
  };
}

// A/B check distinct items. a/b dispatch them. Each check must precede its own dispatch.
test.each(["AaBb", "ABab", "ABba", "BbAa", "BAba", "BAab"])(
  "1117468f81 one slot, two items, no lost wake (%s)",
  async (order) => {
    const { db, report, check, dispatch, runs, jobs, retry } = await workspace();
    const items = [await report(), await report()] as const;
    const allowed = [0, 0];
    const started = [0, 0];
    for (const step of order) {
      const i = step.toLowerCase() === "a" ? 0 : 1;
      const m = items[i];
      if (step === step.toUpperCase()) allowed[i] = await check(m);
      else if (allowed[i]) started[i] = await dispatch(m);
    }
    const first = order.indexOf("a") < order.indexOf("b") ? 0 : 1;
    expect(allowed[first]).toBe(1);
    expect(started).toEqual(first === 0 ? [1, 0] : [0, 1]);
    expect((await runs()).map((r) => r.triggerMessageId)).toEqual([items[first].id]);
    const waiting = items[first === 0 ? 1 : 0];
    const pending = await jobs(waiting);
    expect(pending.map((j) => j.kind)).toEqual([allowed[1 - first] ? INBOX_JOB : LATER_JOB]);
    await db.update(agentRuns).set({ status: "done" });
    if (!pending[0]) throw Error("missing retry");
    await retry(pending[0]);
    await retry(pending[0]);
    expect((await runs()).map((r) => r.triggerMessageId).sort()).toEqual(items.map((m) => m.id).sort());
  },
);

for (const commit of [true, false]) {
  test.skipIf(!process.env.TEST_DATABASE_URL)(
    `capacity sees the winning transaction after lock wait (commit=${commit})`,
    async () => {
      const { db, agentId, orgId, report, check, dispatch, runs, jobs } = await workspace();
      const a = await report(),
        b = await report();
      expect(await Promise.all([check(a), check(b)])).toEqual([1, 1]);
      const rollback = Error("rollback");
      let other: Promise<number> | undefined;
      await db
        .transaction(async (tx) => {
          await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`task_limit:${orgId}:${agentId}`}))`);
          other = dispatch(b);
          await waitForWriter(tx);
          expect(await startOrJoinRun(tx, a, agentId, "mention", { park: 1 })).not.toBeNull();
          if (!commit) throw rollback;
        })
        .catch((error) => {
          if (error !== rollback) throw error;
        });
      expect(await other).toBe(commit ? 0 : 1);
      expect((await runs()).map((r) => r.triggerMessageId)).toEqual([commit ? a.id : b.id]);
      expect(await jobs(b)).toHaveLength(commit ? 1 : 0);
    },
  );
}

test("2ff4b9fd74 duplicate signals count once, parked runs share a ceiling and live settings win", async () => {
  const { db, orgId, agentId, report, check, dispatch, settings, runs, jobs, owner, channelId, sender } =
    await workspace();
  await settings();
  const items = await Promise.all([report(), report(), report(), report(), report(), report(), report()]);
  for (const m of items) expect(await check(m)).toBe(1);
  const [a, b, c, d, e, g, h] = items;
  await db.insert(autonomySignals).values({ orgId, agentId, kind: "wake", messageId: a.id });
  expect(await dispatch(a)).toBe(1);
  expect(await dispatch(b)).toBe(1);
  expect(await dispatch(c)).toBe(0);
  await settings(1);
  for (const [i, m] of [d, e, g, h].entries()) {
    await db
      .update(agentRuns)
      .set({ status: i % 2 ? "waiting_input" : "waiting_approval" })
      .where(eq(agentRuns.status, "queued"));
    expect(await dispatch(m)).toBe(i === 3 ? 0 : 1);
  }
  expect(await runs()).toHaveLength(5);
  expect(await jobs(h)).toHaveLength(1);
  const user = await insertMessage(db, {
    orgId,
    channelId,
    author: { type: "person", userId: owner.id },
    body: "@ada take a look",
  });
  expect(await check(user)).toBe(1);
  expect(await dispatch(user)).toBe(1);
  // A requested hand-off has no wake for this target. Another target's signal cannot change that.
  const asked = await report();
  await db.insert(autonomySignals).values({ orgId, agentId: sender, kind: "wake", messageId: asked.id });
  expect(await dispatch(asked)).toBe(1);
});

test("7b6ad978b9 capacity waits keep the original deadline and rank through task-limit kicks", async () => {
  const { db, orgId, agentId, settings, report, check, dispatch, runs, jobs, retry } = await workspace();
  const a = await report();
  const looks = [0, LATER_LOOKS - 1, LATER_LOOKS, LATER_MAX_LOOKS - 1];
  const pending = await Promise.all(looks.map(report));
  for (const m of [a, ...pending]) expect(await check(m)).toBe(1);
  expect(await dispatch(a)).toBe(1);
  for (const [i, look] of looks.entries()) {
    const m = pending[i];
    if (!m) throw Error("missing report");
    const start = Date.now();
    expect(await dispatch(m, look)).toBe(0);
    const [j] = await jobs(m);
    if (!j) throw Error("missing retry");
    expect(j.payload).toMatchObject({ look: 1, brakeLook: look + 1, parkReason: "autonomy" });
    const delay = look < LATER_LOOKS ? LATER_LOOK_MS : LATER_SLOW_LOOK_MS;
    expect(j.nextAttemptAt.getTime() - delay).toBeGreaterThanOrEqual(start);
    expect(j.nextAttemptAt.getTime() - delay).toBeLessThanOrEqual(Date.now());
    await kickParkedWakes(db, orgId, agentId);
    expect((await jobs(m))[0]?.nextAttemptAt).toEqual(j.nextAttemptAt);
    await settings(1, 1);
    await retry(j);
    await retry(j);
    const again = (await jobs(m)).filter((r) => r.payload.look === 2);
    expect(again).toHaveLength(1);
    const last = look + 1 === LATER_MAX_LOOKS;
    expect(again[0]?.payload).toMatchObject({
      since: j.payload.since,
      brakeLook: last ? LATER_MAX_LOOKS : look + 2,
      parkReason: last ? "task_limit" : "autonomy",
    });
    await settings(1, 10);
    if (!again[0]) throw Error("missing follow-up");
    if (last) await retry(again[0]);
  }
  expect(await runs()).toHaveLength(2);
});

test.each(["open", "expired", "deadline"])(
  "132050aa11 a deferred hand-off can be taken only while open (%s)",
  async (state) => {
    const { f, db, orgId, agentId, sender, report, check, dispatch, jobs, retry } = await workspace();
    const start = await report();
    const run = await workingRun(f, sender, start.id);
    const note = await sendNote(db, {
      orgId,
      agentId: sender,
      targetAgentId: agentId,
      runId: run.id,
      hop: 2,
      body: "Check the queue",
      chain: [sender],
      deferStart: true,
    });
    if (!note) throw Error("missing hand-off");
    const a = await report();
    expect(await check(a)).toBe(1);
    expect(await check(note.message)).toBe(1);
    expect(await dispatch(a)).toBe(1);
    expect(await startNoteRun(db, note.message, agentId, state === "deadline" ? LATER_MAX_LOOKS - 1 : 0)).toBeNull();
    const [job] = await jobs(note.message);
    if (!job) throw Error("missing parked note");
    if (state === "expired") await db.update(schema.agentConsultations).set({ status: "expired" });
    if (state !== "deadline") await db.update(agentRuns).set({ status: "done" }).where(eq(agentRuns.agentId, agentId));
    await retry(job);
    await retry(job);
    const [row] = await db.select().from(schema.agentConsultations);
    const matches = await db.select().from(agentRuns).where(eq(agentRuns.triggerMessageId, note.message.id));
    expect(matches).toHaveLength(state === "expired" ? 0 : 1);
    expect(row?.targetRunId).toBe(matches[0]?.id ?? null);
  },
);

test("the final autonomy.later job bypasses a full slot through dispatch", async () => {
  const { report, check, dispatch, jobs, retry, runs } = await workspace();
  const first = await report(),
    last = await report();
  expect(await check(first)).toBe(1);
  expect(await dispatch(first)).toBe(1);
  expect(await check(last, LATER_MAX_LOOKS - 1)).toBe(0);
  const [job] = await jobs(last);
  if (!job) throw Error("missing final retry");
  expect(job.kind).toBe(LATER_JOB);
  expect(job.payload.look).toBe(LATER_MAX_LOOKS);
  await retry(job);
  expect(await runs()).toHaveLength(2);
  expect(await jobs(last)).toHaveLength(1);
});
