import { afterEach, describe, expect, test } from "bun:test";
import {
  APPS_WAYLAND_OPT_IN,
  createFakeEmailSender,
  createMemoryBlobStore,
  inboundAttachment,
  inboundAttachments,
  PERSON_APPS_PROTOCOL,
  signAgentMail,
} from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import {
  acceptCustomSuggestion,
  composioToolkitUrl,
  connectCustomServer,
  connectionViewFor,
  createAgentMailAdapter,
  createAgentMailbox,
  createBrowserHandoffToolSource,
  createBrowserToolSource,
  createComposioDocsToolSource,
  createComposioSlidesToolSource,
  createConnectorToolSource,
  createDatabaseToolSource,
  createDesktopToolSource,
  createGitToolSource,
  createMailToolSource,
  createNativeConnectorToolSource,
  createPersonAppsToolSource,
  enableCaches,
  grantScopes,
  listConnections,
  type McpConnect,
  postPersonMessage,
  receiveAgentMail,
  refreshNativeTokens,
  saveCustomTools,
  sealSecret,
  type ToolContext,
  type ToolDefinition,
  type ToolListing,
  toBrainSchema,
  updateSandboxSettings,
} from "../src";
import { browserSurface } from "../src/browser/surface";
import { connectionToolRows } from "../src/connectors/custom";
import { type Fixture, setup } from "./fixtures";

const openFixtures: Fixture[] = [];

async function openFixture(): Promise<Fixture> {
  const fx = await setup();
  openFixtures.push(fx);
  return fx;
}

afterEach(async () => {
  enableCaches(false);
  while (openFixtures.length > 0) {
    await openFixtures.pop()?.close();
  }
});

