import { expect, test } from "bun:test";
import { channelTopic, type RealtimeEvent, userTopic } from "@dougbot/adapters";
import { countQueries, eq, inArray, schema, sql } from "@dougbot/db";
import {
  type ApprovalView,
  cancelAheadApproval,
  cancelRun,
  decideApproval,
  expireApprovals,
  getApproval,
  publishApproval,
  resolveStaleApprovalNotifications,
  retargetNotifications,
} from "../src";
import { explainQuery } from "./explain-query";
import { addMember, type Fixture, setup } from "./fixtures";
import { runContext } from "./mail-fixtures";
import { waitForWriter } from "./wait-for-writer";

function requestFor({ org, agent, general }: Fixture, id = crypto.randomUUID()) {
  return {
    id,
    orgId: org.id,
    agentId: agent.id,
    channelId: general.id,
    threadRootId: crypto.randomUUID(),
    toolUseId: id,
    tool: "notes_create_page",
    scope: "notes:write",
    params: {},
    title: "Create a page",
    actionHash: crypto.randomUUID(),
    expiresAt: new Date(Date.now() + 60000),
  };
}

test("a9b9f12c0a 75dea5ed19: personal events offer exactly the decisions still available on a fresh read", async () => {
  const f = await setup();
  const { db, pubsub, org, owner, general } = f;
  const mine: ApprovalView[] = [];
  const shared: ApprovalView[] = [];
  const listen = (out: ApprovalView[]) => (event: unknown) => {
    const { type, approval } = event as { type: string; approval: ApprovalView };
    if (type === "approval.created" || type === "approval.decided") out.push(approval);
  };
  const off = pubsub.subscribe(userTopic(org.id, owner.id), listen(mine));
  const stop = pubsub.subscribe(channelTopic(general.id), listen(shared));
  const rights = ({ status, canDecide, canCancel }: ApprovalView) => ({ status, canDecide, canCancel });
  const errors: { expected: ReturnType<typeof rights>; received?: ReturnType<typeof rights> }[] = [];
  try {
    const now = Date.now();
    const later = new Date(now + 3_600_000);
    const check = async (id: string, expected: ApprovalView["status"]) => {
      const current = await getApproval(db, owner.id, org.id, id);
      expect(current.status).toBe(expected);
      expect(shared.at(-1)).toMatchObject({ id, status: expected, canDecide: false, canCancel: false });
      const event = mine.at(-1);
      if (!event || event.id !== id || !Bun.deepEquals(rights(event), rights(current))) {
        errors.push({ expected: rights(current), received: event && rights(event) });
      }
    };
    for (const scheduled of [false, true]) {
      for (const action of ["refuse", "expire", "approve", "withdraw"] as const) {
        if (!scheduled && action === "withdraw") continue;
        const [request] = await db
          .insert(schema.approvals)
          .values({
            ...requestFor(f),
            ownerUserId: owner.id,
            expiresAt: later,
            runAt: scheduled ? later : null,
          })
          .returning();
        if (!request) throw new Error("Missing approval");
        await publishApproval(f, request, "approval.created");
        await check(request.id, "pending");
        if (action === "expire") {
          await expireApprovals(f, new Date(later.getTime() + 1));
          await check(request.id, "expired");
        } else {
          await decideApproval(f, owner.id, org.id, request.id, {
            decision: action === "refuse" ? "refuse" : "approve",
          });
          await check(request.id, action === "refuse" ? "refused" : "approved");
          if (action === "withdraw") {
            await cancelAheadApproval(f, owner.id, org.id, request.id);
            await check(request.id, "canceled");
          }
        }
      }
    }
    expect(mine).toHaveLength(15);
    expect(shared).toHaveLength(mine.length);
    expect(errors).toEqual([]);
  } finally {
    off();
    stop();
    await f.close();
  }
});

