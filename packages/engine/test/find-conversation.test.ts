import { afterEach, describe, expect, test } from "bun:test";
import { and, eq, schema } from "@dougbot/db";
import {
  commentIssue,
  createChannel,
  createContextToolSource,
  createHistoryToolSource,
  createIssue,
  createIssueToolSource,
  createToolGateway,
  ensureRightHand,
  executeToolForRun,
  insertMessage,
  issueFromMessage,
  openPersonAgentDm,
  RIGHT_HAND,
  type ToolContext,
} from "../src";
import { openRoutineRoom } from "../src/routine-room";
import { addMember, type Fixture, setup } from "./fixtures";
import { pairMachine } from "./machine-fixtures";

// `read_conversation` finds the conversation an agent means (docs/adr/0138-message-links.md, addendum of 2026-12-24):
// a task's, a person's, one written another way; and one that isn't there is answered with the ones that are.

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const say = (channelId: string, body: string, over: { userId?: string; agentId?: string; threadId?: string } = {}) =>
  insertMessage(f.db, {
    orgId: f.org.id,
    channelId,
    author: over.agentId
      ? { type: "agent", agentId: over.agentId, runId: null, hop: 0, stretchId: null }
      : { type: "person", userId: over.userId ?? f.owner.id },
    body,
    threadId: over.threadId ?? null,
  });

/** A run of `agentId` (the workspace's @dev when left out) on `triggerId`. */
async function runOn(channelId: string, triggerId: string, agentId = f.agent.id, background = false) {
  const [run] = await f.db
    .insert(schema.agentRuns)
    .values({
      orgId: f.org.id,
      agentId,
      channelId,
      threadRootId: triggerId,
      triggerMessageId: triggerId,
      trigger: "mention",
      hop: 1,
      status: "running",
      background,
    })
    .returning();
  if (!run) throw new Error("no run");
  const place = { channelId, threadRootId: triggerId, triggerMessageId: triggerId };
  return { db: f.db, orgId: f.org.id, agentId, runId: run.id, ...place } satisfies ToolContext;
}
const asked = async (channelId: string, body: string, userId = f.owner.id) =>
  runOn(channelId, (await say(channelId, body, { userId })).id);

/** A call through the Tool Gateway, as every brain makes it. */
async function use(ctx: ToolContext, name: string, input: Record<string, unknown>) {
  const sources = [
    createContextToolSource(f.context),
    createHistoryToolSource(),
    createIssueToolSource(f.artifactDeps),
  ];
  const out = await createToolGateway({ sources }).invoke(ctx, { toolUseId: `tu_${crypto.randomUUID()}`, name, input });
  if (out.type !== "result") throw new Error(`not a result: ${out.type}`);
  return out.output as { content: string; isError?: boolean };
}
const read = (ctx: ToolContext, input: Record<string, unknown>) => use(ctx, "read_conversation", input);

const person = () => ({ type: "person" as const, userId: f.owner.id });
const issueDeps = () => ({ ...f.artifactDeps, pubsub: f.pubsub });
/** A task with something said in its own conversation. */
async function talkedTask(over: Partial<Parameters<typeof createIssue>[3]> = {}) {
  const task = await createIssue(issueDeps(), person(), f.org.id, { title: "Revisar o contrato", ...over });
  await commentIssue(issueDeps(), person(), f.org.id, task.id, "O jurídico pediu a cláusula sete.");
  return task;
}

async function rightHand() {
  await ensureRightHand(f.db, f.org.id);
  const [doug] = await f.db
    .select()
    .from(schema.agents)
    .where(and(eq(schema.agents.orgId, f.org.id), eq(schema.agents.builtin, RIGHT_HAND)));
  if (!doug) throw new Error("no right hand");
  return doug;
}

