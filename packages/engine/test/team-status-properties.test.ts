import { afterEach, expect, test } from "bun:test";
import { and, countQueries, eq, schema } from "@dougbot/db";
import {
  addChannelMember,
  createChannel,
  createOrganization,
  getIssue,
  insertMessage,
  openTaskConversation,
  teamStatus,
} from "../src";
import { loadAgentStatuses } from "../src/agent-status";
import { enableCaches } from "../src/cache";
import { nameableIn } from "../src/issues";
import { addMember, type Fixture, mentionRun, setupEach } from "./fixtures";

const setup = setupEach(afterEach);
const task = (f: Fixture, number: number) => ({
  orgId: f.org.id,
  number,
  title: `Task-${number}!`,
  createdByType: "person",
  createdById: f.owner.id,
  updatedAt: new Date(1800000000000 + number),
});
const scope = (f: Fixture, shared = true, channelId = f.general.id) => ({
  agentIds: new Set([f.agent.id]),
  channelId,
  shared,
});
const assign = (f: Fixture, issueId: string) => ({
  orgId: f.org.id,
  issueId,
  assigneeType: "agent",
  assigneeId: f.agent.id,
});

test("30096662e7: neither another team nor private tasks can crowd a supervisor's page", async () => {
  const f = await setup();
  const { db, org, owner } = f;
  const status = () => countQueries(() => teamStatus(db, org.id, owner.id, new Date(), scope(f)));
  const [first] = await db.insert(schema.issues).values(task(f, 1)).returning();
  if (!first) throw Error("missing task");
  await db.insert(schema.issueAssignees).values(assign(f, first.id));
  const { result, queries } = await status();
  expect(result).toContain(first.title);
  for (const size of [1, 199, 200]) {
    const offset = size === 1 ? 2 : size === 199 ? 3 : 202;
    const rows = await db
      .insert(schema.issues)
      .values(
        Array.from({ length: size }, (_, i) => ({
          ...task(f, i + offset),
          restricted: size !== 200,
          audienceUserIds: [owner.id],
        })),
      )
      .returning();
    await db
      .insert(schema.issueAssignees)
      .values(rows.map((r) => ({ ...assign(f, r.id), assigneeType: size === 200 ? "person" : "agent" })));
    const next = await status();
    expect(next.result).toBe(result);
    expect(next.queries).toBeLessThanOrEqual(queries + 1);
  }
});

test("fa74c3723d 30096662e7: holding a thread never grants its readers the title of a restricted task", async () => {
  const f = await setup();
  const { db, org, owner, general } = f;
  const viewer = await addMember(db, org.id, "member", "guest");
  const actor = { type: "person" as const, userId: owner.id };
  const room = await createChannel(db, owner.id, org.id, { name: "pair", visibility: "private" });
  await addChannelMember(db, owner.id, org.id, room.id, { userId: viewer.id });
  const rows = await db
    .insert(schema.issues)
    .values(
      Array.from({ length: 8 }, (_, i) => ({
        ...task(f, i + 1),
        restricted: !!(i & 1),
        audienceUserIds: i & 2 ? [owner.id, viewer.id] : [owner.id],
        channelId: i & 1 ? null : general.id,
        ...(i & 4 ? { threadChannelId: general.id, threadRootId: crypto.randomUUID() } : {}),
      })),
    )
    .returning();
  await db.insert(schema.issueAssignees).values(rows.map((r) => assign(f, r.id)));
  for (const [channelId, shared] of [
    [general.id, true],
    [room.id, true],
    [general.id, false],
  ] as const) {
    const report = await teamStatus(db, org.id, owner.id, new Date(), scope(f, shared, channelId));
    for (const row of rows) {
      const allowed = !row.restricted || !shared || (channelId === room.id && row.audienceUserIds.includes(viewer.id));
      expect(report.includes(row.title)).toBe(allowed);
      if (shared)
        expect(await nameableIn(db, channelId, await getIssue(db, actor, org.id, { id: row.id }))).toBe(allowed);
    }
  }
  const limited = rows.find((r) => r.restricted && !r.threadRootId);
  if (!limited) throw Error("missing task");
  const own = await openTaskConversation(db, actor, org.id, limited.id);
  expect(await nameableIn(db, own.channelId, await getIssue(db, actor, org.id, { id: limited.id }))).toBe(true);
  expect(await teamStatus(db, org.id, owner.id, new Date(), scope(f, true, own.channelId))).toContain(limited.title);
});

