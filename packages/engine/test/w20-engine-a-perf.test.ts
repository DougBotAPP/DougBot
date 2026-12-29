import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { MACHINE_PROTOCOL_VERSION, type MachineRequest } from "@dougbot/adapters/machine-protocol";
import { type Database, eq, schema } from "@dougbot/db";
import { MCP_APP_MIME } from "@dougbot/ui/mcp-apps";
import { openPersonAgentDm } from "../src";
import { agentWorkForViewer } from "../src/agent-for-you";
import { consentView, decideConsent, exchangeCode, startAuthorization } from "../src/apps/oauth";
import { createArtifact, createFileArtifact } from "../src/artifacts";
import { browserSurface, settleScript } from "../src/browser/surface";
import { enableCaches } from "../src/cache";
import {
  CHESS_STUDIO_HEADING,
  CHESS_STUDIO_PLAYBOOK,
  creativeStudioPlaybook,
  PIPELINE_GUIDANCE,
} from "../src/chess-studio";
import { connectorTriggerAllowed, syncConnectorTrigger } from "../src/connector-triggers";
import { docsPictures } from "../src/connectors/google-docs-image";
import { appResourceOf, createMcpAppCards, MCP_APP_CARDS_PER_RUN } from "../src/connectors/mcp-apps";
import { metaAds } from "../src/connectors/native/meta-ads";
import { outcomesForThread, recordOutcome } from "../src/context/outcomes";
import { LOCAL_SCRIPTS_KNOWLEDGE } from "../src/default-knowledge/local-scripts";
import { createAppGuide } from "../src/desktop/app-guide";
import { connectLinkState, createConnectLink } from "../src/device-links";
import { driveFileFor } from "../src/drive-file";
import { createFeedbackToolSource } from "../src/feedback-tools";
import { frameioPayloads } from "../src/frameio";
import { createIntegrationApp } from "../src/integrations/apps";
import { deliverToApp } from "../src/integrations/webhook";
import { boardReadersAmong, canManageBoardAccess, requireBoardAccess } from "../src/kanban-access";
import { keyLineGate } from "../src/key-line";
import type { MachineCaller, MachineStatus } from "../src/machine-hub";
import { createMachineSandboxProvider } from "../src/machine-provider";
import { claimReply, replyInProgress } from "../src/mail/reply-claim";
import { drawOnPlan } from "../src/media-plan";
import { createAgentGifPoster, createMediaToolSource } from "../src/media-tools";
import { insertMessage } from "../src/messages";
import { MISSION_FINDINGS_SCHEMA, proposeMissionDescription } from "../src/mission-tools";
import { getMembership } from "../src/organizations";
import { setAgentScopes } from "../src/tools/scopes";
import type { ToolContext } from "../src/tools/types";
import { png } from "./composio-docs-fixtures";
import { addMember, type Fixture, setup } from "./fixtures";
import { pairMachine } from "./machine-fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  enableCaches(false);
  const current = f;
  f = undefined;
  await current?.close();
});

/** Captures every SQL query executed against `db` (including queries inside PGlite transactions). */
function spySql(db: Database) {
  const queries: string[] = [];
  const client = (
    db as unknown as {
      $client?: {
        query?: (...args: unknown[]) => unknown;
        transaction?: (cb: (tx: { query: (...args: unknown[]) => unknown }) => Promise<unknown>) => Promise<unknown>;
      };
    }
  ).$client;
  if (!client?.query) throw new Error("expected PGlite $client.query");
  const origQuery = client.query.bind(client);
  const origTx = client.transaction?.bind(client);
  client.query = ((sqlText: unknown, ...rest: unknown[]) => {
    if (typeof sqlText === "string") queries.push(sqlText);
    return origQuery(sqlText, ...rest);
  }) as typeof client.query;
  if (origTx) {
    client.transaction = (cb) =>
      origTx((tx) => {
        const txQuery = tx.query.bind(tx);
        const wrappedTx = new Proxy(
          {},
          {
            get(_target, prop) {
              if (prop === "query") {
                return (sqlText: unknown, ...rest: unknown[]) => {
                  if (typeof sqlText === "string") queries.push(sqlText);
                  return txQuery(sqlText, ...rest);
                };
              }
              const value = Reflect.get(tx, prop, tx);
              return typeof value === "function" ? value.bind(tx) : value;
            },
          },
        ) as typeof tx;
        return cb(wrappedTx);
      });
  }
  return {
    queries,
    restore: () => {
      client.query = origQuery;
      if (origTx) client.transaction = origTx;
    },
  };
}

