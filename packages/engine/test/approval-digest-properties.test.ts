import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, inArray, schema } from "@dougbot/db";
import { createAgent, createOrganization, createRole, setMemberRoles, updateOrgSettings } from "../src";
import { notifiedByApproval, notifiedIds } from "../src/approvals";
import { digestWaitingOn } from "../src/approvals-digest";
import { queueApprovalDigests } from "../src/email";
import { rerouteApprovals, resolveApprovalNotifications } from "../src/notification-producers";
import { addMember, addUser, type Fixture, setupEach } from "./fixtures";
import { storeAudience } from "./store-audience";

const setup = setupEach(afterEach);
const now = new Date("2026-03-10T00:00:00Z");
const url = "https://example.org";
const named = (userIds: string[], requestedBy: string | null = null, required = false) => ({
  userIds,
  label: "People",
  requestedBy,
  required,
  requesterDecides: false,
});
function request({ owner, org, general, agent }: Fixture, i: number) {
  const id = crypto.randomUUID();
  return {
    id,
    orgId: org.id,
    agentId: agent.id,
    ownerUserId: owner.id,
    channelId: general.id,
    threadRootId: crypto.randomUUID(),
    toolUseId: id,
    tool: "notes_create_page",
    scope: "notes:write",
    params: {},
    title: `Page ${i}`,
    actionHash: crypto.randomUUID(),
    createdAt: new Date(+now - 7200000 + i),
    expiresAt: new Date(+now + 1),
  };
}

test("c61d03ad57 825b8b72a8 d50781b061 6ae07d2073: recipients follow each request's workspace, keys, agent and people", async () => {
  const { db, org, owner, agent } = await setup();
  const peer = await addMember(db, org.id, "member", "peer");
  const manager = await addMember(db, org.id, "member", "manager");
  const role = await createRole(db, owner.id, org.id, { name: "Agents", permissions: ["manage_agents"] });
  await setMemberRoles(db, owner.id, org.id, manager.id, [role.id]);
  const other = await addUser(db, "other");
  const second = await createOrganization(db, other.id, { name: "Second" });
  const open = await createAgent(
    db,
    owner.id,
    org.id,
    { name: "Open", handle: "open" },
    { model: "claude-sonnet-5-5" },
  );
  await storeAudience(db, agent.id, { mode: "owner" });
  const row = { orgId: org.id, agentId: agent.id, ownerUserId: peer.id };
  const access = { ...row, tool: "request_permission" };
  const cases: [Parameters<typeof notifiedIds>[1], string[]][] = [
    [row, [peer.id]],
    [{ ...row, ownerUserId: null }, [owner.id]],
    [{ ...row, orgId: second.organization.id }, [other.id]],
    [{ ...row, approvers: named([manager.id, other.id, peer.id], peer.id) }, [manager.id]],
    [{ ...row, approvers: named([peer.id], peer.id) }, [owner.id]],
    [{ ...row, approvers: named([other.id], null, true) }, []],
    [{ ...row, approvers: named([peer.id, other.id], null, true) }, [peer.id]],
    [access, [owner.id]],
    [{ ...access, agentId: open.id }, [owner.id, manager.id]],
    [{ ...access, agentId: open.id, params: { permission: "browser-profile:x" } }, [owner.id]],
  ];
  for (const order of [cases, [...cases].reverse()]) {
    const rows = order.map(([r]) => r);
    const batch = await notifiedByApproval(db, rows);
    for (const [r, expected] of order) {
      expect(batch.get(r)?.slice().sort()).toEqual([...expected].sort());
      expect((await notifiedIds(db, r)).sort()).toEqual([...expected].sort());
    }
  }
  for (const change of [{ blockedAt: now }, { blockedAt: null, deletionDueAt: now }]) {
    await db.update(schema.users).set(change).where(eq(schema.users.id, peer.id));
    const personal = { ...row, approvers: named([peer.id], null, true) };
    const next = await notifiedByApproval(db, [row, personal]);
    expect(next.get(row)).toEqual([owner.id]);
    expect(next.get(personal)).toEqual([]);
  }
});

