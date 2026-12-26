import { afterEach, describe, expect, test } from "bun:test";
import { createFakeApprovalPortal, createMemoryRateLimiter } from "@dougbot/adapters";
import { APP_LIBRARY_FILES } from "@dougbot/client/lib/local-app-libs";
import { countQueries, eq, like, rowsOf, schema, sql } from "@dougbot/db";
import {
  type AppManifestV1,
  createArtifact,
  enableCaches,
  getMembership,
  invalidateHostedApp,
  loadHostedApp,
  mayEditItem,
  mayEditLoadedItem,
  publishAppRelease,
  queueInvitationEmail,
  queueInvitationEmails,
  saveLocalApp,
  setAppSitePaused,
  setAppSuspended,
  setOrgStanding,
  unpublishApp,
  updateAppAccess,
  userVisibleChannels,
} from "@dougbot/engine";
import { createAppsSite } from "../src/apps-site";
import { verifySessionToken } from "../src/auth";
import { createLogger } from "../src/logger";
import { createLiveSockets, LIVE_SOCKET_LIMITS } from "../src/realtime/live";
import { createRealtime, SESSION_RECHECK_MS, type SocketData } from "../src/realtime/ws";
import { browser, createTestServer, joinByInvitation, ORIGIN, seedOrg, signUp, type TestServer } from "./harness";
import { livePeer } from "./live-files-peer";
import { createWalletRelayPair, type WalletRelayPair } from "./wallet-relay-harness";

let activeServer: TestServer | null = null;
let activePair: WalletRelayPair | null = null;
let stopExtra: (() => Promise<void>) | null = null;

afterEach(async () => {
  enableCaches(false);
  if (stopExtra) {
    await stopExtra();
    stopExtra = null;
  }
  if (activePair) {
    await activePair.close();
    activePair = null;
  }
  if (activeServer) {
    await activeServer.close();
    activeServer = null;
  }
});

describe("bulk invitation emails batching & parity", () => {
  test("POST /invitations/batch and queueInvitationEmails batch SQL and match single-invite payload parity", async () => {
    const t = await createTestServer({
      env: { ALLOW_SIGNUP: "true" },
    });
    activeServer = t;
    const owner = browser(t);
    await signUp(owner, "owner@acme.test");
    const { orgId, channelId } = await seedOrg(owner);

    // Seed a custom role, private channel, a user scheduled for deletion, and a live agent.
    const roleRes = await owner(`/api/app/organizations/${orgId}/roles`, {
      json: { name: "Editors", permissions: ["invite_members"] },
    });
    expect(roleRes.status).toBe(201);
    const { id: roleId } = (await roleRes.json()) as { id: string };

    const privRes = await owner(`/api/app/organizations/${orgId}/channels`, {
      json: { name: "priv-team", visibility: "private" },
    });
    expect(privRes.status).toBe(201);
    const { id: privChannelId } = (await privRes.json()) as { id: string };

    const leaving = browser(t);
    await signUp(leaving, "leaving@acme.test");
    await t.db
      .update(schema.users)
      .set({ deletionDueAt: new Date(Date.now() + 86_400_000) })
      .where(eq(schema.users.email, "leaving@acme.test"));

    const [ownerRow] = await t.db.select().from(schema.users).where(eq(schema.users.email, "owner@acme.test"));
    if (!ownerRow) throw new Error("missing owner");

    // Bulk invite 50 addresses (48 plain + 1 leaving + 1 with role & private channel).
    const invites = [
      ...Array.from({ length: 48 }, (_, i) => ({ email: `member-${i}@acme.test` })),
      { email: "leaving@acme.test" },
      { email: "special@acme.test", roleIds: [roleId] },
    ];
    const bulkRes = await owner(`/api/app/organizations/${orgId}/invitations/batch`, {
      json: { invites, channelIds: [privChannelId], note: "Welcome aboard!" },
    });
    expect(bulkRes.status).toBe(200);
    const bulkBody = (await bulkRes.json()) as {
      results: { email: string; status: string; invitationId?: string; url?: string }[];
    };
    const invited = bulkBody.results.filter(
      (r): r is { email: string; status: string; invitationId: string; url: string } =>
        r.status === "invited" && typeof r.invitationId === "string" && typeof r.url === "string",
    );
    expect(invited).toHaveLength(50);

    // Outbox should contain 49 queued invitation emails (leaving user skipped cleanly).
    const outboxAfterBulk = await t.db
      .select()
      .from(schema.outbox)
      .where(like(schema.outbox.dedupeKey, "email:invite:%"));
    expect(outboxAfterBulk).toHaveLength(49);
    expect(outboxAfterBulk.some((r) => ((r.payload as { to?: string[] }).to ?? []).includes("leaving@acme.test"))).toBe(
      false,
    );

    // Re-run queueInvitationEmails directly on all 50 invitations with fresh URLs to measure exact SQL count.
    await t.db.delete(schema.outbox).where(eq(schema.outbox.kind, "email.send"));
    const items = invited.map((inv) => ({
      invitationId: inv.invitationId,
      email: inv.email,
      role: "member",
      url: `${inv.url}-v2`,
    }));
    const measured = await countQueries(() =>
      queueInvitationEmails(t.db, {
        orgId,
        inviterId: ownerRow.id,
        secret: t.config.DOUGBOT_SECRET,
        items,
      }),
    );
    expect(measured.result).toHaveLength(50);
    // 1 parallel wave (4 queries) + 1 scoped names wave (2 queries for roles & channels) + 1 failed-retry delete + 1 bulk insert = 8 SQL (was 451 SQL).
    expect(measured.queries).toBeLessThanOrEqual(8);

    // Parity check: compare single-invite queueInvitationEmail vs batch queueInvitationEmails for the rich invite.
    const special = invited.find((i) => i.email === "special@acme.test");
    const specialQueued = measured.result.find((q) => q.invitationId === special?.invitationId);
    if (!special || !specialQueued) throw new Error("missing special invite");
    const [batchRow] = await t.db
      .select()
      .from(schema.outbox)
      .where(eq(schema.outbox.dedupeKey, `email:${specialQueued.key}`));
    await t.db.delete(schema.outbox).where(eq(schema.outbox.kind, "email.send"));
    const singleQueued = await queueInvitationEmail(t.db, {
      orgId,
      invitationId: special.invitationId,
      email: special.email,
      role: "member",
      url: `${special.url}-v2`,
      inviterId: ownerRow.id,
      secret: t.config.DOUGBOT_SECRET,
    });
    const [singleRow] = await t.db
      .select()
      .from(schema.outbox)
      .where(eq(schema.outbox.dedupeKey, `email:${singleQueued.key}`));
    expect(batchRow).toBeDefined();
    expect(singleRow).toBeDefined();
    expect(batchRow?.payload).toEqual(singleRow?.payload);
    expect(batchRow?.dedupeKey).toBe(singleRow?.dedupeKey);
    expect(channelId).toBeTruthy();
  });
});

