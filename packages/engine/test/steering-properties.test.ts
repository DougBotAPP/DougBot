import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema, sql } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import { RUN_INTERRUPT_TOPIC } from "../src/cancel";
import { listenLiveSteering, returnToInbox } from "../src/live-steer";
import { postPersonMessage } from "../src/messages";
import { wakeParkedOnAiChange } from "../src/outage-wake";
import { releaseHeldInbox, releaseInbox, sweepEndedInboxes, takeInbox } from "../src/run-inbox";
import { usageWaitOf } from "../src/runs";
import { afterSteered, stopChecksSettled } from "../src/steering";
import { addMember, setupEach } from "./fixtures";
import { waitForWriter } from "./wait-for-writer";

const setup = setupEach(afterEach);
const { agentRuns: runs, messages, outbox } = schema;
const uuid = () => crypto.randomUUID();

async function fixture() {
  const f = await setup();
  const { db, agent, owner, general, org } = f;
  const orgId = org.id,
    channelId = general.id,
    userId = owner.id;
  const rows = await db
    .insert(messages)
    .values(
      ["one", "two", "three"].map((body) => ({
        orgId,
        channelId,
        authorType: "person" as const,
        authorUserId: userId,
        body,
      })),
    )
    .returning();
  const message = rows[0];
  const ids = rows.map((r) => r.id).sort();
  const triggerMessageId = uuid();
  const base = {
    orgId,
    channelId,
    agentId: agent.id,
    triggerMessageId,
    threadRootId: triggerMessageId,
    hop: 1,
    trigger: "mention" as const,
  };
  const [run] = await db
    .insert(runs)
    .values({ ...base, status: "running", pendingMessageIds: ids })
    .returning();
  if (!run || !message) throw Error("missing inbox");
  const put = (changes: Partial<typeof runs.$inferSelect>) => db.update(runs).set(changes).where(eq(runs.id, run.id));
  const read = async () =>
    (
      await db
        .select({ pending: runs.pendingMessageIds, after: runs.afterMessageIds })
        .from(runs)
        .where(eq(runs.id, run.id))
    )[0];
  const input = { orgId, channelId, userId, message, runIds: [run.id], now: false };
  return { f, db, run, base, ids, input, put, read };
}

test("efc6f85cc7: retries of a returned batch preserve the first queue and existing order", async () => {
  const { db, run, ids, put, read } = await fixture();
  for (let n = 0; n < 27; n++) {
    const slot = (i: number) => Math.floor(n / 3 ** i) % 3;
    const pending = ids.filter((_, i) => slot(i) === 1);
    const after = ids.filter((_, i) => slot(i) === 2);
    await put({ pendingMessageIds: pending, afterMessageIds: after });
    const back = [...ids].reverse();
    for (let i = 0; i < 2; i++) await returnToInbox(db, undefined, run, [...back, ...ids]);
    expect(await read()).toEqual({ pending: [...ids.filter((_, i) => !slot(i)).reverse(), ...pending], after });
  }
  const before = await read();
  await returnToInbox(db, undefined, { ...run, orgId: uuid() }, [uuid()]);
  expect(await read()).toEqual(before);
});

test.skipIf(!process.env.TEST_DATABASE_URL)(
  "db257bcf2b: a concurrent deferral wins over a repeated return",
  async () => {
    const { db, run, ids, read } = await fixture();
    let restore: Promise<void> | undefined;
    await db.transaction(async (tx) => {
      await tx.update(runs).set({ pendingMessageIds: [], afterMessageIds: ids }).where(eq(runs.id, run.id));
      restore = returnToInbox(db, undefined, run, ids);
      await waitForWriter(tx);
    });
    await restore;
    expect(await read()).toEqual({ pending: [], after: ids });
  },
);