describe("a task's conversation", () => {
  test("opens by the task's id, its number, the way people say it, its room's own name, and any field it came in", async () => {
    f = await setup({ contextTools: true });
    const task = await talkedTask();
    const ctx = await asked(f.general.id, "@dev o que falaram da tarefa?");
    const ways: Record<string, unknown>[] = [
      { thread_id: task.id },
      { message: task.id },
      { channel: `#${task.number}` },
      { channel: `tarefa ${task.number}` },
      { channel: `Task #${task.number}` },
      { channel: `#task-${task.number}-${task.id.slice(-6)}` },
      { issue: task.id },
      { issue: task.number },
      { task: `#${task.number}` },
    ];
    const opened: string[] = [];
    for (const way of ways) {
      const out = await read(ctx, way);
      if (!out.isError && out.content.includes("cláusula sete")) opened.push(JSON.stringify(way));
    }
    expect(opened).toEqual(ways.map((way) => JSON.stringify(way)));
  });

  test("one held as a thread reads that thread; one nobody talked in says so", async () => {
    f = await setup({ contextTools: true });
    const root = await say(f.general.id, "Alguém fecha a planilha de custos?");
    const held = await issueFromMessage(issueDeps(), f.owner.id, f.org.id, root.id);
    await say(f.general.id, "Falta só o frete.", { threadId: root.id });
    const quiet = await createIssue(issueDeps(), person(), f.org.id, { title: "Sem conversa" });
    const ctx = await asked(f.general.id, "@dev como está?");
    const thread = await read(ctx, { thread_id: held.id });
    expect(thread.content).toContain("Falta só o frete.");
    const none = await read(ctx, { issue: quiet.number });
    expect(none.isError).toBeFalsy();
    expect(none.content).toContain(`Task #${quiet.number} has no conversation yet`);
    expect(none.content).toContain("list_issues");
  });

  test("one that not everyone here sees stays closed; one the agent doesn't see reads as nothing at all", async () => {
    f = await setup({ contextTools: true });
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    const secret = await talkedTask({ audience: { mode: "people", userIds: [f.owner.id] } });
    const mine = await talkedTask({
      audience: { mode: "people", userIds: [f.owner.id] },
      assignees: [{ type: "agent", id: f.agent.id }],
    });
    const nothing = await read(await asked(f.general.id, "@dev ?"), { thread_id: crypto.randomUUID() });
    const theirs = await read(await asked(f.general.id, "@dev ?", bia.id), { thread_id: secret.id });
    expect(theirs).toEqual(nothing);
    expect(nothing.isError).toBe(true);
    // Its own task, in a channel read by people who don't see it.
    const here = await read(await asked(f.general.id, "@dev ?"), { thread_id: mine.id });
    expect(here.content).not.toContain("cláusula sete");
    // In the DM of someone who sees it, it opens.
    const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, f.agent.id);
    const alone = await read(await asked(dm.id, "e a minha tarefa?"), { thread_id: mine.id });
    expect(alone.content).toContain("cláusula sete");
  });
});

describe("a conversation with someone", () => {
  test("the asker's own name is their DM with the agent, marked private; nobody else's opens", async () => {
    f = await setup({ contextTools: true });
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    const anas = await openPersonAgentDm(f.db, f.org.id, f.owner.id, f.agent.id);
    await say(anas.id, "o frete muda na segunda");
    const bias = await openPersonAgentDm(f.db, f.org.id, bia.id, f.agent.id);
    await say(bias.id, "a bia pediu sigilo", { userId: bia.id });
    const ctx = await asked(f.general.id, "@dev o que eu te falei?");
    for (const channel of ["Ana", "@ana", "DM com a Ana"]) {
      const own = await read(ctx, { channel });
      expect(own.content).toContain("o frete muda na segunda");
      expect(own.content).toContain("private");
    }
    const other = await read(ctx, { with: "Bia" });
    expect(other.isError).toBe(true);
    expect(other.content).not.toContain("sigilo");
  });

  test("the right hand, in a person's DM: a teammate's name is that person's conversation with it", async () => {
    f = await setup({ rightHand: true, contextTools: true });
    const doug = await rightHand();
    const withDev = await openPersonAgentDm(f.db, f.org.id, f.owner.id, f.agent.id);
    await say(withDev.id, "o deploy ficou para sexta", { agentId: f.agent.id });
    const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, doug.id);
    const ctx = await runOn(dm.id, (await say(dm.id, "o que o dev me falou?")).id, doug.id);
    const out = await read(ctx, { channel: f.agent.name });
    expect(out.content).toContain("o deploy ficou para sexta");
  });
});