describe("agent memories & proposals batching and removability parity", () => {
  test("GET /agents/:agentId/memories with 100 rules runs bounded SQL and matches mayEditItem 100%", async () => {
    const t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
    activeServer = t;
    const owner = browser(t);
    await signUp(owner, "owner@mem.test");
    const { orgId, channelId, agentId } = await seedOrg(owner);
    const ana = await joinByInvitation(t, owner, orgId, "ana@mem.test");

    const privRes = await owner(`/api/app/organizations/${orgId}/channels`, {
      json: { name: "secret-ch", visibility: "private" },
    });
    expect(privRes.status).toBe(201);
    const { id: secretChannelId } = (await privRes.json()) as { id: string };

    const [ownerRow] = await t.db.select().from(schema.users).where(eq(schema.users.email, "owner@mem.test"));
    const [anaRow] = await t.db.select().from(schema.users).where(eq(schema.users.email, "ana@mem.test"));
    if (!ownerRow || !anaRow) throw new Error("missing users");

    // Create a second agent owned by ana to exercise agent-owner removability in both visible and hidden channels.
    const anaAgentRes = await owner(`/api/app/organizations/${orgId}/agents`, {
      json: { name: "AnaBot", handle: "anabot", role: "helper", instructions: "", ownerUserId: anaRow.id },
    });
    expect(anaAgentRes.status).toBe(201);
    const { id: anaAgentId } = (await anaAgentRes.json()) as { id: string };

    // Insert 100 rules on agentId: half given by owner, half given by ana, plus 1 superseded chain.
    const values = Array.from({ length: 100 }, (_, i) => ({
      orgId,
      scopeType: "agent" as const,
      agentId,
      kind: "rule" as const,
      title: `Rule ${i}`,
      content: `Always follow rule ${i}`,
      channelIds: [channelId],
      createdByKind: "person" as const,
      createdById: i % 2 === 0 ? ownerRow.id : anaRow.id,
      evidence: [],
    }));
    const inserted = await t.db.insert(schema.contextItems).values(values).returning();
    const first = inserted[0];
    const second = inserted[1];
    if (!first || !second) throw new Error("missing inserted items");
    await t.db.update(schema.contextItems).set({ supersededBy: second.id }).where(eq(schema.contextItems.id, first.id));

    // Also add items on anaAgentId in both visible and hidden channels to verify full mayEditLoadedItem parity.
    const edgeItems = await t.db
      .insert(schema.contextItems)
      .values([
        {
          orgId,
          scopeType: "agent",
          agentId: anaAgentId,
          kind: "rule",
          title: "Visible owner rule",
          content: "Body",
          channelIds: [channelId],
          createdByKind: "person",
          createdById: ownerRow.id,
          evidence: [],
        },
        {
          orgId,
          scopeType: "agent",
          agentId: anaAgentId,
          kind: "rule",
          title: "Hidden owner rule",
          content: "Body",
          channelIds: [secretChannelId],
          createdByKind: "person",
          createdById: ownerRow.id,
          evidence: [],
        },
        {
          orgId,
          scopeType: "agent",
          agentId: anaAgentId,
          kind: "fact",
          title: "Hidden owner fact",
          content: "Body",
          channelIds: [secretChannelId],
          createdByKind: "person",
          createdById: ownerRow.id,
          evidence: [],
        },
      ])
      .returning();

    // Parity check: mayEditLoadedItem === mayEditItem for both owner (admin) and ana (member) across all edge items.
    const [ownerMem, anaMem, agentRow, anaAgentRow, ownerVis, anaVis] = await Promise.all([
      getMembership(t.db, ownerRow.id, orgId),
      getMembership(t.db, anaRow.id, orgId),
      t.db
        .select({ id: schema.agents.id, ownerUserId: schema.agents.ownerUserId })
        .from(schema.agents)
        .where(eq(schema.agents.id, agentId)),
      t.db
        .select({ id: schema.agents.id, ownerUserId: schema.agents.ownerUserId })
        .from(schema.agents)
        .where(eq(schema.agents.id, anaAgentId)),
      userVisibleChannels(t.db, orgId, ownerRow.id),
      userVisibleChannels(t.db, orgId, anaRow.id),
    ]);
    if (!ownerMem || !anaMem) throw new Error("missing memberships");
    for (const item of [...inserted.slice(0, 4), ...edgeItems]) {
      const targetAgent = item.agentId === anaAgentId ? (anaAgentRow[0] ?? null) : (agentRow[0] ?? null);
      expect(mayEditLoadedItem(ownerMem, targetAgent, new Set(ownerVis), ownerRow.id, item)).toBe(
        await mayEditItem(t.db, ownerRow.id, item),
      );
      expect(mayEditLoadedItem(anaMem, targetAgent, new Set(anaVis), anaRow.id, item)).toBe(
        await mayEditItem(t.db, anaRow.id, item),
      );
    }

    // Measure GET /agents/:agentId/memories as non-admin ana (previously ~308 SQL for 100 rules!).
    const measured = await countQueries(() => ana(`/api/app/organizations/${orgId}/agents/${agentId}/memories`));
    expect(measured.result.status).toBe(200);
    const body = (await measured.result.json()) as {
      memories: { id: string; kind: string; removable?: boolean }[];
    };
    const rules = body.memories.filter((m) => m.kind === "rule");
    expect(rules).toHaveLength(99); // 1 was superseded
    expect(rules.filter((r) => r.removable === true)).toHaveLength(50); // ana's 50 rules (odd indices)
    expect(rules.filter((r) => r.removable === false)).toHaveLength(49); // owner's remaining 49 rules
    expect(measured.queries).toBeLessThanOrEqual(12);
  });
});

