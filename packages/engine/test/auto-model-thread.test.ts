import { afterEach, describe, expect, test } from "bun:test";
import { asc, eq, schema } from "@dougbot/db";
import { AUTO_MODEL } from "@dougbot/providers";
import { chooseAutoModel, createJobHandlers, drainOutbox, type Judge, postPersonMessage, updateAgent } from "../src";
import * as autoModel from "../src/auto-model";
import { type Fixture, setup } from "./fixtures";

/**
 * "Automático" picks a model per run, and another model reads nothing of the thread's prompt cache. While the
 * thread's previous model is still warm, a run keeps it unless the difference is clear.
 */

const MIN = 60_000;
const NOW = Date.parse("2026-12-17T12:00:00Z");

/** A judge that answers the tier with a probability (a calibrated one), and the effort. */
const judgeSays = (tier: string, p: number, effort = "medium"): Judge =>
  ({
    async ask() {
      return {
        tier: { choice: tier, probabilities: { [tier]: p } },
        effort: { choice: effort, probabilities: { [effort]: 1 } },
      };
    },
  }) as unknown as Judge;

const failingJudge = {
  async ask() {
    throw new Error("judge down");
  },
} as unknown as Judge;

const input = {
  orgId: "o",
  agent: { name: "Ada", role: "Developer", instructions: "" },
  message: "e agora, ajusta também o teste do módulo de cobrança",
  recent: ["person: refatora o módulo de cobrança"],
  routine: false,
  mission: false,
  computer: false,
  tools: false,
  now: NOW,
  cacheTtl: "1h" as const,
};

/** The thread's run before, on Claude's API: its cache lives an hour. */
const opusBefore = (ago: number) => ({
  tier: "large" as const,
  effort: "high" as const,
  apiModel: "claude-opus-5-6",
  at: NOW - ago,
});

describe("chooseAutoModel in the same thread", () => {
  test("a slightly different message within the cache's life keeps the thread's model", async () => {
    const choice = await chooseAutoModel(judgeSays("medium", 0.6), { ...input, previous: opusBefore(10 * MIN) });
    expect(choice).toMatchObject({ tier: "large", held: "medium", effort: "medium", source: "judge" });
    expect(choice.reason).toContain("Kept the thread's large tier");
  });

  test("one tier up the judge isn't sure of keeps it too; one it is sure of changes", async () => {
    const before = { tier: "medium" as const, apiModel: "claude-sonnet-5-6", at: NOW - 3 * MIN };
    expect(await chooseAutoModel(judgeSays("large", 0.6), { ...input, previous: before })).toMatchObject({
      tier: "medium",
      held: "large",
    });
    const sure = await chooseAutoModel(judgeSays("large", 0.9), { ...input, previous: before });
    expect(sure.tier).toBe("large");
    expect(sure.held).toBeUndefined();
  });

  test("a clear change of difficulty (two tiers) changes the model", async () => {
    const choice = await chooseAutoModel(judgeSays("small", 0.55), { ...input, previous: opusBefore(10 * MIN) });
    expect(choice.tier).toBe("small");
    expect(choice.held).toBeUndefined();
  });

  test("a cache that expired changes it", async () => {
    // Claude's API keeps the prefix an hour (`cacheTtl: "1h"`).
    expect((await chooseAutoModel(judgeSays("medium", 0.6), { ...input, previous: opusBefore(61 * MIN) })).tier).toBe(
      "medium",
    );
    // Where only 5 minutes were asked for, so is it held.
    expect(
      (
        await chooseAutoModel(judgeSays("medium", 0.6), {
          ...input,
          cacheTtl: undefined,
          previous: opusBefore(6 * MIN),
        })
      ).tier,
    ).toBe("medium");
    // OpenAI's lives 30 minutes.
    const gpt = { tier: "large" as const, apiModel: "gpt-6.2-sol", at: NOW - 31 * MIN };
    expect((await chooseAutoModel(judgeSays("medium", 0.6), { ...input, previous: gpt })).tier).toBe("medium");
    expect(
      (await chooseAutoModel(judgeSays("medium", 0.6), { ...input, previous: { ...gpt, at: NOW - 29 * MIN } })).tier,
    ).toBe("large");
  });

  test("a judge that failed keeps the thread's tier and effort instead of medium/medium", async () => {
    const choice = await chooseAutoModel(failingJudge, { ...input, previous: opusBefore(2 * MIN) });
    expect(choice).toMatchObject({ tier: "large", effort: "high", source: "error", held: "medium" });
  });

  test("the floor still holds over a kept tier", async () => {
    const before = { tier: "small" as const, apiModel: "claude-haiku-5-5", at: NOW - 2 * MIN };
    const choice = await chooseAutoModel(judgeSays("medium", 0.5), {
      ...input,
      tools: true,
      floor: "medium",
      previous: before,
    });
    expect(choice.tier).toBe("medium");
  });

  test("no previous run: the judge's pick, as before", async () => {
    expect((await chooseAutoModel(judgeSays("medium", 0.6), input)).tier).toBe("medium");
  });
});

