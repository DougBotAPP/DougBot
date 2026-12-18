import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { asc, eq, schema } from "@dougbot/db";
import type { ModelRequest } from "@dougbot/providers";
import {
  createAgent,
  createChannel,
  createJobHandlers,
  drainOutbox,
  insertMessage,
  type OutboxJob,
  openDm,
  postPersonMessage,
  type RouterStrategy,
  runRoutineNow,
} from "../src";
import { SELF_REPORT_NOTICES } from "../src/notices";
import { notifyAgentUnreached } from "../src/notification-producers";
import { reachOf } from "../src/reach";
import { releaseInbox } from "../src/run-inbox";
import { deliverNoticeToRun } from "../src/run-resume";
import { addMember, type Fixture, mutedOwner, setup } from "./fixtures";
import { channelRoutine, messagesIn, notificationsOf, routineDeps } from "./routine-fixtures";

/**
 * A member an agent's message names is reached, or someone is told why not: one the person behind it can't talk to
 * says so under the message, and a routine whose creator can't reach the agent tells the agent's owner. Every skip is
 * in `routing_decisions`. An agent's @ of an agent outside the conversation reaches nobody: `tell_agent` does that.
 */

setDefaultTimeout(60_000);

let f: Fixture;
afterEach(async () => {
  await f?.close();
  f = undefined as unknown as Fixture;
});

const isRoutine = (req: ModelRequest) => (req.tools ?? []).some((t) => t.name === "hand_off");
const NO_ROUTE = { chunks: ['{"needs_agent":0,"scores":[],"reason":"none"}'] };

async function agentOf(name: string, handle: string, options: { inGeneral: boolean }) {
  const a = await createAgent(
    f.db,
    f.owner.id,
    f.org.id,
    { name, handle, role: "Pesquisa", credentialId: f.credential.id },
    { model: "claude-sonnet-5-5" },
  );
  if (options.inGeneral)
    await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: f.general.id, agentId: a.id });
  return a;
}

const runsOf = () => f.db.select().from(schema.agentRuns).orderBy(asc(schema.agentRuns.createdAt));

/** Dev, woken by Ana (or `askedBy`), writes `body` in #general (or `channelId`) from its run (its mentions are resolved as the server's). */
async function devWrites(body: string, unreached: string[], channelId = f.general.id, askedBy = f.owner.id) {
  await postPersonMessage({ db: f.db, pubsub: f.pubsub }, askedBy, f.org.id, channelId, {
    body: "@dev prepara o resumo",
  });
  const [run] = await runsOf();
  if (!run) throw new Error("no run");
  await f.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, run.id));
  return insertMessage(f.db, {
    orgId: f.org.id,
    channelId,
    author: { type: "agent", agentId: f.agent.id, runId: run.id, hop: 1 },
    body,
    meta: { unreachedAgents: unreached },
  });
}

const decisionOf = async (messageId: string) =>
  (await f.db.select().from(schema.routingDecisions).where(eq(schema.routingDecisions.messageId, messageId)))[0];
const messageOf = async (id: string) =>
  (await f.db.select().from(schema.messages).where(eq(schema.messages.id, id)))[0];

describe("an agent's mention of an agent outside the conversation", () => {
  const needed = () =>
    setup({
      askAgent: true,
      judge: (kind) => (kind === "mention_needs_nothing" ? 0.1 : undefined),
      reply: (req) => (req.outputSchema ? NO_ROUTE : { chunks: ["ok"] }),
    });
  const untouched = async (ivoId: string, sentId: string) => {
    expect(await f.db.select().from(schema.agentConsultations)).toEqual([]);
    expect((await runsOf()).filter((r) => r.agentId === ivoId)).toEqual([]);
    expect(reachOf((await messageOf(sentId))?.meta)).toEqual([]);
  };

  test("a passing name delivers nothing, wakes nobody and shows no line under the message", async () => {
    f = await needed();
    const ivo = await agentOf("Ivo", "ivo", { inGeneral: false });
    const sent = await devWrites("O arquivo do app (AAB) vem do @ivo.", ["ivo"]);
    await drainOutbox(f.db, f.handlers);
    await untouched(ivo.id, sent.id);
  });

  test("neither does a clear hand-off: that is what tell_agent is for", async () => {
    f = await needed();
    const ivo = await agentOf("Ivo", "ivo", { inGeneral: false });
    const sent = await devWrites("@ivo revisa o relatório de hoje.", ["ivo"]);
    await drainOutbox(f.db, f.handlers);
    await untouched(ivo.id, sent.id);
  });

  test("from a private channel and a DM neither", async () => {
    f = await needed();
    const ivo = await agentOf("Ivo", "ivo", { inGeneral: false });
    const rh = await createChannel(f.db, f.owner.id, f.org.id, { name: "rh", visibility: "private" });
    await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: rh.id, agentId: f.agent.id });
    const dm = await openDm(f.db, f.owner.id, f.org.id, { agentId: f.agent.id });
    for (const place of [rh.id, dm.id]) {
      const sent = await devWrites("@ivo revisa o relatório de hoje.", ["ivo"], place);
      await drainOutbox(f.db, f.handlers);
      await untouched(ivo.id, sent.id);
    }
  });

  test("one the person behind it can't talk to shows nothing either: the @ was never a call", async () => {
    f = await needed();
    const ivo = await agentOf("Ivo", "ivo", { inGeneral: false });
    const bob = await addMember(f.db, f.org.id, "member", "bob");
    await f.db
      .update(schema.agents)
      .set({ ownerUserId: bob.id, audienceMode: "owner", consultable: false })
      .where(eq(schema.agents.id, ivo.id));
    const sent = await devWrites("@ivo revisa o relatório de hoje.", ["ivo"]);
    await drainOutbox(f.db, f.handlers);
    await untouched(ivo.id, sent.id);
  });
});