describe("published apps caching, zero-SQL static routes & immediate invalidation", () => {
  test("skips session SQL on immutable static routes, coalesces concurrent loads, and invalidates immediately on mutations", async () => {
    enableCaches(true);
    const domain = "apps.example.net";
    const t = await createTestServer({ env: { ALLOW_SIGNUP: "true", APPS_DOMAIN: domain } });
    activeServer = t;
    const site = createAppsSite({ db: t.db, config: t.config, adapters: t.adapters });

    const owner = browser(t);
    await signUp(owner, "owner@site.test");
    const { orgId, channelId, agentId } = await seedOrg(owner);
    const [ownerRow] = await t.db.select().from(schema.users).where(eq(schema.users.email, "owner@site.test"));
    if (!ownerRow) throw new Error("missing owner");

    const manifest: AppManifestV1 = {
      version: 1,
      description: "Perf test app",
      collections: [{ name: "notes", preset: "published", fields: { title: "string" } }],
      actions: [],
    };
    const src = await createArtifact(t.engine.artifacts, { type: "agent", agentId, channelId }, orgId, {
      title: "Landing",
      channelId,
      content: { kind: "html", html: "<h1>Hello</h1>" },
    });
    const deps = { db: t.db, pubsub: t.adapters.pubsub, artifacts: t.engine.artifacts };
    const { app } = await saveLocalApp(deps, ownerRow.id, orgId, { artifactId: src.id, manifest });
    const slug = "perf-demo-1";
    await publishAppRelease(deps, ownerRow.id, orgId, app.id, {
      visibility: "public",
      acknowledgeWarnings: true,
      slug,
    });

    const req = (path: string, cookie?: string) =>
      site.fetch(
        new Request(`https://${slug}.${domain}${path}`, {
          headers: { host: `${slug}.${domain}`, ...(cookie ? { cookie } : {}) },
        }),
      );

    // Cold concurrent burst of 20 loadHostedApp calls coalesces to 1 SQL query.
    invalidateHostedApp(slug);
    const burst = await countQueries(() => Promise.all(Array.from({ length: 20 }, () => loadHostedApp(t.db, slug))));
    expect(burst.queries).toBe(1);
    expect(burst.result.every((a) => a?.slug === slug)).toBe(true);

    // Warm immutable library route with an arbitrary cookie runs 0 SQL (skips who(c) & uses cached hosted app).
    const libWarm = await countQueries(() =>
      req(`/_doug/lib/${APP_LIBRARY_FILES.chartGlobal}`, "doug_app_session=fake-token"),
    );
    expect(libWarm.result.status).toBe(200);
    expect(libWarm.queries).toBe(0);

    // Zero stale-window invalidation on every state mutation:
    await setAppSitePaused(deps, ownerRow.id, orgId, app.id, true);
    expect((await req("/")).status).toBe(403);

    await setAppSitePaused(deps, ownerRow.id, orgId, app.id, false);
    expect((await req("/")).status).toBe(200);

    await setAppSuspended(t.db, orgId, app.id, true);
    expect((await req("/")).status).toBe(403);

    await setAppSuspended(t.db, orgId, app.id, false);
    expect((await req("/")).status).toBe(200);

    const beforeEpoch = (await loadHostedApp(t.db, slug))?.accessEpoch ?? 0;
    await updateAppAccess(deps, ownerRow.id, orgId, app.id, []);
    const updated = await loadHostedApp(t.db, slug);
    expect(updated?.accessEpoch).toBeGreaterThan(beforeEpoch);

    const standing = { db: t.db, pubsub: t.adapters.pubsub };
    await setOrgStanding(standing, orgId, { state: "suspended", reason: "hold", notice: "silent" });
    expect((await req("/")).status).toBe(403);

    await setOrgStanding(standing, orgId, { state: "active", reason: null, notice: "silent" });
    expect((await req("/")).status).toBe(200);

    await unpublishApp(deps, ownerRow.id, orgId, app.id);
    expect((await req("/")).status).toBe(404);
  });
});

