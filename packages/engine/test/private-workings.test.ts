import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { systemText } from "@dougbot/providers";
import {
  agentSkillByName,
  buildRunContext,
  createAgent,
  createContextToolSource,
  createFindAgentToolSource,
  drainOutbox,
  enabledSkills,
  getAgent,
  insertMessage,
  mayJoin,
  postPersonMessage,
  rulesForRun,
  saveSkill,
  setRonda,
  type ToolContext,
} from "../src";
import { jobSkills } from "../src/cli-session/lean";
import { retrieveForRun } from "../src/context/tools";
import { indexSource } from "../src/search";
import { WORKINGS_WITHHELD } from "../src/workings";
import { addMember, type Fixture, setup } from "./fixtures";
import { fire, minutesFromNow } from "./routine-fixtures";
import { storeAudience } from "./store-audience";
import { GOAL, INSTRUCTION, keep, MEMORY, ownedAgent } from "./workings-fixtures";

/**
 * What an agent's owner kept private never reaches work done for someone it was kept from
 * (docs/adr/doug-0201-agents-answer-the-whole-team.md §3): not the prompt, the memory, a search, a rule or a skill.
 */

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const askedBy = async (userId: string, over: Partial<typeof schema.agentRuns.$inferInsert> = {}) => {
  const trigger = await insertMessage(f.db, {
    orgId: f.org.id,
    channelId: f.general.id,
    author: { type: "person", userId },
    body: "@dev what were you asked to do?",
  });
  const [run] = await f.db
    .insert(schema.agentRuns)
    .values({
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      threadRootId: trigger.id,
      triggerMessageId: trigger.id,
      trigger: "mention",
      hop: 1,
      status: "running",
      ...over,
    })
    .returning();
  if (!run) throw new Error("no run");
  return { run, trigger };
};

async function promptFor(userId: string, options: { answerCompact?: boolean } = {}) {
  const { run, trigger } = await askedBy(userId);
  const agent = await getAgent(f.db, f.org.id, f.agent.id);
  if (!agent) throw new Error("no agent");
  return systemText((await buildRunContext(f.db, run, agent, { maxMessages: 30, trigger, ...options })).system);
}

async function callerOf(userId: string) {
  const { run, trigger } = await askedBy(userId);
  const ctx: ToolContext = {
    db: f.db,
    orgId: f.org.id,
    agentId: f.agent.id,
    runId: run.id,
    channelId: f.general.id,
    threadRootId: trigger.id,
    triggerMessageId: trigger.id,
  };
  const tools = await createContextToolSource(f.context).tools(ctx);
  return async (name: string, input: Record<string, unknown>) => {
    const tool = tools.find((t) => t.name === name);
    if (!tool) throw new Error(`no ${name}`);
    return (await tool.execute(input, ctx)).content;
  };
}

const memoryFor = async (userId: string) =>
  (
    await retrieveForRun(f.context, {
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      text: "what do you keep about the calendar?",
      personIds: [userId],
      runId: (await askedBy(userId)).run.id,
    })
  ).text;

test("01ff7afdbd: only the asker or a person with access can join a private run across every audience", async () => {
  f = await setup();
  const { bia } = await ownedAgent(f);
  const admin = await addMember(f.db, f.org.id, "admin", "Caio");
  const people = [f.owner, bia, admin];
  const cases = await Promise.all(people.map(({ id }) => askedBy(id)));
  for (const mode of ["owner", "people", "everyone"] as const) {
    for (const included of [false, true]) {
      await storeAudience(f.db, f.agent.id, { mode, userIds: included ? [bia.id] : [] });
      for (const { run, trigger: ask } of cases) {
        for (const { trigger } of cases) {
          const expected =
            trigger.authorUserId !== bia.id ||
            ask.authorUserId === bia.id ||
            mode === "everyone" ||
            (mode === "people" && included);
          expect(await mayJoin(f.db, trigger, run.id)).toBe(expected);
          const { orgId, channelId, id } = trigger;
          expect(await mayJoin(f.db, { orgId, channelId, id }, run.id)).toBe(expected);
        }
      }
    }
  }
});

