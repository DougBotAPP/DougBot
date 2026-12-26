import { afterEach, expect, test } from "bun:test";
import {
  createFakeEmailSender,
  createFakeGifs,
  createFakePushSender,
  createFakeWebPushSender,
  createFakeWhatsAppGateway,
  createMemoryBlobStore,
  createMemoryPresence,
  createMemoryPubSub,
  createMemoryRateLimiter,
  createPostgresSearchResolver,
  noPlatformCredentials,
} from "@dougbot/adapters";
import { loadConfig } from "@dougbot/config";
import { countPart, eq, schema } from "@dougbot/db";
import { createTestDatabase } from "@dougbot/db/testing";
import {
  acceptCustomSuggestion,
  addChannelMember,
  connectCustomServer,
  createAgent,
  createCredential,
  createEmbeddedApprovalPortal,
  createFakeJudge,
  createFakeScheduleReader,
  createLocalKeyWrapper,
  createOrganization,
  createWorkspacePortals,
  drainOutbox,
  enableCaches,
  grantScopes,
  indexSource,
  insertContextItem,
  type McpConnect,
  mcpSessionOver,
  postPersonMessage,
  RUN_TOOL_LIST_CACHE_TTL_MS,
} from "@dougbot/engine";
import { PROVIDER_IDS } from "@dougbot/providers";
import { createFakeProvider } from "@dougbot/providers/testing";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { buildEngine } from "../src/engine";
import { createLogger } from "../src/logger";

const SECRET = "bench-secret-".padEnd(48, "x");
let cleanup: (() => Promise<void>) | undefined;

afterEach(async () => {
  enableCaches(false);
  await cleanup?.();
  cleanup = undefined;
});

