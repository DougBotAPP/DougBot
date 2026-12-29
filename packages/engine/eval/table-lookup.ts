// bun packages/engine/eval/table-lookup.ts [--flights | --amended | --dispatch | --series | --compare] [--set 1] [--socket /path/to/llama.sock]
// A fresh channel per lookup. With a local llama-server, give one model each engine's
// text (without any tool schemas or a tool loop) and check what reaches the person.
// Without it, inspect the first request only. No account or network service is needed.
import { MACHINE_PROTOCOL_VERSION } from "@dougbot/adapters/machine-protocol";
import { eq, schema } from "@dougbot/db";
import { laidOut, systemText, textOf } from "@dougbot/providers";
import {
  addChannelMember,
  BRAIN_KINDS,
  type Brain,
  computerPrompt,
  createChannel,
  createHistoryToolSource,
  createJobHandlers,
  drainOutbox,
  HANDOFF_START,
  HISTORY_READ_TOOL,
  type HistoryPageResult,
  insertMessage,
  postPersonMessage,
  systemWithConversation,
} from "../src";
import { cliAgent, statusOf } from "../test/cli-session-fixtures";
import { turnsWorld } from "./turns";

type Kind = (typeof BRAIN_KINDS)[number];
type Scenario = "orders" | "flights" | "amended" | "dispatch" | "series" | "compare";
type Turn = { role: "system" | "assistant" | "user"; content: string };
type Completion = { answer: string; input: number; output: number; ms: number; prefillMs: number; cached: number };
type Reader = (messages: Turn[]) => Promise<Completion>;

// A separate set with text rather than numeric answers, and different target columns.
function dispatchCase(index: number) {
  const count = 64,
    target = (17 + index * 27) % count,
    english = index >= 4;
  const fields = english
    ? ["Batch", "City", "Driver", "Bay", "Seal"]
    : ["Lote", "Cidade", "Motorista", "Doca", "Lacre"];
  const row = (i: number) => [
    `LT-${75100 + i}`,
    ["Curitiba", "São Paulo", "Vitória", "Belém", "Recife", "Natal", "Itu"][(i + 2 * index) % 7],
    ["Luana", "Bruno", "Flávia", "Otávio", "José", "Leila"][(i * 5 + index) % 6],
    `D${((i + index * 3) % 13) + 1}`,
    `ZR${((i * 51 + index * 313) % 9900) + 100}`,
  ];
  const column = 1 + (index % 4);
  const separator = english ? "," : ";";
  const rows = Array.from({ length: count }, (_, i) => row(i).join(separator));
  const article = column === 2 || column === 4 ? "o" : "a";
  const question = english
    ? `@dev What's the ${fields[column]} of the batch ${row(target)[0]}? Give just the value.`
    : `@dev Qual ${article} ${fields[column]} do lote ${row(target)[0]}? Responda somente com o valor.`;
  return {
    question,
    answer: String(row(target)[column]),
    body: [fields.join(separator), ...rows].join("\n"),
    source: rows[target] as string,
    other: rows[(target + 1) % count] as string,
    update: undefined,
  };
}

// Consecutively numbered batches. A lookup can name a normal batch or
// an exception. Compare two with a third, very similar value between them.
function stockCase(index: number, pair: boolean) {
  const en = index % 2 === 1;
  const count = 96;
  const first = ((index * 13) % 31) + 9;
  const second = 81 - ((index * 7) % 23);
  const base = 236 + index * 11;
  const changed = 493 + index * 19;
  const later = 731 + index * 13;
  const key = (i: number) => `LT-${3100 + index * 400 + i}`;
  const focus = pair || index % 4 < 2 ? first : first + 2;
  const rows = Array.from({ length: count }, (_, i) => {
    const amount = i === first ? changed : i === second ? later : i === 49 ? changed + 1 : base;
    return en
      ? `Batch ${key(i)} | North depot | Available: ${amount} boxes | Reserved: 32`
      : `Lote ${key(i)} | Depósito Norte | Disponível: ${amount} caixas | Reserva: 32`;
  });
  const a = index % 3 === 0 ? second : first;
  const b = a === first ? second : first;
  const question = pair
    ? en
      ? `@dev Compare the available quantities of ${key(a)} and ${key(b)}.`
      : `@dev Compare as quantidades disponíveis de ${key(a)} e ${key(b)}.`
    : en
      ? `@dev How many boxes are available for batch ${key(focus)}? Return only the number.`
      : `@dev Quantas caixas estão disponíveis no lote ${key(focus)}? Responda apenas com o número.`;
  return {
    question,
    answer: String(focus === first ? changed : base),
    body: rows.join("\n"),
    source: rows[focus] as string,
    other: rows[5] as string,
    ...(pair
      ? {
          comparison: {
            source: rows[second] as string,
            first: key(first),
            second: key(second),
            values: [changed, later],
          },
        }
      : {}),
    update: undefined,
  };
}