describe("realtime session recheck alignment & token cache", () => {
  test("aligns recheck to 60s, coalesces token verification, invalidates on sign-out, and honors short test overrides", async () => {
    expect(SESSION_RECHECK_MS).toBe(60_000);
    expect(LIVE_SOCKET_LIMITS.sessionRecheckMs).toBe(60_000);

    const t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
    activeServer = t;
    const owner = browser(t);
    await signUp(owner, "owner@rt.test");
    const { orgId } = await seedOrg(owner);

    const [sessionRow] = await t.db.select().from(schema.sessions);
    if (!sessionRow) throw new Error("missing session");

    // 20 concurrent verifications of the same token coalesce into 1 Better Auth lookup (session + user = 2 SQL, vs 40 SQL).
    const burst = await countQueries(() =>
      Promise.all(
        Array.from({ length: 20 }, () => verifySessionToken(t.auth, sessionRow.token, sessionRow.userId, 5_000)),
      ),
    );
    expect(burst.result.every((v) => v === "valid")).toBe(true);
    expect(burst.queries).toBeLessThanOrEqual(2);

    // Repeat call within 5s TTL hits the in-process token cache (0 SQL).
    const cached = await countQueries(() => verifySessionToken(t.auth, sessionRow.token, sessionRow.userId, 5_000));
    expect(cached.result).toBe("valid");
    expect(cached.queries).toBe(0);

    // Sign-out invalidates the token cache immediately.
    expect((await owner("/api/auth/sign-out", { json: {} })).status).toBe(200);
    expect(await verifySessionToken(t.auth, sessionRow.token, sessionRow.userId, 5_000)).toBe("revoked");

    // Custom short sessionRecheckMs override still catches direct DB session deletion quickly.
    const owner2 = browser(t);
    await signUp(owner2, "owner2@rt.test");
    const { orgId: org2 } = await seedOrg(owner2);
    const createdFile = await owner2(`/api/app/organizations/${org2}/live-files`, {
      json: { kind: "spreadsheet", title: "Live" },
    });
    expect(createdFile.status).toBe(201);
    const { id: fileId } = (await createdFile.json()) as { id: string };

    const live = createLiveSockets({
      db: t.db,
      auth: t.auth,
      config: t.config,
      pubsub: t.adapters.pubsub,
      rateLimiter: createMemoryRateLimiter(),
      docs: t.engine.live,
      artifacts: t.engine.artifacts,
      limits: { sessionRecheckMs: 100 },
    });
    const rt = createRealtime({
      db: t.db,
      auth: t.auth,
      config: t.config,
      log: createLogger("error"),
      ...t.adapters,
      live,
    });
    const srv = Bun.serve<SocketData>({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req, s) => rt.fetch(req, s, (r) => t.app.fetch(r)),
      websocket: rt.websocket,
    });
    stopExtra = async () => {
      live.stop();
      await Promise.race([srv.stop(true), Bun.sleep(500)]);
    };

    const peer = livePeer(`ws://127.0.0.1:${srv.port}/api/live?orgId=${org2}&fileId=${fileId}`, {
      origin: ORIGIN,
      cookie: owner2.cookie(),
    });
    await peer.ready();
    await t.db.delete(schema.sessions);
    const closed = await Promise.race([peer.closed, Bun.sleep(3000).then(() => null)]);
    expect(closed?.code).toBe(4403);
    expect(orgId).toBeTruthy();
  });
});

