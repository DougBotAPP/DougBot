import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  acceptCustomSuggestion,
  bridgeToolsFor,
  type CustomDeps,
  connectCustomServer,
  createConnectorToolSource,
  createToolGateway,
  EVERY_TOOL,
  exposedToolName,
  exposedToolNames,
  grantKey,
  invokeToolForRun,
  postPersonMessage,
  saveCustomTools,
  setAgentAccess,
  toolAccess,
  toolAllowScope,
  toolDenyScope,
} from "../src";
import { connectOverHttp, type McpConnect } from "../src/connectors/mcp";
import { allowPrivateOutbound } from "../src/net-guard";
import { type Fixture, setup } from "./fixtures";

/**
 * Every tool of a connected server reaches the agent, in every kind of run: real MCP servers on a local socket, of the
 * sizes and with the names real ones have, reached by the connection's own client. What is checked is each tool, not a
 * sample: found by its own words, described, and called on its server.
 */

beforeAll(() => allowPrivateOutbound());
afterAll(() => allowPrivateOutbound(false));

let f: Fixture | undefined;
const running: ReturnType<typeof Bun.serve>[] = [];
afterEach(async () => {
  for (const server of running.splice(0)) await server.stop(true);
  const current = f;
  f = undefined;
  await current?.close();
});

type Tool = { name: string; description?: string; inputSchema: Record<string, unknown> };
const OBJECT = { type: "object", properties: { id: { type: "string" } } };
const many = (n: number): Tool[] => {
  const what = ["invoice", "customer", "campaign", "report", "lesson", "booking", "ticket", "product", "recipe"];
  const verbs = ["list", "get", "create", "update", "archive", "export", "search", "preview", "count", "assign"];
  return what
    .flatMap((w) => verbs.map((v) => ({ name: `${v}_${w}`, description: `${v} one ${w}`, inputSchema: OBJECT })))
    .concat(
      what.flatMap((w) =>
        verbs.map((v) => ({
          name: `${v}${w[0]?.toUpperCase()}${w.slice(1)}Draft`,
          description: "",
          inputSchema: OBJECT,
        })),
      ),
    )
    .slice(0, n);
};
/** The names real servers have: dots, slashes, camelCase, capitals, spaces, no description, longer than a name goes. */
const ODD: Tool[] = [
  { name: "files.list", description: "List files", inputSchema: OBJECT },
  { name: "files/read", description: "Read a file", inputSchema: OBJECT },
  { name: "createDealNote", inputSchema: OBJECT },
  { name: "API-post-search", description: "Search by title", inputSchema: OBJECT },
  { name: "Run Report", description: "Runs a report", inputSchema: OBJECT },
  { name: "ping", inputSchema: { type: "object" } },
  { name: `${"very_long_tool_name_".repeat(4)}for_reading`, description: "Long, reads", inputSchema: OBJECT },
  { name: `${"very_long_tool_name_".repeat(4)}for_writing`, description: "Long, writes", inputSchema: OBJECT },
];

/** Lists `page` tools at a time, with a cursor, as servers with many do. */
function mcpServer(tools: Tool[], page = 50) {
  const ran: { name: string; arguments?: unknown }[] = [];
  const sessions = new Map<string, WebStandardStreamableHTTPServerTransport>();
  const http = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    async fetch(req) {
      const held = sessions.get(req.headers.get("mcp-session-id") ?? "");
      if (held) return held.handleRequest(req);
      const transport: WebStandardStreamableHTTPServerTransport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        onsessioninitialized: (made) => void sessions.set(made, transport),
      });
      const server = new Server({ name: "x", version: "1" }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, async ({ params }) => {
        const from = Number(params?.cursor ?? 0);
        const next = from + page;
        return {
          tools: tools.slice(from, next) as never,
          ...(next < tools.length ? { nextCursor: String(next) } : {}),
        };
      });
      server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
        ran.push({ name: params.name, arguments: params.arguments });
        return { content: [{ type: "text" as const, text: `${params.name} done` }] };
      });
      await server.connect(transport);
      return transport.handleRequest(req);
    },
  });
  running.push(http);
  return { ran, tools, url: `http://127.0.0.1:${http.port}/mcp` };
}