type Lookup = Omit<ReturnType<typeof stockCase>, "update"> & { update?: string };
export function lookupCase(index: number, scenario: Scenario = "orders"): Lookup {
  if (scenario === "dispatch") return dispatchCase(index);
  if (scenario === "series" || scenario === "compare") return stockCase(index, scenario === "compare");
  const flights = scenario !== "orders";
  const count = flights ? 80 : 240;
  const target = flights ? (79 + index * 23) % count : (47 + index * 29) % count;
  const row = (i: number) =>
    flights
      ? [
          `DX-${81000 + i}`,
          String(100 + ((i * 43 + index * 13) % 310)),
          ["New York", "London", "San Diego", "Oslo"][i % 4],
          `${10 + (i % 13)}:${String((i * 5) % 60).padStart(2, "0")}`,
          String(80 + ((i * 3) % 130)),
        ]
      : [
          `OS-${4300 + i}`,
          ["Norte", "Sul", "Central", "Oeste"][i % 4],
          `Bloco ${(i % 7) + 1}`,
          String(1000 + ((i * 137 + 319 * index + 103) % 8999)),
          String(10 + ((i * 37 + index * 113) % 80)),
        ];
  const sep = flights ? "|" : ([";", "\t", ","][index % 3] as string);
  const header = flights
    ? ["Flight", "Gate", "City", "Time", "Seats"]
    : ["Pedido", "Região", "Setor", "Ramal", "Caixas"];
  const list = Array.from({ length: count }, (_, i) => row(i));
  const answer = scenario === "amended" ? String(331 - 23 * index) : String(row(target)[flights ? 1 : 3]);
  const update =
    scenario === "amended" ? `Gate change for flight ${row(target)[0]}. The new gate is ${answer}.` : undefined;
  const body = [header, ...list].map((r) => r.join(sep)).join("\n");
  const question = flights
    ? `@dev What is the gate for flight ${row(target)[0]}? Return only the number.`
    : `@dev Qual é o ramal do pedido ${row(target)[0]}? Responda apenas com o número.`;
  return {
    body,
    question,
    answer,
    update,
    source: list[target]?.join(sep) as string,
    other: list[(target + 1) % count]?.join(sep) as string,
  };
}

export async function evaluateLookup(kind: Kind, index: number, scenario: Scenario, reader?: Reader) {
  const example = lookupCase(index, scenario);
  const receipts: Completion[] = [];
  let prompt = "";
  let result: Completion | undefined;
  const f = await turnsWorld({
    reply: () => ({
      chunks: [result?.answer ?? "Recebido."],
      ...(result ? { usage: { inputTokens: result.input, outputTokens: result.output } } : {}),
    }),
  });
  const run = async (messages: Turn[]) => {
    if (!prompt) prompt = messages.map((m) => m.content).join("\n");
    if (!reader) return "Recebido.";
    result = await reader(messages);
    receipts.push(result);
    return result.answer;
  };
  try {
    const { db, org, agent, owner } = f;
    const channel = await createChannel(db, owner.id, org.id, { name: "expedicao" });
    await addChannelMember(db, owner.id, org.id, channel.id, { agentId: agent.id });
    if (kind !== "model") await cliAgent(f, { brain: kind, brainFallback: false });
    const brain: Brain = {
      kind,
      async *run(turn) {
        const text = await run([
          { role: "system", content: systemWithConversation(turn) },
          { role: "user", content: computerPrompt(turn) },
        ]);
        yield { type: "done", text };
      },
    };
    const stream = f.provider.stream.bind(f.provider);
    f.provider.stream = async (request, opts) => {
      if (kind === "model" && request.maxTokens > 0 && request.tools?.length) {
        const { system, messages } = laidOut(request);
        await run([
          { role: "system", content: systemText(system) },
          ...messages.map((m) => ({ role: m.role, content: textOf(m.content) })),
        ]);
      }
      return stream(request, opts);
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
    const report = await insertMessage(db, {
      orgId: org.id,
      channelId: channel.id,
      author: { type: "person", userId: owner.id },
      body: example.body,
    });
    if (scenario === "flights" || scenario === "amended")
      await insertMessage(db, {
        orgId: org.id,
        channelId: channel.id,
        author: { type: "agent", agentId: agent.id, runId: null, hop: 1, stretchId: null },
        body: "I have the departures list.",
      });
    if (example.update)
      await insertMessage(db, {
        orgId: org.id,
        channelId: channel.id,
        author: { type: "person", userId: owner.id },
        body: example.update,
      });
    await drainOutbox(db, handlers);
    const start = performance.now();
    const asked = await postPersonMessage(f, owner.id, org.id, channel.id, { body: example.question });
    await drainOutbox(db, handlers);
    const elapsed = performance.now() - start;
    const [row] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, asked.id));
    if (row?.status !== "done" || !row.replyMessageId || !prompt)
      throw Error(`Incomplete ${kind} ${index} ${row?.status}`);
    const [[reply], [source]] = await Promise.all([
      db.select().from(schema.messages).where(eq(schema.messages.id, row.replyMessageId)),
      db.select().from(schema.messages).where(eq(schema.messages.id, report.id)),
    ]);
    // Outside the timed turn, check the exact reference with the regular history reader.
    const ctx = {
      db,
      orgId: org.id,
      agentId: agent.id,
      runId: row.id,
      channelId: channel.id,
      threadRootId: row.threadRootId,
      triggerMessageId: asked.id,
    };
    const tool = (await createHistoryToolSource().tools(ctx)).find((t) => t.name === HISTORY_READ_TOOL);
    const read = await tool?.execute({ messageId: report.id }, ctx);
    const reopened =
      !!read && !read.isError && (JSON.parse(read.content) as HistoryPageResult).messages[0]?.text === example.body;
    const pair = example.comparison;
    const numbers = new Set(reply?.body.match(/\d+/g));
    return {
      kind,
      index,
      scenario,
      updated: !!example.update && prompt.includes(example.update),
      handoff: prompt.includes(HANDOFF_START),
      elapsed,
      chars: prompt.length,
      matched: prompt.includes(example.source) && (!pair || prompt.includes(pair.source)),
      other: prompt.includes(example.other),
      cited: prompt.includes(report.id),
      original: source?.body === example.body,
      reopened,
      ...(reader
        ? {
            receipts,
            reply: reply?.body,
            ...(pair
              ? {
                  keys: [pair.first, pair.second],
                  required: pair.values,
                  bothValues: pair.values.every((n) => numbers.has(String(n))),
                }
              : { expected: example.answer, correct: reply?.body.trim() === example.answer }),
          }
        : {}),
    };
  } finally {
    await f.close();
  }
}