describe("W20 Engine A — DB/SQL/S3 waterfalls & TOAST elimination", () => {
  test("kanban-access reuses cached membership roleIds and skips role queries in boardReadersAmong when unnecessary", async () => {
    f = await setup();
    const bob = await addMember(f.db, f.org.id, "member", "Bob");
    const [role] = await f.db
      .insert(schema.orgRoles)
      .values({ orgId: f.org.id, name: "Design", kind: "custom", position: 10 })
      .returning();
    if (!role) throw new Error("missing role");
    await f.db.insert(schema.organizationMemberRoles).values({
      orgId: f.org.id,
      userId: bob.id,
      roleId: role.id,
    });
    const [board] = await f.db
      .insert(schema.kanbanBoards)
      .values({
        orgId: f.org.id,
        name: "Private Board",
        createdByType: "person",
        createdById: f.owner.id,
        audienceMode: "people",
        audienceUserIds: [],
        audienceRoleIds: [role.id],
      })
      .returning();
    if (!board) throw new Error("missing board");

    enableCaches(true);
    const m = await getMembership(f.db, bob.id, f.org.id);
    expect(m?.roleIds).toContain(role.id);

    const spy = spySql(f.db);
    try {
      await requireBoardAccess(f.db, { type: "person", userId: bob.id }, board);
      const canManage = await canManageBoardAccess(f.db, { type: "person", userId: bob.id }, board);
      expect(canManage).toBe(false);
      // Warm cache: 0 uncached organization_member_roles queries!
      expect(spy.queries.filter((q) => q.includes("organization_member_roles"))).toHaveLength(0);

      // boardReadersAmong skips organization_member_roles when every candidate is already authorized (creator)
      spy.queries.length = 0;
      const creatorOnly = await boardReadersAmong(f.db, board.id, [f.owner.id]);
      expect(creatorOnly).toEqual([f.owner.id]);
      expect(spy.queries.filter((q) => q.includes("organization_member_roles"))).toHaveLength(0);

      // When a non-creator/non-userId member is included, role query runs and grants Bob access
      const both = await boardReadersAmong(f.db, board.id, [f.owner.id, bob.id]);
      expect(new Set(both)).toEqual(new Set([f.owner.id, bob.id]));
      expect(spy.queries.filter((q) => q.includes("organization_member_roles"))).toHaveLength(1);
    } finally {
      spy.restore();
    }
  });

  test("driveFileFor reads S3 once for table (direct PDF) and uploaded markdown (skips doomed PDF retry)", async () => {
    f = await setup();
    let blobGets = 0;
    const origForConfig = f.artifactDeps.blobs.forConfig.bind(f.artifactDeps.blobs);
    const countedDeps = {
      ...f.artifactDeps,
      blobs: {
        ...f.artifactDeps.blobs,
        forConfig: async (orgId: string, configId: string | null) => {
          const store = await origForConfig(orgId, configId);
          return {
            ...store,
            get: async (key: string) => {
              blobGets++;
              return store.get(key);
            },
          };
        },
      },
    };
    const table = await createArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "Q1 Sales",
      channelId: f.general.id,
      content: { kind: "table", columns: ["Item", "Total"], rows: [["A", "10"]] },
    });
    const mdFile = await createFileArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "notes.md",
      name: "notes.md",
      contentType: "text/markdown",
      channelId: f.general.id,
      bytes: new TextEncoder().encode("# Notes\nHello"),
    });

    const ctx = {
      db: f.db,
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      runId: crypto.randomUUID(),
      threadRootId: null,
      triggerMessageId: crypto.randomUUID(),
    } as unknown as ToolContext;

    enableCaches(true);
    blobGets = 0;
    const pdf = await driveFileFor(countedDeps, ctx, table.id);
    expect(pdf.contentType).toBe("application/pdf");
    expect(blobGets).toBe(1);

    // Uploaded markdown file -> 1 S3 download (no doomed PDF second call)
    blobGets = 0;
    const md = await driveFileFor(countedDeps, ctx, mdFile.id);
    expect(md.contentType).toBe("text/markdown");
    expect(blobGets).toBe(1);
  });

  test("agentWorkForViewer omits before/after/state TOAST JSONB columns from agent_actions SELECT", async () => {
    f = await setup();
    await f.db.insert(schema.agentActions).values({
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      requestedByUserId: f.owner.id,
      kind: "task.create",
      targetType: "issue",
      targetId: crypto.randomUUID(),
      target: { title: "Ship W20" },
      params: {},
      before: { huge: "x".repeat(4000) },
      after: { huge: "y".repeat(4000) },
      state: { huge: "z".repeat(4000) },
      undoableUntil: new Date(Date.now() + 60_000),
    });
    const spy = spySql(f.db);
    try {
      const res = await agentWorkForViewer(f.db, f.owner.id, f.org.id, f.agent.id);
      expect(res.items).toHaveLength(1);
      expect(res.items[0]?.type).toBe("action");
      const actionSql = spy.queries.find((q) => q.includes('"agent_actions"'));
      expect(actionSql).toBeDefined();
      expect(actionSql).not.toContain('"before"');
      expect(actionSql).not.toContain('"after"');
      expect(actionSql).not.toContain('"state"');
    } finally {
      spy.restore();
    }
  });

  test("keyLineGate merges ahead + out scans into a single CTE query inside pg_advisory_xact_lock", async () => {
    const fx = await setup();
    f = fx;
    const now = Date.now();
    const line = "default:anthropic";
    const mkRun = async (outage: Record<string, unknown>, status: "waiting_input" | "running" = "waiting_input") => {
      const msg = await insertMessage(fx.db, {
        orgId: fx.org.id,
        channelId: fx.general.id,
        author: { type: "person", userId: fx.owner.id },
        body: "ping",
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
          hop: 0,
          status,
          transcript: { outage } as never,
        })
        .returning();
      if (!row) throw new Error("missing run");
      return row;
    };

    await mkRun({ line, people: true, since: now - 5_000, at: now });
    const r2 = await mkRun({ line, people: false, since: now - 1_000, at: now });

    const spy = spySql(fx.db);
    try {
      const gate = await keyLineGate(fx.db, { id: r2.id, orgId: fx.org.id }, line, now);
      expect(gate?.retryAt).toBe(now + 5_000);
      const cteQueries = spy.queries.filter((q) => q.includes("with candidates as materialized"));
      expect(cteQueries).toHaveLength(1);
    } finally {
      spy.restore();
    }
  });

  test("browser/surface settleScript reads innerText at most once per tick and inputTraits batches chunks in parallel", async () => {
    let innerTextReads = 0;
    const text = "A".repeat(250);
    const doc = {
      readyState: "complete",
      contentType: "text/html",
      body: {
        get innerText() {
          innerTextReads++;
          return text;
        },
      },
      querySelectorAll: () => [],
      getElementsByTagName: () => [],
    };
    let resolveFetch!: () => void;
    const win: Record<PropertyKey, unknown> = {
      innerWidth: 1280,
      innerHeight: 800,
      fetch: () =>
        new Promise<void>((r) => {
          resolveFetch = r;
        }),
    };
    let t = 0;
    const scheduled: (() => void)[] = [];
    const perf = { now: () => t };
    const fakeSetTimeout = (fn: () => void) => {
      scheduled.push(fn);
      return scheduled.length;
    };
    class Obs {
      observe() {}
    }
    const evalScript = new Function(
      "window",
      "document",
      "MutationObserver",
      "performance",
      "setTimeout",
      `return ${settleScript(true)}`,
    );
    const done = evalScript(win, doc, Obs, perf, fakeSetTimeout) as Promise<boolean>;
    // Trigger an in-flight fetch so `waiting > 0`
    (win.fetch as () => Promise<void>)();
    // Advance in 50ms steps (< LATE_TICK_MS=100ms) past FRESH_STILL_MS (300ms):
    // on the final tick both `drawn(wordCount)` AND `blank(wordCount)` execute!
    let finished = false;
    done.then(() => {
      finished = true;
    });
    for (let step = 0; step < 10 && !finished; step++) {
      innerTextReads = 0;
      t += 50;
      scheduled.shift()?.();
      await Promise.resolve();
    }
    await done;
    resolveFetch();
    // On the resolving tick where both `drawn()` and `blank()` ran: exactly 1 innerText read instead of 2!
    expect(innerTextReads).toBe(1);

    // Parallel inputTraits across 30 refs (3 batches of 13, 13, 4)
    let inFlight = 0;
    let maxInFlight = 0;
    const surface = browserSurface({
      link: {
        act: async () => ({ ok: true, data: {} }),
        capture: async () => null,
        batch: async (commands) => {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await Bun.sleep(10);
          inFlight--;
          return commands.map((c) => ({ ok: true, data: { value: c.args[2] === "type" ? "text" : null } }));
        },
      },
    });
    const refs = Array.from({ length: 30 }, (_, i) => `e${i + 1}`);
    const inputTraits = surface.inputTraits;
    if (!inputTraits) throw new Error("missing inputTraits");
    const traits = await inputTraits(refs);
    expect(maxInFlight).toBe(3);
    expect(traits.size).toBe(30);
    expect([...traits.keys()]).toEqual(refs);
    expect(traits.get("e30")).toEqual({ type: "text", autocomplete: "", readOnly: false });
  });

  test("device-links connectLinkState uses single LEFT JOIN query per poll", async () => {
    f = await setup();
    const link = await createConnectLink({ db: f.db }, "https://dougbot.example", f.owner.id, f.org.id, "computer");
    enableCaches(true);
    await getMembership(f.db, f.owner.id, f.org.id);
    const spy = spySql(f.db);
    try {
      const state = await connectLinkState({ db: f.db }, f.owner.id, f.org.id, link.id);
      expect(state).toEqual({ status: "waiting" });
      expect(spy.queries).toHaveLength(1);
      expect(spy.queries[0]).toContain("left join");
    } finally {
      spy.restore();
    }
  });

  test("apps/oauth consentView, decideConsent, and exchangeCode work with parallelized queries", async () => {
    const fx = await setup();
    f = fx;
    const clientId = "dcr_demo_app_1";
    const redirectUri = "https://app.example/callback";
    await fx.db.insert(schema.oauthAppClients).values({
      id: clientId,
      kind: "dcr",
      name: "Demo App",
      redirectUris: [redirectUri],
    });
    const verifier = "v".repeat(50);
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const deps = { db: fx.db, publicUrl: "https://chat.example" };
    const authUrl = await startAuthorization(deps, {
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      code_challenge_method: "S256",
      code_challenge: challenge,
      scope: "read write",
      state: "st1",
    });
    const reqId = new URL(authUrl).searchParams.get("req");
    if (!reqId) throw new Error(`missing reqId in ${authUrl}`);

    const view = await consentView(deps, fx.owner.id, reqId);
    expect(view.account.email).toBe(fx.owner.email);
    expect(view.workspaces.some((w) => w.id === fx.org.id)).toBe(true);

    const decided = await decideConsent(deps, fx.owner.id, reqId, {
      decision: "allow",
      orgId: fx.org.id,
      access: "write",
    });
    const code = new URL(decided.redirectTo).searchParams.get("code");
    if (!code) throw new Error("missing code");

    const exchanged = await exchangeCode(deps, {
      code,
      code_verifier: verifier,
      client_id: clientId,
      redirect_uri: redirectUri,
    });
    expect(exchanged.ok).toBe(true);
    if (exchanged.ok) {
      expect(exchanged.body.access_token.length).toBeGreaterThan(10);
      expect(exchanged.body.refresh_token.length).toBeGreaterThan(10);
    }
  });

  test("mcp-apps limits readsAlone to 2 rows, skips whitespace HTML without trim alloc, and preserves card slots on refusal", async () => {
    expect(appResourceOf({ uri: "ui://app/v1", mimeType: MCP_APP_MIME, text: "   \n\t  " })).toBeNull();
    expect(appResourceOf({ uri: "ui://app/v1", mimeType: MCP_APP_MIME, text: "<p>ok</p>" })).not.toBeNull();

    f = await setup();
    const bob = await addMember(f.db, f.org.id, "member", "Bob2");
    await f.db.insert(schema.channelMembers).values({
      orgId: f.org.id,
      channelId: f.general.id,
      userId: bob.id,
    });
    const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, f.agent.id);
    const keepCard = createMcpAppCards({ artifacts: f.artifactDeps });
    const runId = crypto.randomUUID();
    const call = {
      server: "Demo",
      tool: "view",
      title: "Card",
      input: {},
      resource: { uri: "ui://demo/card", html: "<p>ok</p>" },
      text: "ok",
    };

    const spy = spySql(f.db);
    try {
      // Multi-person channel: readsAlone must use LIMIT 2 and MUST NOT burn any card slot!
      for (let i = 0; i < MCP_APP_CARDS_PER_RUN + 2; i++) {
        const res = await keepCard(
          { db: f.db, orgId: f.org.id, agentId: f.agent.id, channelId: f.general.id, runId } as ToolContext,
          call,
          f.owner.id,
        );
        expect(res).toBeNull();
      }
      const readsAloneSql = spy.queries.filter((q) => q.includes('"channel_members"'));
      expect(readsAloneSql.length).toBeGreaterThan(0);
      expect(readsAloneSql.every((q) => /limit\s+\$?\d+/i.test(q))).toBe(true);

      // Because rejected cards did NOT burn slots, the DM card still succeeds!
      const saved = await keepCard(
        { db: f.db, orgId: f.org.id, agentId: f.agent.id, channelId: dm.id, runId } as ToolContext,
        call,
        f.owner.id,
      );
      expect(saved).not.toBeNull();
    } finally {
      spy.restore();
    }
  });

  test("mail/reply-claim evaluates started once via CTE and detects competing replies", async () => {
    f = await setup();
    const msg1 = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "reply mail 1",
    });
    const msg2 = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "reply mail 2",
    });
    const [run1] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: msg1.id,
        triggerMessageId: msg1.id,
        trigger: "mention",
        hop: 0,
        status: "running",
      })
      .returning();
    const [run2] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: msg2.id,
        triggerMessageId: msg2.id,
        trigger: "mention",
        hop: 0,
        status: "running",
      })
      .returning();
    if (!run1 || !run2) throw new Error("missing runs");
    const ctx1 = {
      db: f.db,
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      runId: run1.id,
    } as ToolContext;
    const ctx2 = {
      db: f.db,
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      runId: run2.id,
    } as ToolContext;
    const accId = crypto.randomUUID();
    const sendId = crypto.randomUUID();
    expect(await claimReply(ctx1, accId, "msg-1", sendId)).toBe(true);

    const spy = spySql(f.db);
    try {
      expect(await replyInProgress(ctx2, accId, "msg-1")).toBe(true);
      const cteSql = spy.queries.find((q) => q.includes("with cur as"));
      expect(cteSql).toBeDefined();
    } finally {
      spy.restore();
    }
  });

  test("integrations/webhook narrows integration_apps projection and delivers signed payload", async () => {
    f = await setup();
    const created = await createIntegrationApp(
      { db: f.db, keyWrappers: [f.keyWrapper], resolveHost: async () => ["93.184.216.34"] },
      f.owner.id,
      f.org.id,
      {
        name: "HookApp",
        webhookUrl: "https://example.com/hook",
        channels: [{ channelId: f.general.id, canPost: true }],
      },
    );
    const msg = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "agent", agentId: f.agent.id, runId: null, hop: 0, stretchId: null },
      body: "Hello webhook",
    });

    let sentHeaders: Record<string, string> = {};
    const spy = spySql(f.db);
    try {
      await deliverToApp(
        {
          db: f.db,
          keyWrappers: [f.keyWrapper],
          fetch: (async (_url: unknown, init?: RequestInit) => {
            sentHeaders = Object.fromEntries(new Headers(init?.headers).entries());
            return new Response(null, { status: 204 });
          }) as typeof fetch,
        },
        f.org.id,
        created.app.id,
        msg.id,
      );
      expect(sentHeaders["webhook-signature"]).toMatch(/^v1,/);
      const selectApp = spy.queries.find((q) => q.includes('from "integration_apps"'));
      expect(selectApp).toBeDefined();
      expect(selectApp).not.toContain('"webhook_last_error"');
      expect(selectApp).not.toContain('"created_by_user_id"');
    } finally {
      spy.restore();
    }
  });

  test("desktop/app-guide precomputes normalized names and caches reusable jev picks cleanly", async () => {
    let judgeCalls = 0;
    const guide = createAppGuide({
      name: "jev",
      async ask() {
        judgeCalls++;
        return {
          which: { choice: "e2", probabilities: { e1: 0.01, e2: 0.99 } },
          present: { noul: 0.95 },
          costly: { noul: 0.01 },
        };
      },
    });
    const refs = new Map([
      ["@snap1:e1", { role: "AXButton", name: "Configurações Gerais" }],
      ["@snap1:e2", { role: "AXButton", name: "Preferências de Rede" }],
    ]);
    const input = {
      ctx: { orgId: "org-1", agentId: "ag-1", channelId: "ch-1", runId: "run-1" } as ToolContext,
      personId: "user-1",
      machineId: "m-1",
      app: "System Settings",
      target: "abrir ajustes de internet",
      refs,
    };
    const first = await guide(input);
    const second = await guide(input);
    expect(first?.ref).toBe("@snap1:e2");
    expect(second?.ref).toBe("@snap1:e2");
    expect(judgeCalls).toBe(1);
  });

  test("connector-triggers reuses a single MCP session on same-connection trigger update", async () => {
    f = await setup();
    const [conn] = await f.db
      .insert(schema.connectorConnections)
      .values({
        orgId: f.org.id,
        connector: "millionsend",
        label: "MillionSend",
        serverUrl: "https://api.millionsend.com/mcp",
        authType: "none",
      } as typeof schema.connectorConnections.$inferInsert)
      .returning();
    if (!conn) throw new Error("missing connection");
    await setAgentScopes(f.db, f.owner.id, f.org.id, f.agent.id, [
      { connectionId: conn.id, scope: `custom:${conn.id}:read` },
    ]);
    const [routine] = await f.db
      .insert(schema.routines)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        createdByUserId: f.owner.id,
        name: "Inbox watcher",
        prompt: "Read mail",
        target: { type: "channel", channelId: f.general.id },
        triggerType: "webhook",
        active: true,
      })
      .returning();
    if (!routine) throw new Error("missing routine");
    await f.db.insert(schema.routineHooks).values({
      orgId: f.org.id,
      routineId: routine.id,
      keyId: "k1",
      tokenHash: "h1",
      source: {
        connectionId: conn.id,
        event: "millionsend.email.received",
        filter: { subject: "old" },
        externalId: "wh-old",
        status: "active",
      },
    });

    expect(
      await connectorTriggerAllowed(f.db, f.org.id, routine.id, {
        connectionId: conn.id,
        event: "millionsend.email.received",
        filter: { subject: "old" },
      }),
    ).toBe(true);

    let connects = 0;
    const toolCalls: string[] = [];
    await syncConnectorTrigger(
      f.db,
      {
        db: f.db,
        publicUrl: "https://chat.example",
        keyWrappers: [f.keyWrapper],
        connect: async () => {
          connects++;
          return {
            listTools: async () => [],
            callTool: async (name) => {
              toolCalls.push(name);
              return { content: JSON.stringify({ id: "wh-new" }), isError: false };
            },
            close: async () => undefined,
          };
        },
      },
      { id: routine.id, active: true },
      "https://chat.example/api/hooks/1",
      { connectionId: conn.id, event: "millionsend.email.received", filter: { subject: "new" } },
    );

    expect(connects).toBe(1);
    expect(toolCalls).toEqual(["delete_webhook", "create_webhook"]);
  });

  test("frameioPayloads closes MCP session cleanly and clears timeout", async () => {
    f = await setup();
    await f.db.insert(schema.routines).values({
      orgId: f.org.id,
      agentId: f.agent.id,
      name: "Frame watcher",
      prompt: "Watch uploads",
      target: { type: "channel", channelId: f.general.id },
      triggerType: "event",
      event: "frameio.file_uploaded",
      active: true,
    });
    await f.db.insert(schema.connectorConnections).values({
      orgId: f.org.id,
      connector: "frameio",
      label: "Frame.io",
      serverUrl: "https://mcp.frame.io/v1/mcp",
      authType: "none",
    } as typeof schema.connectorConnections.$inferInsert);
    let closed = 0;
    const out = await frameioPayloads(
      {
        db: f.db,
        publicUrl: "https://chat.example",
        keyWrappers: [f.keyWrapper],
        connect: async () => ({
          listTools: async () => [],
          callTool: async (name) =>
            name === "read_assets"
              ? {
                  content: JSON.stringify({ name: "cut.mp4", version: "2", view_url: "https://f.io/1" }),
                  isError: false,
                }
              : { content: "ok", isError: false },
          close: async () => {
            closed++;
          },
        }),
      },
      f.db,
      f.org.id,
      {
        event: "frameio.file_uploaded",
        summary: "New file on Frame.io",
        data: { accountId: "acc1", workspaceId: "w1", projectId: "p1", userId: "u1", resourceId: "file1" },
        dedupeKey: "frameio:file:file1",
      },
    );
    expect(closed).toBe(1);
    expect(out.connectionId).not.toBeNull();
  });

  test("media-plan & machine-provider return zero-copy plain Uint8Array views and probe machines in parallel", async () => {
    const fx = await setup();
    f = fx;
    const { machineId: m1 } = await pairMachine({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, {
      name: "Box 1",
      protocol: MACHINE_PROTOCOL_VERSION,
    });
    const { machineId: m2 } = await pairMachine({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, {
      name: "Box 2",
      protocol: MACHINE_PROTOCOL_VERSION,
    });
    await fx.db.insert(schema.machineAccounts).values([
      {
        id: crypto.randomUUID(),
        orgId: fx.org.id,
        machineId: m1,
        kind: "codex",
        label: "Acc 1",
        status: "active",
        shared: true,
        useOrder: 1,
        createdBy: fx.owner.id,
      },
      {
        id: crypto.randomUUID(),
        orgId: fx.org.id,
        machineId: m2,
        kind: "codex",
        label: "Acc 2",
        status: "active",
        shared: true,
        useOrder: 2,
        createdBy: fx.owner.id,
      },
    ]);
    await fx.db.update(schema.agents).set({ ownerUserId: fx.owner.id }).where(eq(schema.agents.id, fx.agent.id));
    const [agent] = await fx.db.select().from(schema.agents).where(eq(schema.agents.id, fx.agent.id));
    if (!agent) throw new Error("missing agent");

    let inFlightStatus = 0;
    let maxInFlightStatus = 0;
    const rawBytes = new Uint8Array([1, 2, 3, 4, 5]);
    const b64 = Buffer.from(rawBytes).toString("base64");
    const caller: MachineCaller = {
      status: async (id) => {
        inFlightStatus++;
        maxInFlightStatus = Math.max(maxInFlightStatus, inFlightStatus);
        await Bun.sleep(10);
        inFlightStatus--;
        return {
          id,
          orgId: fx.org.id,
          name: id === m1 ? "Box 1" : "Box 2",
          online: id === m2,
          execAllowed: true,
          os: "linux",
          protocol: MACHINE_PROTOCOL_VERSION,
          executors: { codex: { version: "0.172.0" }, detectedAt: new Date().toISOString() },
        } as MachineStatus;
      },
      call: (async (_id: string, req: MachineRequest) => {
        if (req.op === "read") return { base64: b64 };
        return {
          json: {},
          model: "codex",
          usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0 },
          durationMs: 5,
          image: { base64: b64, contentType: "image/png" },
        };
      }) as MachineCaller["call"],
    };

    const drawn = await drawOnPlan({ db: fx.db, machines: caller }, agent, "codex", { prompt: "cube" });
    expect(maxInFlightStatus).toBe(2);
    expect(drawn.ok).toBe(true);
    if (drawn.ok) {
      expect(drawn.bytes instanceof Uint8Array).toBe(true);
      expect(Buffer.isBuffer(drawn.bytes)).toBe(false);
      expect([...drawn.bytes]).toEqual([1, 2, 3, 4, 5]);
    }

    const provider = createMachineSandboxProvider(caller, { id: agent.id, handle: agent.handle });
    const readBytes = await provider.readFile(m2, "a.bin");
    expect(readBytes instanceof Uint8Array).toBe(true);
    expect(Buffer.isBuffer(readBytes)).toBe(false);
    expect([...(readBytes ?? [])]).toEqual([1, 2, 3, 4, 5]);
  });

  test("google-docs-image reuses link computed in read() and evicts transient rejections", async () => {
    let ownCalls = 0;
    let fileCalls = 0;
    let failOnce = true;
    const picBytes = png(320, 200);
    const pics = docsPictures({
      file: async (_id, version) => {
        fileCalls++;
        if (failOnce) {
          failOnce = false;
          throw new Error("transient S3 error");
        }
        return { name: "a.png", contentType: "image/png", bytes: picBytes, version: version ?? 1 };
      },
      own: async () => {
        ownCalls++;
        return "https://chat.example/api/connector-media/signed";
      },
    });

    await expect(pics.read("art-1")).rejects.toThrow("transient S3 error");
    // Evicted on catch: retry succeeds
    const meta = await pics.read("art-1");
    expect(meta.version).toBe(1);
    expect(fileCalls).toBe(2);
    expect(ownCalls).toBe(1);

    // Calling link() reuses the own link computed in read() -> still 1 own() call!
    const url = await pics.link({ connectionId: "conn-1" } as Parameters<typeof pics.link>[0], "art-1", 1);
    expect(url).toBe("https://chat.example/api/connector-media/signed");
    expect(ownCalls).toBe(1);
  });

  test("context/outcomes outcomesForThread omits unused details TOAST column", async () => {
    f = await setup();
    const threadRootId = crypto.randomUUID();
    await recordOutcome(f.db, {
      orgId: f.org.id,
      agentId: f.agent.id,
      kind: "tests_passed",
      source: "tool",
      subject: "w20",
      summary: "All tests green",
      details: { hugeLog: "x".repeat(5000) },
      threadRootId,
    });
    const spy = spySql(f.db);
    try {
      const rows = await outcomesForThread(f.db, f.org.id, {
        threadRootId,
        agentIds: [f.agent.id],
        since: new Date(Date.now() - 3600_000),
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.summary).toBe("All tests green");
      expect("details" in (rows[0] ?? {})).toBe(false);
      const sqlQuery = spy.queries.find((q) => q.includes('from "outcomes"'));
      expect(sqlQuery).toBeDefined();
      expect(sqlQuery).not.toContain('"details"');
    } finally {
      spy.restore();
    }
  });
});