test("a6ba1b6b4a: simultaneous covers take one hop regardless of order, risk and requester", async () => {
  const { db, org } = await setup();
  const a = (await addMember(db, org.id, "member", "a")).id;
  const b = (await addMember(db, org.id, "member", "b")).id;
  await db
    .update(schema.organizationMembers)
    .set({ availability: "out" })
    .where(inArray(schema.organizationMembers.userId, [a, b]));
  for (const risky of [true, false]) {
    await db.delete(schema.approvalCovers);
    await db.insert(schema.approvalCovers).values([
      { orgId: org.id, fromUserId: a, toUserId: b, risky },
      { orgId: org.id, fromUserId: b, toUserId: a, risky },
    ]);
    const rows = [[a], [b], [a, b], [b, a]].flatMap((ids) =>
      [false, true].flatMap((required) =>
        [false, true].flatMap((highRisk) =>
          [null, a, b].map((requestedByUserId) => ({
            orgId: org.id,
            ownerUserId: null,
            approvers: named(ids, null, required),
            highRisk,
            requestedByUserId,
          })),
        ),
      ),
    );
    const batch = await notifiedByApproval(db, rows);
    for (const row of rows) {
      const expected = row.approvers.userIds.map((id) => {
        const to = id === a ? b : a;
        return row.approvers.required || (row.highRisk && !risky) || to === row.requestedByUserId ? id : to;
      });
      expect(new Set(batch.get(row))).toEqual(new Set(expected));
    }
  }
});

test("99db1648d2: the card and email keep the oldest eligible requests up to their respective bounds", async () => {
  const f = await setup();
  const { db, org, owner } = f;
  await updateOrgSettings(db, owner.id, org.id, { mode: "personal" });
  for (const n of [1, 50, 500, 501]) {
    await db.delete(schema.approvals);
    await db.delete(schema.outbox);
    const rows = Array.from({ length: n }, (_, i) => request(f, i));
    await db.insert(schema.approvals).values([...rows].reverse());
    expect(await digestWaitingOn(db, org.id, owner.id, now)).toEqual(rows.slice(0, 50).map((r) => r.id));
    const send = () => queueApprovalDigests(db, url, 1, now);
    const { result, queries } = await countQueries(send);
    expect(result).toBe(1);
    expect(queries).toBeLessThanOrEqual(10);
    const jobs = await db.select().from(schema.outbox).where(eq(schema.outbox.kind, "email.send"));
    expect(jobs).toHaveLength(1);
    const first = jobs[0];
    const payload = first?.payload as {
      to: string[];
      template: { personal: boolean; items: { title: string }[]; url: string };
    };
    expect(payload.to).toEqual([owner.email]);
    expect(payload.template.personal).toBe(true);
    expect(payload.template.items.map((i) => i.title)).toEqual(rows.slice(0, 500).map((r) => r.title));
    const prefix = `email:approval-digest:${owner.id}:`;
    expect(payload.template.url).toBe(`${url}/org/${org.id}/approvals${n === 1 ? `?open=${rows[0]?.id}` : ""}`);
    if (n === 1) expect(first?.dedupeKey).toBe(prefix + rows[0]?.id);
    else expect(first?.dedupeKey?.slice(prefix.length)).toMatch(/^[a-f0-9]{64}$/);
    expect(await send()).toBe(Number(n > 500));
    expect(await send()).toBe(0);
  }
}, 30000);

test("only pending, unexpired, unreminded approvals strictly older than the cutoff can be sent", async () => {
  const f = await setup();
  const { db } = f;
  const changes: Partial<typeof schema.approvals.$inferInsert>[] = [
    { expiresAt: now },
    { expiresAt: new Date(+now - 1) },
    { status: "approved" },
    { status: "refused" },
    { createdAt: new Date(+now - 3600000) },
    { remindedAt: new Date(1) },
  ];
  const rows = changes.map((change, i) => ({ ...request(f, i), ...change }));
  await db.insert(schema.approvals).values(rows);
  expect(await queueApprovalDigests(db, url, 1, now)).toBe(0);
  const saved = await db.select().from(schema.approvals);
  for (const row of saved) expect(row.remindedAt).toEqual(rows.find((r) => r.id === row.id)?.remindedAt ?? null);
});