test("0bbb0f1e8a: provider changes reset only retry state, one job per wait past 200 runs", async () => {
  const { db, base } = await fixture();
  const stale = Object.fromEntries(
    "autoModel failoverTried customFallbackTried activeFallbackSlotKey failedTries standInRefused keyStandInRefused houseStandInRefused house fallback planStandIn modelSwap lackedModel modelStandIn"
      .split(" ")
      .map((k) => [k, true]),
  );
  const keep = { nested: { house: true, empty: null }, list: [null, 1] };
  const rows = Array.from({ length: 207 }, (_, i) => {
    const id = uuid();
    return {
      ...base,
      id,
      triggerMessageId: uuid(),
      threadRootId: uuid(),
      status: "waiting_input" as const,
      transcript: {
        ...keep,
        ...stale,
        outage: { waitId: id, n: i % 5, noteId: i % 2 ? id : "", quota: { until: "later" } },
      },
    };
  });
  await db.insert(runs).values(rows);
  const start = Date.now();
  const { result, queries } = await countQueries(() =>
    wakeParkedOnAiChange(db, base.orgId, [base.agentId, base.agentId]),
  );
  expect(result.sort()).toEqual(rows.map((r) => r.id).sort());
  const jobs = await db.select().from(outbox).where(eq(outbox.kind, "agent_run.execute"));
  expect(jobs).toHaveLength(rows.length);
  const payloads = new Map(jobs.map((j) => [j.payload.runId, j]));
  const current = new Map((await db.select().from(runs)).map((r) => [r.id, r.transcript]));
  for (const {
    id,
    transcript: { outage },
  } of rows) {
    expect(payloads.get(id)).toMatchObject({ maxAttempts: 4, payload: { runId: id, wait: id } });
    const t = current.get(id);
    expect(t).toEqual({
      ...keep,
      outage: {
        waitId: id,
        n: Math.max(outage.n, 1),
        since: expect.any(Number),
        ...(outage.noteId ? { noteId: id } : {}),
      },
    });
    expect((t?.outage as { since: number } | undefined)?.since).toBeGreaterThanOrEqual(start);
  }
  expect(queries).toBe(1);
});

test("1405e45239: steering direct messages and checking empty inboxes skip conversation history", async () => {
  const { f, db, put, run, input } = await fixture();
  const events = f.listen(input.channelId);
  for (const n of [0, 8192, 262144]) {
    await put({ transcript: { conversation: "x".repeat(n) }, pendingMessageIds: [input.message.id] });
    const statements = await statementsDuring(async () => {
      await afterSteered(f, input);
      await put({ pendingMessageIds: [] });
      expect(await releaseHeldInbox(db, f.pubsub, run.id)).toBeNull();
    });
    expect(statements).toHaveLength(3);
    expect(statements.join(" ")).not.toMatch(/select [^;]*"transcript"\s*,\s*"\w+"/i);
  }
  expect(events.filter((e) => e.type === "agent.run.steered")).toHaveLength(3);
});

test("2a7694bd99: steer only once in the right conversation and report the same wait as a reload", async () => {
  const { f, run, put, input } = await fixture();
  const events = f.listen(input.channelId);
  for (const waitingMachineId of [null, uuid()])
    for (const code of ["plan_limit", "budget", "usage_pause"]) {
      const status = "waiting_input" as const;
      const transcript = { waitingForBrain: { code, source: "budget" } };
      await put({ status, waitingMachineId, transcript, pendingMessageIds: [input.message.id] });
      events.length = 0;
      await afterSteered(f, { ...input, orgId: uuid() });
      await afterSteered(f, { ...input, runIds: [run.id, run.id] });
      const receipts = events.filter((e) => e.type === "agent.run.steered");
      expect(receipts).toHaveLength(1);
      expect(receipts[0]?.usage ?? null).toBe(usageWaitOf({ status, waitingMachineId, transcript }));
    }
});