async function runRealisticOrgScenario(mode: "steady_read" | "mixed", ttlMs: number) {
  const { db, close } = await createTestDatabase();
  cleanup = close;

  const config = loadConfig({
    NODE_ENV: "test",
    DATABASE_URL: "pglite:///bench",
    DOUGBOT_SECRET: SECRET,
    PUBLIC_URL: "http://localhost:3000",
    ROUTER_ENABLED: "false",
    FEEDBACK_RELAY: "false",
    WALLET_RELAY_URL: "off",
    COMPOSIO_RELAY_URL: "off",
    PUSH_SENDER: "off",
    TELEMETRY: "off",
    SERVER_UPDATE_CHECK: "off",
    SERVER_BROWSER: "off",
    CONDUCT_JUDGES: "off",
    LOG_LEVEL: "error",
  });
  const keyWrapper = createLocalKeyWrapper(SECRET);
  const platformBlobs = createMemoryBlobStore();
  const adapters = {
    search: createPostgresSearchResolver(db),
    pubsub: createMemoryPubSub(),
    presence: createMemoryPresence(),
    rateLimiter: createMemoryRateLimiter(),
    keyWrapper,
    legacyKeyWrappers: [],
    platformCredentials: noPlatformCredentials,
    email: createFakeEmailSender(),
    platformBlobs,
    push: createFakePushSender(),
    webPush: createFakeWebPushSender(),
    liveActivities: null,
    databases: null,
    humanCheck: null,
    gifs: createFakeGifs(),
    whatsapp: createFakeWhatsAppGateway(),
    meeting: null,
    approvalPortal: createWorkspacePortals({
      db,
      own: (orgId) =>
        createEmbeddedApprovalPortal({
          db,
          blobs: platformBlobs,
          publicUrl: config.PUBLIC_URL,
          secret: SECRET,
          orgId,
        }),
    }),
    approvalPortalEmbedded: true,
    zimMedia: null,
    walletRelay: null,
  };

  let step = 0;
  const provider = createFakeProvider(() => {
    step++;
    if (step <= 14) {
      if (mode === "mixed" && step === 5) {
        return {
          chunks: ["Searching wiki tools"],
          toolUses: [{ id: `call_${step}`, name: "find_tools", input: { query: "wiki" } }],
        };
      }
      if (mode === "mixed" && step === 10) {
        return {
          chunks: ["Recording finding"],
          toolUses: [
            {
              id: `call_${step}`,
              name: "remember",
              input: { kind: "fact", title: "Audit Milestone", content: "Reviewed quarterly ledgers 1 through 9." },
            },
          ],
        };
      }
      return {
        chunks: [`Reading quarterly ledger #${step}`],
        toolUses: [{ id: `call_${step}`, name: "search_context", input: { query: `ledger_alpha_${step}` } }],
      };
    }
    return { chunks: ["All 14 quarterly ledgers reconciled."] };
  });

  const mcpConnect: McpConnect = async () => {
    const server = new McpServer({ name: "crm", version: "1" });
    server.registerTool(
      "list_deals",
      { description: "List CRM deals", inputSchema: {}, annotations: { readOnlyHint: true } },
      async () => ({ content: [{ type: "text", text: "deal #1" }] }),
    );
    server.registerTool(
      "update_deal",
      { description: "Update CRM deal", inputSchema: { id: z.string() } },
      async () => ({
        content: [{ type: "text", text: "updated" }],
      }),
    );
    const [client, transport] = InMemoryTransport.createLinkedPair();
    await server.connect(transport);
    return mcpSessionOver(client);
  };

  let runTotalQueries = 0;
  const engine = buildEngine({
    db,
    config,
    adapters,
    modelProviders: Object.fromEntries(PROVIDER_IDS.map((id) => [id, provider])),
    mcpConnect,
    resolveHost: async () => ["93.184.216.34"],
    judge: createFakeJudge(),
    schedules: createFakeScheduleReader({}),
    toolsOnDemand: true,
    toolListCacheTtlMs: ttlMs,
    routerQuietMs: 0,
    onRunProfile: (p) => {
      runTotalQueries = p.total.queries;
    },
    log: createLogger("error"),
  });

  const ownerId = `user_owner_${crypto.randomUUID().slice(0, 8)}`;
  await db.insert(schema.users).values({ id: ownerId, name: "Owner", email: "owner@example.com", locale: "pt-BR" });
  const { organization: org, general } = await createOrganization(db, ownerId, {
    name: "Acme",
    context: "Acme builds rockets.",
  });
  const cred = await createCredential(db, keyWrapper, ownerId, org.id, {
    provider: "anthropic",
    label: "Key",
    apiKey: "sk-ant-test-1234567890",
  });
  const agent = await createAgent(
    db,
    ownerId,
    org.id,
    {
      name: "Researcher",
      handle: "researcher",
      role: "Analyst",
      instructions: "Help the team",
      credentialId: cred.id,
    },
    { model: "claude-sonnet-5-5" },
  );
  await addChannelMember(db, ownerId, org.id, general.id, { agentId: agent.id });
  await grantScopes(db, org.id, agent.id, [
    { connectionId: null, scope: "all" },
    { connectionId: null, scope: "sandbox:run" },
    { connectionId: null, scope: "browser:use" },
    { connectionId: null, scope: "desktop:use" },
  ]);

  // 6 skills
  for (let i = 0; i < 6; i++) {
    await db.insert(schema.skills).values({
      orgId: org.id,
      slug: `skill-${i}`,
      name: `Skill ${i}`,
      description: `Helpful skill ${i}`,
      body: `# Skill ${i}\nDo step ${i}.`,
      source: "manual",
      createdByUserId: ownerId,
    });
  }
  // WhatsApp account
  await db.insert(schema.whatsappAccounts).values({
    orgId: org.id,
    label: "Sales WA",
    phone: "+5511999990000",
    status: "connected",
    agentId: agent.id,
    people: [ownerId],
    instanceId: "wa-1",
    tokenCiphertext: "cipher",
    wrappedDataKey: "wrapped",
    kekId: "kek-1",
    hookHash: "hash-1",
  });
  // Connected machine + browser profile
  const [machine] = await db
    .insert(schema.machines)
    .values({
      orgId: org.id,
      name: "Workstation",
      kind: "connected",
      pairedByUserId: ownerId,
      tokenHash: "hash-1",
      online: true,
      lastSeenAt: new Date(),
      os: "linux",
      access: {
        folders: [],
        tools: { claude: false, codex: false, commands: true, browser: true, desktop: true, terminal: true },
      },
    })
    .returning();
  await db.update(schema.agents).set({ machineId: machine!.id }).where(eq(schema.agents.id, agent.id));
  await db.insert(schema.browserProfiles).values({
    orgId: org.id,
    machineId: machine!.id,
    name: "Default Chrome",
    createdBy: ownerId,
  });
  // Custom MCP connector
  const started = await connectCustomServer(
    { ...engine.connectorDeps, connect: mcpConnect, resolveHost: async () => ["93.184.216.34"] },
    ownerId,
    org.id,
    { serverUrl: "https://crm.example.com/mcp", apiKey: "crm_key_12345", label: "CRM" },
  );
  if (started.status === "connected") {
    await acceptCustomSuggestion(
      { ...engine.connectorDeps, connect: mcpConnect, resolveHost: async () => ["93.184.216.34"] },
      ownerId,
      org.id,
      started.server.id,
    );
  }
  // 14 distinct context items so every search_context call returns novel evidence (no early research-budget stop).
  for (let i = 1; i <= 14; i++) {
    const item = await insertContextItem(db, {
      orgId: org.id,
      kind: "fact",
      scopeType: "org",
      scopeId: org.id,
      title: `Quarterly Ledger ${i} (ledger_alpha_${i})`,
      content: `ledger_alpha_${i} revenue=${10_000 + i * 777} margin=${(20 + i * 0.5).toFixed(1)}% audit_ref=REF-${i}99`,
      evidence: [{ type: "self", ref: ownerId, at: new Date().toISOString() }],
      createdByKind: "person",
      createdById: ownerId,
    });
    await indexSource(engine.context, { orgId: org.id, kind: "context_item", sourceId: item.id });
  }

  // Wrap engine.tools.list to count exact turns 2..15 listing calls and SQL/wall cost.
  let listCalls = 0;
  let listSql = 0;
  let listWallMs = 0;
  const origList = engine.tools.list;
  engine.tools.list = async (ctx, listing) => {
    listCalls++;
    const t0 = performance.now();
    const { result: res, queries } = await countPart(() => origList(ctx, listing));
    listWallMs += performance.now() - t0;
    listSql += queries;
    return res;
  };

  enableCaches(true);
  await postPersonMessage({ db, pubsub: adapters.pubsub }, ownerId, org.id, general.id, {
    body: "@researcher reconcile quarterly ledgers 1 through 14",
  });

  const t0 = performance.now();
  await drainOutbox(db, engine.handlers);
  const totalWallMs = performance.now() - t0;
  const [run] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.orgId, org.id));
  const toolSnapshots = provider.calls.map((c) => (c.request.tools ?? []).map((t) => t.name));

  enableCaches(false);
  await close();
  cleanup = undefined;

  return {
    status: run?.status,
    turns: run?.turns ?? 0,
    listCalls,
    listSql,
    listWallMs,
    totalSql: runTotalQueries,
    totalWallMs,
    toolSnapshots,
  };
}