describe("the thread's pick read back", () => {
  test("from a previous run's transcript record", () => {
    const at = new Date(NOW);
    expect(autoModel.threadAutoPick({ tier: "large", effort: "high", apiModel: "claude-opus-5-6" }, at)).toEqual({
      tier: "large",
      effort: "high",
      apiModel: "claude-opus-5-6",
      at: NOW,
    });
    expect(autoModel.threadAutoPick({ tier: "huge" }, at)).toBeNull();
    expect(autoModel.threadAutoPick(null, at)).toBeNull();
  });

  test("small talk after everyday work in a warm thread keeps the model; after hard work it changes", () => {
    const at = { now: NOW };
    const medium = { tier: "medium" as const, apiModel: "claude-sonnet-5-6", at: NOW - MIN };
    expect(autoModel.stickyChoice(autoModel.SMALL_TALK_CHOICE, medium, at).tier).toBe("medium");
    expect(autoModel.stickyChoice(autoModel.SMALL_TALK_CHOICE, opusBefore(MIN), at).tier).toBe("small");
  });

  test("work following a greeting keeps a warm larger model, with at least normal effort", () => {
    const choice = autoModel.fallbackChoice("burst");
    const previous = opusBefore(MIN);
    const at = { now: NOW };
    expect(autoModel.stickyChoice(choice, previous, at)).toMatchObject({ tier: "large", effort: "high" });
    expect(autoModel.stickyChoice(choice, { ...previous, effort: "low" }, at)).toMatchObject({
      tier: "large",
      effort: "medium",
    });
    expect(autoModel.stickyChoice(choice, { ...previous, tier: "small" }, at)).toEqual(choice);
    expect(autoModel.stickyChoice(choice, opusBefore(61 * MIN), at)).toEqual(choice);
  });

  test("a quick answer keeps its own model in a warm thread, whatever the thread thought with", () => {
    const at = { now: NOW, cacheTtl: "1h" as const };
    const medium = { tier: "medium" as const, apiModel: "claude-sonnet-5-6", at: NOW - MIN };
    expect(autoModel.stickyChoice(autoModel.ANSWER_FAST_CHOICE, medium, at)).toEqual(autoModel.ANSWER_FAST_CHOICE);
    expect(autoModel.stickyChoice(autoModel.ANSWER_FAST_CHOICE, opusBefore(MIN), at)).toEqual(
      autoModel.ANSWER_FAST_CHOICE,
    );
  });

  test("a quick answer and small talk are never the thread's pick; small talk held to it is, without its effort", () => {
    const at = new Date(NOW);
    expect(autoModel.threadAutoPick(autoModel.ANSWER_FAST_CHOICE, at)).toBeNull();
    expect(autoModel.threadAutoPick(autoModel.SMALL_TALK_CHOICE, at)).toBeNull();
    const held = { ...autoModel.SMALL_TALK_CHOICE, tier: "medium", held: "small", apiModel: "claude-sonnet-5-6" };
    expect(autoModel.threadAutoPick(held, at)).toEqual({ tier: "medium", apiModel: "claude-sonnet-5-6", at: NOW });
  });
});

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