test("a3b85cadfa: early, reversed and repeated read receipts apply once in delivery order", async () => {
  const { f, db, run, ids, put, read } = await fixture();
  for (let mask = 1; mask < 8; mask++) {
    await put({ pendingMessageIds: ids });
    const seen: string[] = [];
    const done = Promise.withResolvers<void>();
    const live = listenLiveSteering(f, run, null, {
      take: () => takeInbox(db, run.id),
      onRead: (rows) => {
        seen.push(...rows.map((r) => r.id));
      },
    });
    try {
      live.steerable(async (batch) => {
        const accepted = batch.map((m) => m.uuid);
        const early = accepted.filter((_, i) => mask & (1 << i)).reverse();
        await live.read([...early, ...early]);
        done.resolve();
        return { status: "accepted", accepted };
      });
      await done.promise;
      const back = ids.filter((_, i) => !(mask & (1 << i)));
      expect(await live.endTurn()).toEqual(back);
      expect(seen).toEqual(ids.filter((_, i) => mask & (1 << i)));
      expect((await read())?.pending).toEqual(back);
    } finally {
      live.close();
    }
  }
});

test("ending or replacing a turn while taking its inbox never calls the stale turn", async () => {
  const { f, db, run, ids, put, read } = await fixture();
  for (const replace of [false, true]) {
    await put({ pendingMessageIds: ids });
    const ready = Promise.withResolvers<void>(),
      resume = Promise.withResolvers<void>();
    let stale = 0;
    const live = listenLiveSteering(f, run, null, {
      take: async () => {
        const batch = await takeInbox(db, run.id);
        ready.resolve();
        await resume.promise;
        return batch;
      },
      onRead: () => {},
    });
    try {
      live.steerable(async () => {
        stale++;
        return { status: "unsupported" };
      });
      await ready.promise;
      if (replace) live.steerable(async () => ({ status: "unsupported" }));
      const end = live.endTurn();
      resume.resolve();
      await end;
      expect(stale).toBe(0);
      expect((await read())?.pending).toEqual(ids);
    } finally {
      live.close();
    }
  }
});

test("d7206067bc: on approval only messages passed to this work stay, in either queue", async () => {
  const { db, base, put, read, input, run, ids, f } = await fixture();
  const workId = uuid();
  const { orgId, channelId, agentId } = base;
  await db.insert(schema.agentWorks).values({
    id: workId,
    orgId,
    channelId,
    agentId,
    anchorMessageId: uuid(),
    ownThread: true,
    title: "Report",
    status: "live",
    how: "agent",
    requestedByUserId: input.userId,
    lastUpdateAt: new Date(),
  });
  const keep = ids.slice(0, 1);

  await db
    .update(messages)
    .set({ meta: { steeredWorkIds: [workId] } })
    .where(eq(messages.id, keep[0] ?? ""));
  for (const deferred of [false, true]) {
    const release = deferred ? ids.slice(2) : ids.slice(1, 2);
    const pending = deferred ? [] : keep,
      after = deferred ? keep : [];
    await put({
      status: "waiting_approval",
      background: true,
      workId,
      pendingMessageIds: pending,
      afterMessageIds: [...after, ...release],
    });
    const result = await releaseHeldInbox(db, f.pubsub, run.id);
    expect(result?.messageIds.sort()).toEqual(release);
    expect(await read()).toEqual({ pending, after });
    expect(await releaseHeldInbox(db, f.pubsub, run.id)).toBeNull();
  }
});