test("e148e93092: a sweep closes stale requests together, leaving live and unrelated notices alone", async () => {
  const f = await setup();
  const { db, org, owner, general, pubsub } = f;
  try {
    const peer = await addMember(db, org.id, "member");
    const events = new Map<string, RealtimeEvent[]>();
    const requests = [];
    const notices = [];
    const closed = new Set<string>();
    for (const userId of [owner.id, peer.id]) {
      const heard: RealtimeEvent[] = [];
      events.set(userId, heard);
      pubsub.subscribe(userTopic(org.id, userId), (event) => heard.push(event));
    }
    for (const status of ["pending", "approved", "refused", "expired", "canceled"] as const)
      for (const card of [false, true])
        for (const variant of ["waiting", "read", "completed", "other kind", "not waiting", "bad ref"]) {
          const messageId = card ? crypto.randomUUID() : null;
          const id = crypto.randomUUID();
          requests.push({ ...requestFor(f, id), status, messageId });
          for (const userId of events.keys()) {
            const notice = {
              id: crypto.randomUUID(),
              orgId: org.id,
              userId,
              kind: variant === "other kind" ? "mention" : "approval",
              waiting: variant !== "not waiting",
              source: {
                approvalId: variant === "read" ? id.toUpperCase() : variant === "bad ref" ? `${id}x` : id,
                channelId: general.id,
              },
              groupKey: messageId ? `approval-card:${messageId}` : `approval:${id}`,
              doneAt: variant === "completed" ? new Date(123456) : null,
              readAt: variant === "read" ? new Date(123456) : null,
            };
            notices.push(notice);
            if (status !== "pending" && (variant === "waiting" || variant === "read")) closed.add(notice.id);
          }
        }
    await db.insert(schema.approvals).values(requests);
    await db.insert(schema.notifications).values(notices);
    const sweep = () => resolveStaleApprovalNotifications({ db, pubsub });
    const { queries, result } = await countQueries(sweep);
    expect(result).toBe(closed.size / events.size);
    expect(await sweep()).toBe(0);
    const saved = new Map((await db.select().from(schema.notifications)).map((r) => [r.id, r]));
    for (const n of notices) {
      expect(saved.get(n.id)?.doneAt).toEqual(closed.has(n.id) ? expect.any(Date) : n.doneAt);
      expect(saved.get(n.id)?.readAt).toEqual(n.readAt);
    }
    for (const [reader, heard] of events) {
      const ids = notices.filter((n) => n.userId === reader && closed.has(n.id)).map((n) => n.id);
      expect(heard.flatMap((e) => (e.type === "notification.removed" ? [e.id] : [])).sort()).toEqual(ids.sort());
      expect(heard.filter((e) => e.type === "notification.counts")).toHaveLength(1);
    }
    expect(queries).toBeLessThanOrEqual(2);
  } finally {
    await f.close();
  }
});

test("bd0ea0e1ae e148e93092: each stale card follows its oldest surviving request for that recipient", async () => {
  const f = await setup();
  const { db, org, owner, general, pubsub } = f;
  try {
    const peer = await addMember(db, org.id, "member");
    const readers = [owner.id, peer.id];
    const messageId = crypto.randomUUID();
    const groupKey = `approval-card:${messageId}`;
    const now = Date.now();
    const asks = [readers, [owner.id], [peer.id], readers].map((userIds, i) => ({
      ...requestFor(f),
      messageId,
      threadRootId: messageId,
      title: `Request ${i}`,
      createdAt: new Date(now + i),
      approvers: { required: true, userIds, label: "team", requestedBy: null, requesterDecides: false },
    }));
    const first = asks[0];
    if (!first) throw Error("missing approval");
    await db.insert(schema.approvals).values([...asks].reverse());
    const notices = readers.map((userId) => ({
      id: crypto.randomUUID(),
      orgId: org.id,
      userId,
      kind: "approval",
      groupKey,
      count: asks.length,
      source: { approvalId: first.id, messageId, channelId: general.id },
      waiting: true,
      latest: { title: first.title, detail: "old detail" },
      updatedAt: new Date(now),
      readAt: new Date(now),
    }));
    for (let mask = 0; mask < 8; mask++) {
      const pending = asks.filter((_, i) => i > 0 && mask & (1 << (i - 1)));
      await db.update(schema.approvals).set({ status: "canceled" });
      if (pending.length)
        await db
          .update(schema.approvals)
          .set({ status: "pending" })
          .where(
            inArray(
              schema.approvals.id,
              pending.map((r) => r.id),
            ),
          );
      await db.delete(schema.notifications);
      await db.insert(schema.notifications).values(notices);
      const sweep = () => resolveStaleApprovalNotifications({ db, pubsub });
      expect(await sweep()).toBe(1);
      expect(await sweep()).toBe(0);
      for (const n of await db.select().from(schema.notifications)) {
        const next = pending.find((r) => r.approvers.userIds.includes(n.userId));
        expect(n.doneAt === null).toBe(!!next);
        expect([n.count, n.readAt, n.updatedAt]).toEqual([asks.length, new Date(now), new Date(now)]);
        if (next) {
          expect(n.source).toEqual({ approvalId: next.id, messageId, channelId: general.id });
          expect(n.latest.title).toBe(next.title);
          expect(n.latest.detail).toBeUndefined();
        }
      }
    }
  } finally {
    await f.close();
  }
});