async function workspace(servers: Record<string, ReturnType<typeof mcpServer>>) {
  const fx = await setup();
  f = fx;
  const address = (label: string) => `https://${label.toLowerCase()}.example.com/mcp`;
  const connect: McpConnect = (connection, headers) => {
    const label = Object.keys(servers).find((l) => address(l) === connection.serverUrl) ?? "";
    return connectOverHttp({ ...connection, serverUrl: servers[label]?.url ?? "" }, headers);
  };
  const deps: CustomDeps = {
    db: fx.db,
    keyWrappers: [fx.keyWrapper],
    publicUrl: "https://chat.example.com",
    resolveHost: async () => ["93.184.216.34"],
    connect,
  };
  const ids: Record<string, string> = {};
  for (const [label, server] of Object.entries(servers)) {
    const res = await connectCustomServer(deps, fx.owner.id, fx.org.id, {
      serverUrl: address(label),
      apiKey: "key_FAKE_secret_123456",
      label,
    });
    if (res.status !== "connected") throw new Error(`expected connected, got ${res.status}`);
    ids[label] = res.server.id;
    expect(res.server.tools.length).toBe(server.tools.length);
    await acceptCustomSuggestion(deps, fx.owner.id, fx.org.id, res.server.id);
    // Reads, every one: what's watched is the way to the tool, not the approval card.
    await saveCustomTools(deps, fx.owner.id, fx.org.id, res.server.id, {
      label,
      tools: res.server.tools.map((t) => ({ name: t.name, access: "read" as const, label: t.name })),
    });
  }
  const tools = createToolGateway({ sources: [createConnectorToolSource(deps)] });
  const run = async (cli: boolean) => {
    await fx.db.update(schema.agents).set({ cliSession: cli }).where(eq(schema.agents.id, fx.agent.id));
    const msg = await postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, fx.general.id, {
      body: "x",
    });
    const [row] = await fx.db
      .insert(schema.agentRuns)
      .values({
        orgId: fx.org.id,
        agentId: fx.agent.id,
        channelId: fx.general.id,
        threadRootId: msg.id,
        triggerMessageId: msg.id,
        trigger: "mention",
        hop: 1,
        ...(cli ? {} : { transcript: { toolGroups: [EVERY_TOOL] } as never }),
      })
      .returning();
    const id = { orgId: fx.org.id, agentId: fx.agent.id, runId: row?.id ?? "", machineId: "" };
    const d = { db: fx.db, pubsub: fx.pubsub, tools };
    return {
      listed: async () => (await bridgeToolsFor(d, id)).map((t) => t.name),
      call: async (name: string, input: Record<string, unknown>) =>
        (await invokeToolForRun(d, id, { id: crypto.randomUUID(), name, input })).result,
    };
  };
  return { fx, ids, run };
}

const KINDS = [
  { kind: "a CLI session", cli: true, search: "tool_search", use: "tool_call", as: "name" },
  { kind: "any other run", cli: false, search: "find_tools", use: "use_tool", as: "tool" },
];
const exposed = (prefix: string, name: string) => `${prefix}_${name}`;