test("01ff7afdbd: exact quotes respect private workings, cards and conversation even beyond three siblings", async () => {
  const { db, f, base, input, run, read, put } = await fixture();
  const author = await addMember(db, base.orgId, "member");
  await db
    .update(schema.agents)
    .set({ ownerUserId: f.owner.id, audienceMode: "owner" })
    .where(eq(schema.agents.id, base.agentId));
  const others = await db
    .insert(runs)
    .values(
      Array.from({ length: 5 }, (_, i) => {
        const id = uuid();
        return {
          ...base,
          triggerMessageId: id,
          threadRootId: id,
          createdAt: new Date(Date.now() + i * 100),
          status: "running" as const,
        };
      }),
    )
    .returning();
  const target = others.at(-1);
  if (!target) throw Error("missing target");
  const id = input.message.id;
  const other = uuid();
  for (const kind of ["private", "held", "different thread", "background", "steer", "queue"]) {
    const who = kind === "private" ? author.id : f.owner.id;
    const queueAfter = kind === "queue";
    const meta = { replyTo: { messageId: target.triggerMessageId }, steeredRunIds: [other, run.id], queueAfter };
    await db.update(messages).set({ meta, authorUserId: who }).where(eq(messages.id, id));
    await put({ pendingMessageIds: [id] });
    await db
      .update(runs)
      .set({
        status: kind === "held" ? "waiting_approval" : "running",
        background: kind === "background",
        threadRootId: kind === "different thread" ? uuid() : target.triggerMessageId,
        pendingMessageIds: [],
        afterMessageIds: [],
      })
      .where(eq(runs.id, target.id));
    await afterSteered(f, { ...input, userId: who, message: { ...input.message, authorUserId: who, meta } });
    const moved = queueAfter || kind === "steer";
    const [dest] = await db.select().from(runs).where(eq(runs.id, target.id));
    const [msg] = await db.select().from(messages).where(eq(messages.id, id));
    expect((await read())?.pending).toEqual(moved ? [] : [id]);
    expect(dest?.pendingMessageIds).toEqual(kind === "steer" ? [id] : []);
    expect(dest?.afterMessageIds).toEqual(queueAfter ? [id] : []);
    expect(msg?.meta.steeredRunIds).toEqual([other, moved ? target.id : run.id]);
  }
});

test("aee473f9db: stop and send cannot interrupt a later turn after the message is read", async () => {
  const { f, put, input } = await fixture();
  const interrupts: unknown[] = [];
  f.pubsub.subscribe(RUN_INTERRUPT_TOPIC, (e) => interrupts.push(e));
  for (const status of ["running", "queued", "waiting_input", "waiting_approval"] as const) {
    await put({ status, pendingMessageIds: [], afterMessageIds: [] });
    await afterSteered(f, { ...input, now: true });
    expect(interrupts).toEqual([]);
  }
  await put({ status: "running", pendingMessageIds: [input.message.id] });
  await afterSteered(f, { ...input, now: true });
  expect(interrupts).toHaveLength(1);
});

test("rejecting one wake job preserves every original wait and leaves no partial batch", async () => {
  const { db, base } = await fixture();
  const rows = ["first", "reject", "last"].map((waitId) => ({
    ...base,
    triggerMessageId: uuid(),
    threadRootId: uuid(),
    status: "waiting_input" as const,
    transcript: { outage: { waitId, n: 3 }, fallback: true },
  }));
  await db.insert(runs).values(rows);
  await db.execute(sql`alter table ${outbox} add constraint test_wake check (payload->>'wait' <> 'reject')`);
  await expect(wakeParkedOnAiChange(db, base.orgId)).rejects.toThrow();
  const left = await db.select({ t: runs.transcript }).from(runs).where(eq(runs.status, "waiting_input"));
  expect(left).toHaveLength(rows.length);
  for (const row of rows) expect(left).toContainEqual({ t: row.transcript });
  expect(await db.select().from(outbox).where(eq(outbox.kind, "agent_run.execute"))).toEqual([]);
});

test("1405e45239: a reader starting at commit cannot take another person's request before triage", async () => {
  const f = await setup();
  const { db, org, owner, general } = f;
  const args = [owner.id, org.id, general.id] as const;
  const thread = await postPersonMessage(f, ...args, { body: "@dev faça o relatório" });
  const [run] = await db.update(runs).set({ status: "running" }).returning();
  if (!run) throw Error("missing run");
  for (const elsewhere of [true, false]) {
    let claim: Promise<string[]> | undefined;
    const judge = { name: "fake", ask: async () => ({ elsewhere: { noul: elsewhere ? 1 : 0 } }) };
    const sent = await postPersonMessage(
      { ...f, judge },
      ...args,
      { threadId: thread.id, body: "Maria, pode rever o gráfico?" },
      {
        onCommitted: () => {
          claim = takeInbox(db, run.id);
        },
      },
    );
    await stopChecksSettled();
    expect(sent.meta.triage).toBeUndefined();
    expect(await claim).toEqual(elsewhere ? [] : [sent.id]);
    expect(await takeInbox(db, run.id)).toEqual([]);
  }
});