describe("static inputSchema and ToolDefinition memoization across turns", () => {
  test("reuses inputSchema and ToolDefinition object identities across repeated tools(ctx) calls", async () => {
    const f = await openFixture();
    const said = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "check tools",
    });
    const runId = crypto.randomUUID();
    await f.db.insert(schema.agentRuns).values({
      id: runId,
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      threadRootId: said.id,
      triggerMessageId: said.id,
      trigger: "mention",
      hop: 0,
      status: "running",
    });
    const ctx: ToolContext = {
      db: f.db,
      orgId: f.org.id,
      agentId: f.agent.id,
      runId,
      channelId: f.general.id,
      threadRootId: said.id,
      triggerMessageId: said.id,
    };

    const seedConn = async (vals: {
      connector: string;
      label: string;
      toolPrefix: string;
      serverUrl: string;
      authType?: string;
      composioAccountId?: string | null;
    }) => {
      const id = crypto.randomUUID();
      const sealed = await sealSecret(
        f.keyWrapper,
        JSON.stringify({ apiKey: "tok_12345678" }),
        `connector-connection|${f.org.id}|${id}`,
      );
      await f.db.insert(schema.connectorConnections).values({
        id,
        orgId: f.org.id,
        connector: vals.connector,
        label: vals.label,
        serverUrl: vals.serverUrl,
        authType: vals.authType ?? "api_key",
        toolPrefix: vals.toolPrefix,
        secretCiphertext: sealed.ciphertext,
        wrappedDataKey: sealed.wrappedDataKey,
        kekId: sealed.kekId,
        status: "active",
        composioAccountId: vals.composioAccountId ?? null,
      });
    };

    await seedConn({
      connector: "telegram",
      label: "Telegram",
      toolPrefix: "telegram",
      serverUrl: "https://api.telegram.org",
    });
    await seedConn({
      connector: "github",
      label: "GitHub",
      toolPrefix: "github",
      serverUrl: "https://api.github.com",
    });
    await seedConn({
      connector: `custom:${crypto.randomUUID()}`,
      label: "Google Docs",
      toolPrefix: "googledocs",
      serverUrl: composioToolkitUrl("googledocs"),
      authType: "oauth",
      composioAccountId: "ca_docs_1",
    });
    await seedConn({
      connector: `custom:${crypto.randomUUID()}`,
      label: "Google Slides",
      toolPrefix: "googleslides",
      serverUrl: composioToolkitUrl("googleslides"),
      authType: "oauth",
      composioAccountId: "ca_slides_1",
    });

    const dbConnId = crypto.randomUUID();
    const dbSealed = await sealSecret(
      f.keyWrapper,
      JSON.stringify({ url: "postgres://u:p@db.example/app" }),
      `db-connection|${f.org.id}|${dbConnId}`,
    );
    await f.db.insert(schema.dbConnections).values({
      id: dbConnId,
      orgId: f.org.id,
      label: "Analytics",
      host: "db.example",
      port: 5432,
      database: "app",
      username: "reader",
      wholeServer: true,
      secretCiphertext: dbSealed.ciphertext,
      wrappedDataKey: dbSealed.wrappedDataKey,
      kekId: dbSealed.kekId,
      status: "active",
    });
    await f.db.insert(schema.dbAgentPolicies).values({
      orgId: f.org.id,
      agentId: f.agent.id,
      connectionId: dbConnId,
      tables: [],
      hiddenColumns: [],
      timeoutSeconds: 10,
    });

    const mailAccId = crypto.randomUUID();
    const mailSealed = await sealSecret(
      f.keyWrapper,
      JSON.stringify({ password: "secret" }),
      `mail-account|${f.org.id}|${mailAccId}`,
    );
    await f.db.insert(schema.mailAccounts).values({
      id: mailAccId,
      orgId: f.org.id,
      address: "sales@example.com",
      provider: "imap",
      via: "imap",
      status: "active",
      secretCiphertext: mailSealed.ciphertext,
      wrappedDataKey: mailSealed.wrappedDataKey,
      kekId: mailSealed.kekId,
    });
    await f.db.insert(schema.mailAgentPolicies).values({
      orgId: f.org.id,
      agentId: f.agent.id,
      accountId: mailAccId,
      folders: [],
      senders: [],
      allowedRecipients: [],
      dailySendCap: 20,
    });

    const m1 = crypto.randomUUID();
    const m2 = crypto.randomUUID();
    await f.db.insert(schema.machines).values([
      {
        id: m1,
        orgId: f.org.id,
        name: "AgentBox",
        kind: "connected",
        os: "linux",
        tokenHash: "h1",
        pairedByUserId: f.owner.id,
        executors: { browser: { available: true }, desktop: { available: true } },
      },
      {
        id: m2,
        orgId: f.org.id,
        name: "MacBook",
        kind: "connected",
        os: "darwin",
        tokenHash: "h2",
        pairedByUserId: f.owner.id,
        executors: { browser: { available: true } },
      },
    ]);
    await f.db.update(schema.agents).set({ machineId: m1 }).where(eq(schema.agents.id, f.agent.id));
    await updateSandboxSettings(f.db, f.owner.id, f.org.id, { enabled: true });
    await grantScopes(f.db, f.org.id, f.agent.id, [
      { connectionId: null, scope: "browser:use" },
      { connectionId: null, scope: "desktop:use" },
      { connectionId: null, scope: "sandbox:run" },
    ]);

    enableCaches(true);

    const fakeHub = {
      status: async (id: string) => ({
        id,
        orgId: f.org.id,
        name: id === m1 ? "AgentBox" : "MacBook",
        kind: "connected" as const,
        os: id === m1 ? ("linux" as const) : ("darwin" as const),
        online: true,
        paused: false,
        protocol: PERSON_APPS_PROTOCOL,
        pairedByUserId: f.owner.id,
        access: { tools: { browser: true, desktop: true, commands: true } },
        executors: {
          browser: { available: true },
          desktop: { available: true },
          desktopUse: { available: true },
          apps: id === m1 ? { available: true, code: APPS_WAYLAND_OPT_IN } : { available: false },
        },
      }),
      call: async () => ({}),
    } as never;

    const fakeComposio = { client: {} as never, apiKey: "k" } as never;
    const sources = [
      createNativeConnectorToolSource({
        db: f.db,
        keyWrappers: [f.keyWrapper],
        publicUrl: "https://chat.example.com",
      }),
      createComposioDocsToolSource({ composio: fakeComposio }),
      createComposioSlidesToolSource({ composio: fakeComposio }),
      createDatabaseToolSource({ keyWrappers: [f.keyWrapper], databases: {} as never }),
      createMailToolSource({
        keyWrappers: [f.keyWrapper],
        publicUrl: "https://chat.example.com",
        mail: { composio: null, imap: { connector: {} as never } as never },
      }),
      createGitToolSource({
        sandbox: { db: f.db },
        connectors: { db: f.db, keyWrappers: [f.keyWrapper], publicUrl: "https://chat.example.com" },
      }),
      createBrowserToolSource({ machines: { hub: fakeHub } }),
      createDesktopToolSource({ machines: { hub: fakeHub } }),
      createPersonAppsToolSource({ machines: { hub: fakeHub }, enabled: true }),
    ];

    const turn1 = await Promise.all(sources.map(async (s) => [s.name, await s.tools(ctx)] as const));
    const turn2 = await Promise.all(sources.map(async (s) => [s.name, await s.tools(ctx)] as const));

    const weakCache = new WeakMap<object, ReturnType<typeof toBrainSchema>>();
    let totalTools = 0;
    let schemaHits = 0;

    for (let i = 0; i < sources.length; i++) {
      const entry1 = turn1[i];
      const entry2 = turn2[i];
      if (!entry1 || !entry2) throw new Error("missing turn entry");
      const [name, list1] = entry1;
      const [, list2] = entry2;
      expect(list1.length, `${name} should produce tools`).toBeGreaterThan(0);
      expect(list2.length).toBe(list1.length);
      const map1 = new Map<string, ToolDefinition>(list1.map((t) => [t.name, t]));
      for (const t1 of list1) weakCache.set(t1.inputSchema, toBrainSchema(t1.inputSchema));
      for (const t2 of list2) {
        totalTools++;
        const t1 = map1.get(t2.name);
        if (!t1) throw new Error(`missing tool ${t2.name}`);
        expect(t2.inputSchema).toBe(t1.inputSchema);
        if (weakCache.has(t2.inputSchema)) schemaHits++;
        // Sources that cache full ToolDefinitions also preserve definition identity.
        if (
          [
            "native-connectors",
            "composio-google-docs",
            "composio-google-slides",
            "git",
            "browser",
            "desktop",
            "apps",
          ].includes(name)
        ) {
          expect(t2).toBe(t1);
        }
      }
    }
    expect(totalTools).toBeGreaterThan(50);
    expect(schemaHits).toBe(totalTools);
  });
});

