import { afterEach, describe, expect, test } from "bun:test";
import { createFakeApprovalPortal, createMemoryPubSub, createPostgresSearchResolver } from "@dougbot/adapters";
import { countQueries, eq, schema, tracingLogger } from "@dougbot/db";
import { createTestDatabase } from "@dougbot/db/testing";
import type { DeckView, DocBlock } from "@dougbot/live";

type TestDatabase = Awaited<ReturnType<typeof createTestDatabase>>;

import {
  artifactPicture,
  artifactPictureEtag,
  conversationUsage,
  createAgent,
  createChannel,
  createEmbeddedApprovalPortal,
  createFileArtifact,
  createOrganization,
  createWikiPage,
  ForbiddenError,
  getDougCentralOverview,
  getThread,
  joinOrganization,
  listWikiPages,
  listWikiVersions,
  matchesIfNoneMatch,
  NotFoundError,
  registerDocumentBuilder,
  registerReindexSource,
  reindexOrg,
  slidesPdf,
  updateWikiPage,
  ValidationError,
  writeDocx,
  writePptx,
} from "../src";
import { documentPdf } from "../src/live/document-export";
import { EXPORT_MEDIA_CONCURRENCY } from "../src/office/prefetch";
import { builders, extraSources } from "../src/search-sources";
import { readZip } from "../src/zip";

