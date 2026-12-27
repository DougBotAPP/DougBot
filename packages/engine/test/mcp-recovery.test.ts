import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  acceptCustomSuggestion,
  bridgeToolsFor,
  type CustomDeps,
  connectCustomServer,
  createConnectorToolSource,
  createToolGateway,
  EMPTY_RETRY_MS,
  type McpConnect,
  mcpSessionOver,
  postPersonMessage,
  refreshCustomServer,
  revokeConnection,
  type ToolDefinition,
  type ToolListing,
} from "../src";
import { type McpFailureKind, mcpFailure, recalls } from "../src/connectors/mcp-recovery";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  setSystemTime();
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const SERVER = "https://tickets.example.com/mcp";

/**
 * What one request meets instead of an answer. `lost`: the server runs a call and the connection drops before the
 * answer arrives.
 */
type Fault = "reset" | "refused" | "lost" | "empty" | "no-session" | "401" | "403" | "503" | "hang";

const OBJECT = { type: "object", properties: { id: { type: "number" } } };
const TOOLS: Record<string, unknown>[] = [
  { name: "list_tickets", description: "List open tickets", inputSchema: OBJECT, annotations: { readOnlyHint: true } },
  { name: "close_ticket", description: "Close a ticket", inputSchema: OBJECT },
];

/** A stateful MCP server over streamable HTTP (no network), with faults queued by JSON-RPC method. */
function httpMcp(tools: Record<string, unknown>[] = TOOLS) {
  const state = {
    tools,
    faults: {} as Record<string, Fault[]>,
    /** Every request of a method meets this while set. */
    broken: {} as Record<string, Fault | undefined>,
    delayMs: {} as Record<string, number | undefined>,
    holdList: undefined as Promise<void> | undefined,
    asked: {} as Record<string, number>,
    ran: [] as string[],
    sessions: 0,
  };
  const reset = () =>
    Object.assign(new TypeError("ECONNRESET: The socket connection was closed unexpectedly."), { code: "ECONNRESET" });
  const fetch: FetchLike = async (_url, init) => {
    const method = init?.method ?? "GET";
    if (method === "DELETE") return new Response(null, { status: 200 });
    if (method !== "POST") return new Response(null, { status: 405 });
    const msg = JSON.parse(String(init?.body)) as { id?: number; method: string; params?: { name?: string } };
    if (msg.id === undefined) return new Response(null, { status: 202 });
    state.asked[msg.method] = (state.asked[msg.method] ?? 0) + 1;
    if (msg.method === "tools/list") await state.holdList;
    const fault = state.faults[msg.method]?.shift() ?? state.broken[msg.method];
    if (fault === "reset") throw reset();
    if (fault === "refused") throw Object.assign(new TypeError("Unable to connect."), { code: "ECONNREFUSED" });
    if (fault === "hang") return new Promise<Response>(() => {});
    const delay = state.delayMs[msg.method];
    if (delay) await Bun.sleep(delay);
    if (fault === "401") return new Response("unauthorized", { status: 401 });
    if (fault === "403") return new Response("forbidden", { status: 403 });
    if (fault === "503") return new Response("busy", { status: 503 });
    if (fault === "no-session") {
      return new Response('{"jsonrpc":"2.0","error":{"code":-32001,"message":"Session not found"},"id":null}', {
        status: 404,
      });
    }
    if (msg.method === "tools/call") state.ran.push(msg.params?.name ?? "");
    if (fault === "lost") throw reset();
    const result =
      msg.method === "initialize"
        ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "t", version: "1" } }
        : msg.method === "tools/list"
          ? { tools: fault === "empty" ? [] : state.tools }
          : { content: [{ type: "text", text: `${msg.params?.name} done` }] };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }), {
      headers: { "content-type": "application/json", "mcp-session-id": `s-${++state.sessions}` },
    });
  };
  const connect: McpConnect = (connection) =>
    mcpSessionOver(new StreamableHTTPClientTransport(new URL(connection.serverUrl), { fetch }));
  return { connect, state };
}

type Server = ReturnType<typeof httpMcp>;

