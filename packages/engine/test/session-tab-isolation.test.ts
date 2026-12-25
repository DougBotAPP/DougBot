import { afterEach, describe, expect, test } from "bun:test";
import { and, eq, schema } from "@dougbot/db";
import {
  buildRunContext,
  compactSession,
  deliverNoticeToRun,
  earlierSessionsBlock,
  insertContextItem,
  insertMessage,
  listSessions,
  openDm,
  openPersonAgentDm,
  postPersonMessage,
  reopenSession,
  retrieveForRun,
  sessionMessages,
  sessionSummaryRows,
  sessionWindowOfRun,
  startSession,
} from "../src";
import { type Fixture, setup } from "./fixtures";

/**
 * Tabs are separate conversations (docs/adr/doug-0056-conversation-sessions.md, addendum 2026-12-18): what comes back
 * for a run (another agent's answer, a decision, a late result) stays in the tab the run was asked in, and the run it
 * wakes reads and answers there, even while the person works in another tab with the agent busy on something else.
 */

let f = undefined as unknown as Fixture;
afterEach(async () => {
  const open = f;
  f = undefined as unknown as Fixture;
  await open?.close();
});

const tick = () => new Promise((r) => setTimeout(r, 15));
type Run = typeof schema.agentRuns.$inferSelect;

async function say(channelId: string, body: string): Promise<Run> {
  const message = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, channelId, { body });
  await tick();
  const [run] = await f.db
    .select()
    .from(schema.agentRuns)
    .where(and(eq(schema.agentRuns.orgId, f.org.id), eq(schema.agentRuns.triggerMessageId, message.id)));
  if (!run) throw new Error("no run");
  return run;
}

const setStatus = (id: string, status: Run["status"]) =>
  f.db.update(schema.agentRuns).set({ status }).where(eq(schema.agentRuns.id, id));

const runOf = async (id: string) => {
  const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, id));
  if (!run) throw new Error("no run");
  return run;
};

const contextOf = async (run: Run) =>
  JSON.stringify((await buildRunContext(f.db, run, f.agent, { maxMessages: 40 })).messages);

const answer = (channelId: string, runId: string, body: string) =>
  f.db.transaction((tx) =>
    insertMessage(tx, {
      orgId: f.org.id,
      channelId,
      author: { type: "agent", agentId: f.agent.id, runId, hop: 1 },
      body,
    }),
  );

/** Two tabs: the invoices asked in the first (its run done, waiting on a colleague), the agent busy in the second. */
async function twoTabs() {
  const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, f.agent.id);
  const invoices = await say(dm.id, "Separa as invoices de novembro sem o Bruno");
  await answer(dm.id, invoices.id, "Pedi os PDFs ao editor, te aviso quando voltarem");
  await setStatus(invoices.id, "done");
  await startSession(f.db, f.owner.id, f.org.id, dm.id);
  await tick();
  const streaming = await say(dm.id, "Cancela o streaming também");
  await setStatus(streaming.id, "running");
  return { dm, invoices: await runOf(invoices.id), streaming: await runOf(streaming.id) };
}

