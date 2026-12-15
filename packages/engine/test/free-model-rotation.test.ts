import { afterEach, expect, test } from "bun:test";
import { MACHINE_PROTOCOL_VERSION } from "@dougbot/adapters";
import { and, eq, schema } from "@dougbot/db";
import {
  aiLimitAlertsFor,
  type Brain,
  type BrainEvent,
  type BrainTurn,
  clearPlanLimits,
  createJobHandlers,
  drainOutbox,
  listMessages,
  type MachineStatus,
  openPersonAgentDm,
  postPersonMessage,
  RIGHT_HAND,
  setAgentBrain,
} from "../src";
import {
  freeModelHeld,
  freeModelOf,
  nextFreeModel,
  noteSpentFreeModel,
  resetFreeModelRotation,
} from "../src/free-model-rotation";
import { type Fixture, setup } from "./fixtures";
import { pairMachine } from "./machine-fixtures";

/** OpenCode's free models stand in for each other at their limits (docs/adr/doug-0122, addendum 2026-12-10). */

let f: Fixture | undefined;
afterEach(async () => {
  resetFreeModelRotation();
  clearPlanLimits();
  const fx = f;
  f = undefined;
  await fx?.close();
});

const FREE = [
  { id: "opencode/flint-40b-free", label: "Flint 40B Free" },
  { id: "opencode/mimo-v2.6-flash-free", label: "MiMo V2.6 Flash Free" },
  { id: "opencode/iceman-free", label: "Iceman Free" },
];

test("the next free model after the spent one, round the list, skipping every one at its limit", () => {
  const now = Date.now();
  expect(nextFreeModel("m", null, "opencode/flint-40b-free", FREE, now)?.id).toBe("opencode/mimo-v2.6-flash-free");
  expect(nextFreeModel("m", null, "opencode/iceman-free", FREE, now)?.id).toBe("opencode/flint-40b-free");
  noteSpentFreeModel("m", null, "opencode/mimo-v2.6-flash-free", undefined, now);
  expect(nextFreeModel("m", null, "opencode/flint-40b-free", FREE, now)?.id).toBe("opencode/iceman-free");
  noteSpentFreeModel("m", null, "opencode/iceman-free", undefined, now);
  expect(nextFreeModel("m", null, "opencode/flint-40b-free", FREE, now)).toBeNull();
  // Another computer or account has its own limits.
  expect(nextFreeModel("m2", null, "opencode/flint-40b-free", FREE, now)?.id).toBe("opencode/mimo-v2.6-flash-free");
  expect(nextFreeModel("m", "acct", "opencode/flint-40b-free", FREE, now)?.id).toBe("opencode/mimo-v2.6-flash-free");
});

test("a spent free model holds until its reset, else half an hour, then comes back", () => {
  const now = Date.now();
  noteSpentFreeModel("m", null, "opencode/flint-40b-free", new Date(now + 5 * 60_000).toISOString(), now);
  expect(freeModelHeld("m", null, "opencode/flint-40b-free", now + 4 * 60_000)).toBe(true);
  expect(freeModelHeld("m", null, "opencode/flint-40b-free", now + 6 * 60_000)).toBe(false);
  noteSpentFreeModel("m", null, "opencode/iceman-free", undefined, now);
  expect(freeModelHeld("m", null, "opencode/iceman-free", now + 29 * 60_000)).toBe(true);
  expect(freeModelHeld("m", null, "opencode/iceman-free", now + 31 * 60_000)).toBe(false);
});

test("which turns run a free model: a free pick, or none chosen on the free tier", () => {
  expect(freeModelOf("opencode/flint-40b-free", null)).toBe("opencode/flint-40b-free");
  expect(freeModelOf("opencode/flint-40b-free", "acct")).toBe("opencode/flint-40b-free");
  expect(freeModelOf(undefined, null)).toBe("opencode/big-pickle");
  expect(freeModelOf("auto", null)).toBe("opencode/big-pickle");
  // A key's "Automático" or paid model is another rule's (`autoPlanModel`).
  expect(freeModelOf("auto", "acct")).toBeNull();
  expect(freeModelOf("opencode-go/glm-5.3", "acct")).toBeNull();
});

const status = (machineId: string): MachineStatus => ({
  id: machineId,
  orgId: "org",
  name: "PC",
  online: true,
  execAllowed: true,
  os: "linux",
  protocol: MACHINE_PROTOCOL_VERSION,
  pairedByUserId: null,
  executors: { opencode: { version: "2.0.0", models: FREE }, detectedAt: new Date().toISOString() },
});

