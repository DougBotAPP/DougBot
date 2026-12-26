import { afterEach, describe, expect, test } from "bun:test";
import { createMemoryBlobStore } from "@dougbot/adapters";
import { and, desc, eq, schema } from "@dougbot/db";
import {
  createBoard,
  createCard,
  createFileArtifact,
  createRoutine,
  drainOutbox,
  getArtifact,
  rondaChanges,
  rondaGate,
  runBlockAct,
  setRonda,
} from "../src";
import { createHandOffToolSource } from "../src/hand-off";
import type { Judge } from "../src/judge";
import { type Fixture, setup } from "./fixtures";
import { giveMail, imapAccount, mailSetup } from "./mail-fixtures";
import { fire } from "./routine-fixtures";

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const deps = () => ({ db: f.db, pubsub: f.pubsub });

describe("Doug as proactive Project Manager across all actions", () => {
  test("hand_off delivers files and approving a proposal passes its displayed instruction to the agent", async () => {
    f = await setup();
    const ronda = await setRonda(deps(), f.owner.id, f.org.id, f.agent.id, "daily", "UTC", undefined, {
      scheduledAi: true,
    });
    const routineId = ronda.routineId;
    if (!routineId) throw new Error("expected ronda routineId");

    // Open a real background routine run in the routine's private room
    const [dm] = await f.db
      .select()
      .from(schema.channels)
      .where(and(eq(schema.channels.orgId, f.org.id), eq(schema.channels.kind, "dm")));
    const deliverChannelId = dm?.id ?? f.general.id;

    const [routineRoom] = await f.db
      .insert(schema.channels)
      .values({
        orgId: f.org.id,
        kind: "dm",
        name: "routine-room",
        dmKey: `routine|a:${f.agent.id}|r:${routineId}`,
      })
      .returning();
    if (!routineRoom) throw new Error("expected routineRoom");
    const [rRun] = await f.db
      .insert(schema.routineRuns)
      .values({
        orgId: f.org.id,
        routineId,
        at: new Date(),
        trigger: "schedule",
        status: "started",
      })
      .returning();
    if (!rRun) throw new Error("expected rRun");
    const [briefMsg] = await f.db
      .insert(schema.messages)
      .values({
        orgId: f.org.id,
        channelId: routineRoom.id,
        authorType: "person",
        authorUserId: f.owner.id,
        body: "Ronda brief",
        meta: {
          routineBrief: {
            routineId,
            routineRunId: rRun.id,
            name: "Ronda",
            creatorUserId: f.owner.id,
            deliverTo: { channelId: deliverChannelId, threadId: null },
            access: "act",
            report: "when_new",
            trigger: "schedule",
            dueAt: new Date().toISOString(),
          },
        },
      })
      .returning();
    if (!briefMsg) throw new Error("expected briefMsg");
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: routineRoom.id,
        threadRootId: briefMsg.id,
        triggerMessageId: briefMsg.id,
        trigger: "dm",
        hop: 0,
        status: "running",
        background: true,
      })
      .returning();
    if (!run) throw new Error("expected run");

    const memStore = createMemoryBlobStore();
    const blobs = {
      forOrg: async () => ({ storageConfigId: null, prefix: "", store: memStore }),
      forConfig: async () => memStore,
    };

    // Simulate mail_attachment saving a PDF with byProduct: true inside the hidden routine room
    const pdf = await createFileArtifact(
      { db: f.db, pubsub: f.pubsub, blobs },
      {
        type: "agent",
        agentId: f.agent.id,
        channelId: routineRoom.id,
        threadId: null,
        runId: run.id,
      },
      f.org.id,
      {
        title: "Apostille - FL Zim Content Corp.pdf",
        name: "Apostille - FL Zim Content Corp.pdf",
        bytes: new TextEncoder().encode("%PDF-1.4 fake apostille"),
        contentType: "application/pdf",
        note: "From an email in owner@acme.test",
        byProduct: true,
      },
    );

    // Before hand_off, the by-product file lives in the hidden routine room
    const [beforeArt] = await f.db.select().from(schema.artifacts).where(eq(schema.artifacts.id, pdf.id));
    expect(beforeArt?.channelId).toBe(routineRoom.id);

    // Execute hand_off with artifact_ids + universal 1-click `action` proposal
    const source = createHandOffToolSource({
      pubsub: f.pubsub,
      artifacts: { db: f.db, pubsub: f.pubsub, blobs },
    });
    const toolCtx = {
      db: f.db,
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: routineRoom.id,
      threadRootId: briefMsg.id,
      runId: run.id,
      triggerMessageId: briefMsg.id,
      background: true,
    };
    const [tool] = await source.tools(toolCtx);
    if (!tool) throw new Error("expected hand_off tool");
    const res = await tool.execute(
      {
        message:
          "As 3 apostilas da Flórida chegaram ontem às 22:51. Conferi os PDFs e estão válidos. Quer que eu suba na Pasta 2 agora?",
        artifact_ids: [pdf.id],
        proposals: [
          {
            kind: "action",
            title: "Subir apostilas na Pasta 2",
            summary: "Enviar os 3 PDFs validados para a pasta de apostilados no Google Drive.",
            instruction: "Pode subir os 3 PDFs das apostilas da Flórida na Pasta 2 do Google Drive agora.",
            action_label: "Subir na Pasta 2",
          },
        ],
      },
      toolCtx,
    );
    expect(res.isError).toBeUndefined();

    // 1. The PDF was promoted to the user's delivery channel and attached to the DM message
    const [afterArt] = await f.db.select().from(schema.artifacts).where(eq(schema.artifacts.id, pdf.id));
    expect(afterArt?.channelId).toBe(deliverChannelId);

    const [posted] = await f.db
      .select()
      .from(schema.messages)
      .where(and(eq(schema.messages.orgId, f.org.id), eq(schema.messages.channelId, deliverChannelId)))
      .orderBy(desc(schema.messages.createdAt))
      .limit(1);
    const attached = (posted?.meta?.artifacts ?? []) as { id: string; title: string }[];
    expect(attached.some((a) => a.id === pdf.id)).toBe(true);
    const proposalCard = attached.find((a) => a.title === "Subir apostilas na Pasta 2");
    if (!proposalCard) throw new Error("expected proposalCard");

    // 2. Clicking the 1-click "Subir na Pasta 2" button posts the user's explicit approval and wakes the agent
    const [actRow] = await f.db
      .select()
      .from(schema.blockActions)
      .where(
        and(
          eq(schema.blockActions.orgId, f.org.id),
          eq(schema.blockActions.artifactId, proposalCard.id),
          eq(schema.blockActions.act, "approve"),
        ),
      );
    expect(actRow?.kind).toBe("propose_action");
    const card = await getArtifact(
      { db: f.db, pubsub: f.pubsub, blobs },
      { type: "person", userId: f.owner.id },
      f.org.id,
      proposalCard.id,
    );
    expect(JSON.stringify(card.content)).toContain(String(actRow?.payload.text));

    const acted = await runBlockAct(
      { db: f.db, pubsub: f.pubsub, blobs },
      f.owner.id,
      f.org.id,
      proposalCard.id,
      "approve",
    );
    if (!acted.messageId) throw new Error("expected messageId");
    const [replyMsg] = await f.db.select().from(schema.messages).where(eq(schema.messages.id, acted.messageId));
    expect(replyMsg?.authorUserId).toBe(f.owner.id);
    expect(replyMsg?.body).toContain("Pasta 2 do Google Drive");
  });

  test("rondaGate injects active open commitments from memory into worthARun so subtle signals wake the agent", async () => {
    const m = await mailSetup();
    f = m.f;

    const acc = await imapAccount(m, "owner@acme.test");
    await giveMail(m, acc.id, "read");
    m.box.add({
      id: "m-legatille",
      from: { name: "Legatille", address: "docs@legatille.com" },
      to: [{ name: "Owner", address: "owner@acme.test" }],
      subject: "Documentos liberados",
      date: new Date(Date.now() - 10 * 60_000).toISOString(),
      snippet: "Seguem em anexo os 3 arquivos solicitados.",
      text: "Seguem em anexo os 3 arquivos das apostilas da Flórida.",
      hasAttachments: true,
      unread: true,
    });

    // Save an open commitment in memory (open_question)
    await f.db.insert(schema.contextItems).values({
      orgId: f.org.id,
      agentId: f.agent.id,
      kind: "open_question",
      scopeType: "person",
      scopeId: f.owner.id,
      title: "Apostilas da Flórida",
      content: "Aguardando Legatille liberar as 3 apostilas da Flórida para subir na Pasta 2 antes de 19/12.",
      status: "active",
    });

    const ronda = await setRonda(deps(), f.owner.id, f.org.id, f.agent.id, "hourly", "UTC", undefined, {
      scheduledAi: true,
    });
    if (!ronda.routineId) throw new Error("expected ronda routineId");
    const [routine] = await f.db.select().from(schema.routines).where(eq(schema.routines.id, ronda.routineId));
    if (!routine) throw new Error("expected routine");
    const [slot] = await f.db
      .insert(schema.routineRuns)
      .values({
        orgId: f.org.id,
        routineId: routine.id,
        at: new Date(),
        trigger: "schedule",
        status: "starting",
      })
      .returning();
    if (!slot) throw new Error("expected slot");

    let seenCommitments = "";
    const judge: Judge = {
      name: "test-judge",
      ask: async (req) => {
        const state = req.state as Record<string, unknown>;
        seenCommitments = String(state.open_commitments ?? "");
        return { worth: { noul: 0.92 } };
      },
    };

    const gate = await rondaGate(
      { db: f.db, judge, mail: m.deps },
      {
        routine,
        run: { id: slot.id, trigger: "schedule" },
        agent: f.agent,
        personId: f.owner.id,
      },
    );

    expect("event" in gate).toBe(true);
    expect(seenCommitments).toContain("Apostilas da Flórida");
    expect(seenCommitments).toContain("Pasta 2");
  });

  test("rondaChanges zero-LLM friction sensor detects recurring routine failures and Kanban bottlenecks", async () => {
    f = await setup();
    const now = new Date();
    const since = new Date(now.getTime() - 60 * 60_000);

    // 1. Recurring routine failure (2 failures in the last 7 days)
    const routine = await createRoutine(deps(), f.owner.id, f.org.id, {
      name: "Sync financeiro",
      agentId: f.agent.id,
      prompt: "Sincronizar faturas",
      target: { type: "dm" },
      trigger: { type: "schedule", phrase: "0 9 * * *", timezone: "UTC" },
    });
    await f.db.insert(schema.routineRuns).values([
      {
        orgId: f.org.id,
        routineId: routine.id,
        at: new Date(now.getTime() - 48 * 3_600_000),
        finishedAt: new Date(now.getTime() - 48 * 3_600_000),
        trigger: "schedule",
        status: "failed",
        code: "connector_auth",
      },
      {
        orgId: f.org.id,
        routineId: routine.id,
        at: new Date(now.getTime() - 24 * 3_600_000),
        finishedAt: new Date(now.getTime() - 24 * 3_600_000),
        trigger: "schedule",
        status: "failed",
        code: "connector_auth",
      },
    ]);

    // 2. Board bottleneck (2 cards stalled > 48h in the same list)
    const board = await createBoard(deps(), { type: "person", userId: f.owner.id }, f.org.id, {
      name: "Operação",
      lists: ["Revisão"],
    });
    const listId = board.lists[0]?.id;
    if (!listId) throw new Error("expected board list");
    const c1 = await createCard(deps(), { type: "person", userId: f.owner.id }, f.org.id, board.id, {
      listId,
      title: "Entrega A",
    });
    const c2 = await createCard(deps(), { type: "person", userId: f.owner.id }, f.org.id, board.id, {
      listId,
      title: "Entrega B",
    });
    const staleAt = new Date(now.getTime() - 72 * 3_600_000);
    await f.db
      .update(schema.kanbanCards)
      .set({ createdAt: staleAt, updatedAt: staleAt, stageEnteredAt: staleAt })
      .where(eq(schema.kanbanCards.id, c1.id));
    await f.db
      .update(schema.kanbanCards)
      .set({ createdAt: staleAt, updatedAt: staleAt, stageEnteredAt: staleAt })
      .where(eq(schema.kanbanCards.id, c2.id));

    const changes = await rondaChanges(f.db, {
      orgId: f.org.id,
      agentId: f.agent.id,
      personId: f.owner.id,
      since,
      now,
    });

    expect(changes.text).toContain("Operational friction & bottlenecks");
    expect(changes.text).toContain("Recurring routine failure: «Sync financeiro» failed 2 times");
    expect(changes.text).toContain('Board bottleneck: "Operação" → "Revisão" has 2 cards stalled');
  });

  test("ronda context instructs Doug to speak directly in DM with artifact_ids and proposals instead of 'never a chat message'", async () => {
    const requests: { system?: unknown; messages?: unknown }[] = [];
    f = await setup({
      reply: (req) => {
        requests.push({ system: req.system, messages: req.messages });
        return { chunks: ["OK"] };
      },
    });
    const ronda = await setRonda(deps(), f.owner.id, f.org.id, f.agent.id, "daily", "UTC", undefined, {
      scheduledAi: true,
    });
    if (!ronda.routineId) throw new Error("expected ronda routineId");
    await fire(f, ronda.routineId, new Date(), "manual");
    await drainOutbox(f.db, f.handlers);

    const seen = JSON.stringify(requests.at(-1)?.system ?? "");
    expect(seen).toContain("this is a proactive ronda");
    expect(seen).toContain("artifact_ids");
    expect(seen).not.toContain("never a chat message");
  });
});