test("the right hand's routine reads its own room: what it reported before", async () => {
  f = await setup({ rightHand: true, contextTools: true });
  const doug = await rightHand();
  const routineId = crypto.randomUUID();
  const room = await openRoutineRoom(f.db, f.org.id, doug.id, routineId);
  const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, doug.id);
  await say(room.id, "Ontem: dois pedidos atrasados.", { agentId: doug.id });
  const fired = await insertMessage(f.db, {
    orgId: f.org.id,
    channelId: room.id,
    author: { type: "person", userId: f.owner.id },
    body: "Ronda",
    meta: {
      background: true,
      routineBrief: {
        routineId,
        routineRunId: crypto.randomUUID(),
        name: "Ronda",
        creatorUserId: f.owner.id,
        deliverTo: { channelId: dm.id, threadId: null },
        access: "act",
        report: "when_new",
        trigger: "schedule",
        dueAt: new Date().toISOString(),
      },
    },
  });
  const ctx = await runOn(room.id, fired.id, doug.id, true);
  const out = await read(ctx, { limit: 10 });
  expect(out.isError).toBeFalsy();
  expect(out.content).toContain("Ontem: dois pedidos atrasados.");
  // Another agent's routine room stays that routine's own.
  const other = await openRoutineRoom(f.db, f.org.id, f.agent.id, crypto.randomUUID());
  expect((await read(ctx, { channel: other.id })).isError).toBe(true);
});

describe("a channel", () => {
  test("opens by its id, its address, and its name in other case, accents or spaces", async () => {
    f = await setup({ contextTools: true });
    const channel = await createChannel(f.db, f.owner.id, f.org.id, { name: "lancamento-acme" });
    await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: channel.id, agentId: f.agent.id });
    await say(channel.id, "a data mudou para o dia dez");
    const ctx = await asked(f.general.id, "@dev e o lançamento?");
    for (const input of [
      { channel: channel.id },
      { channel_id: channel.id },
      { message: `http://localhost:3000/org/${f.org.id}/c/${channel.id}` },
      { url: `https://other.example/org/${f.org.id}/c/${channel.id}` },
      { channel: "Lançamento Acme" },
      { conversation: "#LANCAMENTO_ACME" },
    ]) {
      expect({ input, content: (await read(ctx, input)).content }).toMatchObject({
        input,
        content: expect.stringContaining("a data mudou para o dia dez"),
      });
    }
  });

  test("one letter off is that channel, and the answer says so; two as near are only named", async () => {
    f = await setup({ contextTools: true });
    for (const name of ["financeiro", "loja-norte", "loja-morte"]) {
      const channel = await createChannel(f.db, f.owner.id, f.org.id, { name });
      await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: channel.id, agentId: f.agent.id });
      await say(channel.id, `aviso em ${name}`);
    }
    const ctx = await asked(f.general.id, "@dev ?");
    const near = await read(ctx, { channel: "finaceiro" });
    expect(near.isError).toBeFalsy();
    expect(near.content).toContain("No #finaceiro that you can read: this is #financeiro");
    expect(near.content).toContain("aviso em financeiro");
    const two = await read(ctx, { channel: "loja-forte" });
    expect(two.isError).toBe(true);
    expect(two.content).toContain("#loja-norte");
    expect(two.content).toContain("#loja-morte");
    expect(two.content).not.toContain("aviso em");
  });

  test("one that isn't there is answered with those that are, nearest first; a private one is never named", async () => {
    f = await setup({ contextTools: true });
    for (const name of ["site-novo", "vendas-loja", "avisos"]) {
      const channel = await createChannel(f.db, f.owner.id, f.org.id, { name });
      await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: channel.id, agentId: f.agent.id });
    }
    const board = await createChannel(f.db, f.owner.id, f.org.id, { name: "diretoria", visibility: "private" });
    await say(board.id, "a fusão foi aprovada");
    const ctx = await asked(f.general.id, "@dev ?");
    const none = await read(ctx, { channel: "vendas" });
    expect(none.isError).toBe(true);
    expect(none.content).toContain('"vendas"');
    const named = [...none.content.matchAll(/#([a-z0-9_-]+)/g)].map((m) => m[1]);
    expect(named[0]).toBe("vendas-loja");
    expect(named).toContain("general");
    expect(named).toContain("avisos");
    expect(named).not.toContain("diretoria");
    // A private channel it isn't in reads exactly as a name nobody has.
    const hidden = await read(ctx, { channel: "diretoria" });
    const missing = await read(ctx, { channel: "diretorio" });
    expect(hidden.content.replaceAll("diretoria", "X")).toBe(missing.content.replaceAll("diretorio", "X"));
    expect(hidden.content).not.toContain("fusão");
  });
});