async function freeAgent(
  fx: Fixture,
  spent: (model: string | undefined) => boolean,
  worked?: false,
  over: { key?: boolean; model?: string | null; doug?: boolean } = {},
) {
  const paired = await pairMachine({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, {
    name: "PC",
    hostname: "pc",
    os: "linux",
    arch: "x64",
    version: "0.8.0",
    protocol: MACHINE_PROTOCOL_VERSION,
    workspace: "/home/w/agentes",
    exec: true,
  });
  await fx.db
    .update(schema.machines)
    .set({ executors: { opencode: { version: "2.0.0", models: FREE }, detectedAt: new Date().toISOString() } })
    .where(eq(schema.machines.id, paired.machineId));
  // An OpenCode key signed in as an account (`zen`), else the computer's own OpenCode.
  const [account] = over.key
    ? await fx.db
        .insert(schema.machineAccounts)
        .values({
          id: crypto.randomUUID(),
          orgId: fx.org.id,
          machineId: paired.machineId,
          kind: "opencode",
          provider: "zen",
          label: "OpenCode",
          status: "active",
          shared: true,
          createdBy: fx.owner.id,
        })
        .returning()
    : [];
  await fx.db
    .update(schema.agents)
    .set({
      machineId: paired.machineId,
      brain: "opencode",
      brainModel: over.model === undefined ? "opencode/flint-40b-free" : over.model,
      brainAccountId: account?.id ?? null,
    })
    .where(eq(schema.agents.id, fx.agent.id));
  const seen: BrainTurn[] = [];
  const brain: Brain = {
    kind: "opencode",
    async *run(turn) {
      seen.push({ ...turn, system: "", messages: [] });
      const events: BrainEvent[] = spent(turn.model)
        ? [
            // As the runner says it: the limit, then the refusal in OpenCode's words.
            { type: "limit" },
            {
              type: "error",
              code: "plan_limit",
              message:
                "Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.",
              ...(worked === false ? { worked } : {}),
            },
          ]
        : [{ type: "done", text: "feito" }];
      yield* events;
    },
  };
  const handlers = createJobHandlers({
    ...fx.jobDeps,
    brains: { opencode: () => brain },
    machines: { status: async (id) => status(id) },
    planLimitGraceMs: 50,
  });
  // The Doug in the person's own conversation, thinking with that person's key.
  const [doug] = over.doug
    ? await fx.db
        .select()
        .from(schema.agents)
        .where(and(eq(schema.agents.orgId, fx.org.id), eq(schema.agents.builtin, RIGHT_HAND)))
    : [];
  const dm = doug ? await openPersonAgentDm(fx.db, fx.org.id, fx.owner.id, doug.id) : null;
  if (doug && account)
    await setAgentBrain({ db: fx.db }, fx.owner.id, fx.org.id, doug.id, {
      scope: "mine",
      brain: "opencode",
      account: account.id,
      model: over.model ?? "opencode/flint-40b-free",
    });
  const ask = async (body: string) => {
    await postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, dm?.id ?? fx.general.id, {
      body: dm ? body : `@${fx.agent.handle} ${body}`,
    });
    await drainOutbox(fx.db, handlers);
  };
  // As the picker saves it: the runs parked on the old model try again at once.
  const pick = async (model: string) => {
    await setAgentBrain({ db: fx.db }, fx.owner.id, fx.org.id, doug?.id ?? fx.agent.id, {
      ...(doug ? { scope: "mine" as const, account: account?.id ?? null } : {}),
      brain: "opencode",
      model,
    });
    await drainOutbox(fx.db, handlers);
  };
  return { seen, ask, pick, dm };
}

for (const worked of [undefined, false] as const)
  test(`a free model at its limit hands the turn to the next free one, the reply says so, and later runs start there (${worked === false ? "before any work" : "a cut turn"})`, async () => {
    f = await setup({ reply: () => ({ chunks: ["pela API"] }) });
    const fx = f;
    const { seen, ask } = await freeAgent(fx, (model) => model === "opencode/flint-40b-free", worked);
    await ask("olha isso");
    expect(seen.map((t) => t.model)).toEqual(["opencode/flint-40b-free", "opencode/mimo-v2.6-flash-free"]);
    const replies = (await listMessages(fx.db, fx.owner.id, fx.org.id, fx.general.id, {})).filter(
      (m) => m.author.type === "agent" && m.body === "feito",
    );
    expect(replies[0]?.meta.modelStandIn).toEqual({
      plan: "OpenCode",
      from: "Flint 40B Free",
      to: "MiMo V2.6 Flash Free",
      free: true,
    });
    // While Flint is at its limit the next run goes straight to MiMo.
    await ask("e agora?");
    expect(seen.slice(2).map((t) => t.model)).toEqual(["opencode/mimo-v2.6-flash-free"]);
  });

test("every free model at its limit: each is tried once, then the run waits", async () => {
  f = await setup({ reply: () => ({ chunks: ["pela API"] }) });
  const fx = f;
  const { seen, ask } = await freeAgent(fx, () => true, false);
  await ask("olha isso");
  expect(seen.map((t) => t.model)).toEqual(FREE.map((m) => m.id));
  const [run] = await fx.db.select().from(schema.agentRuns);
  expect(run?.status).toBe("waiting_input");
});

