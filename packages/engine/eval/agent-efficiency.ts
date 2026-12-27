// bun packages/engine/eval/agent-efficiency.ts
// Synthetic workspaces and a scripted provider. Supply a tokenizer to measure token counts as well as characters.
import { eq, schema } from "@dougbot/db";
import { addChannelMember, createChannel, drainOutbox, indexSource, insertMessage, postPersonMessage } from "../src";
import type { ContextItem } from "../src/context/items";
import { pickDistinct, retrieveForRun } from "../src/context/tools";
import { logOutput, SANDBOX_LIMITS, truncateOutput } from "../src/sandbox";
import { setup } from "../test/fixtures";
import { turnsWorld } from "./turns";

function median(ms: number[]) {
  ms.sort((a, b) => a - b);
  const left = ms[Math.floor((ms.length - 1) / 2)];
  const right = ms[Math.floor(ms.length / 2)];
  if (left === undefined || right === undefined) throw Error("No timing samples");
  return (left + right) / 2;
}
const clients = [
  "Marfim",
  "Jatobá",
  "Aurora",
  "Horizonte",
  "Cedro",
  "Ágata",
  "Pérola",
  "Sol",
  "Ipê",
  "Jade",
  "Violeta",
  "Rubi",
];
const question = (i: number) => `Qual é o endereço de entrega do pedido NF-${1000 + i}?`;
const evidence = (i: number) =>
  `Pedido NF-${1000 + i} tem entrega no endereço ${clients[Math.floor(i / 3)]} ${(i % 3) + 1}.`;

function distinct(count: number, shared: number) {
  const notes = Array.from(
    { length: count },
    (_, i) =>
      ({
        id: String(i),
        kind: "note",
        title: "",
        subjectKey: "",
        updatedAt: new Date(i),
        content: Array.from({ length: 48 }, (_, j) => (j < shared ? `common${j}` : `product${i}feature${j}`)).join(" "),
      }) as ContextItem,
  );
  const samples = [];
  for (let i = 0; i < 12; i++) {
    const start = performance.now();
    const picked = pickDistinct(notes, "");
    if (i >= 3) samples.push(performance.now() - start);
    if (picked.length !== count) throw Error("Lost a distinct note");
  }
  return { notes: count, sharedWords: shared, distinctMedianMs: median(samples) };
}

// A single search across old messages in another public channel. An agent has to open every
// message whose search result didn't include the requested fact. Count even the retry's input.
export async function lookupRun(tokens?: (text: string) => number) {
  const places = clients.slice(0, 6);
  const found = new Set<string>();
  const opened = new Set<string>();
  const f = await setup({
    contextTools: true,
    reply: ({ messages }) => {
      const last = messages.at(-1)?.content;
      const results =
        typeof last === "string" ? [] : (last?.flatMap((b) => (b.type === "tool_result" ? [b.content] : [])) ?? []);
      if (!results.length)
        return {
          chunks: [],
          toolUses: [{ id: "find", name: "search_context", input: { query: "remanejamento", kinds: ["message"] } }],
        };
      for (const result of results) {
        for (const m of result.matchAll(/destino (\p{L}+) confirmado/gu)) if (m[1]) found.add(m[1]);
      }
      if (found.size === places.length) return { chunks: [[...found].sort().join(", ")] };
      const toolUses = results
        .flatMap((text) => text.split("\n"))
        .flatMap((line) => {
          const id = /\[message\] id=([a-f0-9-]+)/.exec(line)?.[1];
          if (!id || opened.has(id) || line.includes("destino ")) return [];
          opened.add(id);
          return [{ id: `open_${opened.size}`, name: "expand", input: { item_id: id } }];
        });
      if (!toolUses.length) throw Error("No more messages to open");
      return { chunks: [], toolUses };
    },
  });
  try {
    const channel = await createChannel(f.db, f.owner.id, f.org.id, { name: "logistica" });
    await addChannelMember(f.db, f.owner.id, f.org.id, channel.id, { agentId: f.agent.id });
    for (const [i, place] of places.entries()) {
      const notes = "Registro das tratativas com as transportadoras e atas de reunião da equipe. ".repeat(i * 27);
      const msg = await insertMessage(f.db, {
        orgId: f.org.id,
        channelId: channel.id,
        author: { type: "person", userId: f.owner.id },
        body: `${notes}Remanejamento do lote ${i + 1}, destino ${place} confirmado.`,
      });
      await indexSource(f.context, { orgId: f.org.id, kind: "message", sourceId: msg.id });
    }
    await drainOutbox(f.db, f.handlers);
    const before = f.provider.calls.length;
    const start = performance.now();
    const trigger = await postPersonMessage(f, f.owner.id, f.org.id, f.general.id, {
      body: "@dev Consulte o histórico de logística e liste os seis destinos confirmados.",
    });
    await drainOutbox(f.db, f.handlers);
    const ms = performance.now() - start;
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, trigger.id));
    if (run?.status !== "done" || !run.replyMessageId)
      throw Error(`Incomplete lookup (${run?.status}, ${found.size} destinations)`);
    const [reply] = await f.db.select().from(schema.messages).where(eq(schema.messages.id, run.replyMessageId));
    if (!places.every((place) => reply?.body.includes(place))) throw Error("Missing destination");
    const inputs = f.provider.calls
      .slice(before)
      .map(({ request: r }) => JSON.stringify([r.system, r.tools, r.messages]));
    return {
      answers: found.size,
      expanded: opened.size,
      modelInputs: inputs.length,
      inputChars: inputs.reduce((n, s) => n + s.length, 0),
      inputTokens: tokens ? inputs.reduce((n, s) => n + tokens(s), 0) : undefined,
      ms,
    };
  } finally {
    await f.close();
  }
}