describe("portal requireReadableFiles batching", () => {
  test("verifies 20 attached files in a single SQL query and refuses unreadable or missing ids", async () => {
    const portal = createFakeApprovalPortal();
    const t = await createTestServer({
      approvalPortal: portal,
      env: { ALLOW_SIGNUP: "true" },
    });
    activeServer = t;
    const owner = browser(t);
    await signUp(owner, "owner@portal.test");
    const { orgId, channelId } = await seedOrg(owner);
    const ana = await joinByInvitation(t, owner, orgId, "ana@portal.test");

    const [ownerRow] = await t.db.select().from(schema.users).where(eq(schema.users.email, "owner@portal.test"));
    if (!ownerRow) throw new Error("missing owner");

    // Seed 30 readable Drive files + 1 private-channel file invisible to ana.
    const privRes = await owner(`/api/app/organizations/${orgId}/channels`, {
      json: { name: "hidden-portal", visibility: "private" },
    });
    const { id: hiddenChannelId } = (await privRes.json()) as { id: string };
    const [secretFile] = await t.db
      .insert(schema.artifacts)
      .values({
        orgId,
        channelId: hiddenChannelId,
        title: "secret.txt",
        kind: "file",
        createdByType: "person",
        createdById: ownerRow.id,
        updatedByType: "person",
        updatedById: ownerRow.id,
        currentVersion: 1,
      })
      .returning();
    if (!secretFile) throw new Error("missing secret file");

    const insertedFiles = await t.db
      .insert(schema.artifacts)
      .values(
        Array.from({ length: 20 }, (_, i) => ({
          orgId,
          channelId,
          title: `asset-${i}.txt`,
          kind: "file" as const,
          createdByType: "person" as const,
          createdById: ownerRow.id,
          updatedByType: "person" as const,
          updatedById: ownerRow.id,
          currentVersion: 1,
        })),
      )
      .returning();
    const files = insertedFiles.map((a) => ({ id: a.id, name: a.title }));

    // Warm auth/org caches and seed initial portal project/columns with a 0-file card.
    await ana(`/api/app/organizations/${orgId}/portal/overview`);
    expect(
      (await ana(`/api/app/organizations/${orgId}/portal/cards`, { json: { client: "acme", title: "Seed" } })).status,
    ).toBe(200);

    const baseline = await countQueries(() =>
      ana(`/api/app/organizations/${orgId}/portal/cards`, {
        json: { client: "acme", title: "Zero files" },
      }),
    );
    expect(baseline.result.status).toBe(200);

    const measured = await countQueries(() =>
      ana(`/api/app/organizations/${orgId}/portal/cards`, {
        json: { client: "acme", title: "Batch 20 files", files },
      }),
    );
    expect(measured.result.status).toBe(200);
    // Previously +40 SQL (20 files × 2) for requireReadableFiles; now +1 single batched query.
    expect(measured.queries - baseline.queries).toBeLessThanOrEqual(1);

    // Unreadable private file is refused with 404.
    const denied = await ana(`/api/app/organizations/${orgId}/portal/cards`, {
      json: { client: "acme", title: "Secret attempt", files: [{ id: secretFile.id, name: "secret.txt" }] },
    });
    expect(denied.status).toBe(404);

    // Missing UUID is refused with 404.
    const missing = await ana(`/api/app/organizations/${orgId}/portal/cards`, {
      json: { client: "acme", title: "Missing UUID", files: [{ id: crypto.randomUUID(), name: "gone.txt" }] },
    });
    expect(missing.status).toBe(404);
  });
});