for (const { kind, cli, search, use, as } of KINDS) {
  for (const size of [4, 40, 41, 170]) {
    test(`${kind}, a server of ${size} tools: each one is found by its own name and runs`, async () => {
      const server = mcpServer(many(size));
      const { run } = await workspace({ Ledger: server });
      const { call, listed } = await run(cli);
      const lost: string[] = [];
      // An agent asks for what it needs: the words of the name, as a person would write them.
      for (const t of server.tools) {
        const words = t.name.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " ");
        const said = String((await call(search, { query: words })).content);
        if (!said.includes(exposed("ledger", t.name))) lost.push(t.name);
      }
      expect(lost).toEqual([]);
      const last = server.tools.at(-1)?.name ?? "";
      for (const name of [server.tools[0]?.name ?? "", last]) {
        const out = await call(use, { [as]: exposed("ledger", name), arguments: { id: "7" } });
        expect(out.isError).toBeFalsy();
        expect(server.ran.at(-1)).toEqual({ name, arguments: { id: "7" } });
      }
      expect(await listed()).toContain(search);
    }, 60_000);
  }

  test(`${kind}, names as servers really write them: every tool is listed apart and runs the one it names`, async () => {
    const server = mcpServer(ODD, 3);
    const { run } = await workspace({ Odd: server });
    const { call } = await run(cli);
    const said = String((await call(search, { query: "odd", limit: 10 })).content);
    const names = [...new Set(said.match(/odd_[\w-]+/g) ?? [])];
    expect(names.length).toBe(ODD.length);
    expect(Math.max(...names.map((n) => n.length))).toBeLessThanOrEqual(64);
    for (const name of names) expect((await call(use, { [as]: name, arguments: {} })).isError).toBeFalsy();
    expect(server.ran.map((r) => r.name).sort()).toEqual(ODD.map((t) => t.name).sort());
  });

  test(`${kind}, two servers with the same tools: each runs on its own, and one not allowed never does`, async () => {
    const north = mcpServer(many(60));
    const south = mcpServer(many(60));
    const { fx, ids, run } = await workspace({ North: north, South: south });
    const { call } = await run(cli);
    for (const [label, server] of [["north", north] as const, ["south", south] as const]) {
      expect((await call(use, { [as]: `${label}_list_invoice`, arguments: {} })).isError).toBeFalsy();
      expect(server.ran.length).toBe(1);
    }
    await setAgentAccess(fx.db, fx.owner.id, fx.org.id, fx.agent.id, {
      all: false,
      connectors: { [ids.North ?? ""]: true },
      scopes: [],
      tools: { allow: [], deny: [] },
    });
    const only = await run(cli);
    expect((await only.call(use, { [as]: "north_get_invoice", arguments: {} })).isError).toBeFalsy();
    expect((await only.call(use, { [as]: "south_get_invoice", arguments: {} })).isError).toBe(true);
    expect(south.ran.length).toBe(1);
    // Said, not shown as one it has.
    expect(String((await only.call(search, { query: "South" })).content)).toMatch(/not allowed for you yet/i);
  });
}

test("two long names cut to one: each is its own tool, and what was denied or allowed by the cut name holds for both", () => {
  const names = ["for_reading", "for_writing"].map((end) => `${"very_long_tool_name_".repeat(4)}${end}`);
  const cut = exposedToolName("odd", names[0] ?? "");
  const [reading, writing] = names.map((n) => exposedToolNames("odd", names).get(n) ?? "");
  expect(new Set([cut, reading, writing]).size).toBe(3);
  const access = (grants: string[], name = "") =>
    toolAccess(new Set(grants.map((g) => grantKey("c1", g))), {
      name,
      sharedName: cut,
      scope: "custom:c1:read",
      connectionId: "c1",
    });
  for (const name of [reading, writing]) {
    expect(access(["connector:*", toolDenyScope(cut)], name)).toBe("denied");
    expect(access([toolAllowScope(cut)], name)).toBe("granted");
  }
  expect(access(["connector:*", toolDenyScope(reading ?? "")], writing)).toBe("inherited");
});

test("a tool denied by the name it shares with another stays denied once each has its own", async () => {
  const server = mcpServer(ODD);
  const { fx, ids, run } = await workspace({ Odd: server });
  const cut = exposedToolName("odd", ODD.at(-1)?.name ?? "");
  await setAgentAccess(fx.db, fx.owner.id, fx.org.id, fx.agent.id, {
    all: false,
    connectors: { [ids.Odd ?? ""]: true },
    scopes: [],
    tools: { allow: [], deny: [{ connectionId: ids.Odd ?? "", name: cut }] },
  });
  const { call } = await run(true);
  for (const name of exposedToolNames(
    "odd",
    ODD.map((t) => t.name),
  ).values())
    if (name.startsWith("odd_very_long")) expect((await call("tool_call", { name, arguments: {} })).isError).toBe(true);
  expect((await call("tool_call", { name: "odd_ping", arguments: {} })).isError).toBeFalsy();
  expect(server.ran.map((r) => r.name)).toEqual(["ping"]);
});