export async function agentEfficiency(tokens?: (text: string) => number) {
  const size = (text: string) => ({ chars: text.length, ...(tokens ? { tokens: tokens(text) } : {}) });
  const distinctNotes = [distinct(10, 0), distinct(100, 0), distinct(100, 8)];
  const line = "WARN retrying upstream request after timeout\n";
  const log = `${line.repeat(350)}ERROR bad configuration in routing.json\n${line.repeat(350)}`;
  const logs = [truncateOutput, logOutput].map((format) => {
    const output = format(log, SANDBOX_LIMITS.stdoutChars);
    return { format: format.name, ...size(output), diagnosticPresent: output.includes("routing.json") };
  });
  const f = await turnsWorld({ reply: () => ({ chunks: ["Recebido."] }) });
  try {
    const rows = clients.flatMap((client, i) =>
      [0, 500, 2200].map((padding, j) => ({
        orgId: f.org.id,
        scopeType: "org" as const,
        kind: "decision" as const,
        title: `Entrega de ${client}`,
        content: "Histórico de revisão. ".repeat(Math.ceil(padding / 22)) + evidence(i * 3 + j),
      })),
    );
    await f.db.insert(schema.contextItems).values(rows);
    const samples = [];
    let found = 0,
      mixed = 0,
      chars = 0;
    for (const i of rows.keys()) {
      const start = performance.now();
      const answer = await retrieveForRun(f.context, {
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        text: question(i),
      });
      samples.push(performance.now() - start);
      chars += answer.text.length;
      if (answer.text.includes(evidence(i))) found++;
      if ((answer.text.match(/\bNF-\d+\b/g) ?? []).some((id) => id !== `NF-${1000 + i}`)) mixed++;
    }
    const retrieval = {
      requests: rows.length,
      evidencePresent: found,
      withOtherOrders: mixed,
      memoryChars: chars,
      recallMedianMs: median(samples),
    };

    // Fresh conversations across two roles with the built-in tools. The entire input includes their fixed policies,
    // tool schemas and the person's message. Timing excludes workspace setup and tokenization.
    const agents = await f.db.select().from(schema.agents).where(eq(schema.agents.orgId, f.org.id));
    const runs = [];
    for (const i of clients.keys()) {
      const handle = i % 2 ? "ops" : "dev";
      const agent = agents.find((a) => a.handle === handle);
      if (!agent) throw Error(`Missing fixture agent ${handle}`);
      const channel = await createChannel(f.db, f.owner.id, f.org.id, { name: `request-${i}` });
      await addChannelMember(f.db, f.owner.id, f.org.id, channel.id, { agentId: agent.id });
      const before = f.provider.calls.length;
      const start = performance.now();
      await postPersonMessage(f, f.owner.id, f.org.id, channel.id, { body: `@${handle} ${question(i)}` });
      await drainOutbox(f.db, f.handlers);
      const ms = performance.now() - start;
      const calls = f.provider.calls.slice(before).filter((c) => c.request.tools?.length);
      if (calls.length !== 1 || !calls[0]) throw Error(`Expected one agent call, got ${calls.length}`);
      const { system, tools, messages } = calls[0].request;
      const input = JSON.stringify([system, tools, messages]);
      runs.push({ handle, ms, evidence: input.includes(evidence(i)), ...size(input) });
    }

    // Include the cost of looking beyond the opening even without a case number.
    const history = "A ata de julho foi validada com toda a equipe de operações. O contrato segue em revisão. ".repeat(
      30,
    );
    await f.db.insert(schema.contextItems).values(
      Array.from({ length: 96 }, (_, i) => ({
        orgId: f.org.id,
        scopeType: "org" as const,
        kind: "note" as const,
        title: `Comunicado ${i + 1}`,
        content: `${history}A loja Filial${i + 1} aguarda reembolso em ${i + 2} dias.`,
      })),
    );
    const passages = [];
    for (let i = 1; i <= 96; i += 4) {
      const start = performance.now();
      const answer = await retrieveForRun(f.context, {
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        text: `Qual o prazo do reembolso da Filial${i}?`,
      });
      passages.push({
        ms: performance.now() - start,
        found: answer.text.includes(`Filial${i} aguarda reembolso em ${i + 1} dias.`),
      });
    }
    return {
      distinctNotes,
      logs,
      retrieval,
      longNotes: {
        requests: passages.length,
        evidencePresent: passages.filter((p) => p.found).length,
        recallMedianMs: median(passages.map((p) => p.ms)),
      },
      modelInput: {
        requests: runs.length,
        agents: [...new Set(runs.map((r) => r.handle))],
        evidencePresent: runs.filter((r) => r.evidence).length,
        totalChars: runs.reduce((n, r) => n + r.chars, 0),
        totalTokens: tokens ? runs.reduce((n, r) => n + (r.tokens ?? 0), 0) : undefined,
        scriptedMedianMs: median(runs.map((r) => r.ms)),
      },
    };
  } finally {
    await f.close();
  }
}

if (import.meta.main) console.log(JSON.stringify({ ...(await agentEfficiency()), lookup: await lookupRun() }, null, 2));