test("0d429e613f 9b7e78d02d: delayed steering cannot rewind a transferred receipt or answer a held message twice", async () => {
  const { db, f, run, put, read, input } = await fixture();
  const events = f.listen(input.channelId);

  for (const [status, transcript] of [
    ["waiting_approval", null],
    ["waiting_input", { pending: { calls: [{ secretRequestId: "s" }] } }],
    ["waiting_input", { pending: { calls: [{ waitId: "decision" }] } }],
  ] as const) {
    for (const delayed of [false, true]) {
      const [message] = await db
        .insert(messages)
        .values({
          orgId: run.orgId,
          channelId: run.channelId,
          authorType: "person",
          authorUserId: input.userId,
          body: "Next request",
        })
        .returning();
      if (!message) throw Error("missing message");
      const id = message.id;
      await put({ status, transcript, pendingMessageIds: delayed ? [] : [id], afterMessageIds: delayed ? [id] : [] });
      const moved = await releaseHeldInbox(db, f.pubsub, run.id);
      expect(moved?.messageIds).toEqual([id]);
      expect(await read()).toEqual({ pending: [], after: [] });
      const before = await db
        .select({ id: runs.id, pending: runs.pendingMessageIds, after: runs.afterMessageIds })
        .from(runs)
        .orderBy(runs.id);
      events.length = 0;
      for (const now of [true, false]) {
        await afterSteered(f, { ...input, message, now, runIds: [run.id, run.id] });
        await stopChecksSettled();
      }
      expect(events.filter((e) => e.type.startsWith("agent.run."))).toEqual([]);
      expect(f.provider.calls).toHaveLength(0);
      expect(
        await db
          .select({ id: runs.id, pending: runs.pendingMessageIds, after: runs.afterMessageIds })
          .from(runs)
          .orderBy(runs.id),
      ).toEqual(before);
      if (!moved) throw Error("missing handoff");
      expect(moved.runId).not.toBe(run.id);
      await db.update(runs).set({ status: "done" }).where(eq(runs.id, moved.runId));
    }
  }
});

test("2bf232f45a: a bounded sweep clears both stale queues in one statement without reading transcripts", async () => {
  const { db, base, ids, put } = await fixture();
  const now = new Date("2026-03-04T00:00:00Z");
  const ago = (age: number) => new Date(now.getTime() - age);
  await put({ pendingMessageIds: [], afterMessageIds: [] });
  const statuses = ["done", "failed", "canceled"] as const;
  const rows = Array.from({ length: 39 }, (_, i) => ({
    ...base,
    id: uuid(),
    triggerMessageId: uuid(),
    status: statuses[i % 3],
    pendingMessageIds: i % 3 === 0 ? [] : ids.slice(0, 1),
    afterMessageIds: i % 3 === 1 ? [] : ids.slice(1),
    transcript: { text: "X".repeat(8192) },
    finishedAt: i % 2 ? ago(3600001) : null,
    updatedAt: ago(3600010 + i),
  }));
  await db.insert(runs).values(rows);
  for (const limit of [0, 1, 7, 10, 100]) {
    const n = Math.min(rows.length, limit);
    const statements = await statementsDuring(async () => {
      expect(await sweepEndedInboxes({ db }, { now, limit })).toBe(n);
    });
    expect(statements).toHaveLength(1);
    expect(statements[0]).not.toContain("transcript");
    rows.splice(rows.length - n, n);
    const left = await db
      .select({ id: runs.id })
      .from(runs)
      .where(sql`cardinality(pending_message_ids)+cardinality(after_message_ids)>0`);
    expect(left.map((r) => r.id).sort()).toEqual(rows.map((r) => r.id).sort());
  }
  expect(await sweepEndedInboxes({ db }, { now })).toBe(0);
  expect(await db.select().from(outbox)).toHaveLength(0);
});