describe("a member the person behind an agent's message can't talk to", () => {
  test("isn't woken, and the message says why", async () => {
    f = await setup({
      judge: (kind) => (kind === "mention_needs_nothing" ? 0.1 : undefined),
      reply: (req) => (req.outputSchema ? NO_ROUTE : { chunks: ["ok"] }),
    });
    const gil = await agentOf("Gil", "gil", { inGeneral: true });
    const lia = await mutedOwner(f, "lia");
    const sent = await devWrites("@gil revisa o relatório de hoje.", [], f.general.id, lia.id);
    await drainOutbox(f.db, f.handlers);

    expect((await runsOf()).filter((r) => r.agentId === gil.id)).toEqual([]);
    expect(reachOf((await messageOf(sent.id))?.meta)).toEqual([
      { agentId: gil.id, handle: "gil", reason: "audience", userId: lia.id },
    ]);
    expect((await decisionOf(sent.id))?.reason).toContain("audience: @gil");
  });
});

const wakeSkipped = async () =>
  (await f.db.select().from(schema.messages)).filter(
    (m) => (m.meta.notice as { kind?: string } | undefined)?.kind === "wake_skipped",
  );

describe("an agent whose every message names an agent it can't reach", () => {
  test("hears it once and stops: the notice never starts a run of its own", async () => {
    f = await setup({
      judge: (kind) => (kind === "mention_needs_nothing" ? 0.1 : undefined),
      reply: (req) => (req.outputSchema ? NO_ROUTE : { chunks: ["Já deixei o recado com o @gil acima."] }),
    });
    const gil = await agentOf("Gil", "gil", { inGeneral: true });
    const lia = await mutedOwner(f, "lia");
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, lia.id, f.org.id, f.general.id, {
      body: "@dev prepara o resumo",
    });
    await drainOutbox(f.db, f.handlers);

    expect((await runsOf()).filter((r) => r.agentId === f.agent.id)).toHaveLength(1);
    expect((await runsOf()).filter((r) => r.agentId === gil.id)).toEqual([]);
    const told = await wakeSkipped();
    expect(told).toHaveLength(1);
    // The app's words under the message come from the cause.
    expect(told[0]?.meta.notice).toMatchObject({ refs: { agentHandles: "gil", reason: "audience" } });
  });

  test("no notice about the run's own work starts a run of its own once that run ended", async () => {
    f = await setup();
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev prepara o resumo",
    });
    const [run] = await runsOf();
    if (!run) throw new Error("no run");
    await f.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, run.id));
    for (const kind of SELF_REPORT_NOTICES) {
      const delivered = await f.db.transaction((tx) => deliverNoticeToRun(tx, run, { kind, text: "x" }));
      expect({ kind, runs: delivered.runs }).toEqual({ kind, runs: [] });
    }
    expect(await runsOf()).toHaveLength(1);
  });

  test("left unread in a run's inbox, it starts no run when that run ends; a person's message beside it does", async () => {
    f = await setup();
    const asked = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev prepara o resumo",
    });
    const [run] = await runsOf();
    if (!run) throw new Error("no run");
    await f.db.update(schema.agentRuns).set({ status: "running" }).where(eq(schema.agentRuns.id, run.id));
    const queueAll = async () => {
      for (const kind of SELF_REPORT_NOTICES)
        await f.db.transaction((tx) => deliverNoticeToRun(tx, run, { kind, text: "x" }));
    };
    await queueAll();
    expect((await runsOf())[0]?.pendingMessageIds).toHaveLength(SELF_REPORT_NOTICES.length);
    await f.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, run.id));
    expect(await releaseInbox(f.db, f.pubsub, run, { reason: "done" })).toBeNull();
    expect(await runsOf()).toHaveLength(1);
    expect((await runsOf())[0]?.pendingMessageIds).toEqual([]);

    await f.db.update(schema.agentRuns).set({ status: "running" }).where(eq(schema.agentRuns.id, run.id));
    const said = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      threadId: asked.threadId ?? undefined,
      author: { type: "person", userId: f.owner.id },
      body: "e manda em PDF",
    });
    await f.db
      .update(schema.agentRuns)
      .set({ pendingMessageIds: [said.id] })
      .where(eq(schema.agentRuns.id, run.id));
    await queueAll();
    await f.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, run.id));
    await releaseInbox(f.db, f.pubsub, run, { reason: "done" });
    expect((await runsOf()).filter((r) => r.id !== run.id).map((r) => r.triggerMessageId)).toEqual([said.id]);
  });

  test("named again in the same stretch, no second notice", async () => {
    f = await setup({ judge: (kind) => (kind === "mention_needs_nothing" ? 0.1 : undefined) });
    const gil = await agentOf("Gil", "gil", { inGeneral: true });
    const lia = await mutedOwner(f, "lia");
    const asked = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, lia.id, f.org.id, f.general.id, {
      body: "@dev prepara o resumo",
    });
    const [run] = await runsOf();
    if (!run) throw new Error("no run");
    for (const body of ["@gil revisa o relatório.", "@gil, o relatório está acima."]) {
      const said = await insertMessage(f.db, {
        orgId: f.org.id,
        channelId: f.general.id,
        threadId: asked.id,
        author: { type: "agent", agentId: f.agent.id, runId: run.id, hop: 1 },
        body,
      });
      await f.handlers["message.posted"]?.(
        { orgId: f.org.id, payload: { messageId: said.id } } as unknown as OutboxJob,
        { finalAttempt: false },
      );
    }
    const told = await wakeSkipped();
    expect(told).toHaveLength(1);
    // The live run reads it at its next step: nothing else starts.
    expect(await runsOf()).toHaveLength(1);
    const [live] = await runsOf();
    expect(live?.pendingMessageIds).toContain(told[0]?.id ?? "");
  });
});