describe("connectionToolRows cache, invalidation, multi-DB isolation and purpose.names skip", () => {
  const fakeConnect: McpConnect = async () => ({
    listTools: async () => [
      {
        name: "list_tickets",
        description: "List tickets",
        inputSchema: { type: "object", properties: {} },
        readOnlyHint: true,
      },
      {
        name: "close_ticket",
        description: "Close ticket",
        inputSchema: { type: "object", properties: { id: { type: "number" } } },
      },
    ],
    callTool: async () => ({ content: "ok", isError: false }),
    close: async () => {},
  });

  test("caches custom_tools rows per (db, connectionId), invalidates on mutation, and skips on unrelated purpose.names", async () => {
    const f = await openFixture();
    const deps = {
      db: f.db,
      keyWrappers: [f.keyWrapper],
      publicUrl: "https://chat.example.com",
      resolveHost: async () => ["93.184.216.34"],
      connect: fakeConnect,
    };
    const started = await connectCustomServer(deps, f.owner.id, f.org.id, {
      serverUrl: "https://tickets.example.com/mcp",
      apiKey: "key_12345678",
      label: "Tickets",
    });
    if (started.status !== "connected") throw new Error("expected connected");
    await acceptCustomSuggestion(deps, f.owner.id, f.org.id, started.server.id);

    const source = createConnectorToolSource(deps);
    const ctx: ToolContext = {
      db: f.db,
      orgId: f.org.id,
      agentId: f.agent.id,
      runId: "",
      channelId: f.general.id,
      threadRootId: "",
      triggerMessageId: "",
    };

    // Even with caches OFF, an unrelated exact-name lookup skips custom_tools completely and sets deferred.
    const unrelated: ToolListing = { names: ["send_message"] };
    const skippedQueries = (await statementsDuring(() => source.tools(ctx, unrelated))).filter((q) =>
      q.includes('from "custom_tools"'),
    );
    expect(skippedQueries).toHaveLength(0);
    expect(unrelated.deferred).toBe(true);

    // Targeted exact-name lookup still resolves the custom server's tools.
    const targeted: ToolListing = { names: ["tickets_list_tickets"] };
    const targetedTools = await source.tools(ctx, targeted);
    expect(targetedTools.map((t) => t.name)).toContain("tickets_list_tickets");

    // With caches ON, first full listing populates cache and repeated listings issue 0 custom_tools queries.
    enableCaches(true);
    const first = (await statementsDuring(() => source.tools(ctx))).filter((q) => q.includes('from "custom_tools"'));
    expect(first).toHaveLength(1);
    const repeated = (
      await statementsDuring(async () => {
        for (let i = 0; i < 5; i++) await source.tools(ctx);
      })
    ).filter((q) => q.includes('from "custom_tools"'));
    expect(repeated).toHaveLength(0);

    // Mutating custom tools via saveCustomTools immediately invalidates the cached rows.
    await saveCustomTools(deps, f.owner.id, f.org.id, started.server.id, {
      label: "Tickets",
      tools: [
        { name: "list_tickets", access: "off", label: "List tickets" },
        { name: "close_ticket", access: "approval", label: "Close ticket" },
      ],
    });
    const afterMutation = await source.tools(ctx);
    expect(afterMutation.map((t) => t.name)).toEqual(["tickets_close_ticket"]);
  });

  test("isolates cached connectionToolRows across distinct databases", async () => {
    const f1 = await openFixture();
    const f2 = await openFixture();
    const sharedConnectionId = crypto.randomUUID();

    for (const [fx, toolName] of [
      [f1, "alpha_tool"],
      [f2, "beta_tool"],
    ] as const) {
      await fx.db.insert(schema.connectorConnections).values({
        id: sharedConnectionId,
        orgId: fx.org.id,
        connector: `custom:${sharedConnectionId}`,
        label: "Server",
        serverUrl: "https://server.example.com/mcp",
        authType: "none",
        toolPrefix: "server",
        status: "active",
      });
      await fx.db.insert(schema.customTools).values({
        orgId: fx.org.id,
        connectionId: sharedConnectionId,
        name: toolName,
        access: "read",
        label: toolName,
      });
    }

    enableCaches(true);
    const rows1 = await connectionToolRows(f1.db, [sharedConnectionId]);
    const rows2 = await connectionToolRows(f2.db, [sharedConnectionId]);
    expect(rows1.classified(sharedConnectionId).map((r) => r.name)).toEqual(["alpha_tool"]);
    expect(rows2.classified(sharedConnectionId).map((r) => r.name)).toEqual(["beta_tool"]);
  });
});