/** The server connected to a workspace, its tools at their suggested levels, with a fresh tool source (a cold cache). */
async function connected(server: Server, options: { listTimeoutMs?: number } = {}) {
  f = await setup();
  const warnings: { message: string; data?: Record<string, unknown> }[] = [];
  const deps: CustomDeps = {
    db: f.db,
    keyWrappers: [f.keyWrapper],
    publicUrl: "https://chat.example.com",
    resolveHost: async () => ["93.184.216.34"],
    connect: server.connect,
    log: { warn: (message, data) => warnings.push({ message, data }) },
  };
  const res = await connectCustomServer(deps, f.owner.id, f.org.id, {
    serverUrl: SERVER,
    apiKey: "key_FAKE_secret_123456",
    label: "Tickets",
  });
  if (res.status !== "connected") throw new Error(`expected connected, got ${res.status}`);
  await acceptCustomSuggestion(deps, f.owner.id, f.org.id, res.server.id);
  server.state.asked = {};
  const source = createConnectorToolSource({ ...deps, ...options });
  const ctx = await run(f);
  return { deps, source, gateway: createToolGateway({ sources: [source] }), ctx, id: res.server.id, warnings };
}

async function run(fx: Fixture) {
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
    })
    .returning();
  return {
    db: fx.db,
    orgId: fx.org.id,
    agentId: fx.agent.id,
    runId: row?.id ?? "",
    channelId: fx.general.id,
    threadRootId: msg.id,
    triggerMessageId: msg.id,
  };
}

const names = (tools: ToolDefinition[]) => tools.map((t) => t.name).sort();
const BOTH = ["tickets_close_ticket", "tickets_list_tickets"];
const later = (ms: number) => setSystemTime(new Date(Date.now() + ms));

describe("reading a failure that carries only words", () => {
  // The address-pinned fetch throws a TypeError with Node's message and no code.
  const said: [string, McpFailureKind, boolean, boolean][] = [
    ["connect ECONNREFUSED 93.184.216.34:443", "unreached", true, true],
    ["Client network socket disconnected before secure TLS connection was established", "unreached", true, true],
    ["write EPIPE", "unreached", true, true],
    ["Couldn't find tickets.example.com", "unreached", true, true],
    ["read ECONNRESET", "dropped", true, false],
    ["socket hang up", "dropped", true, false],
    ["read ETIMEDOUT", "timeout", false, false],
    ["A redirect isn't followed for this address", "other", false, false],
    // Reported while the answer was awaited: the request had left.
    ["read EHOSTUNREACH", "dropped", true, false],
    ["read ENETUNREACH", "dropped", true, false],
  ];
  for (const [message, kind, read, write] of said) {
    test(message, () => {
      const failure = mcpFailure(new TypeError(message), "call");
      expect([failure.kind, recalls(failure, true), recalls(failure, false)]).toEqual([kind, read, write]);
    });
  }
});

test("an answer that arrived and couldn't be read says nothing of the connection, whatever it quotes", () => {
  const failure = mcpFailure(new SyntaxError('JSON Parse error: Unexpected identifier "ECONNREFUSED"'), "call");
  expect([failure.kind, recalls(failure, false)]).toEqual(["other", false]);
});

