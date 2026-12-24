import { afterEach, expect, test } from "bun:test";
import { MACHINE_PROTOCOL_VERSION } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import {
  type Brain,
  type BrainEvent,
  type BrainTurn,
  backgroundAiState,
  clearPlanLimits,
  clearUnlocked,
  createJobHandlers,
  drainOutbox,
  enableAccountStandIns,
  type MachineStatus,
  postPersonMessage,
  setStandInOrder,
} from "../src";
import { type Fixture, setup } from "./fixtures";
import { pairMachine } from "./machine-fixtures";
import { agentRunRow, channelRoutine, fire } from "./routine-fixtures";

/**
 * ADR doug-0003, addendum 2026-12-23: at its plan's limit a routine waits for that plan to renew. Only people's
 * messages go on with a backup account or the workspace's key.
 */

let f: Fixture | undefined;
afterEach(async () => {
  enableAccountStandIns(false);
  clearPlanLimits();
  clearUnlocked();
  const current = f;
  f = undefined;
  await current?.close();
});

const statusOf = (machineId: string): MachineStatus => ({
  id: machineId,
  orgId: "org",
  name: "Box",
  online: true,
  execAllowed: true,
  os: "linux",
  protocol: MACHINE_PROTOCOL_VERSION,
  executors: { claude: { version: "9.9.9", loggedIn: true }, detectedAt: new Date().toISOString() },
});

const reading = (used: number) => ({
  windows: [
    { kind: "seven_day" as const, usedPercent: used, resetsAt: new Date(Date.now() + 86_400_000).toISOString() },
  ],
  source: "probe" as const,
  at: new Date().toISOString(),
});

/** Dev, or the Doug, on "Principal", with "Reserva" next in its owner's order. */
async function world(options: { doug?: boolean; used: number; brainChain?: "custom" }) {
  f = await setup({ reply: () => ({ chunks: ["pela chave"] }) });
  const fx = f;
  const { machineId } = await pairMachine({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, {
    name: "Box",
    hostname: "box",
    os: "linux",
    arch: "x64",
    version: "0.8.0",
    protocol: MACHINE_PROTOCOL_VERSION,
    workspace: "/home/agentes/agentes",
    exec: true,
  });
  const [main, backup] = [crypto.randomUUID(), crypto.randomUUID()];
  const row = {
    orgId: fx.org.id,
    machineId,
    createdBy: fx.owner.id,
    serves: "everyone" as const,
    kind: "claude_code",
  };
  await fx.db.insert(schema.machineAccounts).values([
    { ...row, id: main, label: "Principal", usage: reading(options.used), createdAt: new Date(1000) },
    { ...row, id: backup, label: "Reserva", usage: reading(5), createdAt: new Date(2000) },
  ]);
  await setStandInOrder({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, [main, backup]);
  await fx.db
    .update(schema.agents)
    .set({
      machineId,
      brain: "claude_code",
      brainModel: "opus",
      brainAccountId: main,
      ...(options.doug ? { builtin: "right_hand" } : {}),
      ...(options.brainChain
        ? { brainChain: { mode: "custom", steps: [{ accountId: main }, { accountId: backup }] } as never }
        : {}),
    })
    .where(eq(schema.agents.id, fx.agent.id));
  const seen: BrainTurn[] = [];
  const work = (script: (n: number) => BrainEvent[] = () => [{ type: "done", text: "Pronto." }]) => {
    const claude: Brain = {
      kind: "claude_code",
      async *run(turn) {
        const n = seen.length;
        seen.push({ ...turn, system: "", messages: [] });
        yield* script(n);
      },
    };
    return createJobHandlers({
      ...fx.jobDeps,
      brains: { claude_code: () => claude },
      machines: { status: async (id) => statusOf(id) },
      planLimitGraceMs: 50,
    });
  };
  const thought = () => seen.map((t) => (t.account?.id === main ? "main" : t.account?.id === backup ? "backup" : "?"));
  const routine = async (handlers: ReturnType<typeof work>) => {
    const made = await channelRoutine(fx);
    const fired = await fire(fx, made.id, new Date(), "schedule");
    await drainOutbox(fx.db, handlers);
    return agentRunRow(fx, fired.agentRunId);
  };
  const message = async (handlers: ReturnType<typeof work>) => {
    await postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, fx.general.id, {
      body: `@${fx.agent.handle} faz o deploy`,
    });
    await drainOutbox(fx.db, handlers);
  };
  return { fx, main, backup, work, thought, routine, message, machineId };
}

for (const doug of [false, true]) {
  const who = doug ? "the Doug's" : "an agent's";

  test(`${who} routine at its plan's limit waits and spends no backup; a person's message goes on there`, async () => {
    for (const servers of [false, true]) {
      const w = await world({ doug, used: 100 });
      enableAccountStandIns(servers);
      const run = await w.routine(w.work());
      expect(w.thought()).toEqual([]);
      expect(run?.status).toBe("waiting_input");
      expect(w.fx.provider.calls).toHaveLength(0);

      await w.message(w.work());
      expect(w.thought()).toEqual(["backup"]);
      await f?.close();
      f = undefined;
    }
  });

  test(`${who} routine past 90% keeps its own plan to the limit, refused in the turn included`, async () => {
    const w = await world({ doug, used: 95 });
    const refused = w.work(() => [
      { type: "error", code: "plan_limit", message: "Weekly limit reached", worked: false },
    ]);
    const run = await w.routine(refused);
    expect(w.thought()).toEqual(["main"]);
    expect(run?.status).toBe("waiting_input");
    expect(w.fx.provider.calls).toHaveLength(0);
  });

  test(`${who} routine cut by the limit after it worked waits for the same plan`, async () => {
    const w = await world({ doug, used: 40 });
    const cut = w.work(() => [{ type: "error", code: "plan_limit", message: "Weekly limit reached", worked: true }]);
    const run = await w.routine(cut);
    expect(w.thought()).toEqual(["main"]);
    expect(run?.status).toBe("waiting_input");
    expect(w.fx.provider.calls).toHaveLength(0);
  });

  test(`${who} routine that waited goes on with its own plan once that renews`, async () => {
    const w = await world({ doug, used: 100 });
    const run = await w.routine(w.work());
    expect(run?.status).toBe("waiting_input");
    clearPlanLimits();
    await w.fx.db
      .update(schema.machineAccounts)
      .set({ usage: reading(1) })
      .where(eq(schema.machineAccounts.id, w.main));
    await w.fx.db.update(schema.outbox).set({ nextAttemptAt: new Date(Date.now() - 1000) });
    await drainOutbox(w.fx.db, w.work());
    expect(w.thought()).toEqual(["main"]);
    expect((await agentRunRow(w.fx, run?.id ?? null))?.status).toBe("done");
  });
}

test("the Doug's background work reads as waiting at the limit, never as having no AI", async () => {
  const w = await world({ doug: true, used: 100 });
  const [agent] = await w.fx.db.select().from(schema.agents).where(eq(schema.agents.id, w.fx.agent.id));
  if (!agent) throw new Error("no agent");
  const state = await backgroundAiState(
    { db: w.fx.db, gateway: w.fx.jobDeps.gateway, machines: { status: async (id) => statusOf(id) } },
    agent,
  );
  expect(state).toEqual({ state: "waiting" });
});

test("an order written for this agent alone is still followed by its routines", async () => {
  const w = await world({ used: 100, brainChain: "custom" });
  await w.routine(w.work());
  expect(w.thought()).toEqual(["backup"]);
});
