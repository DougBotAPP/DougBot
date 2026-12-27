import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  acceptCustomSuggestion,
  connectCustomServer,
  createConnectorToolSource,
  createToolGateway,
  type McpConnect,
  mcpSessionOver,
  missionOfRun,
  postPersonMessage,
  runAuthorityById,
  type ToolContext,
} from "../src";
import { type Fixture, setup } from "./fixtures";

/**
 * Listing a run's tools happens on every turn: what it reads must not grow with the workspace's connections, and the
 * facts its sources share (who is behind the run, its mission) are read once per listing.
 */

let f: Fixture;
afterEach(async () => {
  await f?.close();
});

const connect: McpConnect = async () => {
  const server = new McpServer({ name: "tickets", version: "1" });
  server.registerTool(
    "list_tickets",
    { description: "List", inputSchema: {}, annotations: { readOnlyHint: true } },
    async () => ({
      content: [{ type: "text", text: "#1" }],
    }),
  );
  server.registerTool("close_ticket", { description: "Close", inputSchema: { id: z.number() } }, async () => ({
    content: [{ type: "text", text: "ok" }],
  }));
  const [client, transport] = InMemoryTransport.createLinkedPair();
  await server.connect(transport);
  return mcpSessionOver(client);
};

const deps = () => ({
  db: f.db,
  keyWrappers: [f.keyWrapper],
  publicUrl: "https://chat.example.com",
  resolveHost: async () => ["93.184.216.34"],
  connect,
});

async function connectServers(from: number, to: number) {
  for (let i = from; i < to; i++) {
    // Supabase's preset is a listed service: its listing also looks for actions it gained (`takeNewActions`).
    const serverUrl = i % 2 ? `https://tickets${i}.example.com/mcp` : `https://mcp.supabase.com/mcp?project_ref=p${i}`;
    const started = await connectCustomServer(deps(), f.owner.id, f.org.id, {
      serverUrl,
      apiKey: `key_${i}_12345`,
      label: `S${i}`,
    });
    if (started.status !== "connected") throw new Error(`expected connected, got ${started.status}`);
    await acceptCustomSuggestion(deps(), f.owner.id, f.org.id, started.server.id);
  }
}

const ctxOf = (): ToolContext => ({
  db: f.db,
  orgId: f.org.id,
  agentId: f.agent.id,
  runId: "",
  channelId: f.general.id,
  threadRootId: "",
  triggerMessageId: "",
});

test("the connectors' listing reads its tools in the same statements for one connection or six", async () => {
  f = await setup();
  const source = createConnectorToolSource(deps());
  await connectServers(0, 1);
  await source.tools(ctxOf());
  const one = await countQueries(() => source.tools(ctxOf()));
  await connectServers(1, 6);
  await source.tools(ctxOf());
  const six = await countQueries(() => source.tools(ctxOf()));
  expect(six.result).toHaveLength(one.result.length * 6);
  expect(six.queries).toBe(one.queries);
});

test("the connectors' listing reads only what it uses of each stored tool, never the description", async () => {
  f = await setup();
  const source = createConnectorToolSource(deps());
  await connectServers(0, 2);
  await source.tools(ctxOf());
  const reads = (await statementsDuring(() => source.tools(ctxOf()))).filter((q) => q.includes('from "custom_tools"'));
  expect(reads).toHaveLength(1);
  const columns = [...(reads[0]?.split(" from ")[0] ?? "").matchAll(/"(\w+)"/g)].map((m) => m[1]);
  // The descriptions are most of a row's bytes, and what the model reads of a tool comes from the server's own listing.
  // `removed_at` is a column here, not a filter: a removed tool the server lists again comes back in.
  // Connection reviews must honor a saved destructive hint even when a live listing omits it.
  expect(columns).toEqual(["connection_id", "name", "label", "access", "sensitive", "destructive_hint", "removed_at"]);
});

test("a live MCP listing cannot erase a stored destructive hint on a read tool", async () => {
  f = await setup();
  await connectServers(0, 1);
  const { customTools } = schema;
  await f.db.update(customTools).set({ destructiveHint: true }).where(eq(customTools.name, "list_tickets"));
  const tools = await createConnectorToolSource(deps()).tools(ctxOf());
  expect(tools.find((tool) => tool.name.endsWith("list_tickets"))).toMatchObject({ destructiveHint: true });
});

test("within one listing, what every source asks of the run is read once", async () => {
  f = await setup();
  const said = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
    body: "oi",
  });
  const ctx: ToolContext = { ...ctxOf(), runId: crypto.randomUUID(), threadRootId: said.id, triggerMessageId: said.id };
  const asks = {
    name: "asks",
    tools: async (c: ToolContext) => {
      await Promise.all([missionOfRun(c), runAuthorityById(c.db, c.orgId, c.runId)]);
      return [];
    },
  };
  const alone = await countQueries(() => asks.tools(ctx));
  const gateway = createToolGateway({ sources: [asks, asks, asks, asks] });
  const listed = await countQueries(() => gateway.granted(ctx));
  const empty = await countQueries(() => createToolGateway({ sources: [] }).granted(ctx));
  expect(alone.queries).toBeGreaterThan(0);
  // Four sources asking cost what one costs, on top of the listing's own reads.
  expect(listed.queries - empty.queries).toBeLessThanOrEqual(alone.queries);
  // Outside a listing nothing is kept: a second read reads again.
  expect((await countQueries(() => asks.tools(ctx))).queries).toBe(alone.queries);
});
