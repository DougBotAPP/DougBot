import { afterEach, expect, test } from "bun:test";
import { MACHINE_PROTOCOL_VERSION } from "@dougbot/adapters";
import { and, eq, schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import {
  aiLimitAlertsFor,
  type Brain,
  type BrainEvent,
  chooseBackup,
  clearAiLimit,
  clearPlanLimits,
  createJobHandlers,
  drainOutbox,
  enableAccountStandIns,
  type MachineStatus,
  noteAiLimit,
  notePlanLimit,
  planLimitOf,
  postPersonMessage,
  reviewAiLimitReading,
  setStandInOrder,
} from "../src";
import { planLimitSeenAt } from "../src/brains/select";
import { addMember, type Fixture, setup } from "./fixtures";
import { pairMachine } from "./machine-fixtures";

/**
 * ADR doug-0003, addendum 2026-11-27: an AI account at its limit with agents stopped on it and nothing to stand in
 * shows its owner an alert until it has room again, with one notice per episode.
 */

let f: Fixture;
afterEach(() => {
  clearPlanLimits();
  const fx: Fixture | undefined = f;
  f = undefined as unknown as Fixture;
  return fx?.close();
});

const RUNNER = {
  hostname: "box",
  os: "linux" as const,
  arch: "x64",
  version: "0.8.0",
  protocol: MACHINE_PROTOCOL_VERSION,
  workspace: "/home/agentes/agentes",
};

const statusOf = (machineId: string): MachineStatus => ({
  id: machineId,
  orgId: "org",
  name: "Box",
  online: true,
  execAllowed: true,
  os: "linux",
  protocol: MACHINE_PROTOCOL_VERSION,
  executors: { claude: { version: "2.1.0" }, detectedAt: new Date().toISOString() },
});

/** Dev thinks with `owner`'s Claude account (`a`); the same person has a second one (`b`) on that computer. */
async function accounts(fx: Fixture, owner = fx.owner.id) {
  const deps = { db: fx.db, pubsub: fx.pubsub, publicUrl: "https://agentes.chat" };
  const { machineId } = await pairMachine(deps, fx.owner.id, fx.org.id, { name: "Box", ...RUNNER, exec: true });
  const [a, b] = [crypto.randomUUID(), crypto.randomUUID()];
  const row = { orgId: fx.org.id, machineId, kind: "claude_code", createdBy: owner };
  await fx.db.insert(schema.machineAccounts).values([
    { ...row, id: a, label: "Claude", plan: "max", createdAt: new Date(1000) },
    { ...row, id: b, label: "Claude 2", createdAt: new Date(2000) },
  ]);
  await fx.db
    .update(schema.agents)
    .set({ machineId, brain: "claude_code", brainAccountId: a, brainFallback: false })
    .where(eq(schema.agents.id, fx.agent.id));
  return { machineId, a, b };
}

const refusing: Brain = {
  kind: "claude_code",
  async *run(): AsyncGenerator<BrainEvent> {
    yield { type: "error", code: "plan_limit", message: "Weekly limit reached", worked: false };
  },
};

async function ask(fx: Fixture, body = "@dev faz o deploy") {
  const handlers = createJobHandlers({
    ...fx.jobDeps,
    brains: { claude_code: () => refusing },
    machines: { status: async (id) => statusOf(id) },
    planLimitGraceMs: 50,
  });
  await postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, fx.general.id, { body });
  await drainOutbox(fx.db, handlers);
}

const notices = (fx: Fixture) =>
  fx.db
    .select()
    .from(schema.notifications)
    .where(and(eq(schema.notifications.orgId, fx.org.id), eq(schema.notifications.kind, "ai_limit")));