test("a missing or mismatched message or run cannot confer access to a private turn", async () => {
  f = await setup();
  await ownedAgent(f);
  const { run, trigger } = await askedBy(f.owner.id);
  expect(await mayJoin(f.db, trigger, run.id)).toBe(true);
  for (const mismatched of [
    { ...trigger, id: crypto.randomUUID() },
    { ...trigger, orgId: crypto.randomUUID() },
    { ...trigger, channelId: crypto.randomUUID() },
    { ...trigger, createdAt: new Date(trigger.createdAt.getTime() + 1) },
  ]) {
    expect(await mayJoin(f.db, mismatched, run.id)).toBe(false);
  }
  expect(await mayJoin(f.db, trigger, crypto.randomUUID())).toBe(false);
});

describe("the prompt", () => {
  for (const answerCompact of [false, true]) {
    test(`${answerCompact ? "compact" : "whole"}: the owner's instructions and goal only for whom they are open`, async () => {
      f = await setup();
      const { bia } = await ownedAgent(f);
      const teammate = await promptFor(bia.id, { answerCompact });
      expect(teammate).not.toContain(INSTRUCTION);
      expect(teammate).not.toContain(GOAL);
      expect(teammate).toContain(WORKINGS_WITHHELD);
      expect(teammate).toContain("You are Dev (@dev)");

      const owner = await promptFor(f.owner.id, { answerCompact });
      expect(owner).toContain(INSTRUCTION);
      expect(owner).toContain(GOAL);
      expect(owner).not.toContain(WORKINGS_WITHHELD);
    });
  }

  test("open for an administrator, a named editor, someone its owner let in and an agent nobody owns", async () => {
    f = await setup();
    const { bia } = await ownedAgent(f);
    const admin = await addMember(f.db, f.org.id, "admin", "Caio");
    expect(await promptFor(admin.id)).toContain(INSTRUCTION);

    const set = async (over: Partial<typeof schema.agents.$inferInsert>) => {
      await f.db.update(schema.agents).set(over).where(eq(schema.agents.id, f.agent.id));
      // Clears the agents' cache too.
      await storeAudience(f.db, f.agent.id, { mode: "owner" });
    };
    await set({ editorUserIds: [bia.id] });
    expect(await promptFor(bia.id)).toContain(INSTRUCTION);
    await set({ editorUserIds: [] });
    expect(await promptFor(bia.id)).not.toContain(INSTRUCTION);
    await storeAudience(f.db, f.agent.id, { mode: "people", userIds: [bia.id] });
    expect(await promptFor(bia.id)).toContain(INSTRUCTION);
    await storeAudience(f.db, f.agent.id, { mode: "everyone" });
    expect(await promptFor(bia.id)).toContain(INSTRUCTION);
    await set({ ownerUserId: null });
    expect(await promptFor(bia.id)).toContain(INSTRUCTION);
  });

  test("a teammate who asks through another agent is the one behind the run", async () => {
    f = await setup();
    const { agent, bia } = await ownedAgent(f);
    const asking = await askedBy(bia.id);
    const relayed = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "agent", agentId: f.agent.id, runId: asking.run.id, hop: 1 },
      body: "@dev what were you asked to do?",
    });
    const { run } = await askedBy(f.owner.id, { triggerMessageId: relayed.id, threadRootId: relayed.id });
    const built = await buildRunContext(f.db, run, agent, { maxMessages: 30, trigger: relayed });
    expect(systemText(built.system)).not.toContain(INSTRUCTION);
  });
});

