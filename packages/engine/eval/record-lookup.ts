// bun packages/engine/eval/record-lookup.ts
// One request. Discovery and one successful read are allowed. A rejected
// call, an incorrect source, a second read or a follow-up cannot score.
import assert from "node:assert/strict";
import { MACHINE_PROTOCOL_VERSION } from "@dougbot/adapters/machine-protocol";
import { eq, schema } from "@dougbot/db";
import { laidOut, systemText, textOf } from "@dougbot/providers";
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
  systemWithConversation,
  type ToolDefinition,
} from "../src";
import { validateJson } from "../src/tools/json-schema";
import { cliAgent, post, statusOf } from "../test/cli-session-fixtures";
import { setup } from "../test/fixtures";

type Kind = (typeof BRAIN_KINDS)[number];
export type Collection = "orders" | "tickets" | "products" | "projects";

// A single field under a qualified path. Both cities vary by row.
function projects(index: number) {
  const en = index % 2 === 1;
  const count = 71 + index;
  const at = (57 + index * 23) % count;
  const cities = [
    "Campinas",
    "Osasco",
    "Vitória",
    "Teresina",
    "São Luís",
    "Belo Horizonte",
    "Santos",
    "Curitiba",
    "Natal",
  ];
  const rows = Array.from({ length: count }, (_, i) => ({
    projectId: `PJ-${14720 + index * 245 + i}`,
    office: { city: cities[(i * 5 + index) % cities.length], building: "Centro" },
    customer: { city: cities[(i * 5 + index + 4) % cities.length] },
    status: i % 2 ? "open" : "closed",
  }));
  const row = rows[at];
  assert.ok(row?.office.city);
  const question = en
    ? `@dev What is the office city for project ${row.projectId} in Meridian? Return only the value.`
    : `@dev Qual é a cidade do escritório do projeto ${row.projectId} no Meridian? Responda apenas com o valor.`;
  return { question, rows, expected: [row.office.city], app: "Meridian", source: "meridian_list_projects" };
}

// Transfer check: different app, field names, question format and positions.
function products(index: number) {
  const en = index % 2 === 0;
  const reverse = index % 4 < 2;
  const count = 51 + index;
  const at = (31 + index * 17) % count;
  const countries = ["Peru", "Argentina", "Portugal", "Chile", "Canadá", "Paraguai", "Brasil", "México"];
  const rows = Array.from({ length: count }, (_, i) => ({
    productId: `PRD-${96130 + i + index * 230}`,
    brand: `Sol${(5 * i + index) % 23}`,
    origin: { country: countries[(3 * i + index) % countries.length], port: "Central" },
    market: { country: "Uruguai" },
    stock: 18 + i,
  }));
  const row = rows[at];
  assert.ok(row?.origin.country);
  const names = en ? ["brand", "origin country"] : ["a marca", "o país de origem"];
  const values = [row.brand, row.origin.country];
  if (reverse) {
    names.reverse();
    values.reverse();
  }
  const question = en
    ? `@dev What are the ${names.join(" and ")} for product ${row.productId} in Orion? Return only two comma-separated values.`
    : `@dev Quais são ${names.join(" e ")} do produto ${row.productId} no Orion? Informe apenas os dois valores separados por vírgula.`;
  return { question, rows, expected: values, app: "Orion", source: "orion_list_products" };
}

