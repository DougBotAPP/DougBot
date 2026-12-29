import { afterEach, expect, test } from "bun:test";
import { createFakeApprovalPortal, createFakeWhatsAppGateway } from "@dougbot/adapters";
import { countQueries, eq, schema } from "@dougbot/db";
import {
  ALL_TOOLS,
  connectCustomServer,
  createToolGateway,
  enableCaches,
  grantScopes,
  type McpConnect,
  saveCustomTools,
  type ToolContext,
  type ToolSource,
} from "@dougbot/engine";
import { STATIC_TOOL_SOURCE_NAMES } from "../src/tool-source-names";
import { browser, createTestServer, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer | undefined;
afterEach(async () => {
  await t?.close();
  t = undefined;
});

test("every built-in and execution ToolSource declares static names, every emitted tool matches its owner, and toolsForNames matches the brute-force allTools oracle", async () => {
  const mcpTools = [
    { name: "list_widgets", description: "List Acme widgets", inputSchema: { type: "object", properties: {} } },
    {
      name: "get_widget",
      description: "Get Acme widget",
      inputSchema: { type: "object", properties: { id: { type: "string" } } },
    },
  ];
  const mcpConnect: McpConnect = async () => ({
    listTools: async () => mcpTools,
    callTool: async (name) => ({ content: `ok:${name}`, isError: false }),
    close: async () => {},
  });

  t = await createTestServer({
    whatsapp: createFakeWhatsAppGateway(),
    approvalPortal: createFakeApprovalPortal(),
    mcpConnect,
    resolveHost: async () => ["93.184.216.34"],
    env: {
      WHATSAPP_HOOK_URL: "http://dougbot:3000",
      DOUGBOT_SECRET: "a-test-secret-that-is-long-enough-000",
      LOCAL_APPS: "true",
      HOME_WIDGETS: "true",
      PERSON_APPS_ENABLED: "true",
    },
  });

  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, agentId, channelId } = await seedOrg(owner);

  // Wire WhatsApp account, custom MCP server, and ALL_TOOLS grants so as many sources as possible emit real tools.
  const number = await owner(`/api/app/organizations/${orgId}/whatsapp/accounts`, { json: { label: "Comercial" } });
  const { id: waId } = (await number.json()) as { id: string };
  await t.db.update(schema.whatsappAccounts).set({ agentId }).where(eq(schema.whatsappAccounts.id, waId));

  const [ownerRow] = await t.db.select({ id: schema.users.id }).from(schema.users).limit(1);
  if (!ownerRow) throw new Error("missing owner user");
  const ownerId = ownerRow.id;
  const customDeps = {
    db: t.db,
    keyWrappers: [t.adapters.keyWrapper],
    publicUrl: "http://localhost:3000",
    resolveHost: async () => ["93.184.216.34"],
    connect: mcpConnect,
  };
  const connected = await connectCustomServer(customDeps, ownerId, orgId, {
    label: "Acme",
    serverUrl: "https://acme.example/mcp",
    apiKey: "key_FAKE_secret_123456",
  });
  if (connected.status !== "connected") throw new Error("failed to connect fake MCP server");
  await saveCustomTools(customDeps, ownerId, orgId, connected.server.id, {
    label: "Acme",
    tools: mcpTools.map((tool) => ({ name: tool.name, access: "read" as const, label: tool.name })),
  });

  await grantScopes(t.db, orgId, agentId, [
    { connectionId: null, scope: ALL_TOOLS },
    { connectionId: connected.server.id, scope: `custom:${connected.server.id}:read` },
  ]);

  // 1. Structural check on registered sources: every source is either indexed (`names`) or `connectedOnly`
  const registered = t.engine.tools.sources;
  const registeredNames = new Set(registered.map((s) => s.name));
  for (const s of registered) {
    const isIndexed = Array.isArray(s.names) && s.names.length > 0;
    const isConnected = s.connectedOnly === true;
    expect(isIndexed || isConnected).toBe(true);
    if (isIndexed) expect(s.name in STATIC_TOOL_SOURCE_NAMES).toBe(true);
  }
  // Every key in STATIC_TOOL_SOURCE_NAMES must belong to an actual registered source (no dead entries)
  for (const key of Object.keys(STATIC_TOOL_SOURCE_NAMES)) {
    expect(registeredNames.has(key)).toBe(true);
  }

  // Create normal run + background run + right-hand agent contexts
  const [msg] = await t.db
    .insert(schema.messages)
    .values({ orgId, channelId, authorType: "person", authorUserId: ownerId, body: "routing check", meta: {} })
    .returning();
  if (!msg) throw new Error("failed to insert message");
  const [run] = await t.db
    .insert(schema.agentRuns)
    .values({
      orgId,
      agentId,
      channelId,
      threadRootId: msg.id,
      triggerMessageId: msg.id,
      trigger: "mention",
      hop: 1,
      status: "running",
    })
    .returning();
  if (!run) throw new Error("failed to insert run");

  const contexts: ToolContext[] = [
    {
      db: t.db,
      orgId,
      agentId,
      runId: run.id,
      channelId,
      threadRootId: msg.id,
      triggerMessageId: msg.id,
    },
    {
      db: t.db,
      orgId,
      agentId,
      runId: run.id,
      channelId,
      threadRootId: msg.id,
      triggerMessageId: msg.id,
      background: true,
    },
  ];

  // Brute-force oracle gateway: identical sources in identical order with `names` and `connectedOnly` stripped
  const strippedSources: ToolSource[] = registered.map(({ names: _n, connectedOnly: _c, ...rest }) => rest);
  const oracle = createToolGateway({ sources: strippedSources });

  // 2. Every source with `names` ONLY emits names in `source.names`; every `connectedOnly` source ONLY emits connected tools
  for (const ctx of contexts) {
    for (const source of registered) {
      const emitted = await source.tools(ctx);
      if (source.names) {
        const allowed = new Set(source.names);
        for (const tool of emitted) {
          expect(allowed.has(tool.name)).toBe(true);
        }
      }
      if (source.connectedOnly) {
        for (const tool of emitted) {
          expect(Boolean(tool.connectionId)).toBe(true);
        }
      }
    }
  }

  // 3. Exhaustive oracle parity: for EVERY tool returned by `granted()`, `toolsForNames(ctx, [n], n)` returns
  // the exact same ToolDefinition as the brute-force oracle!
  enableCaches();
  const mainCtx = contexts[0];
  if (!mainCtx) throw new Error("missing mainCtx");
  const allGranted = await oracle.granted(mainCtx);
  expect(allGranted.length).toBeGreaterThan(50);

  for (const tool of allGranted) {
    const [fastMap, oracleMap] = await Promise.all([
      t.engine.tools.toolsForNames(mainCtx, [tool.name], tool.name),
      oracle.toolsForNames(mainCtx, [tool.name], tool.name),
    ]);
    const got = fastMap.get(tool.name);
    const exp = oracleMap.get(tool.name);
    expect(got).toBeDefined();
    expect(got?.name).toBe(exp?.name);
    expect(got?.scope).toBe(exp?.scope);
    expect(got?.connectionId ?? null).toBe(exp?.connectionId ?? null);
    expect(got?.sensitive ?? false).toBe(exp?.sensitive ?? false);
    expect(got?.description).toBe(exp?.description);
    expect(got?.inputSchema).toEqual(exp?.inputSchema);
  }

  // 4. Query-count ceiling: invoking a built-in tool or MCP tool must NOT fire the ~34+ unrelated source queries
  const mcpToolName = allGranted.find((x) => x.connectionId === connected.server.id)?.name;
  if (!mcpToolName) throw new Error("missing mcpToolName");
  const server = t;

  const { queries: builtInQueries } = await countQueries(() =>
    server.engine.tools.invoke(mainCtx, { toolUseId: crypto.randomUUID(), name: "list_issues", input: {} }),
  );
  const { queries: oracleBuiltInQueries } = await countQueries(() =>
    oracle.invoke(mainCtx, { toolUseId: crypto.randomUUID(), name: "list_issues", input: {} }),
  );
  expect(builtInQueries).toBeLessThan(15);
  expect(oracleBuiltInQueries).toBeGreaterThan(builtInQueries * 2);

  const { queries: mcpQueries } = await countQueries(() =>
    server.engine.tools.invoke(mainCtx, { toolUseId: crypto.randomUUID(), name: mcpToolName, input: {} }),
  );
  const { queries: oracleMcpQueries } = await countQueries(() =>
    oracle.invoke(mainCtx, { toolUseId: crypto.randomUUID(), name: mcpToolName, input: {} }),
  );
  expect(mcpQueries).toBeLessThan(18);
  expect(oracleMcpQueries).toBeGreaterThan(mcpQueries * 2);
});