test("a turn the plan refuses with nothing to stand in: its owner sees the alert, the backup it could use, and one notice", async () => {
  f = await setup();
  const { a, b } = await accounts(f);
  await ask(f);
  const [run] = await f.db.select().from(schema.agentRuns);
  expect(run?.status).toBe("waiting_input");

  const [alert, ...more] = await aiLimitAlertsFor(f, f.owner.id, f.org.id);
  expect(more).toHaveLength(0);
  expect(alert).toMatchObject({
    accountId: a,
    label: "Claude",
    plan: "max",
    mine: true,
    agents: [{ id: f.agent.id, name: f.agent.name }],
    backup: { accountId: b, label: "Claude 2" },
  });

  // Another stop on the same episode: the same alert, no second notice.
  await ask(f, "@dev e o outro deploy?");
  expect(await aiLimitAlertsFor(f, f.owner.id, f.org.id)).toHaveLength(1);
  const sent = await notices(f);
  expect(sent).toHaveLength(1);
  expect(sent[0]?.userId).toBe(f.owner.id);
  expect(sent[0]?.latest).toMatchObject({ title: "Claude", plan: "max", names: [f.agent.name] });
});

test("no alert while a stand-in covers: an account of the owner's order with room", async () => {
  f = await setup();
  const { a, b } = await accounts(f);
  await noteAiLimit(f, { orgId: f.org.id, accountId: a, agentId: f.agent.id });
  expect(await aiLimitAlertsFor(f, f.owner.id, f.org.id)).toHaveLength(1);
  await setStandInOrder(f, f.owner.id, f.org.id, [b]);
  expect(await aiLimitAlertsFor(f, f.owner.id, f.org.id)).toHaveLength(0);
});

test("a stand-in that covers from the start: no notice either", async () => {
  f = await setup();
  const { a, b } = await accounts(f);
  await setStandInOrder(f, f.owner.id, f.org.id, [b]);
  await noteAiLimit(f, { orgId: f.org.id, accountId: a, agentId: f.agent.id });
  expect(await notices(f)).toHaveLength(0);
});

test("Usar … como backup: one click puts it at the end of the order and the alert goes", async () => {
  f = await setup();
  const { a, b } = await accounts(f);
  await noteAiLimit(f, { orgId: f.org.id, accountId: a, agentId: f.agent.id });
  expect(await chooseBackup(f, f.owner.id, f.org.id, a, b)).toEqual({ accountIds: [b] });
  const [row] = await f.db.select().from(schema.machineAccounts).where(eq(schema.machineAccounts.id, b));
  expect(row?.useOrder).toBe(1);
  expect(await aiLimitAlertsFor(f, f.owner.id, f.org.id)).toHaveLength(0);

  // Only the caller's own accounts.
  const bruna = await addMember(f.db, f.org.id, "member", "Bruna");
  await expect(chooseBackup(f, bruna.id, f.org.id, a, b)).rejects.toThrow();
  await expect(chooseBackup(f, f.owner.id, f.org.id, a, a)).rejects.toThrow();
});

test("it ends at its reset, and its notice is done", async () => {
  f = await setup();
  const { a } = await accounts(f);
  const now = Date.now();
  await noteAiLimit(f, {
    orgId: f.org.id,
    accountId: a,
    agentId: f.agent.id,
    resetsAt: new Date(now + 3600_000).toISOString(),
    now,
  });
  const [alert] = await aiLimitAlertsFor(f, f.owner.id, f.org.id, now);
  expect(alert?.until).toBe(new Date(now + 3600_000).toISOString());
  expect(await aiLimitAlertsFor(f, f.owner.id, f.org.id, now + 2 * 3600_000)).toHaveLength(0);
  const [episode] = await f.db.select().from(schema.aiLimitAlerts);
  expect(episode?.endedAt).not.toBeNull();
  expect((await notices(f))[0]?.doneAt).not.toBeNull();

  // The next limit is a new episode: its alert shows again, its notice waits an hour after the last one.
  await noteAiLimit(f, { orgId: f.org.id, accountId: a, agentId: f.agent.id, now: now + 2 * 3600_000 });
  expect(await aiLimitAlertsFor(f, f.owner.id, f.org.id, now + 2 * 3600_000)).toHaveLength(1);
  expect(await f.db.select().from(schema.aiLimitAlerts)).toHaveLength(2);
});