// 1x1 valid PNG (67 bytes) and 1x1 valid GIF (42 bytes)
const PNG_1X1 = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  ),
);
const PNG_BLUE_1X1 = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==",
    "base64",
  ),
);
const GIF_1X1 = Uint8Array.from(Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64"));

let td: TestDatabase | null = null;
afterEach(async () => {
  if (td) {
    await td.close();
    td = null;
  }
});

async function captureSql<T>(fn: () => Promise<T>): Promise<{ result: T; queries: string[] }> {
  const queries: string[] = [];
  const prev = tracingLogger.logQuery;
  tracingLogger.logQuery = (query = "", params: unknown[] = []) => {
    queries.push(query);
    (prev as ((q?: string, p?: unknown[]) => void) | undefined)?.(query, params);
  };
  try {
    const result = await fn();
    return { result, queries };
  } finally {
    tracingLogger.logQuery = prev;
  }
}

describe("Win 3: conversationUsage(threadId) uses requireThread instead of getThread", () => {
  test("matches getThread access checks and avoids multi-CTE thread listing queries", async () => {
    td = await createTestDatabase();
    const ownerId = "u-usage-owner";
    const memberId = "u-usage-member";
    await td.db.insert(schema.users).values([
      { id: ownerId, name: "Owner", email: "usage-owner@example.com" },
      { id: memberId, name: "Member", email: "usage-member@example.com" },
    ]);
    const { organization, general } = await createOrganization(td.db, ownerId, { name: "Usage Org" });
    await joinOrganization(td.db, organization.id, memberId, "member");
    const priv = await createChannel(td.db, ownerId, organization.id, { name: "secret", visibility: "private" });
    const agent = await createAgent(
      td.db,
      ownerId,
      organization.id,
      {
        name: "Dev",
        handle: "dev",
        role: "dev",
        instructions: "help",
        model: "claude-sonnet-5-6",
      },
      { model: "claude-sonnet-5-6" },
    );

    const db = td.db;
    const [root] = await db
      .insert(schema.messages)
      .values({
        orgId: organization.id,
        channelId: general.id,
        authorType: "person",
        authorUserId: ownerId,
        body: "thread root",
      })
      .returning();
    if (!root) throw new Error("root missing");
    const [reply] = await db
      .insert(schema.messages)
      .values({
        orgId: organization.id,
        channelId: general.id,
        threadId: root.id,
        authorType: "person",
        authorUserId: ownerId,
        body: "thread reply",
      })
      .returning();
    if (!reply) throw new Error("reply missing");
    const [privRoot] = await db
      .insert(schema.messages)
      .values({
        orgId: organization.id,
        channelId: priv.id,
        authorType: "person",
        authorUserId: ownerId,
        body: "private root",
      })
      .returning();
    if (!privRoot) throw new Error("privRoot missing");
    const [deletedRoot] = await db
      .insert(schema.messages)
      .values({
        orgId: organization.id,
        channelId: general.id,
        authorType: "person",
        authorUserId: ownerId,
        body: "deleted root",
        deletedAt: new Date(),
      })
      .returning();
    if (!deletedRoot) throw new Error("deletedRoot missing");

    const [run] = await db
      .insert(schema.agentRuns)
      .values({
        orgId: organization.id,
        agentId: agent.id,
        channelId: general.id,
        threadRootId: root.id,
        triggerMessageId: reply.id,
        trigger: "mention",
        hop: 0,
        status: "done",
      })
      .returning();
    if (!run) throw new Error("run missing");
    await db.insert(schema.usageRecords).values({
      orgId: organization.id,
      agentId: agent.id,
      runId: run.id,
      provider: "anthropic",
      model: "claude-sonnet-5-6",
      requestedModel: "claude-sonnet-5-6",
      inputTokens: 1200,
      outputTokens: 300,
      costNanoUsd: 5_000_000,
    });

    const { result, queries } = await captureSql(() =>
      conversationUsage(db, ownerId, organization.id, { channelId: general.id, threadId: root.id }),
    );
    expect(result.tokens).toBe(1500);
    expect(result.inputTokens).toBe(1200);
    expect(result.outputTokens).toBe(300);
    expect(result.calls).toBe(1);
    // Must not invoke queryThreads' heavy CTEs (no missions/approvals/agent_runs lateral scans inside thread check).
    expect(queries.length).toBeLessThanOrEqual(6);
    expect(queries.some((q) => /\bmissions\b/i.test(q))).toBe(false);

    // Parity on channelId resolution even when caller passes a different channelId than the thread's channel.
    const resolvedFromThread = await conversationUsage(db, ownerId, organization.id, {
      channelId: priv.id,
      threadId: root.id,
    });
    expect(resolvedFromThread).toEqual(result);

    // Access and not-found parity with getThread:
    await expect(
      conversationUsage(db, memberId, organization.id, { channelId: priv.id, threadId: privRoot.id }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    await expect(getThread(db, memberId, organization.id, privRoot.id)).rejects.toBeInstanceOf(ForbiddenError);

    for (const badId of ["not-a-uuid", crypto.randomUUID(), deletedRoot.id, reply.id]) {
      await expect(
        conversationUsage(db, ownerId, organization.id, { channelId: general.id, threadId: badId }),
      ).rejects.toBeInstanceOf(NotFoundError);
      await expect(getThread(db, ownerId, organization.id, badId)).rejects.toBeInstanceOf(NotFoundError);
    }
  });
});

describe("Win 5: reindexOrg and PostgresSearchIndex upsert/delete batching", () => {
  test("batched upsert handles duplicates, soft-deleted channels, vectors, cross-org guard, and batched delete", async () => {
    td = await createTestDatabase();
    const ownerId = "u-search-owner";
    await td.db.insert(schema.users).values({ id: ownerId, name: "Owner", email: "search-owner@example.com" });
    const { organization, general } = await createOrganization(td.db, ownerId, { name: "Search Org" });
    const purgedChannel = await createChannel(td.db, ownerId, organization.id, { name: "gone" });
    await td.db.update(schema.channels).set({ deletedAt: new Date() }).where(eq(schema.channels.id, purgedChannel.id));

    const search = createPostgresSearchResolver(td.db);
    const index = await search.forOrg(organization.id);
    const now = new Date();
    const dupId = crypto.randomUUID();
    const liveMsgId = crypto.randomUUID();
    const purgedMsgId = crypto.randomUUID();
    const wikiId = crypto.randomUUID();
    const vec = Array.from({ length: 1024 }, (_, i) => (i === 0 ? 1 : 0));

    // Cross-org guard rejects before writing anything
    await expect(
      index.upsert([
        {
          orgId: crypto.randomUUID(),
          kind: "wiki",
          sourceId: crypto.randomUUID(),
          channelIds: [],
          title: "Foreign",
          body: "foreign body",
          createdAt: now,
        },
      ]),
    ).rejects.toThrow("another organization");

    // Mixed batch: duplicate sourceId (last wins), live message, purged-channel message (must be skipped), wiki doc with vector
    const upQ = await countQueries(() =>
      index.upsert([
        {
          orgId: organization.id,
          kind: "message",
          sourceId: dupId,
          channelIds: [general.id],
          body: "first version of duplicate",
          createdAt: now,
        },
        {
          orgId: organization.id,
          kind: "message",
          sourceId: dupId,
          channelIds: [general.id],
          body: "second version wins",
          createdAt: now,
        },
        {
          orgId: organization.id,
          kind: "message",
          sourceId: liveMsgId,
          channelIds: [general.id],
          body: "live channel alpha",
          createdAt: now,
        },
        {
          orgId: organization.id,
          kind: "message",
          sourceId: purgedMsgId,
          channelIds: [purgedChannel.id],
          body: "purged channel ghost",
          createdAt: now,
        },
        {
          orgId: organization.id,
          kind: "wiki",
          sourceId: wikiId,
          channelIds: [],
          title: "Architecture",
          keywords: "blueprint",
          body: "system architecture guide",
          embedding: vec,
          embeddingModel: "embed-test-1",
          createdAt: now,
        },
      ]),
    );
    expect(upQ.queries).toBe(1);

    const stored = await td.db
      .select()
      .from(schema.searchDocuments)
      .where(eq(schema.searchDocuments.orgId, organization.id));
    expect(stored.map((r) => r.sourceId).sort()).toEqual([dupId, liveMsgId, wikiId].sort());
    expect(stored.find((r) => r.sourceId === dupId)?.body).toBe("second version wins");
    expect(stored.find((r) => r.sourceId === purgedMsgId)).toBeUndefined();
    const wikiRow = stored.find((r) => r.sourceId === wikiId);
    expect(wikiRow?.title).toBe("Architecture\nblueprint");
    expect(wikiRow?.embeddingModel).toBe("embed-test-1");
    expect(wikiRow?.embedding?.[0]).toBe(1);

    // Batched delete across mixed kinds runs in 1 SQL query
    const delQ = await countQueries(() =>
      index.delete([
        { kind: "message", sourceId: dupId },
        { kind: "message", sourceId: liveMsgId },
        { kind: "wiki", sourceId: wikiId },
      ]),
    );
    expect(delQ.queries).toBe(1);
    const remaining = await td.db
      .select()
      .from(schema.searchDocuments)
      .where(eq(schema.searchDocuments.orgId, organization.id));
    expect(remaining).toHaveLength(0);
  });

  test("reindexOrg batches messages (including same-ms ties), context items, wiki, actions, and custom extraSources", async () => {
    td = await createTestDatabase();
    const ownerId = "u-reindex-owner";
    await td.db.insert(schema.users).values({ id: ownerId, name: "Owner", email: "reindex@example.com" });
    const { organization, general } = await createOrganization(td.db, ownerId, { name: "Reindex Org" });
    const pubsub = createMemoryPubSub();

    // 15 messages sharing the EXACT same createdAt millisecond + 1 deleted + 1 quiet notice
    const sameTs = new Date("2026-10-01T12:00:00.000Z");
    await td.db.insert(schema.messages).values([
      ...Array.from({ length: 15 }, (_, i) => ({
        orgId: organization.id,
        channelId: general.id,
        authorType: "person" as const,
        authorUserId: ownerId,
        body: `same-ms message ${i}`,
        createdAt: sameTs,
      })),
      {
        orgId: organization.id,
        channelId: general.id,
        authorType: "person" as const,
        authorUserId: ownerId,
        body: "deleted message",
        deletedAt: sameTs,
        createdAt: sameTs,
      },
      {
        orgId: organization.id,
        channelId: general.id,
        authorType: "agent" as const,
        body: "quiet internal notice",
        meta: { notice: { kind: "run_stopped" } },
        createdAt: sameTs,
      },
    ]);

    // 12 active context items + 1 archived + 1 superseded
    const activeCtx = Array.from({ length: 12 }, (_, i) => ({
      orgId: organization.id,
      kind: "fact" as const,
      scopeType: "org",
      subjectKey: `deploy how_to topic-${i}`,
      title: `Fact ${i}`,
      content: `Context body ${i}`,
      channelIds: [general.id],
      status: "active" as const,
    }));
    await td.db.insert(schema.contextItems).values([
      ...activeCtx,
      {
        orgId: organization.id,
        kind: "fact",
        scopeType: "org",
        subjectKey: "archived",
        title: "Archived",
        content: "should not index",
        channelIds: [general.id],
        status: "archived",
      },
      {
        orgId: organization.id,
        kind: "fact",
        scopeType: "org",
        subjectKey: "superseded",
        title: "Superseded",
        content: "should not index",
        channelIds: [general.id],
        status: "active",
        supersededBy: crypto.randomUUID(),
      },
    ]);

    // 10 wiki pages
    for (let i = 0; i < 10; i++) {
      await createWikiPage({ db: td.db, pubsub }, { type: "person", userId: ownerId }, organization.id, {
        title: `Doc ${i}`,
        body: `Wiki content ${i}`,
        folder: "Ops",
        tags: ["runbook"],
      });
    }

    const search = createPostgresSearchResolver(td.db);
    let embedCalls = 0;
    const gateway = {
      embed: async ({ texts }: { orgId: string; texts: string[] }) => {
        embedCalls++;
        return { model: "fake-m1", vectors: texts.map(() => null as unknown as number[]) };
      },
    };

    // Page size 6 forces multi-page cursor pagination over the 15 same-ms messages & 12 context items & 10 wiki pages
    const db = td.db;
    const { result: count, queries } = await countQueries(() =>
      reindexOrg({ db, search, gateway: gateway as never }, organization.id, {
        pageSize: 6,
        kinds: ["message", "context_item", "wiki"],
      }),
    );

    expect(count).toBe(15 + 12 + 10);
    // 3 pages of messages + 2 pages of context_items + 2 pages of wiki = 7 embed calls (not 37!)
    expect(embedCalls).toBe(7);
    // Bounded SQL: ~15 queries instead of ~90+ N+1 queries
    expect(queries).toBeLessThan(25);

    const indexed = await td.db
      .select()
      .from(schema.searchDocuments)
      .where(eq(schema.searchDocuments.orgId, organization.id));
    expect(indexed).toHaveLength(37);
    expect(indexed.filter((r) => r.kind === "message")).toHaveLength(15);
    expect(indexed.filter((r) => r.kind === "context_item")).toHaveLength(12);
    expect(indexed.filter((r) => r.kind === "wiki")).toHaveLength(10);
  });
});

describe("Win 6: doug-central portalAdjusting() status filter and O(P+F+N) Map grouping", () => {
  test("returns both adjust_requested and adjusting posts, excludes other statuses/archived/hidden, and filters in SQL", async () => {
    td = await createTestDatabase();
    const ownerId = "u-portal-owner";
    await td.db.insert(schema.users).values({ id: ownerId, name: "Owner", email: "portal-owner@example.com" });
    const { organization } = await createOrganization(td.db, ownerId, { name: "Portal Org" });

    // Seed client settings (one hidden client)
    await td.db.insert(schema.portalClientSettings).values([
      { orgId: organization.id, client: "acme", displayName: "Acme" },
      { orgId: organization.id, client: "hidden-co", displayName: "Hidden", hiddenAt: new Date() },
    ]);

    const posts = await td.db
      .insert(schema.portalPosts)
      .values([
        { orgId: organization.id, client: "acme", title: "Need tweaks", status: "adjust_requested", version: 2 },
        { orgId: organization.id, client: "acme", title: "Editing now", status: "adjusting", version: 1 },
        { orgId: organization.id, client: "hidden-co", title: "Hidden adjust", status: "adjusting", version: 1 },
        { orgId: organization.id, client: "acme", title: "Archived adjust", status: "adjusting", version: 1 },
        ...Array.from({ length: 20 }, (_, i) => ({
          orgId: organization.id,
          client: "acme",
          title: `Other ${i}`,
          status: (i % 2 === 0 ? "published" : "approved") as "published" | "approved",
          version: 1,
        })),
      ])
      .returning();

    const [p0, p1, , p3, p4] = posts;
    if (!p0 || !p1 || !p3 || !p4) throw new Error("portal posts missing");
    // Archive the 4th post ("Archived adjust")
    await td.db.insert(schema.portalPostArchive).values({
      orgId: organization.id,
      postId: p3.id,
      client: "acme",
      archivedBy: ownerId,
    });

    // Attach files (including old version and cover) and notes (including draft)
    await td.db.insert(schema.portalPostFiles).values([
      {
        orgId: organization.id,
        postId: p0.id,
        version: 1,
        position: 0,
        role: "media",
        name: "old.png",
        contentType: "image/png",
        size: 100,
        blobKey: "k/old",
      },
      {
        orgId: organization.id,
        postId: p0.id,
        version: 2,
        position: 0,
        role: "media",
        name: "v2.png",
        contentType: "image/png",
        size: 200,
        blobKey: "k/v2",
      },
      {
        orgId: organization.id,
        postId: p4.id,
        version: 1,
        position: 0,
        role: "media",
        name: "published.png",
        contentType: "image/png",
        size: 300,
        blobKey: "k/pub",
      },
    ]);
    await td.db.insert(schema.portalPostNotes).values([
      { orgId: organization.id, postId: p0.id, version: 2, text: "Change font", by: "Client", draft: false },
      { orgId: organization.id, postId: p0.id, version: 2, text: "Secret draft", by: "Client", draft: true },
      { orgId: organization.id, postId: p1.id, version: 1, text: "Fix crop", by: "Client", draft: false },
    ]);

    const fakeBlobs = { put: async () => {}, get: async () => null, delete: async () => {} };
    const portal = createEmbeddedApprovalPortal({
      db: td.db,
      orgId: organization.id,
      blobs: fakeBlobs as never,
      publicUrl: "http://localhost:3000",
      secret: "test-secret",
    });

    // Parity between filtered and unfiltered items()
    const allItems = await portal.items();
    const adjustingItems = await portal.items({ status: ["adjust_requested", "adjusting"] });
    const onlyAdjusting = await portal.items({ status: "adjusting" });
    const emptyFilter = await portal.items({ status: [] });

    expect(adjustingItems).toEqual(allItems.filter((i) => i.status === "adjust_requested" || i.status === "adjusting"));
    expect(onlyAdjusting).toEqual(allItems.filter((i) => i.status === "adjusting"));
    expect(emptyFilter).toEqual([]);
    expect(adjustingItems.find((i) => i.id === p0.id)?.files).toBe(1);
    expect(adjustingItems.find((i) => i.id === p0.id)?.lastNote?.text).toBe("Change font");
    expect(adjustingItems.find((i) => i.id === p0.id)?.clientNotes).toHaveLength(1);

    // FakeApprovalPortal also supports status filter
    const fakePortal = createFakeApprovalPortal({ items: allItems });
    expect(await fakePortal.items({ status: ["adjust_requested", "adjusting"] })).toEqual(adjustingItems);
    expect(await fakePortal.items({ status: "adjusting" })).toEqual(onlyAdjusting);

    // Overview SQL checks: portal_posts query filters by status in SQL, and only visible non-archived adjusting/adjust_requested show up
    const db = td.db;
    const { result: overview, queries } = await captureSql(() => getDougCentralOverview({ db, portal }, ownerId));
    const portalDecisions = overview.decisions.filter((d) => d.kind === "portal");
    expect(portalDecisions.map((d) => d.title).sort()).toEqual(["Editing now", "Need tweaks"]);
    const postSelect = queries.find((q) => /from "portal_posts"/i.test(q));
    expect(postSelect).toBeDefined();
    expect(postSelect).toMatch(/"status"\s+in/i);
  });
});

describe("Win 7: Wiki read projections and summaries version join", () => {
  test("listWikiVersions omits body/folder/tags from SQL projection and summaries uses JOIN instead of correlated subquery", async () => {
    td = await createTestDatabase();
    const ownerId = "u-wiki-owner";
    await td.db.insert(schema.users).values({ id: ownerId, name: "Owner", email: "wiki-owner@example.com" });
    const { organization } = await createOrganization(td.db, ownerId, { name: "Wiki Org" });
    const agent = await createAgent(
      td.db,
      ownerId,
      organization.id,
      {
        name: "Scribe",
        handle: "scribe",
        role: "docs",
        instructions: "write",
        model: "claude-sonnet-5-6",
      },
      { model: "claude-sonnet-5-6" },
    );
    const pubsub = createMemoryPubSub();

    const personPage = await createWikiPage(
      { db: td.db, pubsub },
      { type: "person", userId: ownerId },
      organization.id,
      { title: "Person Guide", body: "Initial body by person" },
    );
    const agentPage = await createWikiPage(
      { db: td.db, pubsub },
      { type: "agent", agentId: agent.id, requestedByUserId: ownerId },
      organization.id,
      { title: "Agent Guide", body: "Version 1 by agent" },
    );
    await updateWikiPage(
      { db: td.db, pubsub },
      { type: "agent", agentId: agent.id, requestedByUserId: ownerId },
      organization.id,
      agentPage.slug,
      { baseVersion: 1, body: "Version 2 by agent — large body ".repeat(200), note: "Refreshed section" },
    );

    const db = td.db;
    const { result: versions, queries: vQueries } = await captureSql(() =>
      listWikiVersions(db, { type: "person", userId: ownerId }, organization.id, agentPage.slug),
    );
    expect(versions).toHaveLength(2);
    expect(versions[0]).toMatchObject({
      version: 2,
      title: "Agent Guide",
      note: "Refreshed section",
      author: { type: "agent", id: agent.id, onBehalfOf: ownerId },
    });
    expect(versions[1]).toMatchObject({
      version: 1,
      title: "Agent Guide",
      author: { type: "agent", id: agent.id, onBehalfOf: ownerId },
    });
    const versionSelect = vQueries.find((q) => /from "wiki_page_versions"/i.test(q));
    expect(versionSelect).toBeDefined();
    expect(versionSelect).not.toMatch(/"body"/);
    expect(versionSelect).not.toMatch(/"folder"/);
    expect(versionSelect).not.toMatch(/"tags"/);

    // summaries() uses INNER JOIN on (page_id, version) — zero correlated subquery!
    const { result: pages, queries: sQueries } = await captureSql(() =>
      listWikiPages(db, { type: "person", userId: ownerId }, organization.id),
    );
    expect(pages).toHaveLength(2);
    const aSummary = pages.find((p) => p.id === agentPage.id);
    const pSummary = pages.find((p) => p.id === personPage.id);
    expect(aSummary?.updatedBy).toEqual({ type: "agent", id: agent.id, onBehalfOf: ownerId });
    expect(pSummary?.updatedBy).toEqual({ type: "person", id: ownerId, onBehalfOf: null });
    const joinQuery = sQueries.find((q) => /wiki_page_versions/i.test(q));
    expect(joinQuery).toBeDefined();
    expect(joinQuery).toMatch(/inner join "wiki_page_versions"/i);
    expect(joinQuery).not.toMatch(/select p\.version from wiki_pages/i);

    // When all returned pages are person-updated, wiki_page_versions is not queried at all!
    const { queries: personOnlyQueries } = await captureSql(() =>
      listWikiPages(db, { type: "person", userId: ownerId }, organization.id, { q: "Person Guide" }),
    );
    expect(personOnlyQueries.some((q) => /wiki_page_versions/i.test(q))).toBe(false);
  });
});

describe("Win 8: artifactPicture If-None-Match short-circuits before blob read", () => {
  test("matches strong, weak, list, and wildcard ETags with 0 blob reads while preserving auth and validation", async () => {
    td = await createTestDatabase();
    const ownerId = "u-pic-owner";
    const outsiderId = "u-pic-outsider";
    await td.db.insert(schema.users).values([
      { id: ownerId, name: "Owner", email: "pic-owner@example.com" },
      { id: outsiderId, name: "Outsider", email: "pic-outsider@example.com" },
    ]);
    const { organization, general } = await createOrganization(td.db, ownerId, { name: "Pic Org" });
    await joinOrganization(td.db, organization.id, outsiderId, "member");
    const priv = await createChannel(td.db, ownerId, organization.id, { name: "priv", visibility: "private" });

    const storeData = new Map<string, { body: Uint8Array; contentType: string }>();
    let blobReads = 0;
    const store = {
      put: async (key: string, body: Uint8Array, opts?: { contentType?: string }) => {
        storeData.set(key, { body, contentType: opts?.contentType ?? "application/octet-stream" });
      },
      get: async (key: string) => {
        blobReads++;
        return storeData.get(key) ?? null;
      },
      delete: async (key: string) => {
        storeData.delete(key);
      },
    };
    const deps = {
      db: td.db,
      blobs: {
        forConfig: async () => store,
        forOrg: async () => ({ store, storageConfigId: null, prefix: "" }),
      } as never,
      pubsub: createMemoryPubSub(),
    };

    const gif = await createFileArtifact(deps, { type: "person", userId: ownerId }, organization.id, {
      channelId: priv.id,
      title: "Anim",
      name: "anim.gif",
      contentType: "image/gif",
      bytes: GIF_1X1,
    });
    const txt = await createFileArtifact(deps, { type: "person", userId: ownerId }, organization.id, {
      channelId: general.id,
      title: "Notes",
      name: "notes.txt",
      contentType: "text/plain",
      bytes: new TextEncoder().encode("hello"),
    });

    const etag = artifactPictureEtag(gif.id, 1, "tile");
    expect(matchesIfNoneMatch(etag, etag)).toBe(true);
    expect(matchesIfNoneMatch(`W/${etag}`, etag)).toBe(true);
    expect(matchesIfNoneMatch(`"other", ${etag}`, etag)).toBe(true);
    expect(matchesIfNoneMatch("*", etag)).toBe(true);
    expect(matchesIfNoneMatch(`"${gif.id}-v2-tile"`, etag)).toBe(false);

    blobReads = 0;
    for (const header of [etag, `W/${etag}`, `"stale", ${etag}`, "*"]) {
      const hit = await artifactPicture(deps, ownerId, organization.id, gif.id, {
        size: "tile",
        ifNoneMatch: header,
      });
      expect(hit).toEqual({ notModified: true, version: 1, etag });
    }
    expect(blobReads).toBe(0);

    // Mismatched ETag reads blob and returns body
    const miss = await artifactPicture(deps, ownerId, organization.id, gif.id, {
      size: "tile",
      ifNoneMatch: `"${gif.id}-v99-tile"`,
    });
    expect(miss.notModified).toBe(false);
    if (!miss.notModified) {
      expect(miss.body).toEqual(GIF_1X1);
      expect(miss.etag).toBe(etag);
    }
    expect(blobReads).toBe(1);

    // Auth still enforced even with matching If-None-Match (private channel files are 404 to non-members)
    await expect(
      artifactPicture(deps, outsiderId, organization.id, gif.id, { size: "tile", ifNoneMatch: etag }),
    ).rejects.toBeInstanceOf(NotFoundError);

    // Non-raster validation still enforced even with wildcard If-None-Match
    await expect(
      artifactPicture(deps, ownerId, organization.id, txt.id, { size: "tile", ifNoneMatch: "*" }),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("Win 9: Bounded concurrent image prefetch produces byte-identical Office/Live exports", () => {
  test("writeDocx, writePptx, and slidesPdf produce deterministic byte-identical output and respect concurrency <= 12", async () => {
    const assetCount = 26;
    const assets = Array.from({ length: assetCount }, (_, i) => `a-${i}`);
    const payloadOf = (asset: string) => {
      if (asset === "a-5") return null; // missing asset
      const idx = Number(asset.slice(2));
      return { bytes: idx % 2 === 0 ? PNG_1X1 : PNG_BLUE_1X1, type: "image/png" };
    };

    let inFlight = 0;
    let maxInFlight = 0;
    const fetchedCounts = new Map<string, number>();
    const outOfOrderMedia = async (asset: string) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      fetchedCounts.set(asset, (fetchedCounts.get(asset) ?? 0) + 1);
      // Reverse delay so later assets finish BEFORE earlier assets
      const idx = Number(asset.slice(2));
      await Bun.sleep(((assetCount - idx) % 7) * 3 + 2);
      inFlight--;
      if (asset === "a-7") throw new Error("transient storage error");
      return payloadOf(asset);
    };
    const instantMedia = async (asset: string) => {
      if (asset === "a-7") throw new Error("transient storage error");
      return payloadOf(asset);
    };

    const blocks: DocBlock[] = [
      ...assets.slice(0, 18).map((asset, i): DocBlock => ({ type: "image", asset, alt: `Pic ${i}` })),
      {
        type: "blockquote",
        blocks: assets.slice(18).map((asset, i): DocBlock => ({ type: "image", asset, alt: `Quoted ${i}` })),
      },
      // Duplicate image reference must only be fetched once
      { type: "image", asset: "a-0", alt: "Duplicate of a-0" },
    ];

    const [docxFast, docxAsync] = await Promise.all([
      writeDocx(blocks, { title: "Determinism", media: instantMedia }),
      writeDocx(blocks, { title: "Determinism", media: outOfOrderMedia }),
    ]);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(EXPORT_MEDIA_CONCURRENCY);
    expect(fetchedCounts.get("a-0")).toBe(1);
    // Compare all ZIP entries except core.xml timestamp
    const stripCore = (buf: Uint8Array) =>
      new Map(
        readZip(buf, { maxFiles: 200, maxBytes: 10_000_000 })
          .filter((e) => e.path !== "docProps/core.xml")
          .map((e) => [e.path, e.data] as const),
      );
    expect(stripCore(docxAsync)).toEqual(stripCore(docxFast));

    const deck: DeckView = {
      theme: "sky",
      w: 1920,
      h: 1080,
      slides: [
        ...Array.from({ length: 5 }, (_, s) => ({
          id: `s-${s}`,
          index: s,
          layout: "blank" as const,
          notes: `Notes ${s}`,
          bg: { asset: assets[s * 4] ?? "a-0" },
          elements: [1, 2, 3].map((k) => ({
            id: `el-${s}-${k}`,
            type: "image" as const,
            x: k * 200,
            y: 100,
            w: 160,
            h: 120,
            z: String(k),
            asset: assets[s * 4 + k] ?? "a-0",
          })),
        })),
        // Hidden slide whose image is unique to the hidden slide
        {
          id: "s-hidden",
          index: 5,
          layout: "blank" as const,
          hidden: true,
          notes: "",
          elements: [
            {
              id: "el-hidden",
              type: "image" as const,
              x: 0,
              y: 0,
              w: 100,
              h: 100,
              z: "1",
              asset: "a-25",
            },
          ],
        },
      ],
    };

    maxInFlight = 0;
    fetchedCounts.clear();
    const [pptxFast, pptxAsync] = await Promise.all([writePptx(deck, instantMedia), writePptx(deck, outOfOrderMedia)]);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(EXPORT_MEDIA_CONCURRENCY);
    expect(stripCore(pptxAsync)).toEqual(stripCore(pptxFast));

    maxInFlight = 0;
    fetchedCounts.clear();
    const [pdfFast, pdfAsync] = await Promise.all([
      slidesPdf(deck, instantMedia, "Deck"),
      slidesPdf(deck, outOfOrderMedia, "Deck"),
    ]);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(EXPORT_MEDIA_CONCURRENCY);
    // Hidden slide asset must never be fetched for PDF
    expect(fetchedCounts.has("a-25")).toBe(false);
    // PDF output is 100% byte-for-byte identical
    expect(Buffer.compare(pdfAsync, pdfFast)).toBe(0);
  });

  test("documentPdf prefetches live assets concurrently with byte-identical output and respects extra overrides", async () => {
    td = await createTestDatabase();
    const ownerId = "u-docpdf-owner";
    await td.db.insert(schema.users).values({ id: ownerId, name: "Owner", email: "docpdf@example.com" });
    const { organization } = await createOrganization(td.db, ownerId, { name: "DocPdf Org" });
    const [art] = await td.db
      .insert(schema.artifacts)
      .values({
        orgId: organization.id,
        kind: "document",
        title: "Doc PDF",
        createdByType: "person",
        createdById: ownerId,
        updatedByType: "person",
        updatedById: ownerId,
      })
      .returning();
    if (!art) throw new Error("artifact missing");

    const assetRows = await td.db
      .insert(schema.liveAssets)
      .values(
        Array.from({ length: 16 }, (_, i) => ({
          orgId: organization.id,
          artifactId: art.id,
          contentType: "image/png",
          size: PNG_1X1.byteLength,
          blobKey: `live/${i}.png`,
          sha256: "0".repeat(64),
          source: "upload",
          createdByType: "person",
          createdById: ownerId,
        })),
      )
      .returning();

    const blocks: DocBlock[] = assetRows.map((r, i) => ({
      type: "image",
      asset: r.id,
      alt: `Live ${i}`,
    }));

    let inFlight = 0;
    let maxInFlight = 0;
    const asyncStore = {
      get: async (key: string) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const idx = Number(key.replace("live/", "").replace(".png", ""));
        await Bun.sleep(((16 - idx) % 6) * 4 + 2);
        inFlight--;
        return { body: idx % 2 === 0 ? PNG_1X1 : PNG_BLUE_1X1, contentType: "image/png" };
      },
    };
    const instantStore = {
      get: async (key: string) => {
        const idx = Number(key.replace("live/", "").replace(".png", ""));
        return { body: idx % 2 === 0 ? PNG_1X1 : PNG_BLUE_1X1, contentType: "image/png" };
      },
    };

    const [pdfInstant, pdfAsync] = await Promise.all([
      documentPdf(
        { db: td.db, blobs: { forConfig: async () => instantStore } as never } as never,
        { orgId: organization.id, id: art.id, title: "Doc PDF" },
        blocks,
      ),
      documentPdf(
        { db: td.db, blobs: { forConfig: async () => asyncStore } as never } as never,
        { orgId: organization.id, id: art.id, title: "Doc PDF" },
        blocks,
      ),
    ]);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(EXPORT_MEDIA_CONCURRENCY);
    expect(Buffer.compare(pdfAsync, pdfInstant)).toBe(0);
  });
});

// Keep registerDocumentBuilder / registerReindexSource unused-import clean if needed: verify custom extraSource batching too
test("Win 5 custom extraSource fallback batches into chunks instead of 1-by-1 embed calls", async () => {
  td = await createTestDatabase();
  const ownerId = "u-custom-src";
  await td.db.insert(schema.users).values({ id: ownerId, name: "Owner", email: "custom-src@example.com" });
  const { organization, general } = await createOrganization(td.db, ownerId, { name: "Custom Src Org" });

  // Register a test-only reindex source for 'issue' and restore afterwards so global registries stay clean.
  const prevBuilder = builders.get("issue");
  const prevExtra = extraSources.get("issue");
  const ids = Array.from({ length: 12 }, () => crypto.randomUUID());
  const now = new Date();
  registerDocumentBuilder("issue", async (_db, orgId, id) => ({
    orgId,
    kind: "issue",
    sourceId: id,
    channelIds: [general.id],
    title: `Task ${id}`,
    body: `Task body ${id}`,
    createdAt: now,
  }));
  registerReindexSource("issue", async () => ids);

  let embedCalls = 0;
  try {
    const search = createPostgresSearchResolver(td.db);
    const indexed = await reindexOrg(
      {
        db: td.db,
        search,
        gateway: {
          embed: async ({ texts }: { orgId: string; texts: string[] }) => {
            embedCalls++;
            return { model: "m", vectors: texts.map(() => null as unknown as number[]) };
          },
        } as never,
      },
      organization.id,
      { pageSize: 10, kinds: ["issue"] },
    );
    expect(indexed).toBe(12);
    // 12 items with pageSize 10 => 2 batched embed calls, NOT 12!
    expect(embedCalls).toBe(2);
  } finally {
    if (prevBuilder) builders.set("issue", prevBuilder);
    else builders.delete("issue");
    if (prevExtra) extraSources.set("issue", prevExtra);
    else extraSources.delete("issue");
  }
});