describe("tabs keep their own work", () => {
  test("an answer that comes back for a run of another tab stays there and wakes a run there", async () => {
    f = await setup({ reply: () => ({ chunks: ["ok"] }) });
    const { dm, invoices, streaming } = await twoTabs();

    const delivered = await f.db.transaction((tx) =>
      deliverNoticeToRun(tx, invoices, {
        kind: "consult_reply",
        from: "@editor",
        text: "Os dois PDFs foram gerados: Acme US$ 1.300 e Bruno US$ 120",
        refs: { runId: invoices.id },
      }),
    );
    await tick();

    // Never steered into the tab in front's run.
    expect((await runOf(streaming.id)).pendingMessageIds).not.toContain(delivered.message.id);
    // A run of its own wakes on it, held in the invoices' tab.
    const [woken] = delivered.runs;
    expect(woken?.id).toBeDefined();
    expect(woken?.id).not.toBe(streaming.id);
    const [current] = (await listSessions(f.db, f.owner.id, f.org.id, dm.id)).filter((s) => s.current);
    expect(current?.heldRunIds).toEqual(expect.arrayContaining([invoices.id, woken?.id as string]));

    // The woken run reads the invoices' tab, never the streaming one.
    const read = await contextOf(await runOf(woken?.id as string));
    expect(read).toContain("Separa as invoices de novembro");
    expect(read).toContain("Os dois PDFs foram gerados");
    expect(read).not.toContain("Cancela o streaming");

    // It answers; the tab in front shows neither the notice nor the answer, and its next run doesn't read them.
    await answer(dm.id, woken?.id as string, "As invoices estão prontas: US$ 1.300 e US$ 120");
    await setStatus(woken?.id as string, "done");
    await setStatus(streaming.id, "done");
    await tick();
    const [front] = (await listSessions(f.db, f.owner.id, f.org.id, dm.id)).filter((s) => s.current);
    const shownHere = JSON.stringify(await sessionMessages(f.db, f.owner.id, f.org.id, dm.id, front?.id ?? ""));
    expect(shownHere).not.toContain("Os dois PDFs foram gerados");
    expect(shownHere).not.toContain("As invoices estão prontas");
    const next = await say(dm.id, "E a confirmação do streaming chegou?");
    const nextRead = await contextOf(next);
    expect(nextRead).not.toContain("Os dois PDFs foram gerados");
    expect(nextRead).not.toContain("As invoices estão prontas");
    expect(nextRead).toContain("Cancela o streaming");
    await setStatus(next.id, "done");

    // Going back to the invoices' tab brings both back, and nothing of the streaming tab.
    const reopened = await reopenSession(f.db, f.owner.id, f.org.id, dm.id, null);
    await tick();
    const shown = JSON.stringify(await sessionMessages(f.db, f.owner.id, f.org.id, dm.id, reopened?.id ?? ""));
    expect(shown).toContain("Os dois PDFs foram gerados");
    expect(shown).toContain("As invoices estão prontas");
    expect(shown).not.toContain("Cancela o streaming");
    const back = await contextOf(await say(dm.id, "Manda pro Carlos"));
    expect(back).toContain("As invoices estão prontas");
    expect(back).not.toContain("Cancela o streaming");
  });

  test("a line a run said on the way stays in its tab", async () => {
    f = await setup({ reply: () => ({ chunks: ["ok"] }) });
    const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, f.agent.id);
    const invoices = await say(dm.id, "Manda a bill da Acme pro Carlos");
    await setStatus(invoices.id, "running");
    await startSession(f.db, f.owner.id, f.org.id, dm.id);
    await tick();
    // `say_now` posts with no run of its own (`meta.sayNow.runId`).
    const line = await f.db.transaction((tx) =>
      insertMessage(tx, {
        orgId: f.org.id,
        channelId: dm.id,
        author: { type: "agent", agentId: f.agent.id, runId: null, hop: 1, stretchId: null },
        body: "Achei o e-mail do Carlos, tô esperando o PDF",
        meta: { sayNow: { runId: invoices.id } },
      }),
    );
    const [front] = (await listSessions(f.db, f.owner.id, f.org.id, dm.id)).filter((s) => s.current);
    const shown = await sessionMessages(f.db, f.owner.id, f.org.id, dm.id, front?.id ?? "");
    expect(shown.map((m) => m.id)).not.toContain(line.id);
    const read = await contextOf(await say(dm.id, "Cancela o streaming"));
    expect(read).not.toContain("Achei o e-mail do Carlos");
  });

  test("an answer for a run of the tab in front joins nothing else and holds nothing", async () => {
    f = await setup({ reply: () => ({ chunks: ["ok"] }) });
    const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, f.agent.id);
    await startSession(f.db, f.owner.id, f.org.id, dm.id);
    await tick();
    const asked = await say(dm.id, "Separa as invoices");
    await setStatus(asked.id, "done");
    const done = await runOf(asked.id);
    const delivered = await f.db.transaction((tx) =>
      deliverNoticeToRun(tx, done, {
        kind: "consult_reply",
        from: "@editor",
        text: "PDF pronto",
        refs: { runId: asked.id },
      }),
    );
    const [current] = (await listSessions(f.db, f.owner.id, f.org.id, dm.id)).filter((s) => s.current);
    expect(current?.heldRunIds).toEqual([]);
    expect(delivered.runs).toHaveLength(1);
    const shown = await sessionMessages(f.db, f.owner.id, f.org.id, dm.id, current?.id ?? "");
    expect(shown.map((m) => m.id)).toContain(delivered.message.id);
  });
});

test("the same agent can work concurrently in the apps, the extension and two more tabs", async () => {
  f = await setup({ reply: () => ({ chunks: ["ok"] }) });
  const open = (options: Parameters<typeof openDm>[4]) =>
    openDm(f.db, f.owner.id, f.org.id, { agentId: f.agent.id }, options);
  const channels = [
    await open({}),
    await open({ tabId: crypto.randomUUID() }),
    await open({ surface: "chrome" }),
    await open({ tabId: crypto.randomUUID() }),
  ] as const;
  const turns = [];
  for (const [i, dm] of channels.entries()) {
    const run = await say(dm.id, `private-task-${i}`);
    await setStatus(run.id, "running");
    turns.push({ i, dm, run });
  }
  await startSession(f.db, f.owner.id, f.org.id, channels[2].id);
  for (const { i, dm, run } of turns) {
    await answer(dm.id, run.id, `private-answer-${i}`);
    await setStatus(run.id, "done");
  }
  for (const { i, dm } of turns) {
    if (i === 2) continue;
    const next = await say(dm.id, "Pode continuar");
    const history = await contextOf(next);
    for (const { i: j } of turns) {
      expect(history.includes(`private-task-${j}`)).toBe(i === j);
      expect(history.includes(`private-answer-${j}`)).toBe(i === j);
    }
    expect(await listSessions(f.db, f.owner.id, f.org.id, dm.id)).toEqual([]);
  }
});