test("17f6bb865e: count each open question for its requester even when several share a run", async () => {
  const f = await setup();
  const { db, org, owner, agent, general } = f;
  const peer = await addMember(db, org.id, "member", "peer");
  const runs = new Map<string, string>();
  const people = [
    [owner, 3],
    [peer, 2],
  ] as const;
  for (const [person, count] of people) {
    const trigger = await insertMessage(db, {
      orgId: org.id,
      channelId: general.id,
      author: { type: "person", userId: person.id },
      body: "@dev",
    });
    const run = await mentionRun(f, trigger.id, { status: "waiting_input" });
    runs.set(person.id, run.id);
    await db.insert(schema.agentQuestions).values(
      Array.from({ length: count + 1 }, (_, i) => ({
        orgId: org.id,
        channelId: general.id,
        agentId: agent.id,
        runId: run.id,
        toolUseId: String(i),
        text: "?",
        status: i === count ? ("answered" as const) : ("open" as const),
        createdAt: new Date(Date.now() - 86400000 * 2),
        expiresAt: new Date(Date.now() + 3600000),
      })),
    );
  }
  const first = eq(schema.agentQuestions.toolUseId, "0");
  for (const target of [owner, peer, null]) {
    await db
      .update(schema.agentQuestions)
      .set({ requestedForUserId: target?.id ?? null })
      .where(first);
    for (const [person, n] of people) {
      const expected = n + (target === null ? 0 : target === person ? 1 : -1);
      expect(await teamStatus(db, org.id, person.id)).toContain(`- ${expected} questions from agents`);
      expect(await teamStatus(db, org.id, person.id, new Date(), scope(f))).not.toContain("questions from agents");
    }
  }
  for (const [person, count] of people) {
    const show = () => teamStatus(db, org.id, person.id);
    for (let n = count; n > 0; n--) {
      expect(await show()).toContain(`- ${n} questions from agents`);
      await db
        .update(schema.agentQuestions)
        .set({ status: "answered" })
        .where(
          and(
            eq(schema.agentQuestions.runId, runs.get(person.id) as string),
            eq(schema.agentQuestions.toolUseId, String(n - 1)),
          ),
        );
    }
    expect(await show()).not.toContain("questions from agents");
  }
});

test("a cold status read batches agent rows, keeps input order and never shares an archived or foreign agent", async () => {
  const { db, org, owner } = await setup();
  const { organization: other } = await createOrganization(db, owner.id, { name: "Other" });
  const foreign = crypto.randomUUID();
  await db
    .insert(schema.agents)
    .values({ id: foreign, orgId: other.id, handle: "external", name: "Elsewhere", model: "test" });
  const rows = await db
    .insert(schema.agents)
    .values(
      Array.from({ length: 48 }, (_, i) => ({
        orgId: org.id,
        handle: `worker${i}`,
        name: `Worker ${i}`,
        model: "test",
        archivedAt: i % 9 === 0 ? new Date() : null,
        operatorHoldAt: i % 4 === 0 ? new Date() : null,
      })),
    )
    .returning();
  const now = new Date();
  const read = (ids: string[]) => countQueries(() => loadAgentStatuses(db, org.id, now, ids, { skipLastRunAt: true }));
  const order = rows.slice().reverse();
  const ids = order.map((r) => r.id);
  const expected = order.filter((a) => !a.archivedAt);
  const baseline = await read(ids);
  enableCaches();
  try {
    const cold = await read([...ids, foreign]);
    expect(cold.queries).toBeLessThanOrEqual(baseline.queries + 1);
    const byId = new Map(baseline.result.map((r) => [r.agentId, r]));
    expect(cold.result.map((r) => r.agentId)).toEqual(expected.map((a) => a.id));
    for (const row of cold.result) expect(byId.get(row.agentId)).toEqual(row);
    expect((await read([...ids, ...ids])).result).toEqual([...cold.result, ...cold.result]);
    for (const a of expected.filter((a) => a.operatorHoldAt)) expect(byId.get(a.id)?.presence).toBe("offline");
  } finally {
    enableCaches(false);
  }
});