test("a turn that goes through ends it", async () => {
  f = await setup();
  const { a } = await accounts(f);
  await noteAiLimit(f, { orgId: f.org.id, accountId: a, agentId: f.agent.id });
  await clearAiLimit(f, f.org.id, a);
  expect(await aiLimitAlertsFor(f, f.owner.id, f.org.id)).toHaveLength(0);
});

const reading = (used: number, at = Date.now()) => ({
  windows: [{ kind: "five_hour" as const, usedPercent: used, resetsAt: new Date(at + 3600_000).toISOString() }],
  source: "probe" as const,
  at: new Date(at).toISOString(),
});

test("a reading at its limit opens it for the agents set on it; a newer one with room ends it", async () => {
  f = await setup();
  const { a, b } = await accounts(f);
  const now = Date.now();
  await reviewAiLimitReading(f, f.org.id, a, reading(100, now), now);
  const [alert] = await aiLimitAlertsFor(f, f.owner.id, f.org.id, now);
  expect(alert?.agents).toEqual([{ id: f.agent.id, name: f.agent.name }]);
  expect(alert?.until).toBe(new Date(now + 3600_000).toISOString());

  // An older reading with room doesn't end it; a newer one does.
  await reviewAiLimitReading(f, f.org.id, a, reading(20, now - 60_000), now);
  expect(await aiLimitAlertsFor(f, f.owner.id, f.org.id, now)).toHaveLength(1);
  await reviewAiLimitReading(f, f.org.id, a, reading(20, now + 60_000), now + 60_000);
  expect(await aiLimitAlertsFor(f, f.owner.id, f.org.id, now + 60_000)).toHaveLength(0);

  // An account nobody thinks with stops nobody: no alert.
  await reviewAiLimitReading(f, f.org.id, b, reading(100, now), now);
  expect(await aiLimitAlertsFor(f, f.owner.id, f.org.id, now)).toHaveLength(0);
});

test("who sees it: its owner, and administrators for an account that serves everyone, never with its backup", async () => {
  f = await setup();
  const bruna = await addMember(f.db, f.org.id, "member", "Bruna");
  const carla = await addMember(f.db, f.org.id, "member", "Carla");
  const { a } = await accounts(f, bruna.id);
  await noteAiLimit(f, { orgId: f.org.id, accountId: a, agentId: f.agent.id });
  await f.db.update(schema.machineAccounts).set({ email: "bruna@estudio.com" }).where(eq(schema.machineAccounts.id, a));
  // Its owner reads which account by its email (ADR doug-0003, addendum 2026-11-28); nobody else gets it.
  expect((await aiLimitAlertsFor(f, bruna.id, f.org.id))[0]).toMatchObject({ mine: true, email: "bruna@estudio.com" });
  // The workspace's owner is an administrator: theirs to change the agents' AI, not to set Bruna's order.
  expect((await aiLimitAlertsFor(f, f.owner.id, f.org.id))[0]).toMatchObject({
    mine: false,
    backup: null,
    email: null,
  });
  expect(await aiLimitAlertsFor(f, carla.id, f.org.id)).toHaveLength(0);
  expect((await notices(f)).map((n) => n.userId).sort()).toEqual([bruna.id, f.owner.id].sort());

  await f.db.update(schema.machineAccounts).set({ serves: "owner" }).where(eq(schema.machineAccounts.id, a));
  expect(await aiLimitAlertsFor(f, f.owner.id, f.org.id)).toHaveLength(0);
  expect(await aiLimitAlertsFor(f, bruna.id, f.org.id)).toHaveLength(1);
});