test("d9ad8f9ddb 0242ad9abe: the grace and stale boundaries distinguish archived, live and ended inboxes", async () => {
  const { f, db, base, put, read } = await fixture();
  const now = new Date("2026-03-04T00:00:00Z");
  for (const archived of [false, true]) {
    await db
      .update(schema.agents)
      .set({ archivedAt: archived ? now : null })
      .where(eq(schema.agents.id, f.agent.id));
    for (const [i, age] of [29999, 30000, 30001, 3599999, 3600000, 3600001].entries()) {
      const notice = uuid();
      await db.insert(messages).values({
        id: notice,
        orgId: base.orgId,
        channelId: base.channelId,
        body: "Done",
        authorType: "agent",
        authorAgentId: f.agent.id,
        meta: { notice: { kind: "wait_result", text: "Done" } },
      });
      const after = i % 2 === 0;
      const queue = { pendingMessageIds: after ? [] : [notice], afterMessageIds: after ? [notice] : [] };
      const status = (["done", "failed", "canceled"] as const)[i % 3];
      await put({ ...queue, status, finishedAt: new Date(now.getTime() - age), updatedAt: now });
      expect(await sweepEndedInboxes({ db }, { now })).toBe(Number(age > 30000));
      expect(await read()).toEqual(
        age > 30000 ? { pending: [], after: [] } : { pending: queue.pendingMessageIds, after: queue.afterMessageIds },
      );
      const recipients = await db
        .select({ id: runs.id, trigger: runs.triggerMessageId })
        .from(runs)
        .where(eq(runs.status, "queued"));
      expect(recipients.map((r) => r.trigger)).toEqual(!archived && age > 30000 && age <= 3600000 ? [notice] : []);
      expect(await sweepEndedInboxes({ db }, { now })).toBe(0);
      for (const r of recipients) await db.update(runs).set({ status: "done" }).where(eq(runs.id, r.id));
    }
  }
  const notice = uuid();
  await put({ status: "running", finishedAt: new Date(0), pendingMessageIds: [notice] });
  expect(await sweepEndedInboxes({ db }, { now })).toBe(0);
  expect((await read())?.pending).toEqual([notice]);
});

test("0242ad9abe: when the last request joins an active run every unread message travels once", async () => {
  const { db, base, ids, put, run } = await fixture();
  const trigger = uuid();
  await db.update(messages).set({ threadId: trigger }).where(eq(messages.channelId, base.channelId));
  const [recipient] = await db
    .insert(runs)
    .values({
      ...base,
      id: uuid(),
      triggerMessageId: trigger,
      status: "running",
      threadRootId: trigger,
      replyInThread: false,
    })
    .returning();
  if (!recipient) throw Error("Missing recipient");
  for (const split of [0, 1, 2, 3]) {
    await put({ status: "failed", pendingMessageIds: ids.slice(0, split), afterMessageIds: ids.slice(split) });
    await db.update(runs).set({ pendingMessageIds: [], afterMessageIds: [] }).where(eq(runs.id, recipient.id));
    expect((await releaseInbox(db, undefined, run, { reason: "failed" }))?.runId).toBe(recipient.id);
    const [target] = await db.select({ pending: runs.pendingMessageIds }).from(runs).where(eq(runs.id, recipient.id));
    expect(target?.pending.sort()).toEqual(ids);
    expect(await releaseInbox(db, undefined, run, { reason: "failed" })).toBeNull();
  }
});

test.skipIf(!process.env.TEST_DATABASE_URL)(
  "a locked inbox can resume and competing sweeps count only the winning claim",
  async () => {
    const { db, run, put, read, ids } = await fixture();
    const sweep = () => sweepEndedInboxes({ db });
    await put({ status: "failed", finishedAt: new Date(0) });
    await db.transaction(async (tx) => {
      await tx.update(runs).set({ status: "running", finishedAt: null }).where(eq(runs.id, run.id));
      expect(await sweep()).toBe(0);
    });
    expect((await read())?.pending).toEqual(ids);
    for (const age of [60000, 7200000]) {
      await put({ status: "done", finishedAt: new Date(Date.now() - age), pendingMessageIds: ids });
      const totals = await Promise.all([sweep(), sweep(), sweep()]);
      expect(totals.sort()).toEqual([0, 0, 1]);
      expect(await read()).toEqual({ pending: [], after: [] });
    }
  },
);