describe("cold connector discovery", () => {
  test("a named app search and exact descriptions skip another pending server, a general search still waits", async () => {
    const tickets = httpMcp();
    const { deps, ctx } = await connected(tickets);
    const stock = httpMcp([
      { name: "check_stock", description: "Stock", inputSchema: OBJECT, annotations: { readOnlyHint: true } },
    ]);
    const serverUrl = "https://inventory.example.com/mcp";
    const connect: McpConnect = (c, h) => (c.serverUrl === serverUrl ? stock : tickets).connect(c, h);
    const other = await connectCustomServer({ ...deps, connect }, f.owner.id, f.org.id, {
      serverUrl,
      apiKey: "key_FAKE_other",
      label: "Atlas",
    });
    if (other.status !== "connected") throw new Error("not connected");
    await acceptCustomSuggestion(deps, f.owner.id, f.org.id, other.server.id);
    const gateway = createToolGateway({ sources: [createConnectorToolSource({ ...deps, connect })] });
    const context = { ...ctx, loadedGroups: [] };
    const gate = Promise.withResolvers<void>();
    stock.state.holdList = gate.promise;
    stock.state.asked = {};
    try {
      await gateway.list(context, {});
      const byName = await gateway.reach(context, { names: BOTH });
      expect(names(byName.tools)).toEqual(BOTH);
      const cli = await gateway.reach(context, { queries: ["Tickets", "Tickets list"] });
      expect(names(cli.tools)).toEqual(BOTH);
      const find = (query: string) =>
        gateway.invoke(context, { name: "find_tools", toolUseId: query, input: { query } });
      const found = await find("Tickets");
      expect(found.type === "result" && found.output.content).toContain("tickets_list_tickets");
      const broad = find("stock");
      const mixed = gateway.reach(context, { queries: ["Tickets", "stock"] });
      const targeted = gateway.reach(context, { queries: ["Atlas"] });
      const both = gateway.reach(context, { queries: ["Tickets", "Atlas"] });
      expect(await Promise.race([broad, mixed, targeted, both, Bun.sleep(50).then(() => "waiting")])).toBe("waiting");
      gate.resolve();
      const result = await broad;
      expect(result.type === "result" && result.output.content).toContain("atlas_check_stock");
      for (const search of [mixed, targeted, both]) expect(names((await search).tools)).toContain("atlas_check_stock");
      expect(stock.state.asked["tools/list"]).toBe(1);
    } finally {
      gate.resolve();
    }
  });

  test("a prompt and an unrelated call finish while search and a targeted call share the outstanding listing", async () => {
    const server = httpMcp();
    const { source, ctx } = await connected(server);
    const local: ToolDefinition = {
      name: "local_lookup",
      description: "Local lookup",
      scope: "",
      inputSchema: OBJECT,
      execute: async () => ({ content: "local" }),
    };
    const gateway = createToolGateway({ sources: [source, { name: "local", tools: async () => [local] }] });
    const gate = Promise.withResolvers<void>();
    server.state.holdList = gate.promise;
    const prompt: ToolListing = {};
    const context = { ...ctx, loadedGroups: [] };
    try {
      expect(names(await gateway.list(context, prompt))).toEqual(["find_tools", "local_lookup", "use_tool"]);
      expect(prompt.deferred).toBe(true);
      expect(names((await gateway.reach(context, { names: ["local_lookup"] })).tools)).toEqual(["local_lookup"]);
      const localCall = await gateway.invoke(context, { toolUseId: "l", name: "local_lookup", input: {} });
      expect(localCall).toMatchObject({ type: "result", output: { content: "local" } });
      const use = (args: Record<string, unknown>) =>
        gateway.invoke(context, { toolUseId: "u", name: "use_tool", input: { tool: "local_lookup", arguments: args } });
      expect(await use({})).toMatchObject({ type: "result", output: { content: "local" } });
      expect(await use({ id: "invalid" })).toMatchObject({ type: "result", output: { isError: true } });
      const call = gateway.invoke(context, { toolUseId: "r", name: "mcp__agentes__tickets_list_tickets", input: {} });
      const search = gateway.reach(context, { queries: ["tickets"] });
      const find = gateway.invoke(context, { toolUseId: "s", name: "find_tools", input: { query: "tickets" } });
      expect(await Promise.race([call, search, find, Bun.sleep(50).then(() => "waiting")])).toBe("waiting");
      expect(server.state.ran).toEqual([]);
      gate.resolve();
      expect((await search).tools.map((t) => t.name)).toContain("tickets_list_tickets");
      const found = await find;
      expect(found.type === "result" && found.output.content).toContain("tickets_list_tickets");
      expect(await call).toMatchObject({ type: "result" });
      expect(server.state.ran).toEqual(["list_tickets"]);
      expect(names(await gateway.granted(ctx, undefined, {}))).toEqual(["local_lookup", ...BOTH]);
      expect(server.state.asked["tools/list"]).toBe(1);
    } finally {
      gate.resolve();
    }
  });

  test("a failed cold listing keeps discovery available for a retry and respects backoff between prompts", async () => {
    const server = httpMcp();
    const { gateway, ctx } = await connected(server);
    const context = { ...ctx, loadedGroups: [] };
    server.state.broken["tools/list"] = "refused";
    const prompt = () => gateway.list(context, {});
    expect(names(await prompt())).toEqual(["find_tools", "use_tool"]);
    await gateway.granted(ctx);
    const attempts = server.state.asked["tools/list"];
    expect(names(await prompt())).toEqual(["find_tools", "use_tool"]);
    expect(server.state.asked["tools/list"]).toBe(attempts);
    server.state.broken["tools/list"] = undefined;
    const found = await gateway.invoke(context, { toolUseId: "s", name: "find_tools", input: { query: "tickets" } });
    expect(found.type === "result" && found.output.content).toContain("tickets_list_tickets");
  });

  test("a CLI with only a pending connector keeps discovery and never uses a revoked connection", async () => {
    const server = httpMcp();
    const { gateway, ctx, id } = await connected(server);
    await f.db.update(schema.agents).set({ cliSession: true }).where(eq(schema.agents.id, f.agent.id));
    const gate = Promise.withResolvers<void>();
    server.state.holdList = gate.promise;
    try {
      const tools = await bridgeToolsFor({ db: f.db, pubsub: f.pubsub, tools: gateway }, { ...ctx, machineId: "" });
      expect(tools.map((t) => t.name)).toContain("tool_search");
      await revokeConnection(f.db, f.owner.id, f.org.id, id);
    } finally {
      gate.resolve();
    }
    expect(await gateway.granted(ctx)).toEqual([]);
    await gateway.invoke(ctx, { toolUseId: "r", name: "tickets_list_tickets", input: {} });
    expect(server.state.ran).toEqual([]);
  });

  test("a cold direct call targets just its account and noncanonical spellings still resolve", async () => {
    const server = httpMcp();
    const { deps, gateway, ctx } = await connected(server);
    const second = await connectCustomServer(deps, f.owner.id, f.org.id, {
      serverUrl: SERVER,
      apiKey: "key_FAKE_second_654321",
      label: "Tickets",
    });
    if (second.status !== "connected") throw new Error("expected second connected");
    await acceptCustomSuggestion(deps, f.owner.id, f.org.id, second.server.id);
    server.state.asked = {};
    await gateway.invoke(ctx, { toolUseId: "second", name: "tickets_2_list_tickets", input: {} });
    expect(server.state.asked["tools/list"]).toBe(1);
    expect(server.state.ran).toEqual(["list_tickets"]);
    await gateway.invoke(ctx, { toolUseId: "first", name: "tickets-listTickets", input: {} });
    expect(server.state.asked["tools/list"]).toBe(2);
    expect(server.state.ran).toEqual(["list_tickets", "list_tickets"]);
  });
});