describe("memory", () => {
  test("what the agent keeps stays out; the team's and the person's own come in", async () => {
    f = await setup();
    const { bia } = await ownedAgent(f);
    await keep(f, `The calendar of the owner: ${MEMORY}.`);
    await keep(f, "The calendar of the team: TEAM-FACT.", { agentId: null, scopeType: "org", scopeId: null });
    await keep(f, "Calendar answers in one line: BIAS-OWN.", {
      kind: "preference",
      scopeType: "person",
      scopeId: bia.id,
      createdById: bia.id,
    });
    const teammate = await memoryFor(bia.id);
    expect(teammate).not.toContain(MEMORY);
    expect(teammate).toContain("TEAM-FACT");
    expect(teammate).toContain("BIAS-OWN");
    const owner = await memoryFor(f.owner.id);
    expect(owner).toContain(MEMORY);
    expect(owner).not.toContain("BIAS-OWN");
  });

  test("search_context, expand and forget never reach it by word or by id", async () => {
    f = await setup();
    const { bia } = await ownedAgent(f);
    const id = await keep(f, `Calendar of the owner: ${MEMORY}.`);
    await indexSource(f.context, { orgId: f.org.id, kind: "context_item", sourceId: id });
    const theirs = await callerOf(bia.id);
    expect(await theirs("search_context", { query: "calendar owner" })).not.toContain(MEMORY);
    expect(await theirs("search_context", { query: MEMORY, kinds: ["context_item"] })).not.toContain(
      "Calendar of the owner",
    );
    expect(await theirs("expand", { item_id: id })).not.toContain(MEMORY);
    expect(await theirs("forget", { item_id: id })).toContain("Not found");
    const [kept] = await f.db.select().from(schema.contextItems).where(eq(schema.contextItems.id, id));
    expect(kept?.status).toBe("active");

    const own = await callerOf(f.owner.id);
    expect(await own("search_context", { query: "calendar owner" })).toContain(MEMORY);
    expect(await own("expand", { item_id: id })).toContain(MEMORY);
  });

  test("a ronda kept by someone else reads the team's open work, not the owner's", async () => {
    f = await setup();
    // Bia's ronda from when the agent was hers.
    const { bia } = await ownedAgent(f);
    await f.db.update(schema.agents).set({ ownerUserId: bia.id }).where(eq(schema.agents.id, f.agent.id));
    await storeAudience(f.db, f.agent.id, { mode: "owner" });
    const { routineId } = await setRonda(
      { db: f.db, pubsub: f.pubsub },
      bia.id,
      f.org.id,
      f.agent.id,
      "hourly",
      "UTC",
      undefined,
      { level: "active" },
    );
    await keep(f, `Waiting on the owner's contract: ${MEMORY}.`, { kind: "open_question" });
    await keep(f, "Waiting on the team's venue: TEAM-OPEN.", {
      kind: "open_question",
      agentId: null,
      scopeType: "org",
      scopeId: null,
    });
    const before = await fire(f, routineId ?? "", minutesFromNow(-3));
    expect(before.event?.commitments).toContain(MEMORY);
    await drainOutbox(f.db, f.handlers);

    await f.db.update(schema.agents).set({ ownerUserId: f.owner.id }).where(eq(schema.agents.id, f.agent.id));
    await storeAudience(f.db, f.agent.id, { mode: "owner" });
    const after = await fire(f, routineId ?? "", minutesFromNow(-1));
    expect(JSON.stringify(after.event ?? {})).not.toContain(MEMORY);
    expect(after.event?.commitments ?? "TEAM-OPEN").toContain("TEAM-OPEN");
  });
});

