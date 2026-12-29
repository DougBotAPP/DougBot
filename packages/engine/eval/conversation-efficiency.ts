// bun packages/engine/eval/conversation-efficiency.ts
// Default: five fresh conversations per engine. --session: five turns in the same conversation.
// --commands: short complete commands with the app's typing window and API prewarm enabled.
// --reports: older records, reports revised in several places, comparisons and corrections in pinned notes.
// The scripted answer is deliberately uninformative. Catalog size includes the MCP listing even if a CLI
// defers tools. Prefix reuse varies by provider. Neither size estimates nor local timers measure billing.
// Score what reaches the first request. Timing includes local dispatch but no inference or network to a model.
import { MACHINE_PROTOCOL_VERSION } from "@dougbot/adapters/machine-protocol";
import { eq, schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import { laidOut } from "@dougbot/providers";
import {
  addChannelMember,
  BRAIN_KINDS,
  type Brain,
  type BrainTurn,
  bridgeToolsFor,
  computerPrompt,
  createChannel,
  createJobHandlers,
  drainOutbox,
  insertContextItem,
  insertMessage,
  mcpListing,
  postPersonMessage,
  ROUTER_QUIET_MS,
} from "../src";
import { cliAgent, statusOf } from "../test/cli-session-fixtures";
import { turnsWorld } from "./turns";

const rows = Array.from(
  { length: 95 },
  (_, i) => `Recebimento no depósito Alvorada. Lote ${768 + i} conferido por Débora.`,
);
const line = "Pedido OT-4398 agendado para o cais 17, portão musgo, validar com Diego.";
const stock = rows.join("\n");
const report = [...rows.slice(0, 21), line, ...rows.slice(21)].join("\n");
const question = "@dev Qual o portão e o cais do OT-4398?";
const later = Array.from({ length: 21 }, (_, i) => `Conferimos o lote ${305 + i} da empresa Cardoso.`);
const secondPlace = "cais 12, portão cinza";
const reports = {
  // The first user message is outside the CLI handoff's recent budget but inside its older excerpts.
  older: [
    report,
    "Inventário do armazém Cedro.\n".repeat(415),
    "Recebimentos no galpão Norte.\n".repeat(400),
    { reply: "Recebi os três relatórios." },
  ],
  updates: Array.from({ length: 4 }, (_, i) =>
    [`Revisão ${i + 1}`, i === 3 ? report : stock, `Conferência encerrada às ${9 + i}h.`].join("\n"),
  ),
  comparison: [
    report.replace(line, `Pedido OT-6317 segue para o ${secondPlace}.`),
    ...["azul", "verde", "laranja"].map((color) => report.replace("musgo", color)),
    report,
    ...later,
  ],
  pinned: [],
};
const cases: Record<string, string[]> = {
  short: ["OT-4398 passa pelo cais 17, portão musgo."],
  archive: [report, ...later],
  single: [report],
  repeated: [stock, stock, stock, stock, stock, report],
  revisions: Array.from(
    { length: 5 },
    (_, i) => `${i === 4 ? report : stock}\nConferência ${i + 1} finalizada às ${14 + i}h.`,
  ),
};

const session = {
  greeting: "oi",
  short: "Qual é o prazo do pedido OT-4398?",
  work: "Monte uma tabela comparativa dos prazos e riscos dos fornecedores A e B para o próximo trimestre e salve no Drive.",
  context: "O que eu pedi na mensagem anterior? Responda somente com informações desta conversa.",
  code: "Rode os testes do repositório, encontre a causa dos erros e corrija.",
};
const commands = {
  test: "Rode os testes.",
  review: "Review the change!",
  summary: "Resuma o relatório.",
};

export async function conversationEfficiency(
  kind: (typeof BRAIN_KINDS)[number],
  tokens?: (text: string) => number,
  scenario: boolean | "commands" | "reports" = false,
) {
  const sameConversation = scenario === true || scenario === "commands";
  const f = await turnsWorld({ reply: () => ({ chunks: ["Recebido."] }) });
  try {
    const machineId = kind === "model" ? null : await cliAgent(f, { brain: kind, brainFallback: false });
    const turns: BrainTurn[] = [];
    const waits: number[] = [];
    const brain: Brain = {
      kind,
      async *run(turn) {
        turns.push(turn);
        yield { type: "done", text: "Recebido." };
      },
    };
    const handlers = createJobHandlers({
      ...f.jobDeps,
      ...(scenario === "commands" ? { quietMs: ROUTER_QUIET_MS, quietByTyping: true, prewarm: true } : {}),
      onTiming(name, ms) {
        if (name === "claim_to_first_brain_ms") waits.push(ms);
      },
      ...(kind === "model" ? {} : { brains: { [kind]: () => brain } }),
      machines: {
        status: async (id) =>
          statusOf(id, {
            os: "linux",
            orgId: f.org.id,
            protocol: MACHINE_PROTOCOL_VERSION,
            executors: {
              [kind === "claude_code" ? "claude" : kind]: { version: "1.5.23", loggedIn: true },
              detectedAt: new Date().toISOString(),
            },
          }),
      },
    });
    const results = [];
    let previous: { id: string; prefix: string[] } | undefined;
    const trials = sameConversation
      ? Object.entries(scenario === "commands" ? commands : session).map(([label, body]) => ({
          label,
          messages: [],
          requestText: `@dev ${body}`,
        }))
      : Object.entries(scenario === "reports" ? reports : cases).map(([label, messages]) => ({
          label,
          messages,
          requestText:
            label === "comparison" || label === "pinned"
              ? "@dev Compare os portões e cais de OT-4398 e OT-6317."
              : question,
        }));
    for (const { label, messages, requestText } of trials) {
      const channel = sameConversation ? f.general : await createChannel(f.db, f.owner.id, f.org.id, { name: label });
      if (!sameConversation) await addChannelMember(f.db, f.owner.id, f.org.id, channel.id, { agentId: f.agent.id });
      if (label === "pinned") {
        // Use the writer that invalidates a cached absence from an earlier conversation.
        await insertContextItem(f.db, {
          orgId: f.org.id,
          scopeType: "channel",
          scopeId: channel.id,
          channelIds: [channel.id],
          kind: "decision",
          pinned: true,
          content: [
            "Entregas em dias úteis. OT-4398 previsto no cais 2, portão azul.",
            ...rows.slice(0, 5),
            `OT-6317 segue para o ${secondPlace}.`,
            ...rows.slice(5),
            `Correção. ${line}`,
          ].join("\n"),
        });
      }
      for (const entry of messages) {
        await insertMessage(f.db, {
          orgId: f.org.id,
          channelId: channel.id,
          author:
            typeof entry === "string"
              ? { type: "person", userId: f.owner.id }
              : { type: "agent", agentId: f.agent.id, runId: null, hop: 1, stretchId: null },
          body: typeof entry === "string" ? entry : entry.reply,
        });
      }
      await drainOutbox(f.db, handlers);
      const before = f.provider.calls.length;
      const n = turns.length;
      const timing = waits.length;
      const start = performance.now();
      const msg = await postPersonMessage(f, f.owner.id, f.org.id, channel.id, { body: requestText });
      const postMs = performance.now() - start;
      const queries = await statementsDuring(() => drainOutbox(f.db, handlers));
      const elapsedMs = performance.now() - start;
      const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, msg.id));
      const calls = f.provider.calls.slice(before).filter((c) => c.request.tools?.length);
      const raw = calls.find((c) => c.request.maxTokens > 0)?.request;
      const request = raw && laidOut(raw);
      const turn = turns[n];
      if (run?.status !== "done" || waits[timing] === undefined || (kind === "model" ? !request : !turn))
        throw Error(`Incomplete ${kind} ${label}`);
      const text = turn ? computerPrompt(turn) : JSON.stringify(request?.messages);
      const tools = machineId
        ? mcpListing(
            await bridgeToolsFor(f.jobDeps, {
              machineId,
              orgId: f.org.id,
              agentId: f.agent.id,
              runId: run.id,
            }),
          )
        : request?.tools;
      const prefix = [
        turn?.system ?? JSON.stringify(request?.system),
        turn?.conversation ?? "",
        JSON.stringify(tools ?? []),
      ];
      const prefixChars = prefix.reduce((n, part) => n + part.length, 0);
      const prefixTokens = tokens ? prefix.reduce((n, part) => n + tokens(part), 0) : undefined;
      const evidence = label === "pinned" ? [...prefix, text].join("\n") : text;
      results.push({
        kind,
        label,
        queries: queries.length,
        ...(sameConversation
          ? { restricted: [...prefix, text].some((part) => part.includes("limited the evidence to this conversation")) }
          : {
              evidence:
                evidence.includes("cais 17, portão musgo") &&
                (label !== "pinned" || evidence.includes("Entregas em dias úteis.")) &&
                ((label !== "comparison" && label !== "pinned") || evidence.includes(secondPlace)),
              copies: text.split("Lote 771 conferido").length - 1,
            }),
        resumed: turn?.session?.resume ?? false,
        samePrefix: !!(
          turn?.session?.resume &&
          previous &&
          previous.id === turn.session.id &&
          prefix.every((part, i) => part === previous?.prefix[i])
        ),
        prewarms: calls.filter((c) => c.request.maxTokens === 0).length,
        tools: tools?.length ?? 0,
        prefixChars,
        chars: prefixChars + text.length,
        prefixTokens,
        inputTokens: tokens && prefixTokens !== undefined ? prefixTokens + tokens(text) : undefined,
        postMs,
        firstCallMs: waits[timing],
        elapsedMs,
      });
      previous = turn?.session ? { id: turn.session.id, prefix } : undefined;
    }
    return results;
  } finally {
    await f.close();
  }
}

if (import.meta.main) {
  for (const kind of BRAIN_KINDS)
    console.log(
      JSON.stringify(
        await conversationEfficiency(
          kind,
          undefined,
          Bun.argv.includes("--commands")
            ? "commands"
            : Bun.argv.includes("--reports")
              ? "reports"
              : Bun.argv.includes("--session"),
        ),
      ),
    );
}
