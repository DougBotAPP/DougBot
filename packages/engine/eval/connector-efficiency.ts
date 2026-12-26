// bun packages/engine/eval/connector-efficiency.ts
// A scripted provider asks for two inventories. On a truncated page it retries with two smaller pages.
// Count all model inputs, including the failed attempt. No external connector or model is contacted.
import assert from "node:assert/strict";
import { eq, schema } from "@dougbot/db";
import { laidOut } from "@dougbot/providers";
import { drainOutbox, postPersonMessage, type ToolSource } from "../src";
import { setup } from "../test/fixtures";

const regions = ["sul", "norte"];
export const stock = (warehouse: string, count: number) =>
  Array.from({ length: count }, (_, n) => ({
    warehouse_name: warehouse,
    item_sku: `SKU-${1000 + n}`,
    updated_at: "2026-11-18T14:00:00Z",
    quantity_available: (n * 17 + warehouse.length) % 70,
    quantity_reserved: (n * 7) % 11,
    inventory_unit: "caixa",
    replenishment_threshold: 12,
    replenishment_enabled: n % 6 !== 0,
    supplier_note: n === count - 1 ? "Último lote em revisão" : null,
  }));

type Row = ReturnType<typeof stock>[number];
type Table = { columns: string[]; rows: unknown[][]; sameForEveryRow?: Record<string, unknown> };

export function read(text: string): Row[] {
  const match = /^<external_data source="inventory_list">\n([\s\S]*)\n<\/external_data>$/.exec(text);
  if (!match?.[1]) throw Error("Missing external response");
  const page = JSON.parse(match[1]) as { items: Row[] | Table; next_cursor: string | null };
  assert.ok(Object.hasOwn(page, "next_cursor"));
  const items = page.items;
  if (Array.isArray(items)) return items;
  return items.rows.map(
    (r) =>
      ({
        ...items.sameForEveryRow,
        ...Object.fromEntries(items.columns.map((k, i) => [k, r[i]])),
      }) as Row,
  );
}

export async function inventoryRun(count: number, tokens?: (text: string) => number) {
  const actual: Row[] = [];
  const expected = regions.flatMap((region) => stock(region, count));
  const units = (rows: Row[]) => rows.reduce((n, r) => n + r.quantity_available, 0);
  let queries = 0;
  let attempt = 0;
  const source: ToolSource = {
    name: "inventory",
    tools: async () => [
      {
        name: "inventory_list",
        external: true,
        description: "Read a warehouse inventory page.",
        scope: "context:read",
        inputSchema: {
          type: "object",
          properties: { warehouse: { type: "string" }, offset: { type: "integer" }, limit: { type: "integer" } },
          required: ["warehouse", "offset", "limit"],
        },
        async execute({ warehouse, offset, limit }) {
          queries++;
          const end = Number(offset) + Number(limit);
          const items = stock(String(warehouse), count).slice(Number(offset), end);
          return { content: JSON.stringify({ items, next_cursor: end < count ? String(end) : null }) };
        },
      },
    ],
  };
  const f = await setup({
    contextTools: true,
    toolSources: [source],
    reply: (request) => {
      const last = request.messages.at(-1)?.content;
      const results =
        typeof last === "string" ? [] : (last?.flatMap((b) => (b.type === "tool_result" ? [b.content] : [])) ?? []);
      if (results.length && results.every((r) => !r.includes("[truncated]"))) {
        actual.push(...results.flatMap(read));
        return { chunks: [`Há ${units(actual)} caixas disponíveis nos dois depósitos.`] };
      }
      if (++attempt > 2) throw Error("Second page was also truncated");
      const limit = Math.ceil(count / attempt);
      return {
        chunks: [],
        toolUses: regions.flatMap((warehouse) =>
          Array.from({ length: attempt }, (_, i) => ({
            id: `inventory_${warehouse}_${attempt}_${i}`,
            name: "inventory_list",
            input: { warehouse, offset: i * limit, limit },
          })),
        ),
      };
    },
  });
  try {
    const start = performance.now();
    const trigger = await postPersonMessage(f, f.owner.id, f.org.id, f.general.id, {
      body: "@dev Quantas caixas há disponíveis no estoque dos depósitos Sul e Norte? Confira os dois.",
    });
    await drainOutbox(f.db, f.handlers);
    const ms = performance.now() - start;
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, trigger.id));
    if (run?.status !== "done" || !run.replyMessageId)
      throw Error(`Incomplete run (${run?.status}, ${queries} queries)`);
    const [message] = await f.db.select().from(schema.messages).where(eq(schema.messages.id, run.replyMessageId));
    assert.deepEqual(actual, expected);
    assert.ok(message?.body.includes(String(units(expected))));
    const inputs = f.provider.calls.map(({ request }) => {
      const r = laidOut(request);
      return JSON.stringify([r.system, r.tools, r.messages]);
    });
    return {
      rows: actual.length,
      units: units(actual),
      queries,
      modelInputs: inputs.length,
      inputChars: inputs.reduce((n, s) => n + s.length, 0),
      inputTokens: tokens ? inputs.reduce((n, s) => n + tokens(s), 0) : undefined,
      ms,
    };
  } finally {
    await f.close();
  }
}
if (import.meta.main) for (const count of [80, 320]) console.log(await inventoryRun(count));