test("the idle approval sweep skips other kinds of unread history", async () => {
  const f = await setup();
  const { db, org, owner } = f;
  try {
    await db.execute(sql`insert into notifications (id,org_id,user_id,kind,group_key)
      select gen_random_uuid(), ${org.id}, ${owner.id}, 'dm', i::text from generate_series(1,8192) i`);
    await db.execute(sql`analyze notifications`);
    const plan = await explainQuery(db, 'from "notifications"', () => resolveStaleApprovalNotifications({ db }));
    expect(plan.join("\n")).not.toMatch(/Rows Removed by Filter: \d{3,}/);
  } finally {
    await f.close();
  }
});

test.skipIf(!process.env.TEST_DATABASE_URL)(
  "bd0ea0e1ae e148e93092: cleanup respects competing decisions after a commit or rollback",
  async () => {
    const f = await setup();
    const { db, org, owner, pubsub } = f;
    try {
      const events: string[] = [];
      pubsub.subscribe(userTopic(org.id, owner.id), (e) => events.push(e.type));
      for (const sweep of [true, false])
        for (const remove of [true, false])
          for (const commit of [true, false]) {
            const id = crypto.randomUUID(),
              old = crypto.randomUUID(),
              fresh = crypto.randomUUID(),
              groupKey = `approval:${old}`;
            await db.insert(schema.approvals).values({ ...requestFor(f, old), status: "canceled" });
            await db.insert(schema.notifications).values({
              id,
              orgId: org.id,
              userId: owner.id,
              kind: "approval",
              waiting: true,
              groupKey,
              source: { approvalId: old },
            });
            let next: Promise<unknown> | undefined;
            const abort = new Error("rollback");
            await db
              .transaction(async (tx) => {
                await tx
                  .update(schema.notifications)
                  .set({ source: { approvalId: fresh }, doneAt: remove ? new Date() : null })
                  .where(eq(schema.notifications.id, id));
                next = sweep
                  ? resolveStaleApprovalNotifications(f)
                  : retargetNotifications(f, org.id, groupKey, () =>
                      remove ? null : { source: { approvalId: "next" }, latest: { title: "next" } },
                    );
                await waitForWriter(tx);
                if (!commit) throw abort;
              })
              .catch((e) => {
                if (e !== abort) throw e;
              });
            await next;
            const [saved] = await db.select().from(schema.notifications).where(eq(schema.notifications.id, id));
            const closes = sweep || remove;
            expect(events.splice(0)).toEqual(
              commit ? [] : closes ? ["notification.removed", "notification.counts"] : ["notification.upserted"],
            );
            expect(Boolean(saved?.doneAt)).toBe(commit ? remove : closes);
            expect(saved?.source.approvalId).toBe(commit ? fresh : closes ? old : "next");
            await db.delete(schema.notifications);
          }
    } finally {
      await f.close();
    }
  },
  30000,
);

test("9c6fe78f83 stopping a run publishes every cancellation and clears both shared and individual cards", async () => {
  const f = await setup();
  try {
    const { db, org, owner } = f;
    for (const size of [1, 2, 5]) {
      const { runId } = await runContext(f);
      const messageId = crypto.randomUUID();
      const rows = Array.from({ length: size }, (_, i) => ({
        ...requestFor(f),
        runId,
        messageId: i % 3 === 0 ? null : messageId,
      }));
      await db.insert(schema.approvals).values(rows);
      const cards = new Map(rows.map((r) => [r.messageId ? `approval-card:${r.messageId}` : `approval:${r.id}`, r]));
      const notices = Array.from(cards, ([groupKey, r]) => ({
        id: crypto.randomUUID(),
        orgId: org.id,
        userId: owner.id,
        kind: "approval",
        waiting: true,
        groupKey,
        source: { approvalId: r.id },
      }));
      await db.insert(schema.notifications).values(notices);
      const events = f.listen(f.general.id);
      const removed: string[] = [];
      const off = f.pubsub.subscribe(userTopic(org.id, owner.id), (e) => {
        if (e.type === "notification.removed" && typeof e.id === "string") removed.push(e.id);
      });
      await cancelRun(f, owner.id, org.id, runId);
      off();
      const canceled = events
        .flatMap((e) => (e.type === "approval.decided" ? [e.approval as ApprovalView] : []))
        .filter((a) => a.status === "canceled");
      expect(canceled.map((a) => a.id).sort()).toEqual(rows.map((a) => a.id).sort());
      expect(removed.sort()).toEqual(notices.map((n) => n.id).sort());
      expect(await resolveStaleApprovalNotifications(f)).toBe(0);
    }
  } finally {
    await f.close();
  }
});