function localReader(socket: string, maxTokens: number): Reader {
  return async (messages) => {
    const start = performance.now();
    const response = await fetch("http://localhost/v1/chat/completions", {
      unix: socket,
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        messages,
        max_tokens: maxTokens,
        temperature: 0,
        seed: 42,
        cache_prompt: false,
        chat_template_kwargs: { enable_thinking: false },
      }),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw Error(`local model HTTP ${response.status}`);
    }
    const r = (await response.json()) as {
      choices: { message: { content: string } }[];
      usage: { prompt_tokens: number; completion_tokens: number };
      timings: { prompt_ms: number; cache_n: number };
    };
    const answer = r.choices[0]?.message.content;
    if (!answer) throw Error("No local answer");
    return {
      answer,
      input: r.usage.prompt_tokens,
      output: r.usage.completion_tokens,
      ms: performance.now() - start,
      prefillMs: r.timings.prompt_ms,
      cached: r.timings.cache_n,
    };
  };
}

if (import.meta.main) {
  const flag = Bun.argv.indexOf("--socket");
  const path = flag > 0 ? Bun.argv[flag + 1] : undefined;
  if (flag > 0 && !path?.startsWith("/")) throw Error("Provide an absolute path to the model's Unix socket.");
  const read = path ? localReader(path, Bun.argv.includes("--compare") ? 160 : 48) : undefined;
  const only = Bun.argv.indexOf("--only");
  const kinds = only < 0 ? BRAIN_KINDS : BRAIN_KINDS.filter((k) => Bun.argv[only + 1]?.split(",").includes(k));
  if (!kinds.length) throw Error("No matching brains.");
  const scenario = Bun.argv.includes("--series")
    ? "series"
    : Bun.argv.includes("--compare")
      ? "compare"
      : Bun.argv.includes("--dispatch")
        ? "dispatch"
        : Bun.argv.includes("--amended")
          ? "amended"
          : Bun.argv.includes("--flights")
            ? "flights"
            : "orders";
  // Keep the pilot, comparison and independent check on separate batches of records.
  const flagSet = Bun.argv.indexOf("--set");
  const batch = flagSet > 0 ? Number(Bun.argv[flagSet + 1]) : 0;
  if (![0, 1, 2].includes(batch) || (batch && scenario !== "series" && scenario !== "compare"))
    throw Error("Use --set 0, 1 or 2 with --series or --compare.");
  const offset = batch * BRAIN_KINDS.length;
  for (const kind of kinds)
    console.log(
      "@lookup",
      JSON.stringify(await evaluateLookup(kind, BRAIN_KINDS.indexOf(kind) + offset, scenario, read)),
    );
}