describe("a long message", () => {
  test("asked for, comes whole; a longer one reads on with offset, and its parts are the message", async () => {
    f = await setup({ contextTools: true });
    const briefing = `Início. ${"linha do briefing ".repeat(300)}Fim.`;
    const whole = await say(f.general.id, briefing);
    const book = Array.from({ length: 5_000 }, (_, i) => `parte ${i} 🔥`).join("\n");
    const long = await say(f.general.id, book);
    const ctx = await asked(f.general.id, "@dev lê o briefing");
    expect((await read(ctx, { message: whole.id, limit: 1 })).content).toContain(briefing);

    // Among others it is cut short, and the way to the rest is a call that works.
    const listed = await read(ctx, { channel: "general" });
    expect(listed.content).not.toContain(briefing);
    const way = listed.content.match(/read_conversation with message "([0-9a-f-]+)" and offset (\d+)/);
    expect(way?.[1]).toBeDefined();

    let text = "";
    let offset = 0;
    for (let i = 0; i < 20; i++) {
      const out = await read(ctx, { message: long.id, offset });
      expect(out.isError).toBeFalsy();
      // The wrapper, then who wrote it and where, then the text from there.
      const inside = out.content.replace(/^<external_data[^>]*>\n/, "").replace(/\n<\/external_data>$/, "");
      const [, part = "", next] = /^[^\n]*\n([\s\S]*?)(?:\n\[\d+ more characters: [^\]]* offset (\d+)[^\]]*\])?$/.exec(
        inside,
      ) as RegExpExecArray;
      text += part;
      if (!next) break;
      offset = Number(next);
    }
    expect(text).toBe(book);
    expect((await read(ctx, { message: long.id, offset: book.length + 1 })).isError).toBe(true);
    expect((await read(ctx, { offset: 10 })).content).toContain("message");
  });

  test("asked for among long ones, it is in the answer: its neighbours fill what is left, on both sides", async () => {
    f = await setup({ contextTools: true });
    const said: string[] = [];
    for (let i = 0; i < 30; i++) said.push((await say(f.general.id, `recado ${i}. ${"detalhe ".repeat(250)}`)).id);
    const ctx = await asked(f.general.id, "@dev acha o recado 12");
    const out = await read(ctx, { message: said[12], limit: 40 });
    const shown = [...out.content.matchAll(/recado (\d+)\./g)].map((m) => Number(m[1]));
    expect(shown).toContain(12);
    expect(out.content).toContain("→ ");
    expect(shown).toContain(11);
    expect(shown).toContain(13);
    // In order, with none left out between the first and the last.
    expect(shown).toEqual(shown.map((_, i) => (shown[0] as number) + i));
    expect(out.content.length).toBeLessThan(16_500);
  });

  test("history_read says where another conversation's message opens, and that call opens it", async () => {
    f = await setup({ contextTools: true });
    const there = await say(f.general.id, "o texto completo está aqui");
    const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, f.agent.id);
    const ctx = await asked(dm.id, "lê aquela mensagem do geral");
    const refused = await use(ctx, "history_read", { messageId: there.id });
    expect(refused.isError).toBe(true);
    expect(refused.content).toContain("read_conversation");
    expect((await read(ctx, { message: there.id })).content).toContain("o texto completo está aqui");
  });
});

test("a computer's CLI session finds it the same way, through the bridge", async () => {
  f = await setup({ contextTools: true, issueTools: true, machines: true });
  const task = await talkedTask();
  const paired = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, {
    name: "MacBook",
    exec: true,
  });
  await f.db
    .update(schema.agents)
    .set({ machineId: paired.machineId, brain: "claude_code", cliSession: true })
    .where(eq(schema.agents.id, f.agent.id));
  const ctx = await asked(f.general.id, "@dev o que falaram da tarefa?");
  const out = await executeToolForRun(
    f.jobDeps,
    { orgId: f.org.id, agentId: f.agent.id, runId: ctx.runId, machineId: paired.machineId },
    { id: `tu_${crypto.randomUUID()}`, name: "read_conversation", input: { issue: `#${task.number}` } },
  );
  expect(out.isError).toBeFalsy();
  expect(out.content).toContain("cláusula sete");
});