describe("listing a server's tools mid-turn", () => {
  for (const fault of ["reset", "refused", "no-session", "503", "empty"] as const) {
    test(`a listing that meets "${fault}" once is asked again at once and answers in the same turn`, async () => {
      const server = httpMcp();
      const { source, ctx } = await connected(server);
      server.state.faults["tools/list"] = [fault];
      expect(names(await source.tools(ctx))).toEqual(BOTH);
      expect(server.state.asked["tools/list"]).toBe(2);
    });
  }

  test("refused credentials are not asked again: the connection waits to be reconnected", async () => {
    const server = httpMcp();
    const { source, ctx, id } = await connected(server);
    server.state.broken["tools/list"] = "401";
    expect(await source.tools(ctx)).toEqual([]);
    expect(server.state.asked["tools/list"]).toBe(1);
    const [row] = await f.db.select().from(schema.connectorConnections).where(eq(schema.connectorConnections.id, id));
    expect(row?.status).toBe("needs_reconnect");
  });

  test("a server that never answers is asked once and not waited on twice", async () => {
    const server = httpMcp();
    const { source, ctx } = await connected(server, { listTimeoutMs: 50 });
    server.state.broken["tools/list"] = "hang";
    expect(await source.tools(ctx)).toEqual([]);
    await Bun.sleep(250);
    expect(server.state.asked["tools/list"]).toBe(1);
  });

  for (const fault of ["empty", "refused"] as const) {
    test(`"${fault}" that lasts is believed a short while, longer each time, never a stuck full minute`, async () => {
      const server = httpMcp();
      const { source, ctx } = await connected(server);
      server.state.broken["tools/list"] = fault;
      expect(await source.tools(ctx)).toEqual([]);
      expect(await source.tools(ctx)).toEqual([]);
      expect(server.state.asked["tools/list"]).toBe(2);
      later(EMPTY_RETRY_MS + 500);
      expect(await source.tools(ctx)).toEqual([]);
      // A failure is tried twice each time; an empty answer already believed is asked for once.
      const again = fault === "empty" ? 3 : 4;
      expect(server.state.asked["tools/list"]).toBe(again);
      // The second miss in a row is believed three times as long.
      later(EMPTY_RETRY_MS + 500);
      expect(await source.tools(ctx)).toEqual([]);
      expect(server.state.asked["tools/list"]).toBe(again);
      server.state.broken["tools/list"] = undefined;
      later(EMPTY_RETRY_MS * 3);
      expect(names(await source.tools(ctx))).toEqual(BOTH);
    });

    test(`"${fault}" on a refresh keeps the last list that worked`, async () => {
      const server = httpMcp();
      const { source, ctx } = await connected(server);
      expect(names(await source.tools(ctx))).toEqual(BOTH);
      server.state.broken["tools/list"] = fault;
      later(61_000);
      expect(names(await source.tools(ctx))).toEqual(BOTH);
      await Bun.sleep(500);
      expect(server.state.asked["tools/list"]).toBe(3);
      expect(names(await source.tools(ctx))).toEqual(BOTH);
    });
  }

  test("a call of a tool the last listing lost has it listed again and runs in the same turn", async () => {
    const server = httpMcp();
    const { source, gateway, ctx } = await connected(server);
    server.state.broken["tools/list"] = "empty";
    expect(await source.tools(ctx)).toEqual([]);
    server.state.broken["tools/list"] = undefined;
    const out = await gateway.invoke(ctx, { toolUseId: "t1", name: "tickets_list_tickets", input: {} });
    expect(out.type === "result" && out.output.isError).toBeFalsy();
    expect(server.state.ran).toEqual(["list_tickets"]);
  });

  test("while the server stays down, a call has it listed once more and then says why", async () => {
    const server = httpMcp();
    const { source, gateway, ctx } = await connected(server);
    server.state.broken["tools/list"] = "refused";
    expect(await source.tools(ctx)).toEqual([]);
    const call = () => gateway.invoke(ctx, { toolUseId: "t1", name: "tickets_list_tickets", input: {} });
    const first = await call();
    await call();
    await call();
    // The turn's two tries and the one forced reload's two: later calls ask nothing more.
    expect(server.state.asked["tools/list"]).toBe(4);
    const said = first.type === "result" ? first.output.content : "";
    expect(said).toContain("Unknown tool tickets_list_tickets");
    expect(said).toContain("couldn't be reached");
    expect(said).not.toContain("key_FAKE_secret_123456");
  });

  test("a call right after a listing ran out of time doesn't wait for another one", async () => {
    const server = httpMcp();
    const { source, gateway, ctx } = await connected(server, { listTimeoutMs: 50 });
    server.state.broken["tools/list"] = "hang";
    expect(await source.tools(ctx)).toEqual([]);
    const call = () => gateway.invoke(ctx, { toolUseId: "t1", name: "tickets_list_tickets", input: {} });
    const out = await call();
    expect(out.type === "result" ? out.output.content : "").toContain("didn't answer in time");
    expect(server.state.asked["tools/list"]).toBe(1);
    // Once that answer is no longer believed, the call lists it again and runs.
    server.state.broken["tools/list"] = undefined;
    later(EMPTY_RETRY_MS + 500);
    const next = await call();
    expect(next.type === "result" && next.output.isError).toBeFalsy();
  });

  test("calls that need the same listing share one", async () => {
    const server = httpMcp();
    const { source, ctx } = await connected(server);
    const all = await Promise.all([source.tools(ctx), source.tools(ctx), source.tools(ctx)]);
    expect(all.map(names)).toEqual([BOTH, BOTH, BOTH]);
    expect(server.state.asked["tools/list"]).toBe(1);
  });

  test("an admin's refresh that meets an empty list once removes no tool", async () => {
    const server = httpMcp();
    const { deps, source, ctx, id } = await connected(server);
    server.state.faults["tools/list"] = ["empty"];
    await refreshCustomServer(deps, f.owner.id, f.org.id, id);
    expect(names(await source.tools(ctx))).toEqual(BOTH);
  });

  test("a failed refresh past 10 minutes (within the hour) still keeps the last good tool list", async () => {
    const server = httpMcp();
    const { source, ctx } = await connected(server);
    expect(names(await source.tools(ctx))).toEqual(BOTH);
    server.state.broken["tools/list"] = "503";
    later(15 * 60_000);
    expect(names(await source.tools(ctx))).toEqual(BOTH);
    await Bun.sleep(400);
    expect(server.state.asked["tools/list"]).toBe(3);
    expect(names(await source.tools(ctx))).toEqual(BOTH);
  });

  test("an auth failure on refresh drops the stale list immediately, while an empty answer drops after 10 minutes", async () => {
    const server = httpMcp();
    const { source, ctx } = await connected(server);
    expect(names(await source.tools(ctx))).toEqual(BOTH);
    server.state.broken["tools/list"] = "403";
    later(2 * 60_000);
    expect(names(await source.tools(ctx))).toEqual(BOTH);
    await Bun.sleep(100);
    expect(await source.tools(ctx)).toEqual([]);

    // Fresh listing, then server answers empty past 10 minutes: removed tools are seen.
    server.state.broken["tools/list"] = undefined;
    later(61_000);
    expect(names(await source.tools(ctx))).toEqual(BOTH);
    server.state.broken["tools/list"] = "empty";
    later(11 * 60_000);
    expect(names(await source.tools(ctx))).toEqual(BOTH);
    await Bun.sleep(400);
    expect(await source.tools(ctx)).toEqual([]);
  });

  test("a slow listing that finishes after listTimeoutMs populates the cache for the next turn", async () => {
    const server = httpMcp();
    const { source, ctx } = await connected(server, { listTimeoutMs: 40 });
    server.state.delayMs["tools/list"] = 90;
    expect(await source.tools(ctx)).toEqual([]);
    await Bun.sleep(120);
    expect(names(await source.tools(ctx))).toEqual(BOTH);
    expect(server.state.asked["tools/list"]).toBe(1);
  });

  test("a background refresh gives a slow server longer than the foreground timeout", async () => {
    const server = httpMcp();
    const { source, ctx, warnings } = await connected(server, { listTimeoutMs: 40 });
    expect(names(await source.tools(ctx))).toEqual(BOTH);
    server.state.delayMs["tools/list"] = 90;
    later(61_000);
    expect(names(await source.tools(ctx))).toEqual(BOTH);
    await Bun.sleep(150);
    expect(warnings).toEqual([]);
    expect(server.state.asked["tools/list"]).toBe(2);
  });
});