test("DM tabs isolate compacted summaries, open items and automatic memory, while keeping explicit search", async () => {
  f = await setup({
    reply: (req) => {
      const sys = typeof req.system === "string" ? req.system : req.system.map((b) => b.text).join("\n");
      if (!sys.includes("compact a finished session")) return { chunks: ["ok"] };
      const body =
        typeof req.messages[0]?.content === "string"
          ? req.messages[0].content
          : (req.messages[0]?.content.map((p) => (p.type === "text" ? p.text : "")).join("\n") ?? "");
      const ref =
        body
          .split("\n")
          .find((l) => l.includes("Bolt"))
          ?.split(" ")[0] ?? "m1";
      return {
        chunks: [
          JSON.stringify({
            title: "Fornecedor Bolt",
            summary: "Combinamos comprar só da Bolt Peças e conferir o frete.",
            decisions: ["Comprar só da Bolt Peças"],
            open_items: ["Confirmar o frete da Bolt Peças"],
            asks: [{ who: "Owner", what: "registrar fornecedor" }],
            items: [
              {
                kind: "fact",
                subject: "fornecedor bolt",
                content: "O fornecedor principal escolhido é a Bolt Peças.",
                confidence: 0.9,
                sources: [ref],
              },
              {
                kind: "open_question",
                subject: "frete bolt",
                content: "Ainda falta confirmar o valor do frete da Bolt Peças.",
                confidence: 0.9,
                sources: [ref],
              },
            ],
          }),
        ],
      };
    },
  });
  const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, f.agent.id);
  const firstRun = await say(dm.id, "O fornecedor principal é a Bolt Peças, falta ver o frete");
  await setStatus(firstRun.id, "done");

  // Start tab B: closes tab A ("first") and compacts it.
  const tabB = await startSession(f.db, f.owner.id, f.org.id, dm.id);
  const [summaryA] = await sessionSummaryRows(f.db, f.org.id, dm.id);
  await compactSession({ ...f.context, pubsub: f.pubsub }, { orgId: f.org.id, summaryId: summaryA?.id ?? "" });

  // Also insert a legacy un-tabbed compaction open_question to verify it never leaks into tab B.
  await insertContextItem(f.db, {
    orgId: f.org.id,
    kind: "open_question",
    scopeType: "channel",
    scopeId: dm.id,
    subject: "pendencia antiga",
    content: "Pendência antiga sem marcador de aba.",
    channelIds: [dm.id],
    trust: "high",
    createdByKind: "job",
    reach: "here",
  });

  // In tab B, asking about "fornecedor frete" must NOT auto-inject tab A's summary, open items, or compacted memory.
  await tick();
  const runB = await say(dm.id, "Precisamos escolher um fornecedor e calcular o frete de outro projeto");
  const windowB = await sessionWindowOfRun(f.db, runB);
  expect(windowB?.tab).toBe(tabB?.id ?? "");
  const ctxB = await buildRunContext(f.db, runB, f.agent, { maxMessages: 20 });
  const sysB = ctxB.system.map((b) => b.text).join("\n\n");
  expect(sysB).not.toContain("# Earlier sessions here");
  expect(sysB).not.toContain("Bolt Peças");
  expect(sysB).not.toContain("Confirmar o frete");

  const memB = await retrieveForRun(f.context, {
    orgId: f.org.id,
    agentId: f.agent.id,
    channelId: dm.id,
    text: "fornecedor Bolt Peças frete pendencia",
    personIds: [f.owner.id],
    runId: runB.id,
    sessionTab: windowB?.tab ?? null,
  });
  expect(memB.text).not.toContain("Bolt Peças");
  expect(memB.text).not.toContain("Pendência antiga");

  // Reopening tab A ("first") gets tab A's own compacted memory back, and `earlierSessionsBlock` only includes tab A's own summaries.
  await setStatus(runB.id, "done");
  await reopenSession(f.db, f.owner.id, f.org.id, dm.id, null);
  await tick();
  const runA2 = await say(dm.id, "Qual era o fornecedor e o frete?");
  const windowA2 = await sessionWindowOfRun(f.db, runA2);
  expect(windowA2?.tab).toBe("first");
  const memA2 = await retrieveForRun(f.context, {
    orgId: f.org.id,
    agentId: f.agent.id,
    channelId: dm.id,
    text: "fornecedor Bolt Peças frete",
    personIds: [f.owner.id],
    runId: runA2.id,
    sessionTab: windowA2?.tab ?? null,
  });
  expect(memA2.text).toContain("Bolt Peças");

  // When a tab has an older compacted stretch not carried in spans, `earlierSessionsBlock` includes ONLY that tab's summary.
  const ownEarlier = await earlierSessionsBlock(f.db, f.org.id, dm.id, new Date(Date.now() + 1000), [], "first");
  expect(ownEarlier).toContain("Bolt Peças");
  const otherEarlier = await earlierSessionsBlock(f.db, f.org.id, dm.id, new Date(Date.now() + 1000), [], tabB?.id);
  expect(otherEarlier).toBeNull();
});