test.skipIf(!process.env.TEST_DATABASE_URL)(
  "overlapping workers skip locked decisions and retry rolled back requests once",
  async () => {
    const f = await setup();
    const { db } = f;
    const send = () => queueApprovalDigests(db, url, 1, now);
    for (const commit of [true, false]) {
      const row = request(f, Number(commit));
      await db.insert(schema.approvals).values(row);
      const rollback = new Error("rollback");
      try {
        await db.transaction(async (tx) => {
          await tx.update(schema.approvals).set({ status: "approved" }).where(eq(schema.approvals.id, row.id));
          expect(await send()).toBe(0);
          if (!commit) throw rollback;
        });
      } catch (e) {
        if (e !== rollback) throw e;
      }
      expect((await Promise.all([send(), send(), send()])).sort()).toEqual([0, 0, Number(!commit)]);
    }
    const jobs = await db.select().from(schema.outbox).where(eq(schema.outbox.kind, "email.send"));
    expect(jobs).toHaveLength(1);
  },
  15000,
);

test("bd0ea0e1ae e148e93092: rerouting any number of siblings refreshes one notice per person per card", async () => {
  const f = await setup();
  const { db, org, owner, pubsub, general } = f;
  const peer = await addMember(db, org.id, "member", "peer");
  const unrelated = await addMember(db, org.id, "member", "unrelated");
  const users = [owner.id, peer.id];
  const messageId = crypto.randomUUID();
  const groupKey = `approval-card:${messageId}`;
  const notices = () => db.select().from(schema.notifications).where(eq(schema.notifications.groupKey, groupKey));
  for (const n of [2, 17, 100]) {
    const rows = Array.from({ length: n }, (_, i) => ({
      ...request(f, i),
      messageId,
      threadRootId: messageId,
      expiresAt: new Date(Date.now() + 3600000),
      approvers: named([i % 2 ? peer.id : owner.id], null, true),
    }));
    await db.delete(schema.approvals);
    await db.delete(schema.notifications);
    await db.insert(schema.approvals).values({
      ...request(f, -1),
      ownerUserId: unrelated.id,
      approvers: named([unrelated.id], null, true),
      messageId,
      threadRootId: messageId,
      expiresAt: new Date(Date.now() + 3600000),
    });
    await db.insert(schema.approvals).values([...rows].reverse());
    await db.insert(schema.notifications).values(
      users.map((userId) => ({
        orgId: org.id,
        userId,
        kind: "approval",
        groupKey,
        source: { approvalId: rows.at(-1)?.id, messageId, channelId: general.id },
        waiting: true,
        latest: { title: "old" },
      })),
    );
    const reroute = () => rerouteApprovals({ db, pubsub }, org.id, owner.id);
    const { queries } = await countQueries(reroute);
    expect(queries).toBeLessThanOrEqual(10);
    const saved = await notices();
    expect(saved).toHaveLength(2);
    for (const id of users) {
      const notice = saved.find((r) => r.userId === id);
      const first = rows[users.indexOf(id)];
      expect(notice?.source.approvalId).toBe(first?.id);
      expect(notice?.latest.title).toBe(first?.title);
    }
    await db.delete(schema.notifications);
    await reroute();
    const added = await notices();
    expect(added).toHaveLength(2);
    for (const id of users) {
      const first = rows[users.indexOf(id)];
      expect(added.find((r) => r.userId === id)).toMatchObject({
        latest: { title: first?.title },
        source: { approvalId: first?.id },
      });
    }
    await db.update(schema.approvals).set({ status: "canceled" });
    const card = { orgId: org.id, messageId, id: messageId };
    expect(await resolveApprovalNotifications({ db, pubsub }, card)).toBe(users.length);
    expect(await resolveApprovalNotifications({ db, pubsub }, card)).toBe(0);
  }
});
