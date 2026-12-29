// bun packages/engine/eval/page-totals.ts
// A scripted client asks for totals only if the actual directory advertises them.
// Otherwise it reads the rows. Count the whole model input and the results separately.
import assert from "node:assert/strict";
import { MACHINE_PROTOCOL_VERSION } from "@dougbot/adapters/machine-protocol";
import { eq, schema } from "@dougbot/db";
import { laidOut, systemText } from "@dougbot/providers";
import {
  BRAIN_KINDS,
  type Brain,
  bridgeToolsFor,
  computerPrompt,
  createJobHandlers,
  drainOutbox,
  grantScopes,
  invokeToolForRun,
  mcpListing,
  postPersonMessage,
  type ToolDefinition,
} from "../src";
import { cliAgent, statusOf } from "../test/cli-session-fixtures";
import { setup } from "../test/fixtures";
import { read, stock } from "./connector-efficiency";

const regions = ["sul", "norte"];
const hasTotals = (schema?: Record<string, unknown>) =>
  !!schema?.properties && Object.hasOwn(schema.properties, "pageTotals");

export async function pageTotalsRun(kind: (typeof BRAIN_KINDS)[number], tokens?: (s: string) => number) {
  const count = 160;
  const connectionId = crypto.randomUUID();
  const scope = `custom:${connectionId}:read`;
  const asked: string[] = [];
  const outputs: string[] = [];
  const frames: string[] = [];
  let totals = false;
  let suggested = false;
  // Measure the first prompt independently. A client scripted to know the tool
  // and its input can get the right answer even when a model would have to search.
  const suggestsRead = (text: string) =>
    text.includes('"name":"inventory_list"') &&
    text.includes('"fields":{"warehouse":"string"}') &&
    text.includes("pageTotals") &&
    text.includes("pagination");
  const inventory: ToolDefinition = {
    name: "inventory_list",
    connectorLabel: "Atlas",
    external: true,
    scope,
    connectionId,
    description: "List inventory for a warehouse. Quantities available and reserved.",
    inputSchema: {
      type: "object",
      properties: { warehouse: { type: "string" } },
      required: ["warehouse"],
      additionalProperties: false,
    },
    async execute(input) {
      const warehouse = String(input.warehouse);
      assert.deepEqual(Object.keys(input), ["warehouse"]);
      assert.ok(regions.includes(warehouse));
      asked.push(warehouse);
      return { content: JSON.stringify({ items: stock(warehouse, count), next_cursor: null }) };
    },
  };
  const lookup = (warehouse: string, cli: boolean) => ({
    id: `check_${warehouse}`,
    name: cli ? "tool_call" : "use_tool",
    input: {
      [cli ? "name" : "tool"]: inventory.name,
      arguments: { warehouse },
      ...(totals ? { pageTotals: true } : {}),
    },
  });
  const units = (rows: ReturnType<typeof stock>) => rows.reduce((n, r) => n + r.quantity_available, 0);
  const answer = (responses: string[]) => {
    outputs.push(...responses);
    const total = responses.reduce((acc, text) => {
      assert.ok(!text.includes("[truncated]") && text.startsWith('<external_data source="inventory_list">'));
      if (!totals) return acc + units(read(text));
      const body = JSON.parse(text.slice(text.indexOf("\n") + 1, text.lastIndexOf("\n")));
      assert.strictEqual(body.next_cursor, null);
      assert.strictEqual(body.items.rowCount, count);
      assert.strictEqual(body.items.sameForEveryRow.inventory_unit, "caixa");
      assert.strictEqual(body.items.rowsOmitted, true);
      return acc + Number(body.items.pageSums.quantity_available);
    }, 0);
    return `Os dois depósitos têm ${total} caixas disponíveis.`;
  };
  const f = await setup({
    toolsOnDemand: true,
    toolSources: [
      {
        name: "Atlas",
        tools: async () => [
          inventory,
          ...Array.from({ length: 15 }, (_, i) => ({ ...inventory, name: `inventory_history_${i}` })),
        ],
      },
    ],
    reply: (request) => {
      const last = request.messages.at(-1)?.content;
      const results =
        typeof last === "string" ? [] : (last?.flatMap((b) => (b.type === "tool_result" ? [b.content] : [])) ?? []);
      if (results.length) return { chunks: [answer(results)] };
      const use = request.tools?.find((t) => t.name === "use_tool");
      assert.ok(use);
      suggested = suggestsRead(systemText(request.system ?? ""));
      totals = hasTotals(use.inputSchema);
      return { chunks: [], toolUses: regions.map((r) => lookup(r, false)) };
    },
  });
  try {
    await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId, scope }]);
    const machineId = kind === "model" ? "" : await cliAgent(f, { brain: kind, brainFallback: false });
    const brain: Brain = {
      kind,
      async *run(turn) {
        const id = { machineId, orgId: f.org.id, agentId: f.agent.id, runId: turn.runId };
        const tools = mcpListing(await bridgeToolsFor(f.jobDeps, id));
        const call = tools.find((t) => t.name === "tool_call");
        assert.ok(call);
        suggested = suggestsRead(computerPrompt(turn));
        totals = hasTotals(call.inputSchema);
        frames.push(turn.system, turn.conversation ?? "", computerPrompt(turn), JSON.stringify(tools));
        const responses = await Promise.all(
          regions.map(async (region) => {
            const { result } = await invokeToolForRun(f.jobDeps, id, lookup(region, true));
            assert.ok(!result.isError);
            return result.content;
          }),
        );
        frames.push(...responses);
        yield { type: "done", text: answer(responses) };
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
    const start = performance.now();
    const ask = await postPersonMessage(f, f.owner.id, f.org.id, f.general.id, {
      body: "@dev Quantas caixas há disponíveis no estoque do Atlas nos depósitos Sul e Norte? Confira os dois e informe apenas o total.",
    });
    await drainOutbox(f.db, handlers);
    const ms = performance.now() - start;
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, ask.id));
    if (run?.status !== "done" || !run.replyMessageId)
      throw Error(`Incomplete ${kind}: ${run?.status}, ${asked.length} reads`);
    const [reply] = await f.db.select().from(schema.messages).where(eq(schema.messages.id, run.replyMessageId));
    const expected = units(regions.flatMap((region) => stock(region, count)));
    assert.deepEqual(asked.sort(), [...regions].sort());
    assert.equal(outputs.length, 2);
    assert.ok(reply?.body.includes(String(expected)));
    if (!machineId)
      for (const { request } of f.provider.calls) {
        const r = laidOut(request);
        frames.push(JSON.stringify([r.system, r.tools, r.messages]));
      }
    const size = (texts: string[]) => texts.reduce((n, t) => n + (tokens ? tokens(t) : t.length), 0);
    return { kind, totals, suggested, expected, ms, results: size(outputs), input: size(frames) };
  } finally {
    await f.close();
  }
}
if (import.meta.main) for (const kind of BRAIN_KINDS) console.log(await pageTotalsRun(kind));