describe("wallet-relay web SSRF hostname deduplication & audio-bank batched daily cap", () => {
  test("crawl deduplicates SSRF DNS lookups per hostname and charges pages in parallel", async () => {
    const crawlId = "22222222-3333-4444-8555-666666666666";
    const orgId = "0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b";
    const resolvedHosts: string[] = [];
    const pages = [
      ...Array.from({ length: 15 }, (_, i) => ({
        markdown: `Page ${i}`,
        metadata: { sourceURL: `https://Docs.Example.com/page-${i}`, title: `Page ${i}` },
      })),
      { markdown: "Secret", metadata: { sourceURL: "https://db.internal.example/admin", title: "Secret" } },
    ];
    activePair = await createWalletRelayPair({
      credits: 1000,
      served: { "web-search": () => true, "web-scrape": () => true, places: () => true },
      services: {
        web: {
          braveKey: "brave-house",
          firecrawlKey: "fc-house",
          googlePlacesKey: "g-house",
          resolveHost: async (host) => {
            resolvedHosts.push(host);
            return host.endsWith(".internal.example") ? ["10.0.0.9"] : ["93.184.216.34"];
          },
          follow: () => {},
        },
      },
      fetch: (async (input: string | URL | Request) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.endsWith("/v2/crawl")) {
          return new Response(JSON.stringify({ success: true, id: crawlId }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes(`/v2/crawl/${crawlId}`)) {
          return new Response(JSON.stringify({ status: "completed", completed: 16, total: 16, data: pages }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch,
    });

    const started = await activePair.installation.client.request("web/crawl", {
      method: "POST",
      org: orgId,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "https://docs.example.com/", limit: 20 }),
    });
    expect(started.status).toBe(200);
    const { id: signedCrawlId } = (await started.json()) as { id: string };
    resolvedHosts.length = 0;

    const polled = await activePair.installation.client.request(`web/crawl/${signedCrawlId}`, {
      method: "GET",
      org: orgId,
    });
    expect(polled.status).toBe(200);
    const body = (await polled.json()) as { data: { metadata: { sourceURL: string } }[] };
    expect(body.data).toHaveLength(15);
    // 15 pages sharing docs.example.com resolved ONCE + 1 internal host = 2 DNS calls total (instead of 16).
    expect(resolvedHosts.sort()).toEqual(["db.internal.example", "docs.example.com"]);
  });

  test("audio-bank consumes daily cap in 1 atomic consumeUpTo call and preserves partial-return semantics near 300/day", async () => {
    const orgId = "0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b";
    let consumeCalls = 0;
    let batchCalls = 0;
    const makeHits = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        id: `sfx-${i}`,
        kind: "sfx" as const,
        title: `Sound ${i}`,
        category: "whoosh",
        tags: ["fx"],
        durationMs: 300,
        hitMs: 100,
        gainDb: -12,
        format: "wav",
        license: "private",
        url: `https://storage.example/sfx-${i}.wav`,
      }));

    let nextCount = 25;
    activePair = await createWalletRelayPair({
      services: {
        audioBank: {
          search: async () => ({ total: 500, hits: makeHits(nextCount) }),
        },
      },
    });
    const rl = activePair.relay.rateLimiter;
    const origConsume = rl.consume.bind(rl);
    const origConsumeUpTo = rl.consumeUpTo?.bind(rl);
    rl.consume = (key, rule) => {
      consumeCalls++;
      return origConsume(key, rule);
    };
    if (origConsumeUpTo) {
      rl.consumeUpTo = (key, rule, max) => {
        batchCalls++;
        return origConsumeUpTo(key, rule, max);
      };
    }

    // 25 hits -> 2 consume calls (relay auth + audio-bank burst) + 1 atomic consumeUpTo = 3 calls (instead of 27).
    const first = await activePair.installation.client.request("audio-bank/search", {
      method: "POST",
      org: orgId,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "sfx", query: "whoosh", limit: 25 }),
    });
    expect(first.status).toBe(200);
    expect(((await first.json()) as { hits: unknown[] }).hits).toHaveLength(25);
    expect(consumeCalls).toBe(2);
    expect(batchCalls).toBe(1);

    // Advance daily usage to 297/300 (11 * 25 = 275 + 22 = 297), then request 10 -> partial return of 3, then 429.
    for (let i = 0; i < 10; i++) {
      const r = await activePair.installation.client.request("audio-bank/search", {
        method: "POST",
        org: orgId,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "sfx", query: "whoosh", limit: 25 }),
      });
      expect(r.status).toBe(200);
    }
    nextCount = 22;
    const preCap = await activePair.installation.client.request("audio-bank/search", {
      method: "POST",
      org: orgId,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "sfx", query: "whoosh", limit: 22 }),
    });
    expect(preCap.status).toBe(200);
    expect(((await preCap.json()) as { hits: unknown[] }).hits).toHaveLength(22);

    nextCount = 10;
    const partial = await activePair.installation.client.request("audio-bank/search", {
      method: "POST",
      org: orgId,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "sfx", query: "whoosh", limit: 10 }),
    });
    expect(partial.status).toBe(200);
    expect(((await partial.json()) as { hits: unknown[] }).hits).toHaveLength(3);

    const capped = await activePair.installation.client.request("audio-bank/search", {
      method: "POST",
      org: orgId,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "sfx", query: "whoosh", limit: 10 }),
    });
    expect(capped.status).toBe(429);
  });
});