describe("Cloudflare's account probe", () => {
  /** The connection moved to Cloudflare's address, and changed so the next listing asks the server again. */
  async function asCloudflare(id: string) {
    await f.db
      .update(schema.connectorConnections)
      .set({ serverUrl: "https://bindings.mcp.cloudflare.com/mcp", updatedAt: new Date(Date.now() + 1_000) })
      .where(eq(schema.connectorConnections.id, id));
  }
  const touch = (id: string, at: number) =>
    f.db
      .update(schema.connectorConnections)
      .set({ updatedAt: new Date(at) })
      .where(eq(schema.connectorConnections.id, id));

  test("a sign-in with one account is asked once, not on every listing", async () => {
    const server = httpMcp();
    const { source, ctx, id } = await connected(server);
    await asCloudflare(id);
    expect((await source.tools(ctx)).length).toBeGreaterThan(0);
    expect(server.state.ran).toEqual(["workers_list"]);
    await touch(id, Date.now() + 2_000);
    expect((await source.tools(ctx)).length).toBeGreaterThan(0);
    expect(server.state.asked["tools/list"]).toBe(2);
    expect(server.state.ran).toEqual(["workers_list"]);
  });

  test("a probe that never answers stays inside the listing's time and waits before it is asked again", async () => {
    const server = httpMcp();
    const { source, ctx, id } = await connected(server, { listTimeoutMs: 200 });
    await asCloudflare(id);
    server.state.broken["tools/call"] = "hang";
    const started = Date.now();
    expect((await source.tools(ctx)).length).toBeGreaterThan(0);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(server.state.asked["tools/call"]).toBe(1);
    await touch(id, Date.now() + 2_000);
    expect((await source.tools(ctx)).length).toBeGreaterThan(0);
    expect(server.state.asked["tools/call"]).toBe(1);
  });
});