test("buildEngine realistic org (6 skills + WA + machine + browser profile + MCP): 15-turn steady read & mixed run parity + speedup", async () => {
  const steadyBefore = await runRealisticOrgScenario("steady_read", 0);
  const steadyAfter = await runRealisticOrgScenario("steady_read", RUN_TOOL_LIST_CACHE_TTL_MS);

  expect(steadyBefore.status).toBe("done");
  expect(steadyAfter.status).toBe("done");
  expect(steadyBefore.turns).toBeGreaterThanOrEqual(10);
  expect(steadyAfter.turns).toBe(steadyBefore.turns);
  expect(steadyAfter.toolSnapshots).toEqual(steadyBefore.toolSnapshots);
  expect(steadyBefore.listCalls).toBe(steadyBefore.turns - 1);
  expect(steadyAfter.listCalls).toBe(0);
  expect(steadyAfter.listSql).toBe(0);
  expect(steadyBefore.listSql).toBeGreaterThanOrEqual(steadyBefore.listCalls * 5);
  expect(steadyAfter.totalSql).toBeLessThan(steadyBefore.totalSql - steadyBefore.listSql / 2);

  const mixedBefore = await runRealisticOrgScenario("mixed", 0);
  const mixedAfter = await runRealisticOrgScenario("mixed", RUN_TOOL_LIST_CACHE_TTL_MS);

  expect(mixedBefore.status).toBe("done");
  expect(mixedAfter.status).toBe("done");
  expect(mixedAfter.turns).toBe(mixedBefore.turns);
  expect(mixedAfter.toolSnapshots).toEqual(mixedBefore.toolSnapshots);
  expect(mixedBefore.listCalls).toBe(mixedBefore.turns - 1);
  // Turn 5 (`find_tools`) + Turn 10 (`remember`) -> at most 2 refreshes across the whole multi-turn run.
  expect(mixedAfter.listCalls).toBeLessThanOrEqual(2);
  expect(mixedAfter.listSql).toBeLessThan(mixedBefore.listSql / 4);
}, 120_000);
