import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import {
  approverIds,
  drainOutbox,
  listApprovals,
  notifiedIds,
  postPersonMessage,
  queueApprovalDigests,
  resolveStaleApprovalNotifications,
  type ToolSource,
  updateAgent,
} from "../src";
import { addMember, addUser, type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const tools: ToolSource = {
  name: "ops",
  tools: async () => [
    {
      name: "goal_upsert",
      description: "Saves a goal",
      scope: "",
      sensitive: true,
      inputSchema: { type: "object", properties: {} },
      execute: async () => ({ content: "done" }),
    },
  ],
};

const reply = (_req: unknown, call: number) =>
  call % 2 === 1
    ? {
        chunks: ["Vou pedir."],
        toolUses: [{ name: "goal_upsert", input: { why: "A pessoa pediu para gravar a meta do trimestre agora." } }],
      }
    : { chunks: ["Feito."] };

const deps = () => ({ db: f.db, pubsub: f.pubsub });

/** Two admins share the workspace: the owner Ana, and Bruno. */
async function world() {
  f = await setup({ toolSources: [tools], reply });
  const bruno = await addMember(f.db, f.org.id, "admin", "bruno");
  await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: f.general.id, userId: bruno.id });
  return { bruno };
}

async function ask(by: string) {
  await postPersonMessage(deps(), by, f.org.id, f.general.id, { body: "@dev grava a meta" });
  await drainOutbox(f.db, f.handlers);
  const [row] = await f.db.select().from(schema.approvals).orderBy(schema.approvals.createdAt);
  if (!row) throw new Error("no approval");
  return row;
}

const told = async () =>
  (await f.db.select().from(schema.notifications).where(eq(schema.notifications.kind, "approval")))
    .map((n) => n.userId)
    .sort();

test("an agent with a responsável tells only them; the other admin still decides it, silently", async () => {
  const { bruno } = await world();
  await f.db.update(schema.agents).set({ ownerUserId: bruno.id }).where(eq(schema.agents.id, f.agent.id));
  const row = await ask(bruno.id);

  expect(await told()).toEqual([bruno.id]);
  expect(await notifiedIds(f.db, row)).toEqual([bruno.id]);
  // Ana may still decide it: it is on her Aprovações, she just isn't pinged.
  expect((await approverIds(f.db, row)).sort()).toEqual([f.owner.id, bruno.id].sort());
  const hers = await listApprovals(f.db, f.owner.id, f.org.id, { status: "pending" });
  expect(hers.find((a) => a.id === row.id)?.canDecide).toBe(true);

  // A day later, the reminder email goes to Bruno alone too.
  await queueApprovalDigests(f.db, "http://localhost:3000", 1, new Date(Date.now() + 2 * 3600_000));
  const mails = await f.db.select().from(schema.outbox).where(eq(schema.outbox.kind, "email.send"));
  const digests = mails.map((m) => m.payload as { to: string[]; template: { kind: string } });
  expect(digests.filter((p) => p.template.kind === "approval_digest").map((p) => p.to)).toEqual([[bruno.email]]);
});

test("with no responsável the admins are told, as the picker says", async () => {
  const { bruno } = await world();
  await f.db.update(schema.agents).set({ ownerUserId: null }).where(eq(schema.agents.id, f.agent.id));
  await ask(bruno.id);
  expect(await told()).toEqual([f.owner.id, bruno.id].sort());
});

test("handed to another responsável: the inbox item moves to them; with none left, to the admins", async () => {
  const { bruno } = await world();
  const carla = await addMember(f.db, f.org.id, "member", "carla");
  await f.db.update(schema.agents).set({ ownerUserId: bruno.id }).where(eq(schema.agents.id, f.agent.id));
  await ask(bruno.id);
  const open = async () =>
    (await f.db.select().from(schema.notifications).where(eq(schema.notifications.kind, "approval")))
      .filter((n) => n.doneAt === null)
      .map((n) => n.userId)
      .sort();
  expect(await open()).toEqual([bruno.id]);
  await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { ownerUserId: carla.id }, { pubsub: f.pubsub });
  expect(await open()).toEqual([carla.id]);
  await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { ownerUserId: null }, { pubsub: f.pubsub });
  expect(await open()).toEqual([f.owner.id, bruno.id].sort());
});

test("a personal point addresses only the active device owner, with no administrator fallback", async () => {
  await world();
  const person = await addMember(f.db, f.org.id, "member", "device-owner");
  const outside = await addUser(f.db, "outside");
  const check = async (id: string, expected: string[]) => {
    const row = {
      orgId: f.org.id,
      ownerUserId: id,
      tool: "apps_act",
      params: { do: "point" },
      approvers: {
        required: true,
        personal: true,
        userIds: [id],
        label: "Laptop",
        requestedBy: id,
        requesterDecides: true,
      },
    };
    expect(await approverIds(f.db, row)).toEqual(expected);
    expect(await notifiedIds(f.db, row)).toEqual(expected);
  };
  await check(person.id, [person.id]);
  await check(outside.id, []);
  await f.db.update(schema.users).set({ blockedAt: new Date() }).where(eq(schema.users.id, person.id));
  await check(person.id, []);
  await f.db
    .update(schema.users)
    .set({ blockedAt: null, deletionDueAt: new Date(Date.now() + 60000) })
    .where(eq(schema.users.id, person.id));
  await check(person.id, []);
});

test("resolveStaleApprovalNotifications joins by UUID primary key and ignores malformed approvalId values", async () => {
  f = await setup();
  const [msg] = await f.db
    .insert(schema.messages)
    .values({
      orgId: f.org.id,
      channelId: f.general.id,
      authorType: "person",
      authorUserId: f.owner.id,
      body: "run deploy",
    })
    .returning();
  if (!msg) throw new Error("missing message");
  const [run] = await f.db
    .insert(schema.agentRuns)
    .values({
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      threadRootId: msg.id,
      triggerMessageId: msg.id,
      trigger: "mention",
      hop: 1,
    })
    .returning();
  if (!run) throw new Error("missing run");
  const [expired] = await f.db
    .insert(schema.approvals)
    .values({
      orgId: f.org.id,
      runId: run.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      threadRootId: msg.id,
      toolUseId: "tu_1",
      tool: "deploy",
      scope: "ops:deploy",
      params: {},
      actionHash: "h1",
      title: "Deploy prod",
      status: "expired",
      expiresAt: new Date(Date.now() - 1000),
    })
    .returning();
  if (!expired) throw new Error("missing approval");
  await f.db.insert(schema.notifications).values([
    {
      orgId: f.org.id,
      userId: f.owner.id,
      kind: "approval",
      groupKey: `approval:${expired.id}`,
      source: { approvalId: expired.id },
      latest: {},
      waiting: true,
    },
    {
      orgId: f.org.id,
      userId: f.owner.id,
      kind: "approval",
      groupKey: "approval:malformed",
      source: { approvalId: "not-a-valid-uuid" },
      latest: {},
      waiting: true,
    },
  ]);
  expect(await resolveStaleApprovalNotifications({ db: f.db })).toBe(1);
  const remaining = await f.db
    .select({ groupKey: schema.notifications.groupKey, doneAt: schema.notifications.doneAt })
    .from(schema.notifications)
    .where(eq(schema.notifications.orgId, f.org.id));
  expect(remaining.find((r) => r.groupKey === `approval:${expired.id}`)?.doneAt).not.toBeNull();
  expect(remaining.find((r) => r.groupKey === "approval:malformed")?.doneAt).toBeNull();
});