describe("listConnections projection and parallel refreshNativeTokens", () => {
  test("listConnections excludes ciphertext columns from SQL and returned rows", async () => {
    const f = await openFixture();
    const id = crypto.randomUUID();
    const sealed = await sealSecret(
      f.keyWrapper,
      JSON.stringify({ apiKey: "secret_token_1234" }),
      `connector-connection|${f.org.id}|${id}`,
    );
    await f.db.insert(schema.connectorConnections).values({
      id,
      orgId: f.org.id,
      connector: "telegram",
      label: "Telegram",
      serverUrl: "https://api.telegram.org",
      authType: "api_key",
      toolPrefix: "telegram",
      secretCiphertext: sealed.ciphertext,
      wrappedDataKey: sealed.wrappedDataKey,
      kekId: sealed.kekId,
      status: "active",
    });

    let rows: Awaited<ReturnType<typeof listConnections>> = [];
    const statements = await statementsDuring(async () => {
      rows = await listConnections(f.db, f.owner.id, f.org.id);
    });
    const selectSql = statements.find((q) => q.includes('from "connector_connections"')) ?? "";
    expect(selectSql).not.toContain("secret_ciphertext");
    expect(selectSql).not.toContain("wrapped_data_key");
    expect(selectSql).not.toContain("kek_id");
    expect(rows).toHaveLength(1);
    const row = rows[0];
    if (!row) throw new Error("expected connection row");
    expect("secretCiphertext" in row).toBe(false);
    expect("wrappedDataKey" in row).toBe(false);
    expect("kekId" in row).toBe(false);
    expect(connectionViewFor(row, f.owner.id)).toMatchObject({ id, connector: "telegram", label: "Telegram" });
  });

  test("refreshNativeTokens refreshes expiring connections in parallel with bounded concurrency", async () => {
    const f = await openFixture();
    const total = 12;
    const now = new Date("2026-12-28T12:00:00Z");
    const expiresSoon = new Date(now.getTime() + 60_000);

    for (let i = 0; i < total; i++) {
      const orgId = crypto.randomUUID();
      await f.db.insert(schema.organizations).values({
        id: orgId,
        name: `Org ${i}`,
      });
      const id = crypto.randomUUID();
      const sealed = await sealSecret(
        f.keyWrapper,
        JSON.stringify({ accessToken: `th_old_${i}` }),
        `connector-connection|${orgId}|${id}`,
      );
      await f.db.insert(schema.connectorConnections).values({
        id,
        orgId,
        connector: "threads",
        label: `Threads ${i}`,
        serverUrl: "https://graph.threads.net",
        authType: "oauth",
        toolPrefix: "threads",
        secretCiphertext: sealed.ciphertext,
        wrappedDataKey: sealed.wrappedDataKey,
        kekId: sealed.kekId,
        tokenExpiresAt: expiresSoon,
        status: "active",
      });
    }

    let inFlight = 0;
    let maxInFlight = 0;
    const http = (async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Bun.sleep(40);
      inFlight--;
      return Response.json({ access_token: "th_fresh", expires_in: 5184000 });
    }) as unknown as typeof fetch;

    const renewed = await refreshNativeTokens(
      { db: f.db, keyWrappers: [f.keyWrapper], publicUrl: "https://chat.example.com", http },
      now,
    );
    expect(renewed).toBe(total);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(8);
  });
});

