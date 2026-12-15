import { afterEach, describe, expect, test } from "bun:test";
import { and, eq, schema } from "@dougbot/db";
import {
  createChatToolSource,
  createScheduleToolSource,
  createToolGateway,
  drainOutbox,
  fireDueRoutines,
  type InvokeResult,
  insertMessage,
  onceConditionMet,
  type ToolContext,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";

/**
 * A message that cancels itself ("se a Bia não mandar o cartaz até 17h, cobra ela"): the person confirms its words and
 * time first, and right before it goes the conversation is read again; already answered, nothing is sent.
 */

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

let seq = 0;
function answered(result: InvokeResult) {
  if (result.type !== "result") throw new Error(`expected a result, got ${JSON.stringify(result)}`);
  return result.output;
}
const gatewayOf = (fx: Fixture) =>
  createToolGateway({
    sources: [
      createScheduleToolSource({ pubsub: fx.pubsub, context: fx.context }),
      createChatToolSource({ pubsub: fx.pubsub, artifacts: fx.artifactDeps }),
    ],
  });
const call = async (fx: Fixture, ctx: ToolContext, input: object) =>
  answered(
    await gatewayOf(fx).invoke(ctx, {
      toolUseId: `call-${++seq}`,
      name: "schedule_once",
      input: input as Record<string, unknown>,
    }),
  );

async function personRun(fx: Fixture): Promise<ToolContext> {
  const msg = await insertMessage(fx.db, {
    orgId: fx.org.id,
    channelId: fx.general.id,
    author: { type: "person", userId: fx.owner.id },
    body: "@dev se a Bia não mandar o cartaz até 17h, cobra ela",
  });
  const [run] = await fx.db
    .insert(schema.agentRuns)
    .values({
      orgId: fx.org.id,
      agentId: fx.agent.id,
      channelId: fx.general.id,
      threadRootId: msg.id,
      triggerMessageId: msg.id,
      trigger: "mention",
      hop: 1,
      status: "running",
    })
    .returning();
  if (!run) throw new Error("no run");
  return {
    db: fx.db,
    orgId: fx.org.id,
    agentId: fx.agent.id,
    runId: run.id,
    channelId: fx.general.id,
    threadRootId: msg.id,
    triggerMessageId: msg.id,
  };
}

const routineRow = async (id: string) =>
  (await f.db.select().from(schema.routines).where(eq(schema.routines.id, id)))[0];

async function dmWith(userId: string) {
  const rows = await f.db
    .select({ id: schema.channels.id })
    .from(schema.channels)
    .innerJoin(schema.channelMembers, eq(schema.channelMembers.channelId, schema.channels.id))
    .where(and(eq(schema.channels.kind, "dm"), eq(schema.channelMembers.userId, userId)));
  return rows[0]?.id ?? null;
}

const inTwoHours = () => new Date(Date.now() + 2 * 3600_000).toISOString();

async function scheduled(fx: Fixture, bia: { id: string }, waitsFor: "reply" | "file") {
  const ctx = await personRun(fx);
  const input = {
    title: "Cobrar o cartaz",
    at: inTwoHours(),
    message: "Oi Bia, o cartaz chega até as 17h?",
    recipient: { kind: "dm", user: bia.id },
    cancel_if: { user: bia.id, waits_for: waitsFor },
  };
  const preview = await call(fx, ctx, input);
  expect(preview.isError).toBeFalsy();
  // Nothing is set before the person confirms the words and the time.
  expect(preview.content).toContain("Not scheduled yet");
  expect(preview.content).toContain("Oi Bia, o cartaz chega até as 17h?");
  expect(await fx.db.select().from(schema.routines)).toEqual([]);
  // `confirmed` from the model alone, with no yes from the person since it was shown: still nothing.
  const claimed = await call(fx, ctx, { ...input, confirmed: true });
  expect(claimed.content).toContain("hasn't said yes");
  expect(await fx.db.select().from(schema.routines)).toEqual([]);
  await insertMessage(fx.db, {
    orgId: fx.org.id,
    channelId: fx.general.id,
    threadId: null,
    author: { type: "person", userId: fx.owner.id },
    body: "não, espera",
  });
  const denied = await call(fx, ctx, { ...input, confirmed: true });
  expect(denied.content).toContain("Not scheduled yet");
  expect(await fx.db.select().from(schema.routines)).toEqual([]);
  // The person says yes in the conversation.
  await insertMessage(fx.db, {
    orgId: fx.org.id,
    channelId: fx.general.id,
    threadId: null,
    author: { type: "person", userId: fx.owner.id },
    body: "sim, pode agendar",
  });
  const out = await call(fx, ctx, { ...input, confirmed: true });
  expect(out.isError).toBeFalsy();
  expect(out.content).toContain("cancels itself");
  const id = (out.data as { routine: { id: string } }).routine.id;
  // The yes is spent: the same words again ask again.
  const again = await call(fx, ctx, { ...input, confirmed: true });
  expect(again.content).toContain("Not scheduled yet");
  return id;
}

describe("a one-off that cancels itself", () => {
  test("Bia sent the poster before the time: nothing goes and the task ends", async () => {
    f = await setup();
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    const id = await scheduled(f, bia, "file");
    const row = await routineRow(id);
    expect(row?.target).toMatchObject({ cancelIf: { userId: bia.id, waitFor: "file" } });

    // A plain answer doesn't settle a wait for a file.
    await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: bia.id },
      body: "já vai",
    });
    const cancelIf = { userId: bia.id, waitFor: "file" as const, since: new Date(0).toISOString() };
    const base = { orgId: f.org.id, agentId: f.agent.id, channelId: f.general.id };
    expect(await onceConditionMet(f.db, { ...base, cancelIf })).toBe(false);

    await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: bia.id },
      body: "",
      meta: { artifacts: [{ id: crypto.randomUUID(), title: "cartaz.png" }] },
    });
    expect(await onceConditionMet(f.db, { ...base, cancelIf })).toBe(true);

    await fireDueRoutines({ db: f.db, pubsub: f.pubsub, context: f.context }, row?.nextRunAt as Date);
    await drainOutbox(f.db, f.handlers);
    expect(await dmWith(bia.id)).toBeNull();
    const [ran] = await f.db.select().from(schema.routineRuns).where(eq(schema.routineRuns.routineId, id));
    expect(ran).toMatchObject({ code: "once_condition_met" });
    expect(await routineRow(id)).toMatchObject({ active: false, nextRunAt: null });
  });

  test("no answer by then: the nudge goes word for word", async () => {
    f = await setup();
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    const id = await scheduled(f, bia, "reply");
    // Someone else talking doesn't count.
    await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "e aí, Bia?",
    });
    await fireDueRoutines(
      { db: f.db, pubsub: f.pubsub, context: f.context },
      (await routineRow(id))?.nextRunAt as Date,
    );
    await drainOutbox(f.db, f.handlers);
    const dm = await dmWith(bia.id);
    const sent = (await f.db.select().from(schema.messages)).filter((m) => m.channelId === dm);
    expect(sent.map((m) => m.body)).toEqual(["Oi Bia, o cartaz chega até as 17h?"]);
  });

  test("an answer before it was set up doesn't count", async () => {
    f = await setup();
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: bia.id },
      body: "mando depois",
    });
    const cancelIf = { userId: bia.id, waitFor: "reply" as const, since: new Date(Date.now() + 1000).toISOString() };
    expect(
      await onceConditionMet(f.db, { orgId: f.org.id, agentId: f.agent.id, channelId: f.general.id, cancelIf }),
    ).toBe(false);
  });
});
