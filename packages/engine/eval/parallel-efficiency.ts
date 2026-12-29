// bun packages/engine/eval/parallel-efficiency.ts
// The client can report a result and a pending colleague only if the engine actually
// delivers both. Measure the stored reply as well as the prompt and consultation receipts.
import { MACHINE_PROTOCOL_VERSION } from "@dougbot/adapters/machine-protocol";
import { eq, schema } from "@dougbot/db";
import { laidOut, systemText } from "@dougbot/providers";
import {
  BRAIN_KINDS,
  type Brain,
  computerPrompt,
  createAgent,
  createJobHandlers,
  drainOutbox,
  insertMessage,
  openPersonAgentDm,
  postPersonMessage,
  startSession,
} from "../src";
import { cliAgent, statusOf } from "../test/cli-session-fixtures";
import { setup } from "../test/fixtures";

export async function parallelEfficiency(kind: (typeof BRAIN_KINDS)[number], reset = false, busy = false) {
  const prompts: string[] = [];
  const answer = (request: string) => {
    prompts.push(request);
    const dock = request.match(/Entrega confirmada no cais (\d+)/)?.[1];
    const working = request.match(/Still working: @(\w+)/)?.[1];
    return dock && working ? `Cais ${dock}. ${working} ainda está conferindo.` : "Aguardando confirmação.";
  };
  const f = await setup({
    askAgent: true,
    reply: (request) => {
      const { system, messages } = laidOut(request);
      const body = messages.flatMap((m) =>
        typeof m.content === "string" ? [m.content] : m.content.flatMap((b) => (b.type === "text" ? [b.text] : [])),
      );
      return { chunks: [answer([systemText(system), ...body].join("\n"))] };
    },
  });
  const { db, owner, agent, org } = f;
  try {
    const channel = await openPersonAgentDm(db, org.id, owner.id, agent.id);
    const ask = await insertMessage(db, {
      channelId: channel.id,
      orgId: org.id,
      author: { type: "person", userId: owner.id },
      body: "Verifique a entrega e a coleta com os responsáveis.",
    });
    const [parent] = await db
      .insert(schema.agentRuns)
      .values({
        orgId: org.id,
        channelId: channel.id,
        agentId: agent.id,
        triggerMessageId: ask.id,
        threadRootId: ask.id,
        trigger: "dm",
        status: "done",
        hop: 1,
      })
      .returning();
    if (!parent) throw Error("missing parent");
    for (const handle of ["recepcao", "coleta"]) {
      const colleague = await createAgent(
        db,
        owner.id,
        org.id,
        {
          handle,
          name: handle,
          role: "Logística",
          credentialId: f.credential.id,
        },
        { model: "claude-sonnet-5-5" },
      );
      const ready = handle === "recepcao";
      const [target] = await db
        .insert(schema.agentRuns)
        .values({
          orgId: org.id,
          channelId: channel.id,
          agentId: colleague.id,
          triggerMessageId: ask.id,
          threadRootId: ask.id,
          trigger: "dm",
          status: ready ? "done" : "running",
          hop: 2,
          transcript: { harnessTried: ["WebFetch(document)"] },
        })
        .returning();
      const consultation = {
        orgId: org.id,
        channelId: channel.id,
        askerAgentId: agent.id,
        askerRunId: parent.id,
        messageId: crypto.randomUUID(),
        waitId: crypto.randomUUID(),
        chain: [agent.id],
        targetRunId: target?.id,
        targetAgentId: colleague.id,
        question: ready ? "Confirme o cais." : "Confirme a coleta.",
        status: ready ? ("answered" as const) : ("open" as const),
        answer: ready ? "Entrega confirmada no cais 37." : null,
        answeredAt: ready ? new Date() : null,
        expiresAt: new Date(Date.now() + 3600000),
      };
      await db.insert(schema.agentConsultations).values(consultation);
      if (busy && !ready) {
        // More than the summary can show, all newer than the completed reply.
        await db.insert(schema.agentConsultations).values(
          Array.from({ length: 8 }, (_, i) => ({
            ...consultation,
            messageId: crypto.randomUUID(),
            waitId: crypto.randomUUID(),
            question: `Confira o lote ${i}`,
          })),
        );
      }
    }
    if (reset) await startSession(db, owner.id, org.id, channel.id);
    if (kind !== "model") await cliAgent(f, { brain: kind, brainFallback: false });
    const brain: Brain = {
      kind,
      async *run(turn) {
        yield { type: "done", text: answer(computerPrompt(turn)) };
      },
    };
    const handlers = createJobHandlers({
      ...f.jobDeps,
      ...(kind === "model" ? {} : { brains: { [kind]: () => brain } }),
      machines: {
        status: async (id) =>
          statusOf(id, {
            orgId: org.id,
            os: "linux",
            protocol: MACHINE_PROTOCOL_VERSION,
            executors: {
              [kind === "claude_code" ? "claude" : kind]: { version: "1.5.23", loggedIn: true },
              detectedAt: new Date().toISOString(),
            },
          }),
      },
    });
    const start = performance.now();
    const msg = await postPersonMessage(f, owner.id, org.id, channel.id, {
      body: "Qual o cais confirmado e quem ainda está conferindo?",
    });
    if (busy) {
      // A second task still active when this message is dispatched.
      await db
        .update(schema.agentRuns)
        .set({
          status: "running",
          transcript: { request: `Atualize a escala. ${"anexo ".repeat(120)}Correção: use a planilha F-725.` },
        })
        .where(eq(schema.agentRuns.id, parent.id));
    }
    await drainOutbox(db, handlers);
    const ms = performance.now() - start;
    const [run] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, msg.id));
    if (run?.status !== "done" || !run.replyMessageId || !prompts.length)
      throw Error(`Incomplete ${kind}: ${run?.status}`);
    const [[message], [receipt]] = await Promise.all([
      db.select().from(schema.messages).where(eq(schema.messages.id, run.replyMessageId)),
      db.select().from(schema.agentConsultations).where(eq(schema.agentConsultations.status, "answered")),
    ]);
    const first = prompts[0] ?? "";
    return {
      kind,
      reset,
      ms,
      calls: prompts.length,
      correction: first.includes("Correção: use a planilha F-725."),
      copies: first.split("Entrega confirmada no cais 37.").length - 1,
      external: first.includes('<external_data source="reply from @recepcao">'),
      pending: first.includes("Still working: @coleta."),
      reported: !!receipt?.reportedAt,
      handled: receipt?.handledByRunId === run.id,
      correct: message?.body === (reset ? "Aguardando confirmação." : "Cais 37. coleta ainda está conferindo."),
    };
  } finally {
    await f.close();
  }
}
if (import.meta.main)
  for (const reset of [false, true])
    for (const kind of BRAIN_KINDS) console.log("@parallel", JSON.stringify(await parallelEfficiency(kind, reset)));