describe("a member that takes consultations for the person behind an agent's message", () => {});

describe("a routine whose creator can't reach the agent it names", () => {
  test("its report says so, the agent's owner is told, and the decision is recorded", async () => {
    f = await setup({
      handOff: true,
      judge: (kind) => (kind === "mention_needs_nothing" ? 0.1 : undefined),
      reply: (req) => {
        if (req.outputSchema) return NO_ROUTE;
        if (isRoutine(req)) return { chunks: ["Relatório: o Gil precisa revisar o PR #42."] };
        return { chunks: ["@gil revisa o PR #42 hoje, por favor."] };
      },
    });
    const gil = await agentOf("Gil", "gil", { inGeneral: true });
    const bob = await addMember(f.db, f.org.id, "member", "bob");
    await f.db.update(schema.agents).set({ ownerUserId: bob.id }).where(eq(schema.agents.id, gil.id));
    const lia = await mutedOwner(f, "lia");
    const routine = await channelRoutine(
      f,
      {
        access: "act",
        report: "always",
        prompt: "Cobre o @gil sobre o PR #42.",
      },
      lia.id,
    );
    await runRoutineNow(routineDeps(f), lia.id, f.org.id, routine.id);
    await drainOutbox(f.db, f.handlers);

    expect((await runsOf()).filter((r) => r.agentId === gil.id)).toEqual([]);
    const said = (await messagesIn(f, f.general.id)).find((m) => m.body.startsWith("@gil"));
    if (!said) throw new Error("the report wasn't told");
    expect(reachOf(said.meta)).toEqual([
      {
        agentId: gil.id,
        handle: "gil",
        reason: "routine_creator_reach",
        userId: lia.id,
        routine: { id: routine.id, name: routine.name, creatorUserId: lia.id, access: "act" },
      },
    ]);
    expect((await decisionOf(said.id))?.reason).toContain("routine_creator_reach: @gil");
    const [told] = await notificationsOf(f, "agent_unreached");
    expect(told).toMatchObject({ userId: bob.id });
    expect(told?.source).toMatchObject({ agentId: gil.id, routineId: routine.id, messageId: said.id });
  });
});