test("engine: the next run in the same place keeps the model while its cache is warm, and says so", async () => {
  const tier = { current: "large" };
  f = await setup({
    judge: (kind, id) => (kind === "auto_model" ? (id === "tier" ? tier.current : "high") : undefined),
    reply: () => ({ chunks: ["ok"] }),
  });
  await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { model: AUTO_MODEL });
  await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
    body: "@dev refatora o módulo de cobrança",
  });
  await drainOutbox(f.db, f.handlers);
  expect(f.provider.calls.at(-1)?.request.model).toBe("claude-opus-5-6");

  // The judge would pick one tier down for the follow-up: the thread's model stays.
  tier.current = "medium";
  await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
    body: "@dev e ajusta o teste também",
  });
  await drainOutbox(f.db, f.handlers);
  expect(f.provider.calls.at(-1)?.request.model).toBe("claude-opus-5-6");
  const steps = await f.db
    .select({ data: schema.agentRunSteps.data })
    .from(schema.agentRunSteps)
    .where(eq(schema.agentRunSteps.kind, "context"))
    .orderBy(asc(schema.agentRunSteps.createdAt));
  const picks = steps.flatMap((s) => (s.data.autoModel ? [s.data.autoModel] : []));
  expect(picks.at(-1)).toMatchObject({ tier: "large", held: "medium", model: "claude-opus-5-6" });

  // The previous run ended more than an hour ago: its cache is gone, the run's own pick stands.
  await f.db
    .update(schema.agentRuns)
    .set({ finishedAt: new Date(Date.now() - 2 * 60 * MIN), updatedAt: new Date(Date.now() - 2 * 60 * MIN) });
  await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
    body: "@dev e o changelog?",
  });
  await drainOutbox(f.db, f.handlers);
  expect(f.provider.calls.at(-1)?.request.model).toBe("claude-sonnet-5-6");
});

test("engine: a quick answer in between runs on the small model at once and leaves the thread's model in place", async () => {
  const tier = { current: "large" };
  f = await setup({
    judge: (kind, id) => (kind === "auto_model" ? (id === "tier" ? tier.current : "high") : undefined),
    reply: () => ({ chunks: ["ok"] }),
  });
  await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { model: AUTO_MODEL });
  const handlers = createJobHandlers({ ...f.jobDeps, toolsOnDemand: true });
  const say = async (body: string) => {
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, { body });
    await drainOutbox(f.db, handlers);
    return f.provider.calls.at(-1)?.request.model;
  };
  expect(await say("@dev refatora o módulo de cobrança")).toBe("claude-opus-5-6");
  expect(await say("@dev qual é a capital da França?")).toBe("claude-haiku-5-5");
  tier.current = "medium";
  expect(await say("@dev refatora o teste também")).toBe("claude-opus-5-6");
});

test("engine: a new session picks its own model, with nothing of the one before to keep", async () => {
  const tier = { current: "large" };
  f = await setup({
    judge: (kind, id) => (kind === "auto_model" ? (id === "tier" ? tier.current : "high") : undefined),
    reply: () => ({ chunks: ["ok"] }),
  });
  await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { model: AUTO_MODEL });
  const say = async (body: string) => {
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, { body });
    await drainOutbox(f.db, f.handlers);
    return f.provider.calls.at(-1)?.request.model;
  };
  expect(await say("@dev refatora o módulo de cobrança")).toBe("claude-opus-5-6");
  await f.db
    .insert(schema.conversationSessions)
    .values({ id: crypto.randomUUID(), orgId: f.org.id, channelId: f.general.id, startedBy: f.owner.id });
  tier.current = "medium";
  expect(await say("@dev e ajusta o teste também")).toBe("claude-sonnet-5-6");
});
