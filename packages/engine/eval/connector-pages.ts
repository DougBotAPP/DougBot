// bun packages/engine/eval/connector-pages.ts
// Ask for a shipment near the end of one page. Retry incomplete reads in
// smaller pages and reconstruct every field, including the shared project.
import assert from "node:assert/strict";
import { MACHINE_PROTOCOL_VERSION } from "@dougbot/adapters/machine-protocol";
import { eq, schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import { laidOut } from "@dougbot/providers";
import {
  BRAIN_KINDS,
  type Brain,
  bridgeToolsFor,
  computerPrompt,
  createJobHandlers,
  drainOutbox,
  invokeToolForRun,
  mcpListing,
  postPersonMessage,
  type ToolDefinition,
} from "../src";
import { cliAgent, statusOf } from "../test/cli-session-fixtures";
import { setup } from "../test/fixtures";

export function shipments(index: number, count: number) {
  const project = {
    number: "EXP-854",
    name: "Transferência de equipamentos",
    warehouse: {
      site: "Centro Norte",
      city: "Guarulhos",
      timezone: "America/Sao_Paulo",
      shift: { start: "08:00", end: "17:30" },
    },
    destination: { site: "Recebimento", city: "Londrina", state: "PR", hours: { start: "09:00", end: "17:00" } },
    owner: { area: "Operações", team: "Distribuição", unit: "Transferência nacional", contact: null },
    restrictions: ["Uso de plataforma elevatória", "Documento de transporte obrigatório", "Conferência na entrada"],
    tracking: {
      provider: "Distribuidora Central",
      batch: "TR-380",
      region: "sul",
      priority: 3,
      additionalInsurance: false,
    },
  };
  const tags = [
    { region: "BR", category: "equipamentos" },
    { region: "PR", category: "estoque" },
  ];
  const id = 7300 + index * 300;
  const target = count - 3 - index;
  const records = Array.from({ length: count }, (_, i) => ({
    shipment: `PX-${id + i}`,
    project,
    tags,
    gate: i === target ? `M${index + 2}` : "Q1",
    status: i === target + 1 ? "retido" : "liberado",
  }));
  const item = records[target];
  assert.ok(item);
  const ask =
    index % 2 === 0
      ? `@dev Consulte as remessas. Qual é o portão da remessa ${item.shipment}? Responda só com o código.`
      : `@dev Check the shipments. What is the gate for shipment ${item.shipment}? Give only the code.`;
  return { records, item, ask };
}

type Table = { rowCount: number; columns: string[]; rows: unknown[][]; sameForEveryRow?: Record<string, unknown> };
function readPage(text: string) {
  const body = /^<external_data source="list_shipments">\n([\s\S]*)\n<\/external_data>$/.exec(text)?.[1];
  assert.ok(body);
  const page = JSON.parse(body) as { records: unknown[] | Table; next: number | null };
  const table = page.records;
  if (Array.isArray(table)) return { records: table, next: page.next };
  assert.equal(table.rows.length, table.rowCount);
  const records = table.rows.map((cells) => ({
    ...table.sameForEveryRow,
    ...Object.fromEntries(table.columns.map((name, i) => [name, cells[i]])),
  }));
  return { records, next: page.next };
}

export async function connectorPage(kind: (typeof BRAIN_KINDS)[number], count: number, tokens?: (s: string) => number) {
  const { records, item, ask } = shipments(BRAIN_KINDS.indexOf(kind), count);
  const outputs: string[] = [];
  const frames: string[] = [];
  let calls = 0;
  let firstMs = 0;
  let start = 0;
  let firstReady = false;
  let focused = false;
  let sent = 0;
  const source: ToolDefinition = {
    name: "list_shipments",
    external: true,
    scope: "context:read",
    description: "Read a shipment page, including its project and receiving gates.",
    inputSchema: {
      type: "object",
      properties: { offset: { type: "integer" }, limit: { type: "integer" } },
      required: ["offset", "limit"],
    },
    async execute(input) {
      assert.deepEqual(Object.keys(input).sort(), ["limit", "offset"]);
      const { offset, limit } = input;
      firstMs ||= performance.now() - start;
      calls++;
      const end = Number(offset) + Number(limit);
      return {
        content: JSON.stringify({ records: records.slice(Number(offset), end), next: end < count ? end : null }),
      };
    },
  };
  const requests = (cli: boolean) => {
    const n = outputs.length ? 2 : 1;
    assert.ok(sent < 2);
    sent++;
    const limit = Math.ceil(count / n);
    return Array.from({ length: n }, (_, i) => {
      const args = { offset: i * limit, limit };
      return {
        id: `shipment_${n}_${i}`,
        name: cli ? "tool_call" : source.name,
        input: cli ? { name: source.name, arguments: args } : args,
      };
    });
  };
  const finish = (batch: string[]) => {
    outputs.push(...batch);
    if (batch.some((s) => s.includes("[truncated]"))) return;
    if (sent === 1) firstReady = true;
    const references = batch.flatMap((text) => {
      const r = JSON.parse(text.split("\n")[1] as string).records;
      return r.matchingRow ? [r.matchingRow] : [];
    });
    if (references.length) {
      assert.equal(references.length, 1);
      const ref = references[0];
      assert.equal(ref.shipment, item.shipment);
      assert.equal(ref.gate, item.gate);
      assert.equal(ref["project.destination.city"], item.project.destination.city);
      focused = true;
    }
    const pages = batch.map(readPage);
    assert.equal(pages.at(-1)?.next, null);
    if (pages.length === 2) assert.equal(pages[0]?.next, pages[0]?.records.length);
    const found = pages.flatMap((p) => p.records);
    assert.deepEqual(found, records);
    const match = found.find((r) => (r as { shipment: string }).shipment === item.shipment) as { gate: string };
    return match.gate;
  };
  const f = await setup({
    contextTools: true,
    toolSources: [{ name: "shipments", tools: async () => [source] }],
    reply: (req) => {
      const last = req.messages.at(-1)?.content;
      const results =
        typeof last === "string" ? [] : (last?.flatMap((b) => (b.type === "tool_result" ? [b.content] : [])) ?? []);
      const code = results.length ? finish(results) : undefined;
      if (code) return { chunks: [code] };
      assert.ok(req.tools?.some((t) => t.name === source.name));
      return { chunks: [], toolUses: requests(false) };
    },
  });
  try {
    const machineId = kind === "model" ? "" : await cliAgent(f, { brain: kind, brainFallback: false });
    const brain: Brain = {
      kind,
      async *run(turn) {
        const id = { machineId, orgId: f.org.id, agentId: f.agent.id, runId: turn.runId };
        const tools = mcpListing(await bridgeToolsFor(f.jobDeps, id));
        assert.ok(tools.some((t) => t.name === "tool_call"));
        frames.push(turn.system, turn.conversation ?? "", computerPrompt(turn), JSON.stringify(tools));
        for (;;) {
          const reads = requests(true);
          const answers = await Promise.all(
            reads.map(async (call) => {
              const { result } = await invokeToolForRun(f.jobDeps, id, call);
              assert.ok(!result.isError);
              return result.content;
            }),
          );
          frames.push(...reads.map((call) => JSON.stringify(call)), ...answers);
          const text = finish(answers);
          if (text) {
            yield { type: "done", text };
            return;
          }
        }
      },
    };
    const handlers = createJobHandlers({
      ...f.jobDeps,
      ...(machineId ? { brains: { [kind]: () => brain } } : {}),
      machines: {
        status: async (id) =>
          statusOf(id, {
            orgId: f.org.id,
            os: "linux",
            protocol: MACHINE_PROTOCOL_VERSION,
            executors: {
              [kind === "claude_code" ? "claude" : kind]: { version: "1.5.23", loggedIn: true },
              detectedAt: new Date().toISOString(),
            },
          }),
      },
    });
    start = performance.now();
    const msg = await postPersonMessage(f, f.owner.id, f.org.id, f.general.id, { body: ask });
    const statements = await statementsDuring(() => drainOutbox(f.db, handlers));
    const ms = performance.now() - start;
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, msg.id));
    assert.ok(
      run?.status === "done" && run.replyMessageId,
      `Incomplete ${kind}: ${run?.status}, ${calls} reads, ${run?.error}`,
    );
    const [reply] = await f.db.select().from(schema.messages).where(eq(schema.messages.id, run.replyMessageId));
    assert.equal(reply?.body, item.gate);
    if (!machineId)
      for (const { request } of f.provider.calls) {
        const r = laidOut(request);
        frames.push(JSON.stringify([r.system, r.tools, r.messages]));
      }
    const size = (items: string[]) => items.reduce((n, s) => n + (tokens ? tokens(s) : s.length), 0);
    return {
      kind,
      count,
      firstReady,
      focused,
      calls,
      ms,
      firstMs,
      queries: statements.length,
      gate: item.gate,
      results: size(outputs),
      input: size(frames),
    };
  } finally {
    await f.close();
  }
}
if (import.meta.main)
  for (const kind of BRAIN_KINDS) for (const count of [28, 112]) console.log(await connectorPage(kind, count));