describe("EXPLAIN (ANALYZE, BUFFERS) verification for all 10 additive ASC/GIN indexes", () => {
  test("Postgres uses all 10 additive indexes on seeded tables", async () => {
    const t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
    activeServer = t;
    const owner = browser(t);
    await signUp(owner, "owner@idx.test");
    const { orgId, channelId, agentId } = await seedOrg(owner);
    const [ownerRow] = await t.db.select().from(schema.users).where(eq(schema.users.email, "owner@idx.test"));
    if (!ownerRow) throw new Error("missing owner");

    const [run] = await t.db
      .insert(schema.agentRuns)
      .values({
        orgId,
        agentId,
        channelId,
        threadRootId: crypto.randomUUID(),
        triggerMessageId: crypto.randomUUID(),
        trigger: "mention",
        hop: 0,
        status: "done",
        createdAt: new Date(Date.now() - 2 * 86_400_000),
      })
      .returning();
    if (!run) throw new Error("missing run");

    // Seed realistic rows across all 9 target tables.
    const targetSuperseded = crypto.randomUUID();
    const targetProposalId = crypto.randomUUID();
    await t.db.execute(sql`
      INSERT INTO context_items (id, org_id, scope_type, agent_id, kind, title, content, superseded_by)
      SELECT gen_random_uuid(), ${orgId}, 'agent', ${agentId}, 'fact', 't' || g, 'b' || g,
        CASE WHEN g = 1 THEN ${targetSuperseded}::uuid ELSE NULL END
      FROM generate_series(1, 1500) g
    `);
    // Seed a second workspace so multi-tenant selectivity on `agent_runs` matches production.
    const [otherOrg] = await t.db.insert(schema.organizations).values({ name: "Beta" }).returning();
    if (!otherOrg) throw new Error("missing other org");
    const [otherCh] = await t.db.insert(schema.channels).values({ orgId: otherOrg.id, name: "general" }).returning();
    const [otherAgent] = await t.db
      .insert(schema.agents)
      .values({
        orgId: otherOrg.id,
        name: "BetaBot",
        handle: "betabot",
        role: "helper",
        instructions: "",
        model: "test",
      })
      .returning();
    if (!otherCh || !otherAgent) throw new Error("missing other org fixtures");

    await t.db.execute(sql`
      INSERT INTO agent_runs (id, org_id, agent_id, channel_id, thread_root_id, trigger_message_id, trigger, hop, status, created_at)
      SELECT gen_random_uuid(), ${orgId}, ${agentId}, ${channelId}, gen_random_uuid(), gen_random_uuid(), 'mention', 0, 'done',
        now() - interval '3 days' + (g || ' seconds')::interval
      FROM generate_series(1, 1500) g
    `);
    await t.db.execute(sql`
      INSERT INTO agent_runs (id, org_id, agent_id, channel_id, thread_root_id, trigger_message_id, trigger, hop, status, created_at)
      SELECT gen_random_uuid(), ${otherOrg.id}, ${otherAgent.id}, ${otherCh.id}, gen_random_uuid(), gen_random_uuid(), 'mention', 0, 'done',
        now() - interval '2 days' + (g || ' seconds')::interval
      FROM generate_series(1, 3000) g
    `);
    await t.db.execute(sql`
      INSERT INTO agent_run_steps (id, org_id, run_id, seq, kind, data, created_at)
      SELECT gen_random_uuid(), ${orgId}, ${run.id}, g * 2, 'tool_call',
        jsonb_build_object('name', 'lookup', 'toolUseId', 'tu-' || g, 'input', '{"q":"x"}'),
        now() - interval '2 days' + (g || ' milliseconds')::interval
      FROM generate_series(1, 1500) g
    `);
    await t.db.execute(sql`
      INSERT INTO agent_run_steps (id, org_id, run_id, seq, kind, data, created_at)
      SELECT gen_random_uuid(), ${orgId}, ${run.id}, g * 2 + 1,
        CASE WHEN g <= 10 THEN 'error'::agent_run_step_kind ELSE 'tool_result'::agent_run_step_kind END,
        CASE WHEN g <= 10 THEN jsonb_build_object('reason', 'provider_outage') ELSE jsonb_build_object('toolUseId', 'tu-' || g) END,
        now() - interval '2 days' + (g || ' milliseconds')::interval
      FROM generate_series(1, 1500) g
    `);
    await t.db.execute(sql`
      INSERT INTO outbox (id, org_id, kind, payload, created_at)
      SELECT gen_random_uuid(), ${orgId}, 'email.send',
        jsonb_build_object('to', jsonb_build_array(CASE WHEN g = 1 THEN 'Target@Example.COM' ELSE 'u' || g || '@example.com' END)),
        now() - interval '1 day' + (g || ' seconds')::interval
      FROM generate_series(1, 1500) g
    `);
    await t.db.execute(sql`
      INSERT INTO operator_events (id, type, org_id, data, created_at)
      SELECT gen_random_uuid(),
        CASE WHEN g <= 25 THEN 'account.failed' ELSE 'run.finished' END,
        ${orgId}, '{}'::jsonb,
        now() - interval '1 day' + (g || ' seconds')::interval
      FROM generate_series(1, 1500) g
    `);
    await t.db.execute(sql`
      INSERT INTO agent_actions (id, org_id, agent_id, channel_id, kind, target_type, target_id, params, undoable_until)
      SELECT gen_random_uuid(), ${orgId}, ${agentId}, ${channelId},
        CASE WHEN g <= 500 THEN 'agent.settings_changed' ELSE 'agent.message_sent' END,
        'agent', ${agentId}::text,
        CASE WHEN g = 1 THEN jsonb_build_object('proposalId', ${targetProposalId}::text) ELSE jsonb_build_object('proposalId', 'p-' || g) END,
        now() + interval '1 day'
      FROM generate_series(1, 1500) g
    `);
    await t.db.execute(sql`
      INSERT INTO tunnel_relay_installations (id, secret_hash, created_at)
      SELECT gen_random_uuid(), 'h-' || g, now() - interval '10 days' + (g || ' minutes')::interval
      FROM generate_series(1, 1500) g
    `);

    const src = await createArtifact(t.engine.artifacts, { type: "agent", agentId, channelId }, orgId, {
      title: "IdxApp",
      channelId,
      content: { kind: "html", html: "<p>app</p>" },
    });
    const { app } = await saveLocalApp(
      { db: t.db, pubsub: t.adapters.pubsub, artifacts: t.engine.artifacts },
      ownerRow.id,
      orgId,
      { artifactId: src.id, manifest: { version: 1, description: "d", collections: [], actions: [] } },
    );
    const appUserId = crypto.randomUUID();
    await t.db.insert(schema.localAppUsers).values({
      orgId,
      appId: app.id,
      id: appUserId,
      kind: "external",
      email: "ext@example.com",
    });
    await t.db.execute(sql`
      INSERT INTO local_app_invites (org_id, app_id, id, email, token_hash, expires_at, created_at)
      SELECT ${orgId}, ${app.id}, gen_random_uuid(), 'inv' || g || '@example.com', 'th-' || g,
        now() + interval '7 days', now() - interval '2 days' + (g || ' seconds')::interval
      FROM generate_series(1, 1500) g
    `);
    await t.db.execute(sql`
      INSERT INTO local_app_sessions (org_id, app_id, id, app_user_id, token_hash, access_epoch, expires_at, revoked_at, created_at)
      SELECT ${orgId}, ${app.id}, gen_random_uuid(), ${appUserId}, 'sh-' || g, 1,
        now() + interval '7 days',
        CASE WHEN g % 3 = 0 THEN now() ELSE NULL END,
        now() - interval '2 days' + (g || ' seconds')::interval
      FROM generate_series(1, 1500) g
    `);

    for (const tbl of [
      "context_items",
      "agent_runs",
      "agent_run_steps",
      "outbox",
      "operator_events",
      "agent_actions",
      "tunnel_relay_installations",
      "local_app_invites",
      "local_app_sessions",
    ]) {
      await t.db.execute(sql.raw(`ANALYZE ${tbl}`));
    }

    const explain = async (q: ReturnType<typeof sql>) =>
      rowsOf<{ "QUERY PLAN": string }>(await t.db.execute(sql`EXPLAIN (ANALYZE, BUFFERS) ${q}`))
        .map((r) => r["QUERY PLAN"])
        .join("\n");

    const from = new Date(Date.now() - 7 * 86_400_000);
    const to = new Date(Date.now() + 3600_000);

    const plans = {
      supersededBy: await explain(
        sql`SELECT id, superseded_by FROM context_items WHERE org_id = ${orgId} AND superseded_by = ANY(ARRAY[${targetSuperseded}]::uuid[])`,
      ),
      toolCallsPage: await explain(
        sql`SELECT id FROM agent_run_steps WHERE org_id = ${orgId} AND kind = 'tool_call' AND created_at >= ${from} AND created_at < ${to} ORDER BY created_at DESC, id DESC LIMIT 51`,
      ),
      outboxEmailGin: await explain(
        sql`SELECT id FROM outbox WHERE kind = 'email.send' AND jsonb_typeof(payload->'to') = 'array' AND (lower((payload->'to')::text)::jsonb) @> jsonb_build_array(lower(${"target@example.com"}::text))`,
      ),
      operatorEvents: await explain(
        sql`SELECT id FROM operator_events WHERE type = 'account.failed' AND created_at >= ${from} ORDER BY created_at DESC LIMIT 20`,
      ),
      settingsProposal: await explain(
        sql`SELECT id, params FROM agent_actions WHERE org_id = ${orgId} AND kind = 'agent.settings_changed' AND (params->>'proposalId') = ANY(ARRAY[${targetProposalId}]::text[])`,
      ),
      tunnelInstallations: await explain(
        sql`SELECT id FROM tunnel_relay_installations ORDER BY created_at DESC LIMIT 25`,
      ),
      waitCauses: await explain(
        sql`SELECT run_id, created_at FROM agent_run_steps WHERE run_id = ${run.id} AND kind = 'error' AND (data->>'reason') IN ('brain_unavailable', 'provider_outage')`,
      ),
      runsOrgCreatedId: await explain(
        sql`SELECT id FROM agent_runs WHERE org_id = ${orgId} ORDER BY created_at DESC, id DESC LIMIT 51`,
      ),
      localAppInvites: await explain(
        sql`SELECT id FROM local_app_invites WHERE org_id = ${orgId} AND app_id = ${app.id} ORDER BY created_at DESC LIMIT 25`,
      ),
      localAppSessions: await explain(
        sql`SELECT id FROM local_app_sessions WHERE org_id = ${orgId} AND app_id = ${app.id} AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 25`,
      ),
    };

    expect(plans.supersededBy).toContain("context_items_superseded_by_idx");
    expect(plans.toolCallsPage).toContain("agent_run_steps_tool_calls_page_idx");
    expect(plans.toolCallsPage).not.toContain("Sort");
    expect(plans.outboxEmailGin).toContain("outbox_email_to_lower_gin_idx");
    expect(plans.operatorEvents).toContain("operator_events_type_created_idx");
    expect(plans.settingsProposal).toContain("agent_actions_settings_proposal_idx");
    expect(plans.tunnelInstallations).toContain("tunnel_relay_installations_created_idx");
    expect(plans.waitCauses).toContain("agent_run_steps_wait_causes_idx");
    expect(plans.runsOrgCreatedId).toContain("agent_runs_org_created_id_idx");
    expect(plans.runsOrgCreatedId).not.toContain("Sort");
    expect(plans.localAppInvites).toContain("local_app_invites_app_created_idx");
    expect(plans.localAppSessions).toContain("local_app_sessions_app_created_idx");
  });
});