describe("parallel tools(ctx) lookups and local browser pause", () => {
  test("browser-handoff checks browser and desktop availability in parallel", async () => {
    const f = await openFixture();
    const machineId = crypto.randomUUID();
    await f.db.insert(schema.machines).values({
      id: machineId,
      orgId: f.org.id,
      name: "Workstation",
      kind: "connected",
      os: "linux",
      tokenHash: "h1",
      pairedByUserId: f.owner.id,
      executors: { browser: { available: true }, desktop: { available: true } },
    });
    await f.db.update(schema.agents).set({ machineId }).where(eq(schema.agents.id, f.agent.id));
    await grantScopes(f.db, f.org.id, f.agent.id, [
      { connectionId: null, scope: "browser:use" },
      { connectionId: null, scope: "desktop:use" },
    ]);

    let inFlight = 0;
    let peak = 0;
    const hub = {
      status: async () => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await Bun.sleep(25);
        inFlight--;
        return {
          id: machineId,
          orgId: f.org.id,
          name: "Workstation",
          kind: "connected" as const,
          os: "linux" as const,
          online: true,
          paused: false,
          protocol: PERSON_APPS_PROTOCOL,
          access: { tools: { browser: true, desktop: true, terminal: true } },
          executors: { browser: { available: true }, desktop: { available: true } },
        };
      },
    } as never;

    const source = createBrowserHandoffToolSource({ machines: { hub } });
    const ctx: ToolContext = {
      db: f.db,
      orgId: f.org.id,
      agentId: f.agent.id,
      runId: "",
      channelId: f.general.id,
      threadRootId: "",
      triggerMessageId: "",
    };
    const offered = await source.tools(ctx);
    expect(offered.map((t) => t.name)).toEqual(["browser_ask_person", "desktop_ask_person"]);
    expect(peak).toBe(2);
  });

  test("browserSurface handles pause without settle locally with zero runner RPCs and respects AbortSignal", async () => {
    let actCalls = 0;
    let batchCalls = 0;
    const link = {
      act: async () => {
        actCalls++;
        return { ok: true as const, data: {} };
      },
      batch: async (cmds: readonly unknown[]) => {
        batchCalls++;
        return cmds.map(() => ({ ok: true as const, data: {} }));
      },
      capture: async () => null,
    };

    const controller = new AbortController();
    const surface = browserSurface({ link, signal: controller.signal });

    for (let i = 0; i < 5; i++) {
      const out = await surface.perform({ kind: "pause", ms: 2 }, { settle: false });
      expect(out).toEqual({ ok: true, observation: null });
    }
    expect(actCalls).toBe(0);
    expect(batchCalls).toBe(0);

    // Aborted signal resolves a long pause immediately without calling the runner.
    controller.abort();
    const t0 = performance.now();
    const aborted = await surface.perform({ kind: "pause", ms: 5000 }, { settle: false });
    expect(aborted).toEqual({ ok: true, observation: null });
    expect(performance.now() - t0).toBeLessThan(200);
    expect(batchCalls).toBe(0);

    // Pause with settle: true still runs the remote batch to settle and snapshot.
    const withSettle = await surface.perform({ kind: "pause", ms: 1 }, { settle: true });
    expect(withSettle.ok).toBe(true);
    expect(batchCalls).toBe(1);
  });
});