describe("calling a tool over a session that drops", () => {
  const prepared = async () => {
    const server = httpMcp();
    const world = await connected(server);
    const tools = await world.source.tools(world.ctx);
    const call = (name: string) => {
      const tool = tools.find((t) => t.name === name);
      if (!tool) throw new Error(`no ${name}`);
      return tool.execute({ id: 1 }, world.ctx);
    };
    server.state.asked = {};
    return { ...world, server, call };
  };

  for (const fault of ["no-session", "refused"] as const) {
    test(`"${fault}": the call never ran, so even a write goes again on a fresh session`, async () => {
      const { server, call } = await prepared();
      server.state.faults["tools/call"] = [fault];
      expect((await call("tickets_close_ticket")).content).toBe("close_ticket done");
      expect(server.state.asked.initialize).toBe(2);
      expect(server.state.ran).toEqual(["close_ticket"]);
    });
  }

  for (const fault of ["reset", "503"] as const) {
    test(`"${fault}" opening the session: nothing was asked yet, so a write goes again`, async () => {
      const { server, call } = await prepared();
      server.state.faults.initialize = [fault];
      expect((await call("tickets_close_ticket")).content).toBe("close_ticket done");
      expect(server.state.ran).toEqual(["close_ticket"]);
    });
  }

  for (const fault of ["lost", "503"] as const) {
    test(`"${fault}" after the call left: a read goes again, a write never`, async () => {
      const { server, call } = await prepared();
      server.state.faults["tools/call"] = [fault];
      expect((await call("tickets_list_tickets")).content).toBe("list_tickets done");
      server.state.faults["tools/call"] = [fault];
      server.state.asked = {};
      await expect(call("tickets_close_ticket")).rejects.toThrow("check whether it took effect");
      expect(server.state.asked["tools/call"]).toBe(1);
    });
  }

  test("tried once more only: a server that stays gone fails with the likely cause", async () => {
    const { server, call } = await prepared();
    server.state.broken["tools/call"] = "no-session";
    await expect(call("tickets_list_tickets")).rejects.toThrow(
      /Tickets: the server's session expired or was lost, also on a fresh session\./,
    );
    expect(server.state.asked["tools/call"]).toBe(2);
  });

  test("a 401 is never sent again: the connection waits to be reconnected, and the next call says so", async () => {
    const { server, call, gateway, ctx, id } = await prepared();
    server.state.broken["tools/call"] = "401";
    await expect(call("tickets_list_tickets")).rejects.toThrow("needs to be reconnected");
    expect(server.state.asked["tools/call"]).toBe(1);
    const [row] = await f.db.select().from(schema.connectorConnections).where(eq(schema.connectorConnections.id, id));
    expect(row?.status).toBe("needs_reconnect");
    expect(row?.lastError).not.toContain("key_FAKE_secret_123456");
    const next = await gateway.invoke(ctx, { toolUseId: "t2", name: "tickets_list_tickets", input: {} });
    expect(next.type === "result" ? next.output.content : "").toContain("until it is reconnected");
  });
});

