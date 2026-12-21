import { afterEach, expect, test } from "bun:test";
import { and, eq, schema, sql } from "@dougbot/db";
import {
  deliverNoticeToRun,
  grantScopes,
  insertMessage,
  keptToolGroups,
  openPersonAgentDm,
  postPersonMessage,
  recentForJudge,
  reopenSession,
  startSession,
} from "../src";
import { runInSessionSql, sessionWindowOfRun } from "../src/conversation-sessions";
import { inSessionOf } from "../src/run-scope";
import { previousThreadRun } from "../src/thread-previous-run";
import { type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  const open = f;
  f = undefined;
  await open?.close();
});

type Run = typeof schema.agentRuns.$inferSelect;
const runs = schema.agentRuns;

async function conversation() {
  const fx = await setup({ issueTools: true });
  f = fx;
  const { db, org, owner, agent } = fx;
  const dm = await openPersonAgentDm(db, org.id, owner.id, agent.id);
  const status = (run: Run, status: Run["status"]) => db.update(runs).set({ status }).where(eq(runs.id, run.id));
  const say = async (body: string, extra: { panelSession?: boolean; threadId?: string } = {}) => {
    const message = await postPersonMessage(fx, owner.id, org.id, dm.id, { body, fromBrowser: true, ...extra });
    const [run] = await db.select().from(runs).where(eq(runs.triggerMessageId, message.id));
    if (!run) throw new Error("Missing DM run");
    await status(run, "done");
    const recent = () => recentForJudge(db, run, { ...message, createdAt: new Date(message.createdAt) }, dm);
    return { run, message, recent };
  };
  const next = () => startSession(db, owner.id, org.id, dm.id);
  return { fx, db, org, dm, agent, owner, status, say, next };
}

test("99fc393f32: every new session starts without the preceding model, prefix or tool groups", async () => {
  const { fx, db, org, agent, say, next } = await conversation();
  await grantScopes(db, org.id, agent.id, [{ connectionId: null, scope: "issues:read" }]);
  if (!fx.tools) throw new Error("Missing tool gateway");
  for (let i = 0; i < 3; i++) {
    const { run } = await say(`Leia as tarefas abertas ${i}`);
    const ctx = { ...run, db, runId: run.id };
    const tools = await fx.tools.granted(ctx);
    expect(await previousThreadRun(db, run)).toBeNull();
    expect(await keptToolGroups(db, run, tools)).toEqual([]);
    const result = await fx.tools.invoke(ctx, { toolUseId: Bun.randomUUIDv7(), name: "list_issues", input: {} });
    expect(result.type === "result" && !result.output.isError).toBe(true);
    const follow = await say(`E as fechadas? ${i}`);
    expect((await previousThreadRun(db, follow.run))?.id).toBe(run.id);
    expect(await keptToolGroups(db, follow.run, tools)).toEqual(["issues"]);
    const again = await fx.tools.invoke(
      { ...follow.run, db, runId: follow.run.id },
      {
        toolUseId: Bun.randomUUIDv7(),
        name: "list_issues",
        input: {},
      },
    );
    expect(again.type === "result" && !again.output.isError).toBe(true);
    await next();
  }
});

test("a delayed judge sees only preceding messages in its session, even after later runs", async () => {
  const { say, next } = await conversation();
  const checks = [];
  for (const count of [2, 4, 8]) {
    const history: string[] = [];
    for (let i = 0; i < count; i++) {
      const body = `Mensagem ${count}.${i}`;
      const { recent } = await say(body);
      checks.push({ recent, expected: history.slice(-6) });
      history.push(`person: ${body}`);
    }
    await next();
  }
  for (const { recent, expected } of checks) expect(await recent()).toEqual(expected);
});