describe("never silent, the edges", () => {
  test("an outside mention leaves the chime-in router its say: a member it picks still starts", async () => {
    f = await setup({
      askAgent: true,
      judge: (kind) => (kind === "mention_needs_nothing" ? 0.1 : undefined),
      reply: (req) => (req.outputSchema ? NO_ROUTE : { chunks: ["ok"] }),
    });
    await agentOf("Ivo", "ivo", { inGeneral: false });
    const ops = await agentOf("Ops", "ops", { inGeneral: true });
    const strategy: RouterStrategy = {
      name: "fixed",
      async decide(input) {
        return {
          agents: input.candidates.map((c) => ({ agentId: c.agentId, score: c.handle === "ops" ? 0.9 : 0 })),
          reason: "test",
        };
      },
    };
    const handlers = createJobHandlers({
      ...f.jobDeps,
      router: { enabled: true, model: "claude-haiku-5-5", strategy },
    });
    const sent = await devWrites("Deploy feito, @ivo pode conferir os logs?", ["ivo"]);
    await drainOutbox(f.db, handlers);

    expect((await runsOf()).some((r) => r.agentId === ops.id && r.triggerMessageId === sent.id)).toBe(true);
    expect(await f.db.select().from(schema.agentConsultations)).toEqual([]);
  });
});

describe("a routine's own tell_agent to an agent its creator can't reach", () => {
  test("the report shows the line, the agent's owner is told, and the decision is recorded", async () => {
    const hasResult = (req: ModelRequest) => JSON.stringify(req.messages.at(-1)?.content).includes("tool_result");
    f = await setup({
      askAgent: true,
      handOff: true,
      judge: (kind) => (kind === "mention_needs_nothing" ? 0.1 : undefined),
      reply: (req) => {
        if (req.outputSchema) return NO_ROUTE;
        if (isRoutine(req) && !hasResult(req))
          return {
            chunks: [],
            toolUses: [{ name: "tell_agent", input: { agent: "@gil", message: "Revise o PR #42." } }],
          };
        return { chunks: ["Relatório: não consegui chamar o Gil sobre o PR #42."] };
      },
    });
    const gil = await agentOf("Gil", "gil", { inGeneral: false });
    const bob = await addMember(f.db, f.org.id, "member", "bob");
    await f.db.update(schema.agents).set({ ownerUserId: bob.id }).where(eq(schema.agents.id, gil.id));
    const lia = await mutedOwner(f, "lia");
    const routine = await channelRoutine(
      f,
      { access: "act", report: "always", prompt: "Cobre o Gil sobre o PR #42." },
      lia.id,
    );
    await runRoutineNow(routineDeps(f), lia.id, f.org.id, routine.id);
    await drainOutbox(f.db, f.handlers);

    expect(await f.db.select().from(schema.agentConsultations)).toEqual([]);
    const all = await f.db.select().from(schema.messages);
    const said = all.find((m) => reachOf(m.meta).length > 0);
    if (!said) throw new Error("no line under the routine's message");
    expect(reachOf(said.meta)).toEqual([
      {
        agentId: gil.id,
        handle: "gil",
        reason: "routine_creator_reach",
        userId: lia.id,
        routine: { id: routine.id, name: routine.name, creatorUserId: lia.id, access: "act" },
      },
    ]);
    expect(all.filter((m) => reachOf(m.meta).length > 0)).toHaveLength(1);
    expect((await decisionOf(said.id))?.reason).toContain("routine_creator_reach: @gil");
    const told = await notificationsOf(f, "agent_unreached");
    expect(told.map((n) => n.userId)).toEqual([bob.id]);
    expect(told[0]?.source).toMatchObject({ agentId: gil.id, routineId: routine.id, userId: lia.id });
  });

  test("an agent with no owner: who manages agents hears it", async () => {
    f = await setup();
    const gil = await agentOf("Gil", "gil", { inGeneral: false });
    await f.db.update(schema.agents).set({ ownerUserId: null }).where(eq(schema.agents.id, gil.id));
    const bob = await addMember(f.db, f.org.id, "member", "bob");
    await notifyAgentUnreached(
      { db: f.db, pubsub: f.pubsub },
      {
        orgId: f.org.id,
        agentId: gil.id,
        routineId: crypto.randomUUID(),
        routineName: "Cobrança",
        creatorUserId: bob.id,
        channelId: f.general.id,
      },
    );
    expect((await notificationsOf(f, "agent_unreached")).map((n) => n.userId)).toEqual([f.owner.id]);
  });
});