describe("one broken tool schema", () => {
  const broken: Record<string, unknown>[] = [
    ...TOOLS,
    { name: "itself", inputSchema: { type: "object", $ref: "#" } },
    {
      name: "tree",
      inputSchema: {
        type: "object",
        $defs: { node: { type: "object", properties: { next: { $ref: "#/$defs/node" } } } },
        properties: { root: { $ref: "#/$defs/node" } },
      },
    },
    { name: "sloppy", inputSchema: { properties: { a: true, b: "text", c: { type: "strin", required: true } } } },
    { name: "percent", inputSchema: { type: "object", properties: { a: { $ref: "#/$defs/%" } } } },
    { name: "text", inputSchema: { type: "string" } },
    { name: "nothing", inputSchema: "none" },
    { name: "list", inputSchema: { type: "object", properties: [1] } },
    {
      name: "deep",
      inputSchema: JSON.parse(`${'{"type":"object","properties":{"a":'.repeat(200)}{}${"}}".repeat(200)}`),
    },
    { name: "odd_output", inputSchema: { type: "object" }, outputSchema: { type: "array" }, annotations: "x" },
  ];

  test("costs only its own tool, with a warning; every other tool of the server is offered and runs", async () => {
    const server = httpMcp(broken);
    const { source, gateway, ctx, warnings } = await connected(server);
    const tools = await source.tools(ctx);
    expect(names(tools)).toEqual(
      ["close_ticket", "itself", "list_tickets", "odd_output", "percent", "sloppy", "tree"].map((n) => `tickets_${n}`),
    );
    const skipped = warnings.filter((w) => w.message === "connector tool skipped: unusable schema");
    expect(new Set(skipped.map((w) => w.data?.tool))).toEqual(new Set(["text", "nothing", "list", "deep"]));
    const schemaOf = (name: string) => tools.find((t) => t.name === `tickets_${name}`)?.inputSchema;
    for (const name of ["itself", "tree", "percent"]) {
      expect(JSON.stringify(schemaOf(name))).not.toContain("$ref");
    }
    expect(schemaOf("tree")?.properties).toEqual({ root: { type: "object", properties: { next: {} } } });
    expect(schemaOf("sloppy")).toEqual({ type: "object", properties: { a: true, b: {}, c: {} } });
    const listed = await gateway.list(ctx);
    expect(listed.length).toBeGreaterThan(0);
    const out = await gateway.invoke(ctx, { toolUseId: "t1", name: "tickets_list_tickets", input: {} });
    expect(out.type === "result" && out.output.isError).toBeFalsy();
  });

  test("tools whose exposed names collide after sanitizing or 64-char truncation are both exposed and callable", async () => {
    const longBase = "get_channel_message_replies_with_attachments_and_reactions_by_";
    const colliding: Record<string, unknown>[] = [
      { name: "files.read", description: "Dot read", inputSchema: OBJECT, annotations: { readOnlyHint: true } },
      { name: "files/read", description: "Slash read", inputSchema: OBJECT, annotations: { readOnlyHint: true } },
      { name: `${longBase}id`, description: "By id", inputSchema: OBJECT, annotations: { readOnlyHint: true } },
      { name: `${longBase}user`, description: "By user", inputSchema: OBJECT, annotations: { readOnlyHint: true } },
    ];
    const server = httpMcp(colliding);
    const { gateway, ctx } = await connected(server);
    const listed = await gateway.list(ctx);
    expect(listed).toHaveLength(4);
    expect(new Set(listed.map((t) => t.name)).size).toBe(4);
    for (const tool of listed) expect(tool.name.length).toBeLessThanOrEqual(64);
    for (const tool of listed) {
      const out = await gateway.invoke(ctx, { toolUseId: `call-${tool.name}`, name: tool.name, input: {} });
      expect(out.type === "result" && out.output.isError).toBeFalsy();
    }
    expect(server.state.ran.sort()).toEqual([`${longBase}id`, `${longBase}user`, "files.read", "files/read"].sort());
  });

  test("reloading a second account's tool does not blame the first account with a shorter prefix", async () => {
    const server = httpMcp();
    const { deps, source, ctx, id: firstId } = await connected(server);
    const second = await connectCustomServer(deps, f.owner.id, f.org.id, {
      serverUrl: SERVER,
      apiKey: "key_FAKE_second_654321",
      label: "Tickets",
    });
    if (second.status !== "connected") throw new Error("expected second connected");
    await acceptCustomSuggestion(deps, f.owner.id, f.org.id, second.server.id);
    // First account (`tickets`) needs reconnect; second (`tickets_2`) failed its listing.
    await f.db
      .update(schema.connectorConnections)
      .set({ status: "needs_reconnect", lastError: "expired" })
      .where(eq(schema.connectorConnections.id, firstId));
    server.state.broken["tools/list"] = "empty";
    expect(await source.tools(ctx)).toEqual([]);
    server.state.broken["tools/list"] = undefined;
    const reloaded = await source.reload?.(ctx, ["tickets_2_list_tickets"]);
    expect(reloaded).toEqual({ reloaded: true, problems: [] });
  });
});