test("6af0722f5a: a browser panel starts empty and its replies see only that panel", async () => {
  const { say } = await conversation();
  await say("Conversa principal");
  for (const body of ["Painel A", "Painel B", "Painel C"]) {
    const root = await say(body, { panelSession: true });
    expect(await root.recent()).toEqual([]);
    const reply = await say("Continuar", { threadId: root.message.id });
    expect(await reply.recent()).toEqual([`person: ${body}`]);
  }
});

test("24e90026d1 c35255276d: reopening carries its own earlier and late replies into judge context", async () => {
  const { db, org, owner, agent, dm, say, next, status } = await conversation();
  const { run } = await say("Pedido original");
  const reply = (body: string) =>
    db.transaction((tx) =>
      insertMessage(tx, {
        orgId: org.id,
        channelId: dm.id,
        author: { type: "agent", agentId: agent.id, runId: run.id, hop: 1 },
        body,
      }),
    );
  await status(run, "running");
  await reply("Em andamento");
  await next();
  await reply("Entrega");
  await status(run, "done");
  const fresh = await say("Outra conversa");
  expect(await fresh.recent()).toEqual([]);
  for (let i = 0; i < 3; i++) {
    await reopenSession(db, owner.id, org.id, dm.id, null);
    const again = await say(`Retomar ${i}`);
    const history = await again.recent();
    expect(history.slice(0, 3)).toEqual(["person: Pedido original", "agent: Em andamento", "agent: Entrega"]);
    expect(history).not.toContain("person: Outra conversa");
    await next();
  }
});

async function lateRuns() {
  const { db, org, owner, dm, say, next } = await conversation();
  const originals: Run[] = [];
  for (let i = 0; i < 3; i++) {
    originals.push((await say(`Pedido ${i}`)).run);
    await next();
  }
  const front = await say("Em primeiro plano");
  const all = [...originals, front.run];
  for (const run of originals) {
    const delivered = await db.transaction((tx) =>
      deliverNoticeToRun(tx, run, {
        kind: "consult_reply",
        from: "@editor",
        text: run.id,
        refs: { runId: run.id },
      }),
    );
    const [woken] = delivered.runs;
    if (!woken) throw new Error("No run woke up");
    all.push(woken);
  }
  return { db, org, owner, dm, say, all, originals };
}

test("c8aeee16fb af93fca761: late work is a sibling exactly in the session it reads", async () => {
  const { db, all } = await lateRuns();
  const windows = new Map<string, number>();
  for (const r of all) windows.set(r.id, (await sessionWindowOfRun(db, r))?.from.getTime() ?? 0);
  expect(new Set(windows.values()).size).toBe(4);
  for (const ref of all) {
    const expected = all.filter((r) => windows.get(r.id) === windows.get(ref.id)).map((r) => r.id);
    const siblings = await db
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.channelId, ref.channelId), inSessionOf(sql`${runs}`, ref.createdAt, ref.id)));
    expect(siblings.map((r) => r.id).sort()).toEqual(expected.sort());
  }
});

test("24e90026d1: usage and handoff see late runs only in the tab that owns them, including after reopening", async () => {
  const { db, org, owner, dm, say, all, originals } = await lateRuns();
  const inWindow = async (ref: Run) => {
    const window = await sessionWindowOfRun(db, ref);
    const rows = await db
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.channelId, ref.channelId), window ? runInSessionSql(window) : undefined));
    return rows.map((r) => r.id).sort();
  };
  const closed = [];
  for (const [i, run] of originals.entries()) {
    const session = await sessionWindowOfRun(db, run);
    const late = all[originals.length + 1 + i];
    if (!late) throw new Error("Missing continuation");
    const expected = [run.id, late.id].sort();
    expect(await inWindow(run)).toEqual(expected);
    expect(await inWindow(late)).toEqual(expected);
    closed.push({ id: i === 0 ? null : (session?.sessionId ?? null), expected });
  }
  for (const { id, expected } of closed) {
    await reopenSession(db, owner.id, org.id, dm.id, id);
    const reopened = await say("Retomar");
    expect(await inWindow(reopened.run)).toEqual([...expected, reopened.run.id].sort());
  }
});