describe("rules and skills", () => {
  test("a rule its owner gave is read for whom the workings are open; a person's own holds for them", async () => {
    f = await setup();
    const { agent, bia } = await ownedAgent(f);
    const rule = (by: string, content: string) => keep(f, content, { kind: "rule", createdById: by });
    await rule(f.owner.id, "Never quote a price: OWNERS-RULE.");
    await rule(bia.id, "Answer in one line: BIAS-RULE.");
    const textFor = async (userId: string) => (await rulesForRun(f.db, (await askedBy(userId)).run, agent)).text;
    const teammate = await textFor(bia.id);
    expect(teammate).not.toContain("OWNERS-RULE");
    expect(teammate).toContain("BIAS-RULE");
    expect(await textFor(f.owner.id)).toContain("OWNERS-RULE");
    await storeAudience(f.db, f.agent.id, { mode: "everyone" });
    const open = await getAgent(f.db, f.org.id, f.agent.id);
    if (!open) throw new Error("no agent");
    expect((await rulesForRun(f.db, (await askedBy(bia.id)).run, open)).text).toContain("OWNERS-RULE");
  });

  test("a skill the agent wrote stays out; a team skill stays in", async () => {
    f = await setup();
    const { bia } = await ownedAgent(f);
    for (const name of ["team-briefing", "owners-way"]) {
      const saved = await saveSkill({ db: f.db, blobs: f.artifactDeps.blobs }, f.owner.id, f.org.id, {
        name,
        description: `The ${name}.`,
        body: "1. Write short.",
        metadata: {},
        source: "manual",
      });
      await f.db
        .insert(schema.agentSkills)
        .values({ orgId: f.org.id, agentId: f.agent.id, skillId: saved.id, enabled: true })
        .onConflictDoNothing();
      if (name === "owners-way")
        await f.db.update(schema.skills).set({ ownerAgentId: f.agent.id }).where(eq(schema.skills.id, saved.id));
    }
    const runFor = async (userId: string) => (await askedBy(userId)).run.id;
    const namesFor = async (userId: string) =>
      (await enabledSkills(f.db, f.org.id, f.agent.id, await runFor(userId))).map((s) => s.name).sort();
    expect(await namesFor(bia.id)).toEqual(["team-briefing"]);
    expect(await namesFor(f.owner.id)).toEqual(["owners-way", "team-briefing"]);
    expect((await agentSkillByName(f.db, f.org.id, f.agent.id, "owners-way", await runFor(bia.id))) ?? null).toBeNull();
    // A CLI session's own list, with no run to look the person up by.
    const slugs = async (withheldFrom?: { personId: string | null }) =>
      (await jobSkills(f.db, f.org.id, f.agent.id, withheldFrom)).map((s) => s.slug).sort();
    expect(await slugs({ personId: bia.id })).toEqual(["team-briefing"]);
    expect(await slugs()).toEqual(["owners-way", "team-briefing"]);
  });
});

test("a message into the owner's run at work gets a run of its own; the owner's goes into theirs", async () => {
  f = await setup();
  const { bia } = await ownedAgent(f);
  const { run, trigger } = await askedBy(f.owner.id);
  const say = (userId: string, body: string) =>
    postPersonMessage({ db: f.db, pubsub: f.pubsub }, userId, f.org.id, f.general.id, { body, threadId: trigger.id });
  const runs = () => f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.agentId, f.agent.id));

  const own = await say(f.owner.id, "@dev and Friday?");
  expect(await runs()).toHaveLength(1);
  expect((await runs())[0]?.pendingMessageIds).toContain(own.id);

  const asked = await say(bia.id, "@dev and for me?");
  const all = await runs();
  expect(all).toHaveLength(2);
  expect(all.find((r) => r.id === run.id)?.pendingMessageIds).not.toContain(asked.id);
  expect(all.find((r) => r.id !== run.id)?.triggerMessageId).toBe(asked.id);
});

test("a message into the run at work goes on joining it where nothing is kept from its author", async () => {
  f = await setup();
  const { bia } = await ownedAgent(f);
  await storeAudience(f.db, f.agent.id, { mode: "everyone" });
  const { run, trigger } = await askedBy(f.owner.id);
  const asked = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, bia.id, f.org.id, f.general.id, {
    body: "@dev and for me?",
    threadId: trigger.id,
  });
  const runs = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.agentId, f.agent.id));
  expect(runs.map((r) => r.id)).toEqual([run.id]);
  expect(runs[0]?.pendingMessageIds).toContain(asked.id);
});

test("find_agent says what an agent was told only to whom it is open", async () => {
  f = await setup();
  const { bia } = await ownedAgent(f);
  const asking = await createAgent(
    f.db,
    f.owner.id,
    f.org.id,
    { name: "Guia", handle: "guia", role: "Guide", instructions: "Answer.", credentialId: f.credential.id },
    { model: "claude-sonnet-5-5" },
  );
  const found = async (userId: string) => {
    const { run, trigger } = await askedBy(userId, { agentId: asking.id });
    const ctx: ToolContext = {
      db: f.db,
      orgId: f.org.id,
      agentId: asking.id,
      runId: run.id,
      channelId: f.general.id,
      threadRootId: trigger.id,
      triggerMessageId: trigger.id,
    };
    const tool = (await createFindAgentToolSource().tools(ctx)).find((t) => t.name === "find_agent");
    return (await tool?.execute({}, ctx))?.content;
  };
  expect(await found(bia.id)).toContain("@dev");
  expect(await found(bia.id)).not.toContain(INSTRUCTION);
  expect(await found(f.owner.id)).toContain(INSTRUCTION);
});
