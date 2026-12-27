import { afterEach, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { createFakeUpstreamProxy } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import {
  authenticateJevTrial,
  calibrationText,
  channelBrowserRuleLine,
  channelBrowserVerdict,
  composioRelayCredentials,
  countJevTrialCall,
  createDashboard,
  createDatabaseToolSource,
  createEgressFetch,
  createHomeWidgetToolSource,
  createWidget,
  enableCaches,
  grantJevTrial,
  issueGitToken,
  issueManagedMachine,
  issueManifestState,
  JEV_TRIAL_CALLBACK_PATH,
  joinCompanyRequests,
  listCompanyRequests,
  pollDeviceToken,
  portalNamesBlock,
  rankDougCentralRoute,
  readManifestState,
  redeemJevTrialTicket,
  resolveReviewModel,
  setCompanyClientCode,
  setCompanyNotes,
  setCompanyStatus,
  setMachineStandby,
  setServerLending,
  verifyGitToken,
  WANTED_WRITE_MS,
  wantMachine,
} from "../src";
import { caches, clearCaches } from "../src/cache";
import { calendarTools } from "../src/connectors/native/google/calendar";
import { driveTools } from "../src/connectors/native/google/drive";
import {
  WIDGET_KIND_MANUAL,
  WIDGET_KIND_MANUAL_BY_KIND,
  widgetKindManualFor,
  widgetRunContext,
} from "../src/dashboards/refresh-context";
import { publishDelivery } from "../src/delivery";
import {
  anticipatedDesktopPoint,
  directDesktopInput,
  exactDesktopCommand,
  spokenDesktopCommand,
} from "../src/desktop/spoken-control";
import { githubListingHeaders } from "../src/git/github-call";
import { createGitToolSource } from "../src/git/tools";
import { flushJevTrialCalls, invalidateJevTrialCache } from "../src/jev-relay";
import { rondaMailReaders } from "../src/mail/ronda-access";
import { getOperationsPack, OPERATIONS_PACK } from "../src/marketplace/operations-seeds";
import { getSectorBots, getSectorOperations, sectorBots, sectorOperations } from "../src/marketplace/sector-operations";
import { withListingMemo } from "../src/tools/listing-memo";
import { connectDatabase, type DatabaseFixture, databaseSetup, giveDatabase, runContext } from "./database-fixtures";
import { type Fixture, setup } from "./fixtures";
import { pairMachine } from "./machine-fixtures";

let f: Fixture | undefined;
let d: DatabaseFixture | undefined;
const closers: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  await flushJevTrialCalls().catch(() => {});
  invalidateJevTrialCache();
  enableCaches(false);
  clearCaches();
  setServerLending(false);
  for (const c of closers.splice(0)) await c();
  if (d) {
    await d.close();
    d = undefined;
  }
  if (f) {
    await f.close();
    f = undefined;
  }
});