describe("W20 Engine A — Cold-start @dougbot/adapters/machine-protocol detox & schema/prompt compression", () => {
  test("6 detoxed modules have zero runtime value imports from bare @dougbot/adapters", () => {
    const srcRoot = resolve(import.meta.dir, "../src");
    const files = [
      "account-policy.ts",
      "claude-auth-policy.ts",
      "browser/status.ts",
      "desktop/status.ts",
      "mission-tools.ts",
      "machine-pause.ts",
    ];
    for (const rel of files) {
      const text = readFileSync(resolve(srcRoot, rel), "utf8");
      const bareImports = [...text.matchAll(/^import\s+(?!type\s).*from\s+["']@dougbot\/adapters["'];?$/gm)];
      expect(bareImports, `${rel} should not runtime-import bare @dougbot/adapters`).toHaveLength(0);
      expect(text, `${rel} should import from @dougbot/adapters/machine-protocol`).toContain(
        "@dougbot/adapters/machine-protocol",
      );
    }
  });

  test("compressed tool schemas and prompts stay within tight byte budgets while preserving all contracts", async () => {
    const bytes = (v: unknown) => Buffer.byteLength(typeof v === "string" ? v : JSON.stringify(v));

    expect(bytes(proposeMissionDescription("Mac"))).toBeLessThan(360);
    expect(bytes(MISSION_FINDINGS_SCHEMA)).toBeLessThan(620);

    const metaAdsBytes = bytes(
      Object.entries(metaAds.tools).map(([name, t]) => ({ name, description: t.description, input: t.input })),
    );
    expect(metaAdsBytes).toBeLessThan(5600);

    expect(bytes(PIPELINE_GUIDANCE)).toBeLessThan(650);
    expect(bytes(CHESS_STUDIO_PLAYBOOK)).toBeLessThan(3300);
    expect(CHESS_STUDIO_PLAYBOOK).toContain(`# ${CHESS_STUDIO_HEADING}`);
    expect(creativeStudioPlaybook({ handle: "chess" }, false)).toContain("No Gestão here");
    expect(creativeStudioPlaybook({ handle: "chess" }, false)).not.toContain("portal_card");

    expect(bytes(LOCAL_SCRIPTS_KNOWLEDGE.body)).toBeLessThan(2900);
    expect(LOCAL_SCRIPTS_KNOWLEDGE.body).toContain("start_task com `cwd`");
    expect(LOCAL_SCRIPTS_KNOWLEDGE.body).toContain("request_folder_access");
    expect(LOCAL_SCRIPTS_KNOWLEDGE.body).toContain("browser_ask_person");
    expect(LOCAL_SCRIPTS_KNOWLEDGE.body).toContain("request_secret");
    expect(LOCAL_SCRIPTS_KNOWLEDGE.body).toContain("# Approvals");

    const fbTools = await createFeedbackToolSource({ to: "dev@dougbot.app", version: "1.0.0" }).tools({} as never);
    expect(
      bytes(fbTools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }))),
    ).toBeLessThan(1250);
    expect(fbTools.find((t) => t.name === "send_feedback")?.description).toMatch(/feedback about this app/i);
    expect(fbTools.find((t) => t.name === "offer_feedback")?.description).toMatch(/report a problem with this app/i);

    // Media tools compression + single mediaSettings read in createAgentGifPoster.find
    f = await setup();
    const fakeGifs = {
      name: "fake",
      available: () => true,
      search: async () => ({ gifs: [{ id: "g1", title: "hi", width: 100, height: 100 }], next: null }),
      trending: async () => ({ gifs: [], next: null }),
      get: async () => ({ id: "g1", title: "hi", width: 100, height: 100 }),
      media: async () => null,
    };
    const ctx = {
      db: f.db,
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      runId: crypto.randomUUID(),
    } as ToolContext;
    const mediaTools = await createMediaToolSource({ gifs: fakeGifs }).tools(ctx);
    const sendGif = mediaTools.find((t) => t.name === "send_gif");
    expect(
      bytes({ name: sendGif?.name, description: sendGif?.description, inputSchema: sendGif?.inputSchema }),
    ).toBeLessThan(650);

    // Even with caches OFF (tests default), createAgentGifPoster.find reads organization_settings only ONCE!
    enableCaches(false);
    const spy = spySql(f.db);
    try {
      const poster = createAgentGifPoster(fakeGifs);
      const found = await poster.find(ctx, "hello", "seed-1", { channelId: f.general.id, threadId: null });
      expect("gif" in found).toBe(true);
      const orgSettingsQueries = spy.queries.filter((q) => q.includes('"organization_settings"'));
      expect(orgSettingsQueries).toHaveLength(1);
    } finally {
      spy.restore();
    }
  });
});