export function lookupCase(index: number, collection: Collection) {
  if (collection === "projects") return projects(index);
  if (collection === "products") return products(index);
  const en = index % 2 === 1;
  const reverse = index % 4 >= 2;
  const orders = collection === "orders";
  const code = (i: number) => `${orders ? "OC" : "TK"}-${(orders ? 43080 : 81632) + index * 190 + i}`;
  const count = 43 + index;
  const at = (17 + index * 13) % count;
  const city = ["Recife", "Curitiba", "Natal", "Brasília", "São Paulo", "Itu", "Manaus", "Joinville"][index] as string;
  const rows = Array.from({ length: count }, (_, i) => {
    const gate = String.fromCharCode(65 + ((i * 7 + index) % 23)) + (1 + ((i * 11 + index) % 9));
    return orders
      ? {
          order: code(i),
          gate,
          shipping: { destination: { city, state: "BR", warehouse: "Central" }, origin: { city: "Rio de Janeiro" } },
          status: i % 3 === 0 ? "pending" : "ready",
        }
      : {
          ticket: code(i),
          priority: `P${(i + index) % 5}`,
          office: { city: i === at ? city : "Itajaí", building: "Anexo B" },
          customer: { city: "Vila Velha", region: "ES" },
          status: i % 3 === 0 ? "open" : "closed",
        };
  });
  const first = orders ? rows[at]?.gate : rows[at]?.priority;
  assert.ok(first);
  const fields = orders
    ? en
      ? ["gate", "destination city"]
      : ["o portão", "a cidade de destino"]
    : en
      ? ["priority", "office city"]
      : ["a prioridade", "a cidade do escritório"];
  if (reverse) fields.reverse();
  const question = en
    ? `@dev What are the ${fields.join(" and ")} for ${orders ? "order" : "ticket"} ${code(at)} in Atlas? Give just those two values separated by a comma.`
    : `@dev Quais são ${fields.join(" e ")} do ${orders ? "pedido" : "chamado"} ${code(at)} no Atlas? Responda com os dois valores separados por vírgula.`;
  return {
    question,
    rows,
    app: "Atlas",
    expected: reverse ? [city, first] : [first, city],
    source: `atlas_list_${collection}`,
  };
}

type Tool = { name: string; description?: string; inputSchema?: unknown };
type Read = { name: string; input: Record<string, unknown> };
export type Reader = (step: { system: string; user: string; tools: readonly Tool[]; result?: string }) => Read | string;
const connectionId = "340a2865-53b0-4400-8448-43546bc3110c";
const scope = `custom:${connectionId}:read`;