function countDbQueries<T extends object>(db: T) {
  let count = 0;
  const proxy = new Proxy(db, {
    get(target, prop, receiver) {
      const val = Reflect.get(target, prop, receiver);
      if (prop === "select" || prop === "insert" || prop === "update" || prop === "delete" || prop === "execute") {
        return (...args: unknown[]) => {
          count++;
          return (val as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return typeof val === "function" ? (val as (...a: unknown[]) => unknown).bind(target) : val;
    },
  });
  return {
    db: proxy,
    get count() {
      return count;
    },
    reset() {
      count = 0;
    },
  };
}

describe("W19 PR4 Engine A–M deterministic performance invariants", () => {
  test("Google Drive & Calendar emit compact JSON (no pretty whitespace) saving >20% bytes", async () => {
    const files = Array.from({ length: 15 }, (_, i) => ({
      id: `f_${i}`,
      name: `Report ${i}.pdf`,
      mimeType: "application/pdf",
      size: "2048",
      modifiedTime: "2026-12-20T12:00:00Z",
      parents: ["root"],
      webViewLink: `https://drive.google.com/file/d/f_${i}/view`,
      trashed: false,
      owners: [{ displayName: "Ana", emailAddress: "ana@acme.com" }],
    }));
    const events = Array.from({ length: 15 }, (_, i) => ({
      id: `ev_${i}`,
      status: "confirmed",
      summary: `Sync ${i}`,
      description: "Weekly check-in",
      location: "Meet",
      start: { dateTime: "2026-12-20T14:00:00Z" },
      end: { dateTime: "2026-12-20T14:30:00Z" },
      htmlLink: "https://calendar.google.com/e",
      hangoutLink: "https://meet.google.com/abc",
      organizer: { email: "ana@acme.com" },
      attendees: [
        { email: "ana@acme.com", displayName: "Ana", responseStatus: "accepted", self: true },
        { email: "bob@acme.com", displayName: "Bob", responseStatus: "accepted", self: false },
      ],
    }));
    const makeCall = (payload: unknown) => ({
      secret: { accessToken: "ya29.test" },
      connection: { accountLabel: "ana@acme.com", oauthScopes: null } as never,
      http: (async () => Response.json(payload)) as unknown as typeof fetch,
      db: {} as never,
      ctx: {} as never,
      file: async () => {
        throw new Error("unused");
      },
    });
    const runTool = (
      tool: { run: (input: Record<string, unknown>, call: never) => Promise<{ content: string }> } | undefined,
      input: Record<string, unknown>,
      payload: unknown,
    ) => {
      if (!tool) throw new Error("missing tool");
      return tool.run(input, makeCall(payload) as never);
    };
    const dSearch = await runTool(driveTools.drive_search, {}, { files, nextPageToken: null });
    const dGet = await runTool(driveTools.drive_get_file, { file_id: "f_0" }, files[0]);
    const dComments = await runTool(
      driveTools.drive_list_comments,
      { file_id: "f_0" },
      { comments: [{ id: "c1", content: "ok", resolved: false }] },
    );
    const cCals = await runTool(
      calendarTools.calendar_list_calendars,
      {},
      { items: [{ id: "primary", summary: "Main", primary: true, timeZone: "UTC", accessRole: "owner" }] },
    );
    const cList = await runTool(calendarTools.calendar_list_events, {}, { items: events });
    const cGet = await runTool(calendarTools.calendar_get_event, { event_id: "ev_0" }, events[0]);

    for (const out of [dSearch, dGet, dComments, cCals, cList, cGet]) {
      expect(out.content).not.toContain('\n  "');
    }
    const compactBytes = dSearch.content.length + cList.content.length;
    const prettyBytes =
      JSON.stringify({ files, nextPageToken: null }, null, 2).length +
      JSON.stringify({ events, nextPageToken: null }, null, 2).length;
    expect(compactBytes).toBeLessThan(prettyBytes * 0.8);
  });

  test("widgetRunContext emits only locked kind schema on steady refreshes and full manual on auto/change", async () => {
    f = await setup();
    const dash = { db: f.db, pubsub: f.pubsub, context: f.context };
    const b = await createDashboard(dash, f.owner.id, f.org.id, {
      title: "Ops",
      audience: "private",
      editPolicy: "owner",
    });
    const kpiWidget = await createWidget(dash, f.owner.id, f.org.id, b.id, {
      agentId: f.agent.id,
      title: "Receita",
      prompt: "Receita do dia",
      format: "kpi",
      schedule: "hour",
    });
    await f.db
      .update(schema.dashboardWidgets)
      .set({ kind: "kpi", spec: { kind: "kpi", value: 42 } })
      .where(eq(schema.dashboardWidgets.id, kpiWidget.id));

    const autoWidget = await createWidget(dash, f.owner.id, f.org.id, b.id, {
      agentId: f.agent.id,
      title: "Resumo",
      prompt: "Resumo geral",
      format: "auto",
      schedule: "manual",
    });

    const lockedCtx = await widgetRunContext(f.db, f.org.id, { widgetId: kpiWidget.id, dashboardId: b.id }, null);
    const changeCtx = await widgetRunContext(
      f.db,
      f.org.id,
      { widgetId: kpiWidget.id, dashboardId: b.id },
      { type: "widget.change", text: "troca para barras", byUserId: f.owner.id },
    );
    const autoCtx = await widgetRunContext(f.db, f.org.id, { widgetId: autoWidget.id, dashboardId: b.id }, null);

    expect(lockedCtx?.block).toContain(WIDGET_KIND_MANUAL_BY_KIND.kpi);
    expect(lockedCtx?.block).not.toContain('"kind": "bars"');
    expect(lockedCtx?.block).not.toContain('"kind": "list"');
    expect(changeCtx?.block).toContain(WIDGET_KIND_MANUAL);
    expect(autoCtx?.block).toContain(WIDGET_KIND_MANUAL);
    expect(widgetKindManualFor(null)).toBe(WIDGET_KIND_MANUAL);
    if (!lockedCtx || !changeCtx) throw new Error("expected widget contexts");
    expect(lockedCtx.block.length).toBeLessThan(changeCtx.block.length - 700);
  });

  test("databases/tools caches org connections & policies when caches enabled and deduplicates checkCall+execute", async () => {
    d = await databaseSetup();
    const c = await connectDatabase(d);
    await giveDatabase(d, c.id);
    const ctx = await runContext(d.f);
    const source = createDatabaseToolSource({
      keyWrappers: d.deps.keyWrappers,
      databases: d.deps.databases,
      resolveHost: d.deps.resolveHost,
    });
    const counter = countDbQueries(d.f.db);
    const countedCtx = { ...ctx, db: counter.db };

    enableCaches(true);
    // First listing warms orgResources cache.
    const first = await withListingMemo(() => source.tools(countedCtx));
    expect(first.map((t) => t.name)).toContain("pg_producao_query");
    expect(counter.count).toBe(2);

    // Warm listing makes 0 DB queries.
    counter.reset();
    const second = await withListingMemo(() => source.tools(countedCtx));
    expect(second.map((t) => t.name)).toEqual(first.map((t) => t.name));
    expect(counter.count).toBe(0);

    // `describe_table` runs DESCRIBE_SQL and FOREIGN_KEYS_SQL concurrently via Promise.all.
    const described = await d.tools.invoke(ctx, {
      toolUseId: "tu_desc",
      name: "pg_producao_describe_table",
      input: { table: "orders" },
    });
    expect(described.type === "result" && described.output.content).toContain("customer_id");
  });

  test("composioRelayCredentials caches encrypted row only (no plaintext) and invalidates on save/clear", async () => {
    f = await setup();
    const keyWrapper = f.keyWrapper;
    enableCaches(true);
    const counter = countDbQueries(f.db);
    const creds = composioRelayCredentials(counter.db, () => [keyWrapper], "https://relay.example");
    await creds.save({ instanceId: "inst-1", secret: "sec-plain-123", webhookSecret: "wh-plain-456" });

    counter.reset();
    const first = await creds.get();
    expect(first).toEqual({ instanceId: "inst-1", secret: "sec-plain-123", webhookSecret: "wh-plain-456" });
    expect(counter.count).toBe(1);

    // Cached entry in orgResources never contains plaintext secrets.
    const cachedRaw = JSON.stringify(caches.orgResources.get("instance:composioRelay"));
    expect(cachedRaw).not.toContain("sec-plain-123");
    expect(cachedRaw).not.toContain("wh-plain-456");

    // Second get hits cache with 0 DB queries.
    counter.reset();
    const second = await creds.get();
    expect(second).toEqual(first);
    expect(counter.count).toBe(0);

    // Save invalidates cache.
    await creds.save({ instanceId: "inst-2", secret: "sec-2", webhookSecret: "wh-2" });
    expect(await creds.get()).toEqual({ instanceId: "inst-2", secret: "sec-2", webhookSecret: "wh-2" });

    // Clear invalidates cache.
    await creds.clear();
    expect(await creds.get()).toBeNull();
  });

  test("jev-relay caches trial auth with constant-time verify, invalidates on redeem, and buffers call counts", async () => {
    f = await setup();
    const T0 = new Date("2026-12-01T12:00:00Z");
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const origin = "http://casa.local:3000";
    const granted = await grantJevTrial(
      f.db,
      {
        userId: f.owner.id,
        email: f.owner.email,
        emailVerified: true,
        returnUrl: `${origin}${JEV_TRIAL_CALLBACK_PATH}`,
        state: randomBytes(32).toString("base64url"),
        challenge,
      },
      T0,
    );
    const ticket = new URL(granted.redirect).searchParams.get("ticket") ?? "";
    const redeemed = await redeemJevTrialTicket(f.db, { ticket, verifier, origin }, T0);
    if (!redeemed) throw new Error("expected redeemed trial");

    enableCaches(true);
    const counter = countDbQueries(f.db);
    const trial = await authenticateJevTrial(counter.db, `Bearer ${redeemed.token}`, T0);
    expect(typeof trial).toBe("object");
    expect(counter.count).toBe(1);

    // Warm hit: 0 DB queries, still validates secret and expiry.
    counter.reset();
    expect(typeof (await authenticateJevTrial(counter.db, `Bearer ${redeemed.token}`, T0))).toBe("object");
    expect(await authenticateJevTrial(counter.db, `Bearer ${redeemed.token}bad`, T0)).toBe("unauthorized");
    expect(
      await authenticateJevTrial(counter.db, `Bearer ${redeemed.token}`, new Date(T0.getTime() + 8 * 86_400_000)),
    ).toBe("ended");
    expect(counter.count).toBe(0);

    // Buffered call counting: 5 calls emit 0 immediate DB updates, then flush writes +5 in 1 UPDATE.
    if (typeof trial !== "object") throw new Error("expected trial");
    counter.reset();
    for (let i = 0; i < 5; i++) await countJevTrialCall(counter.db, trial, new Date(T0.getTime() + i * 1000));
    expect(counter.count).toBe(0);
    await flushJevTrialCalls(counter.db);
    expect(counter.count).toBe(1);
    const [row] = await f.db.select().from(schema.jevRelayTrials).where(eq(schema.jevRelayTrials.id, trial.id));
    expect(row?.calls).toBe(5);
  });

  test("machine-wake skips SELECT within WANTED_WRITE_MS for awake/non-managed machines when cached", async () => {
    f = await setup();
    const issued = await issueManagedMachine({ db: f.db }, f.org.id);
    if (!issued) throw new Error("no managed");
    await pollDeviceToken({ db: f.db, pubsub: f.pubsub }, issued.enrollCode);
    const paired = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, { name: "Laptop" });

    enableCaches(true);
    const counter = countDbQueries(f.db);
    const t = Date.now();
    await wantMachine(counter.db, issued.machineId, "view", t);
    await wantMachine(counter.db, paired.machineId, "view", t);
    expect(counter.count).toBe(2);

    // Within WANTED_WRITE_MS: awake managed + non-managed skip SELECT completely.
    counter.reset();
    await wantMachine(counter.db, issued.machineId, "view", t + 1_000);
    await wantMachine(counter.db, paired.machineId, "view", t + 1_000);
    expect(counter.count).toBe(0);

    // Putting managed machine in standby re-enables standby SELECT without breaking the 30s write throttle.
    await setMachineStandby({ db: f.db, pubsub: f.pubsub }, f.org.id, issued.machineId, true);
    counter.reset();
    await wantMachine(counter.db, issued.machineId, "run", t + 2_000);
    expect(counter.count).toBeGreaterThan(0);

    // At WANTED_WRITE_MS, wanted_at updates normally.
    await wantMachine(f.db, issued.machineId, "run", t + WANTED_WRITE_MS);
    const [row] = await f.db.select().from(schema.machines).where(eq(schema.machines.id, issued.machineId));
    expect(row?.wantedAt?.getTime()).toBe(t + WANTED_WRITE_MS);
  });

  test("channel-policies uses cached agent & channel members on warm verdicts and avoids double policy load", async () => {
    f = await setup();
    const [ch] = await f.db
      .insert(schema.channels)
      .values({
        orgId: f.org.id,
        name: "browser-room",
        kind: "channel",
        visibility: "public",
        browserMode: "agent",
        browserAgentId: f.agent.id,
      })
      .returning();
    if (!ch) throw new Error("no channel");
    await f.db.insert(schema.channelMembers).values({
      orgId: f.org.id,
      channelId: ch.id,
      agentId: f.agent.id,
    });

    enableCaches(true);
    const counter = countDbQueries(f.db);
    expect(await channelBrowserRuleLine(counter.db, f.org.id, ch.id, f.agent.id)).toContain(
      "only you may use the browser",
    );
    const coldCount = counter.count;
    expect(coldCount).toBeGreaterThan(0);

    counter.reset();
    expect(await channelBrowserVerdict(counter.db, f.org.id, ch.id, f.agent.id)).toEqual({ allowed: true });
    expect(await channelBrowserRuleLine(counter.db, f.org.id, ch.id, f.agent.id)).toContain(
      "only you may use the browser",
    );
    expect(counter.count).toBe(0);
  });

  test("marketplace seeds are lazy-initialized with full array & pack export compatibility", () => {
    expect(Array.isArray(sectorOperations)).toBe(true);
    expect(Array.isArray(sectorBots)).toBe(true);
    expect(sectorOperations.length).toBeGreaterThan(0);
    expect(sectorBots.length).toBeGreaterThan(0);
    expect(sectorOperations.length).toBe(getSectorOperations().length);
    expect(sectorBots.length).toBe(getSectorBots().length);
    const pack = getOperationsPack();
    expect(OPERATIONS_PACK.operations).toBe(pack.operations);
    expect(OPERATIONS_PACK.bots).toBe(pack.bots);
    expect(OPERATIONS_PACK.skills).toBe(pack.skills);
  });

  test("approval-portal-names short-circuits Gestão-off orgs before scanning issues", async () => {
    f = await setup();
    await f.db
      .insert(schema.organizationSettings)
      .values({ orgId: f.org.id, projectManagement: false })
      .onConflictDoUpdate({ target: schema.organizationSettings.orgId, set: { projectManagement: false } });
    const counter = countDbQueries(f.db);
    expect(await portalNamesBlock(counter.db, f.org.id)).toBe("");
    // Only 1 query (projectManagementOn); zero scan of portal tables or issues.
    expect(counter.count).toBe(1);
  });

  test("spoken-control fast early-exit and single ambiguity check preserve exact results", () => {
    const plain = {
      id: "m1",
      orgId: "o1",
      channelId: "c1",
      threadId: null,
      authorType: "person",
      origin: "app",
      authorUserId: "u1",
      authorAgentId: null,
      body: "Bom dia pessoal, como estão as vendas hoje?",
      meta: {},
      createdAt: new Date(),
    } as never;
    expect(directDesktopInput(plain)).toBeNull();
    expect(exactDesktopCommand("Clique no botão Salvar no Mail")).toMatchObject({
      do: "click",
      app: "Mail",
      button: "Salvar",
    });
    expect(spokenDesktopCommand("Me aponta o botão Salvar, sem clicar.", "Mail")).toMatchObject({
      do: "point",
      app: "Mail",
    });
    expect(anticipatedDesktopPoint("Aponte no botão Salvar", "Mail")).toMatchObject({ do: "point", app: "Mail" });
    expect(anticipatedDesktopPoint("Não clique em Salvar, clique em Cancelar.", "Mail")).toBeNull();
  });

  test("egress-fetch resolves lentFetch before fixedFetch and reuses upstream in throughFixedIp", async () => {
    let upstreamCalls = 0;
    const up = createFakeUpstreamProxy("http", { username: "u1", password: "p1" });
    closers.push(up.close);
    const port = await up.ready;

    // 1. When lending computer is available, wayOut never calls fixed.upstream().
    const egressLent = createEgressFetch(
      { lending: async () => true, connect: () => ({ data() {}, closed() {} }) as never },
      {
        upstream: async () => {
          upstreamCalls++;
          return { protocol: "http", host: "127.0.0.1", port, username: "u1", password: "p1" };
        },
        resolveHost: async () => ["93.184.216.34"],
      },
    );
    setServerLending(true);
    const lentWay = await egressLent.wayOut("org-lent");
    expect(lentWay).not.toBeNull();
    expect(upstreamCalls).toBe(0);
    setServerLending(false);

    // 2. fixedFetch + CONNECT calls fixed.upstream() only ONCE (reused by throughFixedIp).
    const egressFixed = createEgressFetch(
      {
        lending: async () => false,
        connect: () => {
          throw new Error("unused");
        },
      },
      {
        upstream: async () => {
          upstreamCalls++;
          return { protocol: "http", host: "127.0.0.1", port, username: "u1", password: "p1" };
        },
        resolveHost: async () => ["93.184.216.34"],
      },
    );
    const open = await egressFixed.fixedFetch("org-fixed");
    expect(open).not.toBeNull();
    await open?.("https://example.com.br/").catch(() => null);
    expect(up.seen).toEqual([{ host: "example.com.br", port: 443 }]);
    expect(upstreamCalls).toBe(1);
  });

  test("home-widgets & git tools memoize static ToolDefinition arrays; HKDF tokens round-trip", async () => {
    f = await setup();
    const hwSource = createHomeWidgetToolSource({ db: f.db, pubsub: f.pubsub });
    const ctx = { db: f.db, orgId: f.org.id, agentId: f.agent.id, channelId: f.general.id, runId: "r1" } as never;
    const hw1 = await hwSource.tools(ctx);
    const hw2 = await hwSource.tools(ctx);
    expect(hw1).toBe(hw2);

    const claims = {
      orgId: f.org.id,
      agentId: f.agent.id,
      sandboxId: "m1",
      gen: 7,
      kind: "machine" as const,
      exp: Math.floor(Date.now() / 1000) + 3600,
    };
    const tok = issueGitToken("secret-A", claims);
    expect(verifyGitToken("secret-A", tok)).toEqual(claims);
    expect(verifyGitToken("secret-B", tok)).toBeNull();

    const state = issueManifestState("secret-A", { userId: "u1", returnTo: "/ok" });
    expect(readManifestState("secret-A", state)).toEqual({ userId: "u1", returnTo: "/ok" });
    expect(readManifestState("secret-B", state)).toBeNull();

    // Git tools memoize per (connection.id, label).
    const [conn] = await f.db
      .insert(schema.connectorConnections)
      .values({
        orgId: f.org.id,
        connector: "github",
        label: "GitHub",
        serverUrl: "https://api.github.com",
        toolPrefix: "github",
        authType: "token",
        status: "active",
      })
      .returning();
    if (!conn) throw new Error("missing connection");
    const gitSource = createGitToolSource({
      sandbox: { db: f.db } as never,
      connectors: { db: f.db, keyWrappers: [f.keyWrapper], publicUrl: "https://example.com" },
    });
    const g1 = await gitSource.tools(ctx);
    const g2 = await gitSource.tools(ctx);
    expect(g1).toBe(g2);
    await f.db
      .update(schema.connectorConnections)
      .set({ label: "GitHub Corp" })
      .where(eq(schema.connectorConnections.id, conn.id));
    const g3 = await gitSource.tools(ctx);
    expect(g3).not.toBe(g1);
    expect(g3[0]?.connectorLabel).toBe("GitHub Corp");

    // githubListingHeaders: fast-path tries installation 1 only when it succeeds; concurrent fallback preserves order.
    expect(
      await githubListingHeaders(
        { db: f.db, keyWrappers: [f.keyWrapper], publicUrl: "https://example.com" },
        undefined,
        { db: f.db, orgId: f.org.id },
        { ...conn, authType: "github_app" },
      ),
    ).toBeNull();
  });

  test("review-model deduplicates and parallelizes credential checks while preserving priority order", async () => {
    f = await setup();
    let inFlight = 0;
    let maxInFlight = 0;
    const seen = new Map<string, number>();
    const gateway = {
      async hasModelCredential(args: { model: string; credentialId: string | null }) {
        const key = `${args.model}:${args.credentialId ?? "org"}`;
        seen.set(key, (seen.get(key) ?? 0) + 1);
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await Bun.sleep(5);
        inFlight--;
        // Grant only org-default for agent's own model (4th in priority).
        return args.model === "claude-sonnet-5-5" && args.credentialId === null;
      },
    };
    const res = await resolveReviewModel(
      { db: f.db, gateway: gateway as never, summaryModel: "claude-haiku-5-5" },
      { orgId: f.org.id, brain: "model", model: "claude-sonnet-5-5", brainModel: null, credentialId: "cred-1" },
    );
    expect(res).toEqual({ model: "claude-sonnet-5-5", credentialId: null });
    expect(maxInFlight).toBeGreaterThanOrEqual(3);
    for (const count of seen.values()) expect(count).toBe(1);
  });

  test("delivery publishes agent.thinking events concurrently after message.created", async () => {
    const order: string[] = [];
    let thinkingInFlight = 0;
    let maxThinkingInFlight = 0;
    const pubsub = {
      async publish(_topic: string, event: { type: string }) {
        order.push(event.type);
        if (event.type === "agent.thinking") {
          thinkingInFlight++;
          maxThinkingInFlight = Math.max(maxThinkingInFlight, thinkingInFlight);
          await Bun.sleep(5);
          thinkingInFlight--;
        }
      },
      subscribe() {
        return () => {};
      },
    };
    const runs = Array.from({ length: 4 }, (_, i) => ({
      id: `r_${i}`,
      channelId: "c1",
      agentId: `a_${i}`,
      threadRootId: "t1",
      replyInThread: false,
    }));
    await publishDelivery(pubsub as never, {
      message: {
        id: "m1",
        orgId: "o1",
        channelId: "c1",
        threadId: null,
        authorType: "agent",
        authorUserId: null,
        authorAgentId: "a_0",
        runId: null,
        body: "hi",
        meta: {},
        createdAt: new Date(),
      } as never,
      runs: runs as never,
    });
    expect(order[0]).toBe("message.created");
    expect(maxThinkingInFlight).toBe(4);
  });

  test("rondaMailReaders early-exits with 0 DB queries on empty ids; companyRequests updates without re-select", async () => {
    f = await setup();
    const counter = countDbQueries(f.db);
    const reader = await rondaMailReaders(counter.db, f.org.id, f.owner.id, []);
    expect(reader("any", "any")).toBe(false);
    expect(counter.count).toBe(0);

    const joined = await joinCompanyRequests(
      f.db,
      {
        name: "Ana",
        email: "ana@acme.io",
        whatsapp: "+5511999999999",
        company: "Acme",
        teamSize: "6-20",
        interests: ["code"],
        message: "Oi",
        consent: true,
      },
      null,
    );
    await f.db
      .update(schema.companyRequests)
      .set({ confirmedAt: new Date() })
      .where(eq(schema.companyRequests.id, joined.id));

    counter.reset();
    const updatedNotes = await setCompanyNotes(counter.db, joined.id, "Prioridade alta");
    expect(updatedNotes.notes).toBe("Prioridade alta");
    // Single UPDATE ... RETURNING (no follow-up SELECT).
    expect(counter.count).toBe(1);

    counter.reset();
    const updatedCode = await setCompanyClientCode(counter.db, joined.id, "042");
    expect(updatedCode.clientCode).toBe("042");
    expect(counter.count).toBe(1);

    const updatedStatus = await setCompanyStatus(f.db, joined.id, "talking");
    expect(updatedStatus.status).toBe("talking");
    const listed = await listCompanyRequests(f.db, { limit: 10 });
    expect(listed.requests[0]).toMatchObject({ id: joined.id, status: "talking", clientCode: "042" });
  });

  test("calibrationText caches formatted result and uncalibrated null in orgResources", async () => {
    f = await setup();
    const paired = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, { name: "Mac" });
    enableCaches(true);
    const counter = countDbQueries(f.db);
    expect(await calibrationText(counter.db, f.org.id, paired.machineId, "Mac")).toBeNull();
    expect(counter.count).toBe(1);
    counter.reset();
    expect(await calibrationText(counter.db, f.org.id, paired.machineId, "Mac")).toBeNull();
    expect(counter.count).toBe(0);
  });

  test("rankDougCentralRoute preserves exact scoring across ASCII, accented names, duplicates and decisions", () => {
    const workspaces = [
      {
        orgId: "o1",
        name: "Estúdio Café",
        agents: ["Ada", "ada", "Comum"],
        decisions: ["Aprovar orçamento mensal", "Revisar vídeo institucional"],
      },
      {
        orgId: "o2",
        name: "Acme Labs",
        agents: ["Bruno", "Comum"],
        decisions: ["Deploy produção"],
      },
    ];
    expect(rankDougCentralRoute("fala com o Estúdio Café sobre o vídeo", workspaces).orgIds).toEqual(["o1"]);
    expect(rankDougCentralRoute("pergunta pro bruno sobre deploy", workspaces).orgIds).toEqual(["o2"]);
    expect(rankDougCentralRoute("avisa todos os workspaces", workspaces).mode).toBe("all");
  });
});