describe("single-parse inboundAttachments and email forward", () => {
  function buildMultiAttachmentMime(count: number) {
    const parts: string[] = [
      'From: "Ana" <ana@example.com>',
      "To: doug@agents.example.com",
      "Subject: Multi attachment email",
      "Date: Thu, 03 Dec 2026 10:00:00 -0300",
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="b"',
      "",
      "--b",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Body text.",
    ];
    for (let i = 0; i < count; i++) {
      parts.push(
        "--b",
        `Content-Type: text/plain; name="doc-${i}.txt"`,
        `Content-Disposition: attachment; filename="doc-${i}.txt"`,
        "Content-Transfer-Encoding: base64",
        "",
        Buffer.from(`payload-${i}`).toString("base64"),
      );
    }
    parts.push("--b--", "");
    return new TextEncoder().encode(parts.join("\r\n"));
  }

  test("inboundAttachments extracts multiple attachments in requested order in one parse", async () => {
    const raw = buildMultiAttachmentMime(4);
    expect(await inboundAttachments(raw, [])).toEqual([]);
    const files = await inboundAttachments(raw, [2, 0, 99, 3]);
    expect(files.map((f) => [f.filename, new TextDecoder().decode(f.data)])).toEqual([
      ["doc-2.txt", "payload-2"],
      ["doc-0.txt", "payload-0"],
      ["doc-3.txt", "payload-3"],
    ]);
    const single = await inboundAttachment(raw, 1);
    expect(single?.filename).toBe("doc-1.txt");
    expect(new TextDecoder().decode(single?.data)).toBe("payload-1");
  });

  test("agent mailbox forward attaches all attachments from the original email", async () => {
    const f = await openFixture();
    const blobs = createMemoryBlobStore();
    const email = createFakeEmailSender();
    const secret = "s".repeat(40);
    const domain = "agents.example.com";
    const agentMail = createAgentMailAdapter({ db: f.db, blobs, email, domain, secret });
    const mail = { composio: null, imap: null, agentMail };
    const view = await createAgentMailbox(
      {
        db: f.db,
        keyWrappers: [f.keyWrapper],
        publicUrl: "https://chat.example.com",
        mail,
        routines: { db: f.db, pubsub: f.pubsub, mail },
      },
      f.owner.id,
      f.org.id,
      f.agent.id,
      { local: "doug" },
    );
    const mailbox = view.mailbox;
    if (!mailbox) throw new Error("expected mailbox");

    const raw = buildMultiAttachmentMime(3);
    const ts = String(Math.floor(Date.now() / 1000));
    const delivery = "fwd-test-delivery-1";
    const headers = new Headers({
      "x-agent-mail-timestamp": ts,
      "x-agent-mail-delivery": delivery,
      "x-agent-mail-to": mailbox.address,
      "x-agent-mail-from": "ana@example.com",
      "x-agent-mail-signature": signAgentMail(secret, ts, delivery, mailbox.address, raw),
    });
    const received = await receiveAgentMail({ db: f.db, mail }, headers, raw);
    expect(received.outcome).toBe("stored");
    if (received.outcome !== "stored") throw new Error("expected stored");

    const provider = await agentMail.connector.open({
      id: mailbox.accountId,
      orgId: f.org.id,
      address: mailbox.address,
      provider: "agentmail",
      via: "agentmail",
    });
    await provider.send({
      to: ["colleague@example.com"],
      cc: [],
      bcc: [],
      subject: "Multi attachment email",
      text: "FYI",
      forwardOf: received.messageId,
    });
    expect(email.sent).toHaveLength(1);
    expect(email.sent[0]?.attachments?.map((a) => [a.filename, new TextDecoder().decode(a.content)])).toEqual([
      ["doc-0.txt", "payload-0"],
      ["doc-1.txt", "payload-1"],
      ["doc-2.txt", "payload-2"],
    ]);
  });
});