for (const key of [false, true])
  test(`every free model was at its limit, then the person picks another one: it is asked, never held by the others (${key ? "an OpenCode key" : "the computer's own"})`, async () => {
    f = await setup({ reply: () => ({ chunks: ["pela API"] }) });
    const fx = f;
    const { seen, ask, pick } = await freeAgent(fx, (m) => m !== "opencode/hy4-flash-free", false, { key });
    await ask("olha isso");
    const tried = seen.length;
    // The message that was waiting is answered as soon as the model changes, and so is the next one.
    await pick("opencode/hy4-flash-free");
    expect(seen.slice(tried).map((t) => t.model)).toEqual(["opencode/hy4-flash-free"]);
    await ask("e agora?");
    expect(seen.slice(tried).map((t) => t.model)).toEqual(["opencode/hy4-flash-free", "opencode/hy4-flash-free"]);
  });

test("an OpenCode key's spent free model: the next runs start on another free one, also after a restart", async () => {
  f = await setup({ reply: () => ({ chunks: ["pela API"] }) });
  const fx = f;
  const { seen, ask } = await freeAgent(fx, (m) => m === "opencode/flint-40b-free", false, { key: true });
  await ask("olha isso");
  expect(seen.map((t) => t.model)).toEqual(["opencode/flint-40b-free", "opencode/mimo-v2.6-flash-free"]);
  await ask("e agora?");
  expect(seen.slice(2).map((t) => t.model)).toEqual(["opencode/mimo-v2.6-flash-free"]);
  // What was in memory is gone; the account's row still says which model is spent.
  resetFreeModelRotation();
  clearPlanLimits();
  await ask("e depois?");
  expect(seen.slice(3).map((t) => t.model)).toEqual(["opencode/mimo-v2.6-flash-free"]);
});

test('"Automático" on an OpenCode key at the free limit goes on with another free model, and holds no model picked later', async () => {
  f = await setup({ reply: () => ({ chunks: ["pela API"] }) });
  const fx = f;
  const { seen, ask, pick } = await freeAgent(fx, (m) => !m || m === "auto", false, { key: true, model: "auto" });
  await ask("olha isso");
  expect(seen.map((t) => t.model ?? "auto")).toEqual(["auto", "opencode/flint-40b-free"]);
  await ask("e agora?");
  expect(seen.slice(2).map((t) => t.model)).toEqual(["opencode/flint-40b-free"]);
  await pick("opencode/iceman-free");
  await ask("e com este?");
  expect(seen.slice(3).map((t) => t.model)).toEqual(["opencode/iceman-free"]);
});

test("the owner's alert on their screen never makes a spent free tier hold the model picked next", async () => {
  f = await setup({ reply: () => ({ chunks: ["pela API"] }) });
  const fx = f;
  const { seen, ask, pick } = await freeAgent(fx, (m) => m !== "opencode/hy4-flash-free", false, { key: true });
  await ask("olha isso");
  const alerts = await aiLimitAlertsFor({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id);
  expect(alerts.map((a) => a.label)).toEqual(["OpenCode"]);
  const tried = seen.length;
  await pick("opencode/hy4-flash-free");
  await ask("e agora?");
  expect(seen.slice(tried).map((t) => t.model)).toEqual(["opencode/hy4-flash-free", "opencode/hy4-flash-free"]);
  expect(await aiLimitAlertsFor({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id)).toEqual([]);
});

test("the Doug in a person's conversation: their key's free models spent, another one picked, and it answers", async () => {
  f = await setup({ rightHand: true, reply: () => ({ chunks: ["pela API"] }) });
  const fx = f;
  await fx.db.delete(schema.providerCredentials).where(eq(schema.providerCredentials.orgId, fx.org.id));
  const { seen, ask, pick, dm } = await freeAgent(fx, (m) => m !== "opencode/hy4-flash-free", false, {
    key: true,
    doug: true,
  });
  const said = async () =>
    (await listMessages(fx.db, fx.owner.id, fx.org.id, dm?.id ?? "", {}))
      .filter((m) => m.author.type === "agent")
      .map((m) => m.body);
  await ask("olha isso");
  expect(seen.map((t) => t.model)).toEqual(FREE.map((m) => m.id));
  const waits = "The OpenCode plan hit its limit. I'll answer as soon as it resets.";
  expect(await said()).toEqual([waits]);
  // The waiting message is answered by the new pick, and the conversation goes on with it.
  await pick("opencode/hy4-flash-free");
  expect(await said()).toEqual([waits, "feito"]);
  await ask("e agora?");
  expect(await said()).toEqual([waits, "feito", "feito"]);
  expect(seen.slice(FREE.length).map((t) => t.model)).toEqual(["opencode/hy4-flash-free", "opencode/hy4-flash-free"]);
});