export async function recordLookup(
  kind: Kind,
  collection: Collection,
  reader?: Reader,
  count?: (input: string) => number,
) {
  const { question, rows, expected, source, app } = lookupCase(BRAIN_KINDS.indexOf(kind), collection);
  const cli = kind !== "model";
  const names: string[] = [];
  let initial: { system: string; user: string; tools: readonly Tool[] } | undefined;
  let reads = 0,
    invalid = false,
    first = 0,
    start = 0,
    result = "",
    hasHint = false;
  const read: ToolDefinition = {
    name: source,
    connectionId,
    scope,
    external: true,
    connectorLabel: app,
    description: `Read the current ${collection} in ${app}.`,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    async execute() {
      reads++;
      return { content: JSON.stringify({ results: rows, next: null }) };
    },
  };
  const catalog = [
    read,
    ...Array.from({ length: 44 }, (_, i) => ({
      ...read,
      name: `${source}_archive_${i}`,
      description: "Archived records.",
      execute: async () => ({ content: "[]" }),
    })),
  ];
  const next = (system: string, user: string, tools: readonly Tool[], output?: string) => {
    first ||= performance.now() - start;
    if (count && !initial) initial = { system, user, tools };
    if (output && reads) result = output;
    if (!output) hasHint = (system + user).includes(source);
    const stop = () => {
      invalid = true;
      return "Invalid lookup.";
    };
    if (invalid || names.length > 3) return stop();
    // The scripted control only sees the returned reference, never the answer key.
    if (!reader && output) {
      const ref = JSON.parse(output.split("\n")[1] ?? "{}").results?.matchingRow;
      if (!ref || !question.includes(ref.order ?? ref.ticket ?? ref.productId ?? ref.projectId)) return stop();
      if (collection === "projects") return ref["office.city"] ?? stop();
      const values =
        collection === "products"
          ? [ref.brand, ref["origin.country"]]
          : collection === "orders"
            ? [ref.gate, ref["shipping.destination.city"]]
            : [ref.priority, ref["office.city"]];
      if (
        /^(?:@dev )?(?:Quais são (?:a cidade|o país)|What are the (?:(?:destination|office) city|origin country))/.test(
          question,
        )
      )
        values.reverse();
      return values.join(", ");
    }
    const call = reader
      ? reader({ system, user, tools, result: output })
      : cli
        ? { name: "tool_call", input: { name: source, arguments: {} } }
        : tools.some((t) => t.name === source)
          ? { name: source, input: {} }
          : { name: "use_tool", input: { tool: source, arguments: {} } };
    if (typeof call === "string") return call || stop();
    const tool = tools.find((t) => t.name === call.name);
    names.push(call.name);
    if (!tool || reads || validateJson(tool.inputSchema as Record<string, unknown>, call.input).length) return stop();
    const lookup = (cli ? ["tool_search", "tool_describe"] : ["find_tools"]).includes(call.name);
    const wrapped = cli
      ? call.name === "tool_call" && call.input.name === source
      : call.name === "use_tool" && call.input.tool === source;
    if (!lookup && !wrapped && call.name !== source) return stop();
    if (wrapped && (Object.keys((call.input.arguments as object) ?? {}).length || call.input.pageTotals)) return stop();
    return { id: `read_${names.length}`, ...call };
  };
  const f = await setup({
    toolsOnDemand: true,
    contextTools: true,
    askUser: true,
    toolSources: [{ name: app, tools: async () => catalog }],
    reply(raw) {
      const req = laidOut(raw);
      if (!req.tools?.length) return { chunks: ["Ok."] };
      const last = req.messages.at(-1)?.content;
      const reply = typeof last === "string" ? undefined : last?.find((b) => b.type === "tool_result");
      if (reply?.isError) invalid = true;
      const turn = next(
        systemText(req.system),
        req.messages.map((m) => textOf(m.content)).join("\n"),
        req.tools,
        reply?.content,
      );
      return typeof turn === "string" ? { chunks: [turn] } : { chunks: [], toolUses: [turn] };
    },
  });
  try {
    const { db, org, agent } = f;
    await grantScopes(db, org.id, agent.id, [{ connectionId, scope }]);
    const machineId = cli ? await cliAgent(f, { brain: kind, brainFallback: false }) : "";
    const brain: Brain = {
      kind,
      async *run(turn) {
        const id = { machineId, runId: turn.runId, orgId: org.id, agentId: agent.id };
        const tools = mcpListing(await bridgeToolsFor(f.jobDeps, id));
        const system = systemWithConversation(turn),
          user = computerPrompt(turn);
        let output: string | undefined;
        for (;;) {
          const value = next(system, user, tools, output);
          if (typeof value === "string") {
            yield { type: "done", text: value };
            return;
          }
          const call = await invokeToolForRun(f.jobDeps, id, value);
          if (call.result.isError) invalid = true;
          output = call.result.content;
        }
      },
    };
    const handlers = createJobHandlers({
      ...f.jobDeps,
      ...(cli ? { brains: { [kind]: () => brain } } : {}),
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
    start = performance.now();
    const msg = await post(f, question);
    await drainOutbox(db, handlers);
    const ms = performance.now() - start;
    const [run] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, msg.id));
    assert.ok(run?.status === "done" && run.replyMessageId);
    const [saved] = await db.select().from(schema.messages).where(eq(schema.messages.id, run.replyMessageId));
    const answer = saved?.body.trim() ?? "";
    const complete = reads === 1 && !invalid && !!result && expected.every((v) => result.includes(v));
    const correct = complete && JSON.stringify(answer.split(",").map((s) => s.trim())) === JSON.stringify(expected);
    return {
      kind,
      collection,
      question,
      expected: expected.join(", "),
      names,
      reads,
      groupPredictions: f.judgeCalls.filter((call) => call.kind === "tool_groups").length,
      invalid,
      hasHint,
      result,
      answer,
      correct,
      exact: complete && answer === expected.join(", "),
      ...(count && initial ? { initialTokens: count(JSON.stringify(initial)), resultTokens: count(result) } : {}),
      first,
      ms,
    };
  } finally {
    await f.close();
  }
}
if (import.meta.main)
  for (const kind of BRAIN_KINDS)
    for (const c of ["orders", "tickets", "products", "projects"] as const) {
      const { result, ...row } = await recordLookup(kind, c);
      console.log("@lookup", JSON.stringify({ ...row, chars: result.length }));
    }