describe("MCP protocol constant and SDK error classification parity", () => {
  test("inlined protocol version meta key matches @modelcontextprotocol/server", async () => {
    const [{ MCP_PROTOCOL_VERSION_META_KEY }, { PROTOCOL_VERSION_META_KEY }] = await Promise.all([
      import("../src/apps/mcp-sessions"),
      import("@modelcontextprotocol/server"),
    ]);
    expect(MCP_PROTOCOL_VERSION_META_KEY).toBe(PROTOCOL_VERSION_META_KEY);
  });

  test("mcpFailure and toolsChanged classify real @modelcontextprotocol/sdk error instances", async () => {
    const [{ UnauthorizedError }, { SseError }, { StreamableHTTPError }, { ErrorCode, McpError }, { toolsChanged }] =
      await Promise.all([
        import("@modelcontextprotocol/sdk/client/auth.js"),
        import("@modelcontextprotocol/sdk/client/sse.js"),
        import("@modelcontextprotocol/sdk/client/streamableHttp.js"),
        import("@modelcontextprotocol/sdk/types.js"),
        import("../src/connectors/mcp-recovery"),
      ]);
    expect(mcpFailure(new UnauthorizedError("denied"), "open")).toEqual({ kind: "auth", phase: "open", status: 401 });
    expect(mcpFailure(new StreamableHTTPError(404, "session not found"), "call")).toEqual({
      kind: "session",
      phase: "call",
      status: 404,
    });
    expect(mcpFailure(new SseError(503, "down", {} as never), "open")).toEqual({
      kind: "server",
      phase: "open",
      status: 503,
    });
    expect(mcpFailure(new McpError(ErrorCode.RequestTimeout, "timed out"), "call")).toEqual({
      kind: "timeout",
      phase: "call",
    });
    expect(mcpFailure(new McpError(ErrorCode.ConnectionClosed, "MCP error -32000: Connection closed"), "call")).toEqual(
      { kind: "dropped", phase: "call" },
    );
    expect(toolsChanged(new McpError(ErrorCode.InvalidParams, "bad args"))).toBe(true);
    expect(toolsChanged(new McpError(ErrorCode.InternalError, "server boom"))).toBe(false);
  });
});