test("a limit with no known reset ends on its own: waiting on it again isn't seeing it again", async () => {
  f = await setup();
  const { machineId, a } = await accounts(f);
  const refused = Date.now() - 29 * 60_000;
  notePlanLimit(machineId, "claude_code", undefined, refused, a);
  // A second run finds the limit still kept and waits too; the owner has the alert on screen all along.
  for (let i = 0; i < 2; i++)
    await noteAiLimit(f, {
      orgId: f.org.id,
      accountId: a,
      agentId: f.agent.id,
      seenAt: planLimitSeenAt(machineId, "claude_code", a),
    });
  expect(await aiLimitAlertsFor(f, f.owner.id, f.org.id)).toHaveLength(1);
  expect(planLimitOf(machineId, "claude_code", a, null)).toEqual({ until: null });
  // Half an hour after the refusal the plan is asked again.
  expect(planLimitOf(machineId, "claude_code", a, null, refused + 31 * 60_000)).toBeNull();
  expect(await aiLimitAlertsFor(f, f.owner.id, f.org.id, refused + 31 * 60_000)).toHaveLength(0);
});

test("aiLimitAlertsFor batches expired/removing/live episodes in O(1) SQL with full stand-in and system-mode parity", async () => {
  f = await setup();
  const deps = { db: f.db, pubsub: f.pubsub, publicUrl: "https://agentes.chat" };
  const { machineId } = await pairMachine(deps, f.owner.id, f.org.id, { name: "Box", ...RUNNER, exec: true });
  const { machineId: sysMachine } = await pairMachine(deps, f.owner.id, f.org.id, {
    name: "SysBox",
    ...RUNNER,
    exec: true,
  });
  await f.db
    .update(schema.machines)
    .set({ executors: { mode: "system" } })
    .where(eq(schema.machines.id, sysMachine));

  const now = Date.now();
  const ids = Array.from({ length: 10 }, () => crypto.randomUUID());
  const [exp1, exp2, rem1, live1, live2, live3, backupFree, sysAcc, sysBackup, sameKindBackup] = ids as [
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  await f.db.insert(schema.machineAccounts).values([
    {
      id: exp1,
      orgId: f.org.id,
      machineId,
      kind: "claude_code",
      label: "Exp 1",
      createdBy: f.owner.id,
      createdAt: new Date(1000),
    },
    {
      id: exp2,
      orgId: f.org.id,
      machineId,
      kind: "claude_code",
      label: "Exp 2",
      createdBy: f.owner.id,
      createdAt: new Date(1100),
    },
    {
      id: rem1,
      orgId: f.org.id,
      machineId,
      kind: "claude_code",
      label: "Rem 1",
      status: "removing",
      createdBy: f.owner.id,
      createdAt: new Date(1200),
    },
    {
      id: live1,
      orgId: f.org.id,
      machineId,
      kind: "claude_code",
      label: "Live 1",
      createdBy: f.owner.id,
      createdAt: new Date(1300),
    },
    {
      id: live2,
      orgId: f.org.id,
      machineId,
      kind: "codex",
      label: "Live 2",
      createdBy: f.owner.id,
      createdAt: new Date(1400),
    },
    {
      id: live3,
      orgId: f.org.id,
      machineId,
      kind: "cursor",
      label: "Live 3",
      createdBy: f.owner.id,
      createdAt: new Date(1500),
    },
    {
      id: backupFree,
      orgId: f.org.id,
      machineId,
      kind: "codex",
      label: "Backup Free",
      createdBy: f.owner.id,
      createdAt: new Date(1600),
    },
    {
      id: sysAcc,
      orgId: f.org.id,
      machineId: sysMachine,
      kind: "claude_code",
      label: "Sys Acc",
      createdBy: f.owner.id,
      createdAt: new Date(1700),
    },
    {
      id: sysBackup,
      orgId: f.org.id,
      machineId: sysMachine,
      kind: "claude_code",
      label: "Sys Backup",
      createdBy: f.owner.id,
      createdAt: new Date(1800),
    },
    {
      id: sameKindBackup,
      orgId: f.org.id,
      machineId,
      kind: "claude_code",
      label: "Same Kind",
      createdBy: f.owner.id,
      createdAt: new Date(1900),
    },
  ]);

  const epIds = Array.from({ length: 7 }, () => crypto.randomUUID());
  const [epExp1, epExp2, epRem, epLive1, epLive2, epLive3, epSys] = epIds as [
    string,
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  await f.db.insert(schema.aiLimitAlerts).values([
    {
      id: epExp1,
      orgId: f.org.id,
      accountId: exp1,
      machineId,
      kind: "claude_code",
      agentIds: [f.agent.id],
      startedAt: new Date(now - 5000),
      seenAt: new Date(now - 4000),
      until: new Date(now - 1000),
    },
    {
      id: epExp2,
      orgId: f.org.id,
      accountId: exp2,
      machineId,
      kind: "claude_code",
      agentIds: [f.agent.id],
      startedAt: new Date(now - 4500),
      seenAt: new Date(now - 4000),
      until: new Date(now - 500),
    },
    {
      id: epRem,
      orgId: f.org.id,
      accountId: rem1,
      machineId,
      kind: "claude_code",
      agentIds: [f.agent.id],
      startedAt: new Date(now - 4000),
      seenAt: new Date(now - 1000),
      until: new Date(now + 60_000),
    },
    {
      id: epLive1,
      orgId: f.org.id,
      accountId: live1,
      machineId,
      kind: "claude_code",
      agentIds: [f.agent.id],
      startedAt: new Date(now - 3000),
      seenAt: new Date(now - 1000),
      until: new Date(now + 60_000),
    },
    {
      id: epLive2,
      orgId: f.org.id,
      accountId: live2,
      machineId,
      kind: "codex",
      agentIds: [f.agent.id],
      startedAt: new Date(now - 2000),
      seenAt: new Date(now - 1000),
      until: new Date(now + 60_000),
    },
    {
      id: epLive3,
      orgId: f.org.id,
      accountId: live3,
      machineId,
      kind: "cursor",
      agentIds: [f.agent.id],
      startedAt: new Date(now - 1500),
      seenAt: new Date(now - 1000),
      until: new Date(now + 60_000),
    },
    {
      id: epSys,
      orgId: f.org.id,
      accountId: sysAcc,
      machineId: sysMachine,
      kind: "claude_code",
      agentIds: [f.agent.id],
      startedAt: new Date(now - 1000),
      seenAt: new Date(now - 500),
      until: new Date(now + 60_000),
    },
  ]);

  let alerts: Awaited<ReturnType<typeof aiLimitAlertsFor>> = [];
  const stmts = await statementsDuring(async () => {
    alerts = await aiLimitAlertsFor(f, f.owner.id, f.org.id, now);
  });
  expect(stmts.length).toBeLessThanOrEqual(8);
  expect(alerts.map((a) => a.accountId)).toEqual([live1, live2, live3, sysAcc]);
  // System-mode machine offers no backup; normal machine offers oldest eligible backup (`exp1` since it's active & not limited).
  expect(alerts.find((a) => a.accountId === sysAcc)?.backup).toBeNull();
  expect(alerts.find((a) => a.accountId === live1)?.backup?.accountId).toBe(exp1);

  // Expired and removing episodes were all closed in one batch.
  const rows = await f.db.select().from(schema.aiLimitAlerts);
  for (const id of [epExp1, epExp2, epRem]) {
    expect(rows.find((r) => r.id === id)?.endedAt).not.toBeNull();
  }

  // With `enableAccountStandIns(true)`, same-kind active accounts cover `live1` (claude_code) and `live2` (codex),
  // while `live3` (cursor) and `sysAcc` (system-mode non-shared) remain uncovered.
  enableAccountStandIns(true);
  try {
    const afterStandIn = await aiLimitAlertsFor(f, f.owner.id, f.org.id, now);
    expect(afterStandIn.map((a) => a.accountId)).toEqual([live3, sysAcc]);
  } finally {
    enableAccountStandIns(false);
  }
});
