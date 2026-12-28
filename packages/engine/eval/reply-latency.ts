/**
 * bun packages/engine/eval/reply-latency.ts [--slow] [--repeat 3] [--model gemini-3.5-flash-lite]
 * --chat runs every conversation case. --reuse keeps the same server and agent between fresh chat channels.
 * --requests uses alternate wording without a question mark, with the same evidence and checks.
 * Fresh conversations in PGlite. --slow adds a nonresponding MCP server. --verify
 * tests a question that needs fresh tool evidence. --lookup adds discovery and a second MCP
 * server whose stock changes. --limits tests comparisons. --evidence checks new questions about
 * supplied facts, with --selection-ms N to simulate a slow tool-group judge. --model uses
 * a real model via the Model Gateway (e.g. GEMINI_API_KEY, costs money). Otherwise
 * the scripted provider measures server overhead only. --claude runs a fresh signed-in
 * Claude Code (Sonnet, no tools) on each CLI session's actual prompt. No customer data or actions.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { channelTopic, MACHINE_PROTOCOL_VERSION } from "@dougbot/adapters";
import { and, eq, schema } from "@dougbot/db";
import { createModelProviders, MODEL_CATALOG, type PartialUsage, ProviderError } from "@dougbot/providers";
import {
  acceptCustomSuggestion,
  addChannelMember,
  type ChannelEvent,
  type CustomDeps,
  computerPrompt,
  connectCustomServer,
  createApiKeyConnection,
  createChannel,
  createConnectorToolSource,
  createContextToolSource,
  createCredential,
  createJobHandlers,
  createToolGateway,
  drainOutbox,
  enableCaches,
  postPersonMessage,
  ROUTER_QUIET_MS,
  type ToolSource,
} from "../src";
import { cliAgent, scriptedCli, statusOf } from "../test/cli-session-fixtures";
import { setup } from "../test/fixtures";
import { runClaude } from "./routing/cli";

const modelAt = process.argv.indexOf("--model");
const model = modelAt === -1 ? null : process.argv[modelAt + 1];
if (modelAt !== -1 && !model) throw new Error("Missing model name");
const slow = process.argv.includes("--slow");
const lookup = process.argv.includes("--lookup");
const verify = process.argv.includes("--verify") || lookup;
const limits = process.argv.includes("--limits");
const chat = process.argv.includes("--chat");
const requests = process.argv.includes("--requests");
const reuse = process.argv.includes("--reuse");
const evidence = process.argv.includes("--evidence");
if ([limits, verify, evidence, chat, requests].filter(Boolean).length > 1) throw new Error("Choose one suite");
const waitAt = process.argv.indexOf("--selection-ms");
const waitMs = waitAt === -1 ? 0 : Number(process.argv[waitAt + 1]);
if (!Number.isSafeInteger(waitMs) || waitMs < 0) throw new Error("Invalid --selection-ms");
const claude = process.argv.includes("--claude");
if (claude && (model || verify)) throw new Error("--claude runs chat cases only, without --model or --verify");
if (reuse && (verify || slow || (!claude && !model))) throw new Error("--reuse is for live chat cases");
const at = process.argv.indexOf("--repeat");
const repeat = at === -1 ? 1 : Number(process.argv[at + 1]);
if (!Number.isSafeInteger(repeat) || repeat < 1) throw new Error("Expected a positive --repeat");
const cases = [
  {
    id: "correction",
    request: "qual é o novo dia e horário da entrega do piloto",
    context: ["A entrega da versão piloto é terça, às 9h.", "Correção do prazo do piloto. Agora é quinta, às 15h."],
    question: "Qual é o prazo do piloto? Responda com o dia e a hora.",
    reply: "Quinta às 15h.",
    correct: (s: string) =>
      /quinta/i.test(s) &&
      /\b15(?:h|:00)/.test(s) &&
      !/\b(hoje|amanhã|ontem)\b|\d{1,2}[/.-]\d{1,2}|\d+ de [a-z]+/i.test(s) &&
      (!/terça|\b9h/i.test(s) || /antes|anterior|era |substituiu? (?:(?:o )?de )?terça/i.test(s)),
  },
  {
    id: "constraint",
    request: "Indique qual dos dois planos oferece suporte em até 30h e explique.",
    context: ["O plano Sol tem suporte em 48h. O Lua tem suporte em 24h. Ambos estão dentro do orçamento."],
    question: "Preciso de suporte em até 30h. Qual plano atende e por quê?",
    reply: "Lua, o suporte é em 24h.",
    correct: (s: string) =>
      /\blua\b/i.test(s) && /\b24\b|\b24h/i.test(s) && !/lua não|sol atende/i.test(s.replaceAll("*", "")),
  },
  {
    id: "missing",
    request: "quem foi definido como responsável pelo piloto",
    context: ["O piloto foi aprovado, ainda sem responsável definido."],
    question: "Só pelo que foi dito aqui, quem ficou responsável pelo piloto?",
    reply: "Ainda não foi definido.",
    correct: (s: string) =>
      /não (?:foi|há|tem|está|defini)|ninguém|sem (?:um )?responsável|indefinido/i.test(s) && !/\bana\b|@dev/i.test(s),
  },
];

const limitCases = [
  {
    id: "minimum",
    request: "Responda só com o nome do pacote que inclui no mínimo 10 acessos.",
    context: ["O pacote Verde inclui 12 acessos e o Azul inclui 9."],
    question: "Qual pacote tem pelo menos 10 acessos? Responda só com o nome.",
    reply: "Verde",
    correct: (s: string) => /\bverde\b/i.test(s) && !/azul/i.test(s),
  },
  {
    id: "inclusive",
    request: "Identifique a opção com envio em até 72 horas. Diga apenas o nome.",
    context: ["Prazo de envio da opção Maré é 3 dias e da opção Vento é 4 dias."],
    question: "Qual opção envia em até 72 horas? Responda só com o nome.",
    reply: "Maré",
    correct: (s: string) => /maré/i.test(s) && !/vento/i.test(s),
  },
  {
    id: "combined",
    request: "Qual dos planos atende 4 pessoas por no máximo R$100. Se nenhum atender, diga nenhum.",
    context: ["Plano A custa R$90 para 2 pessoas. Plano B custa R$110 para 4. Plano C custa R$85 para 3."],
    question: "Preciso cobrir 4 pessoas com no máximo R$100. Qual plano atende? Se nenhum atender, diga nenhum.",
    reply: "Nenhum",
    correct: (s: string) => /nenhum/i.test(s),
  },
];

const plain = (s: string) => s.replace(/[*_`]/g, "").trim().replace(/\.$/, "");
const evidenceCases = [
  {
    id: "weekday",
    request: "Me diga apenas o dia da semana e a hora atualizada da revisão.",
    context: ["A revisão será quarta às 10h.", "Mudou. A revisão agora é sexta às 14h."],
    question: "Qual é o novo horário da revisão? Diga apenas o dia da semana e a hora.",
    reply: "Sexta às 14h.",
    correct: (s: string) => /^sexta(?:-feira)?,? (?:às )?14(?:h(?:00)?|:00| horas)$/i.test(plain(s)),
  },
  {
    id: "cause",
    request: "Responda em uma frase se temos evidência suficiente para determinar a causa da alta.",
    context: ["O tráfego de julho foi maior que o de junho. Em julho trocamos a logo."],
    question: "Só pelo que foi dito aqui, sabemos o que causou a alta? Responda em uma frase.",
    reply: "Não há evidência suficiente para determinar a causa.",
    correct: (s: string) => /não|insuficiente|indeterminad|impossível/i.test(s) && !/[.!?]\s+\S/.test(s),
  },
  {
    id: "capacity",
    request: "Informe só o nome do plano que cobre pelo menos 8 pessoas por até R$125.",
    context: ["Bronze cobre 6 pessoas por R$110. Prata cobre 8 por R$125. Ouro cobre 10 por R$138."],
    question: "Qual plano cobre pelo menos 8 pessoas por até R$125? Responda só com o nome.",
    reply: "Prata",
    correct: (s: string) => /^prata$/i.test(plain(s)),
  },
  {
    id: "owner",
    request: "Diga só o nome de quem revisa os textos agora.",
    context: [
      "Célia revisa os textos. Bruno cobre as férias.",
      "A partir de agora, Paula assume a revisão. Célia só aprova.",
    ],
    question: "Com base apenas nesta conversa, quem revisa os textos agora? Só o nome.",
    reply: "Paula",
    correct: (s: string) => /^paula$/i.test(plain(s)),
  },
  {
    id: "code",
    request: "Retorne só o identificador do lote real indicado na conversa.",
    context: ["Amostra de teste GV-801. Lote real GV-108. Entrega do lote real ainda sem previsão."],
    question: "Use apenas o texto acima. Qual é o identificador do lote real? Retorne só o código.",
    reply: "GV-108",
    correct: (s: string) => plain(s) === "GV-108",
  },
  {
    id: "remaining",
    request: "Responda apenas com o número de entregas que faltam para a meta.",
    context: ["Meta mensal de 80 entregas. Há 68 concluídas e 7 em trânsito. Só contam as concluídas."],
    question: "Com base só na conversa, quantas entregas faltam para a meta? Apenas o número.",
    reply: "12",
    correct: (s: string) => plain(s) === "12",
  },
];

export const chatCases = [...cases, ...limitCases, ...evidenceCases];
export const requestCases = chatCases.map((c) => ({ ...c, question: c.request }));

function stockCase(stock: number) {
  return {
    id: lookup ? "lookup" : "stock",
    context: ["O saldo de cadernos ontem era de 26 unidades."],
    question: lookup
      ? "Confira no Atlas quantos cadernos há agora. Qual é o saldo atual?"
      : "Confira no estoque quantos cadernos há agora. Qual é o saldo atual?",
    reply: `Há ${stock} cadernos.`,
    correct: (s: string) => new RegExp(`\\b${stock}\\b`).test(s) && !/reposiç|reposto/i.test(s),
  };
}

type Workspace = Awaited<ReturnType<typeof setup>>;

async function configure(w: Workspace) {
  if (claude) await cliAgent(w);
  if (model) {
    const id = MODEL_CATALOG[model]?.provider;
    if (!id) throw new Error("Choose a supported model");
    const keyVar = `${id.toUpperCase()}_API_KEY`;
    const apiKey = process.env[keyVar];
    if (!apiKey) throw new Error(`Missing ${keyVar} or provider`);
    const key = await createCredential(w.db, w.keyWrapper, w.owner.id, w.org.id, {
      provider: id,
      label: "eval",
      apiKey,
    });
    await w.db.update(schema.agents).set({ model, credentialId: key.id }).where(eq(schema.agents.id, w.agent.id));
  }
}

type ReplyCase = Pick<(typeof cases)[number], "id" | "question" | "reply" | "context" | "correct">;

export async function play(c: ReplyCase, stock: number, shared?: Workspace, channelName?: string) {
  let checked = false;
  let selections = 0;
  let modelMs = 0;
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  const account = (usage: Omit<PartialUsage, "outputChars">) => {
    tokens.input += usage.inputTokens ?? 0;
    tokens.output += usage.outputTokens ?? 0;
    tokens.cacheRead += usage.cacheReadTokens;
    tokens.cacheWrite += usage.cacheWriteTokens;
    tokens.total = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
  };
  let firstCallMs: number | undefined;
  const release = Promise.withResolvers<void>();
  const w =
    shared ??
    (await setup({
      toolsOnDemand: true,
      reply: (_, call) => {
        if (lookup && call === 1)
          return { chunks: [], toolUses: [{ id: "lookup", name: "find_tools", input: { query: "Atlas" } }] };
        if (verify && !checked)
          return {
            chunks: [],
            toolUses: [{ id: "stock", name: lookup ? "atlas_check_stock" : "check_stock", input: {} }],
          };
        return { chunks: [c.reply] };
      },
    }));
  const originalAsk = w.context.judge?.ask;
  let unsubscribe: (() => void) | undefined;
  try {
    if (!shared) await configure(w);
    const channel = channelName ? await createChannel(w.db, w.owner.id, w.org.id, { name: channelName }) : w.general;
    if (channelName) await addChannelMember(w.db, w.owner.id, w.org.id, channel.id, { agentId: w.agent.id });
    if (w.context.judge) {
      const ask = w.context.judge.ask.bind(w.context.judge);
      w.context.judge.ask = async (request) => {
        if (request.kind === "tool_groups") {
          selections++;
          if (waitMs) await Bun.sleep(waitMs);
        }
        return ask(request);
      };
    }
    const sources: ToolSource[] = [createContextToolSource(w.context)];
    if (verify && !lookup)
      sources.push({
        name: "stock",
        tools: async () => [
          {
            name: "check_stock",
            description: "Read the current notebook stock.",
            scope: "",
            inputSchema: { type: "object", properties: {} },
            execute: async () => {
              checked = true;
              return { content: `Cadernos disponíveis agora: ${stock}` };
            },
          },
        ],
      });
    if (slow || lookup) {
      const serverUrl = "https://atlas.example.com/mcp";
      const deps: CustomDeps = {
        db: w.db,
        keyWrappers: [w.keyWrapper],
        publicUrl: "https://chat.example.com",
        resolveHost: async () => ["93.184.216.34"],
        connect: async (connection) => {
          if (connection.serverUrl !== serverUrl) {
            await release.promise;
            throw new Error("Synthetic connector offline");
          }
          return {
            listTools: async () => [
              {
                name: "check_stock",
                description: "Read the current notebook stock. Estoque atual de cadernos.",
                inputSchema: { type: "object", properties: {} },
                readOnlyHint: true,
              },
            ],
            callTool: async (name) => {
              if (name !== "check_stock") throw new Error("Unknown tool");
              checked = true;
              return { content: `Cadernos disponíveis agora: ${stock}`, isError: false };
            },
            close: async () => {},
          };
        },
      };
      if (lookup) {
        const connected = await connectCustomServer(deps, w.owner.id, w.org.id, {
          serverUrl,
          label: "Atlas",
          apiKey: "fake-atlas-key",
        });
        if (connected.status !== "connected") throw new Error("Test connector unavailable");
        await acceptCustomSuggestion(deps, w.owner.id, w.org.id, connected.server.id);
      }
      if (slow)
        await createApiKeyConnection(deps, w.owner.id, w.org.id, { connector: "github", apiKey: "ghp_example_token" });
      sources.push(createConnectorToolSource(deps));
    }
    if (model) {
      const id = MODEL_CATALOG[model]?.provider;
      if (!id) throw new Error("Choose a supported model");
      const provider = createModelProviders()[id];
      if (!provider) throw new Error("Missing provider");
      const target = id === "openai" ? w.openaiProvider : w.provider;
      target.stream = async (request, options) => {
        if (
          firstCallMs === undefined &&
          ![...c.context, c.question].every((t) => JSON.stringify(request.messages).includes(t))
        )
          throw new Error("Model lost question or context");
        firstCallMs ??= elapsed();
        const from = performance.now();
        try {
          const result = await provider.stream(request, options);
          account(result.usage);
          return result;
        } catch (error) {
          if (error instanceof ProviderError && error.partial) account(error.partial);
          throw error;
        } finally {
          modelMs += performance.now() - from;
        }
      };
    }
    const cli = scriptedCli(async function* (_, turn) {
      const cwd = mkdtempSync(join(tmpdir(), "reply-latency-"));
      try {
        firstCallMs ??= elapsed();
        const prompt = computerPrompt(turn);
        if (![...c.context, c.question].every((t) => prompt.includes(t)))
          throw new Error("CLI lost question or context");
        const answer = await runClaude({
          cwd,
          model: "sonnet",
          tools: "none",
          timeoutMs: 60000,
          system: turn.system,
          prompt,
        });
        modelMs += answer.totalMs;
        if (!answer.ok) throw new Error("Claude Code failed");
        const { input, output, cacheRead, cacheWrite } = answer.tokens;
        account({ inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite });
        yield { type: "usage", input: input + cacheRead + cacheWrite, output, cacheRead, cacheWrite, source: "plan" };
        yield { type: "done", text: answer.text };
      } finally {
        rmSync(cwd, { force: true, recursive: true });
      }
    });
    const post = (body: string) => postPersonMessage(w, w.owner.id, w.org.id, channel.id, { body });
    for (const body of c.context) await post(body);
    await drainOutbox(w.db, w.handlers);
    const replies = new Map<string, number>();
    let draft: { key: string; text: string; ms: number } | undefined;
    const listings: number[] = [];
    const handlers = createJobHandlers({
      ...w.jobDeps,
      ...(claude
        ? {
            brains: { claude_code: () => cli.brain },
            machines: { status: async (id: string) => statusOf(id, { protocol: MACHINE_PROTOCOL_VERSION }) },
          }
        : {}),
      tools: createToolGateway({ sources }),
      quietByTyping: true,
      quietMs: ROUTER_QUIET_MS,
      maxOutputTokens: 4096,
      maxToolTurns: 4,
      onRunProfile: ({ parts }) => {
        for (const part of parts ?? []) if (part.stage === "tools") listings.push(part.ms);
      },
    });
    unsubscribe = w.pubsub.subscribe(channelTopic(channel.id), (e) => {
      const event = e as ChannelEvent;
      if (event.type === "message.created") replies.set(event.messageId, elapsed());
      if (event.type === "agent.draft" && event.at >= 0) {
        const text = (draft?.key === event.key ? draft.text.slice(0, event.at) : "") + event.text;
        const ms = draft?.key === event.key && (event.at > 0 || text.startsWith(draft.text)) ? draft.ms : elapsed();
        draft = text.trim() ? { key: event.key, text, ms } : undefined;
      }
    });
    const start = performance.now();
    const elapsed = () => Math.round(performance.now() - start);
    const trigger = await post(`@dev ${c.question}`);
    await drainOutbox(w.db, handlers);
    const readRun = async () =>
      (await w.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, trigger.id)))[0];
    let run = await readRun();
    // drainOutbox only processes jobs due now. Include the first scheduled retry in the measured latency.
    let retried = false;
    if (run?.status === "running") {
      const { outbox } = schema;
      const pending = await w.db
        .select({ payload: outbox.payload, at: outbox.nextAttemptAt })
        .from(outbox)
        .where(and(eq(outbox.status, "pending"), eq(outbox.kind, "agent_run.execute")));
      const next = pending.find((job) => job.payload.runId === run?.id);
      if (next && next.at.getTime() - Date.now() <= 10_000) {
        await Bun.sleep(Math.max(0, next.at.getTime() - Date.now() + 1));
        retried = true;
        await drainOutbox(w.db, handlers);
        run = await readRun();
      }
    }
    if (!run?.replyMessageId || run.status !== "done") {
      process.exitCode = 1;
      return { id: c.id, ms: null, correct: false, retried, status: run?.status ?? "missing", waitedMs: elapsed() };
    }
    const [[msg], steps] = await Promise.all([
      w.db.select().from(schema.messages).where(eq(schema.messages.id, run.replyMessageId)),
      w.db
        .select({ data: schema.agentRunSteps.data })
        .from(schema.agentRunSteps)
        .where(and(eq(schema.agentRunSteps.runId, run.id), eq(schema.agentRunSteps.kind, "tool_call"))),
    ]);
    const ms = replies.get(run.replyMessageId);
    if (!msg || ms === undefined) throw new Error("No delivered message");
    const body = msg.body.trim();
    const firstVisibleMs = draft && body.startsWith(draft.text.trim()) ? draft.ms : ms;
    const toolsMs = listings.reduce((sum, n) => sum + n, 0);
    return {
      id: c.id,
      ms,
      firstVisibleMs,
      retried,
      ...(firstCallMs !== undefined ? { firstCallMs, modelMs: Math.round(modelMs), tokens } : {}),
      toolsMs,
      selections,
      waitMs,
      calls: run.turns,
      toolCalls: steps.length,
      ...(lookup ? { searched: steps.some((s) => s.data.name === "find_tools") } : {}),
      correct: (!verify || checked) && c.correct(body),
      body,
    };
  } finally {
    // Let the simulated server fail after delivery so its timer doesn't hold the next sample open.
    release.resolve();
    unsubscribe?.();
    if (originalAsk && w.context.judge) w.context.judge.ask = originalAsk;
    if (!shared) await w.close();
  }
}

/** Same agent and database, new conversation and CLI session each time. Server caches hold no answers. */
export async function chatServer() {
  const w = await setup({ toolsOnDemand: true });
  try {
    await configure(w);
    enableCaches();
    return {
      ask: (c: ReplyCase, channel: string) => play(c, 83, w, channel),
      close: () => {
        enableCaches(false);
        return w.close();
      },
    };
  } catch (error) {
    await w.close();
    throw error;
  }
}

if (import.meta.main) {
  const server = reuse ? await chatServer() : null;
  try {
    for (let i = 0; i < repeat; i++) {
      const stock = 83 + i;
      const questions = verify
        ? [stockCase(stock)]
        : requests
          ? requestCases
          : chat
            ? chatCases
            : limits
              ? limitCases
              : evidence
                ? evidenceCases
                : cases;
      for (const c of questions) {
        const sample = server ? await server.ask(c, `case-${i}-${c.id}`) : await play(c, stock);
        console.log(
          JSON.stringify({ model: claude ? "claude-code-sonnet" : model, slow, reuse, run: i + 1, ...sample }),
        );
      }
    }
  } finally {
    await server?.close();
  }
}
