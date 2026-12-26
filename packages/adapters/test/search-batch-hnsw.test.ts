import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type Database, eq, rowsOf, schema, sql } from "@dougbot/db";
import { createTestDatabase, statementsDuring } from "@dougbot/db/testing";
import type { PGlite } from "@electric-sql/pglite";
import { createPostgresSearchResolver, type SearchDocument } from "../src";

setDefaultTimeout(30_000);

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  const fn = close;
  close = undefined;
  await fn?.();
});

async function openDb() {
  const ctx = await createTestDatabase();
  close = ctx.close;
  return ctx;
}

async function seedOrgAndChannels(db: Database) {
  const [org] = await db.insert(schema.organizations).values({ name: "Acme" }).returning();
  if (!org) throw new Error("no org");
  const [otherOrg] = await db.insert(schema.organizations).values({ name: "Other" }).returning();
  if (!otherOrg) throw new Error("no other org");
  const [liveA] = await db.insert(schema.channels).values({ orgId: org.id, name: "general" }).returning();
  const [liveB] = await db.insert(schema.channels).values({ orgId: org.id, name: "ops" }).returning();
  const [deleted] = await db
    .insert(schema.channels)
    .values({ orgId: org.id, name: "deleted", deletedAt: new Date() })
    .returning();
  const [foreign] = await db.insert(schema.channels).values({ orgId: otherOrg.id, name: "foreign" }).returning();
  if (!liveA || !liveB || !deleted || !foreign) throw new Error("no channels");
  return { org, otherOrg, liveA, liveB, deleted, foreign };
}

function unitVec(seed: number): number[] {
  const v = Array.from({ length: 1024 }, (_, i) => Math.sin(seed * 0.13 + (i + 1) * 0.07));
  const norm = Math.hypot(...v) || 1;
  return v.map((x) => x / norm);
}

describe("batched search.upsert", () => {
  test("batches into one statement per chunk, handles empty/duplicate/cross-org/null channel/deleted channel/special chars/embeddings", async () => {
    const { db } = await openDb();
    const { org, otherOrg, liveA, liveB, deleted, foreign } = await seedOrgAndChannels(db);
    const index = await createPostgresSearchResolver(db).forOrg(org.id);

    // Empty upsert performs zero statements.
    const emptyStmts = await statementsDuring(() => index.upsert([]));
    expect(emptyStmts).toEqual([]);

    // Cross-org document throws before inserting any row in the batch.
    const validMsgId = crypto.randomUUID();
    await expect(
      index.upsert([
        {
          orgId: org.id,
          kind: "message",
          sourceId: validMsgId,
          channelIds: [liveA.id],
          body: "should not persist",
          createdAt: new Date("2026-01-01T00:00:00Z"),
        },
        {
          orgId: otherOrg.id,
          kind: "message",
          sourceId: crypto.randomUUID(),
          channelIds: [foreign.id],
          body: "wrong org",
          createdAt: new Date("2026-01-01T00:00:00Z"),
        },
      ]),
    ).rejects.toThrow("document belongs to another organization");
    expect(await db.select().from(schema.searchDocuments)).toEqual([]);

    // Mixed batch: live messages, deleted-channel message, foreign-channel message, null-channel message,
    // org-wide & multi-channel non-messages, duplicates (last write wins), special chars, and embeddings.
    const liveMsgId = crypto.randomUUID();
    const deletedMsgId = crypto.randomUUID();
    const foreignMsgId = crypto.randomUUID();
    const missingChannelMsgId = crypto.randomUUID();
    const orgWideCtxId = crypto.randomUUID();
    const multiChanCtxId = crypto.randomUUID();
    const specialWikiId = crypto.randomUUID();
    const embeddedVec = unitVec(7);

    const trickyTitle = `Quote "here" \\ slash, {braces} & 'single'`;
    const trickyBody = `NULL\nline 2 with "quotes", \\backslash\\, {curls}, and rocket 🚀`;

    const mixedBatch: SearchDocument[] = [
      // First version of liveMsgId — should be superseded by duplicate later in the same batch.
      {
        orgId: org.id,
        kind: "message",
        sourceId: liveMsgId,
        channelIds: [liveA.id],
        body: "stale version",
        createdAt: new Date("2026-01-01T00:00:00Z"),
      },
      {
        orgId: org.id,
        kind: "message",
        sourceId: deletedMsgId,
        channelIds: [deleted.id],
        body: "deleted channel message must be skipped",
        createdAt: new Date("2026-01-02T00:00:00Z"),
      },
      {
        orgId: org.id,
        kind: "message",
        sourceId: foreignMsgId,
        channelIds: [foreign.id],
        body: "foreign channel message must be skipped",
        createdAt: new Date("2026-01-02T00:00:00Z"),
      },
      {
        orgId: org.id,
        kind: "message",
        sourceId: missingChannelMsgId,
        channelIds: [],
        body: "null channel message must be skipped",
        createdAt: new Date("2026-01-02T00:00:00Z"),
      },
      {
        orgId: org.id,
        kind: "context_item",
        sourceId: orgWideCtxId,
        channelIds: [],
        title: "Org Fact",
        keywords: "deploy staging",
        body: "Org-wide memory with vector",
        embedding: embeddedVec,
        embeddingModel: "test-embed-v1",
        createdAt: new Date("2026-01-03T00:00:00Z"),
      },
      {
        orgId: org.id,
        kind: "context_item",
        sourceId: multiChanCtxId,
        channelIds: [liveA.id, liveB.id],
        title: "",
        body: "NULL",
        embedding: null,
        embeddingModel: "should-become-null",
        createdAt: new Date("2026-01-04T00:00:00Z"),
      },
      {
        orgId: org.id,
        kind: "wiki",
        sourceId: specialWikiId,
        channelIds: [],
        title: trickyTitle,
        body: trickyBody,
        createdAt: new Date("2026-01-05T00:00:00Z"),
      },
      // Duplicate liveMsgId: last write wins.
      {
        orgId: org.id,
        kind: "message",
        sourceId: liveMsgId,
        channelIds: [liveA.id],
        body: "fresh message body",
        createdAt: new Date("2026-01-06T00:00:00Z"),
      },
    ];

    const stmts = await statementsDuring(() => index.upsert(mixedBatch));
    expect(stmts).toHaveLength(1);

    const rows = await db.select().from(schema.searchDocuments).where(eq(schema.searchDocuments.orgId, org.id));
    const bySource = new Map(rows.map((r) => [r.sourceId, r]));

    expect([...bySource.keys()].sort()).toEqual([liveMsgId, orgWideCtxId, multiChanCtxId, specialWikiId].sort());
    expect(bySource.get(liveMsgId)?.body).toBe("fresh message body");
    expect(bySource.get(liveMsgId)?.channelIds).toEqual([liveA.id]);
    expect(bySource.get(liveMsgId)?.embedding).toBeNull();

    expect(bySource.get(orgWideCtxId)?.channelIds).toEqual([]);
    expect(bySource.get(orgWideCtxId)?.title).toBe("Org Fact\ndeploy staging");
    expect(bySource.get(orgWideCtxId)?.embeddingModel).toBe("test-embed-v1");
    expect(bySource.get(orgWideCtxId)?.embedding).toHaveLength(1024);

    // Literal "NULL" string stays a string, empty title stays "", null embedding clears embedding_model.
    expect(bySource.get(multiChanCtxId)?.channelIds).toEqual([liveA.id, liveB.id]);
    expect(bySource.get(multiChanCtxId)?.title).toBe("");
    expect(bySource.get(multiChanCtxId)?.body).toBe("NULL");
    expect(bySource.get(multiChanCtxId)?.embedding).toBeNull();
    expect(bySource.get(multiChanCtxId)?.embeddingModel).toBeNull();

    // Special characters round-trip verbatim.
    expect(bySource.get(specialWikiId)?.title).toBe(trickyTitle);
    expect(bySource.get(specialWikiId)?.body).toBe(trickyBody);

    // Keywords match in search while stripped from SearchHit.title, and vector search finds the embedded doc.
    const kwHits = await index.query({ text: "staging", visibleChannelIds: [liveA.id] });
    expect(kwHits.map((h) => ({ id: h.sourceId, title: h.title }))).toEqual([{ id: orgWideCtxId, title: "Org Fact" }]);

    const vecHits = await index.query({
      text: "",
      embedding: embeddedVec,
      embeddingModel: "test-embed-v1",
      visibleChannelIds: [liveA.id],
    });
    expect(vecHits.map((h) => h.sourceId)).toEqual([orgWideCtxId]);

    // Re-upserting an existing row updates it in place via ON CONFLICT DO UPDATE.
    await index.upsert([
      {
        orgId: org.id,
        kind: "wiki",
        sourceId: specialWikiId,
        channelIds: [liveB.id],
        title: "Updated title",
        body: "Updated body",
        createdAt: new Date("2026-01-07T00:00:00Z"),
      },
    ]);
    const [updated] = await db
      .select()
      .from(schema.searchDocuments)
      .where(eq(schema.searchDocuments.sourceId, specialWikiId));
    expect(updated?.title).toBe("Updated title");
    expect(updated?.body).toBe("Updated body");
    expect(updated?.channelIds).toEqual([liveB.id]);
  });

  test("chunks large batches (>200 docs) cleanly into minimal SQL statements", async () => {
    const { db } = await openDb();
    const { org, liveA } = await seedOrgAndChannels(db);
    const index = await createPostgresSearchResolver(db).forOrg(org.id);

    const docs: SearchDocument[] = Array.from({ length: 205 }, (_, i) => ({
      orgId: org.id,
      kind: "message",
      sourceId: crypto.randomUUID(),
      channelIds: [liveA.id],
      body: `batch message ${i}`,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)),
    }));

    const stmts = await statementsDuring(() => index.upsert(docs));
    expect(stmts).toHaveLength(2);
    const count = rowsOf<{ n: number }>(await db.execute(sql`select count(*)::int as n from search_documents`))[0]?.n;
    expect(count).toBe(205);
  });
});

describe("pgvector HNSW random_page_cost=1.1", () => {
  async function explainVector(pglite: PGlite, rpc: string, queryVec: string, orgId: string, visible: string[]) {
    await pglite.query("BEGIN");
    await pglite.query(
      "select set_config('hnsw.iterative_scan', 'relaxed_order', true), set_config('hnsw.ef_search', '100', true), set_config('random_page_cost', $1, true)",
      [rpc],
    );
    const res = await pglite.query<{ "QUERY PLAN": string }>(
      `EXPLAIN (ANALYZE, BUFFERS)
       with nearest as materialized (
         select id, embedding <=> $1::vector as distance from search_documents
         where org_id = $2::uuid and (channel_ids <@ $3::uuid[]) and kind = 'context_item'
           and embedding is not null and embedding_model = 'embed-v1'
         order by distance limit 50
       ) select id from nearest where distance < 0.75 order by distance + 0`,
      [queryVec, orgId, visible],
    );
    await pglite.query("COMMIT");
    const lines = res.rows.map((r) => r["QUERY PLAN"]);
    const buffers = lines.find((l) => l.trim().startsWith("Buffers:")) ?? "";
    const sharedHit = Number(buffers.match(/shared hit=(\d+)/)?.[1] ?? 0);
    const sharedRead = Number(buffers.match(/read=(\d+)/)?.[1] ?? 0);
    return {
      plan: lines.join("\n"),
      totalBuffers: sharedHit + sharedRead,
    };
  }

  test("switches 10k-row vector search from Seq Scan to HNSW Index Scan with no tiny-table or small-org regression and no session GUC leak", async () => {
    const { db, pglite } = await openDb();
    if (!pglite) throw new Error("needs PGlite");

    const [bigOrg] = await db.insert(schema.organizations).values({ name: "Big Org" }).returning();
    const [smallOrg] = await db.insert(schema.organizations).values({ name: "Small Org" }).returning();
    if (!bigOrg || !smallOrg) throw new Error("no orgs");
    const bigChannels: string[] = [];
    for (let i = 0; i < 4; i++) {
      const [c] = await db
        .insert(schema.channels)
        .values({ orgId: bigOrg.id, name: `c${i}` })
        .returning();
      if (!c) throw new Error("no channel");
      bigChannels.push(c.id);
    }
    const [smallCh] = await db.insert(schema.channels).values({ orgId: smallOrg.id, name: "small" }).returning();
    if (!smallCh) throw new Error("no small channel");

    const queryVecArr = unitVec(10);
    const queryVecSql = `[${queryVecArr.map((x) => x.toFixed(6)).join(",")}]`;

    // Phase 1: Tiny table (50 rows) — verify 0 regressions and clean search hits.
    await db.execute(sql`
      insert into search_documents (org_id, kind, source_id, channel_ids, title, body, embedding, embedding_model, source_created_at)
      select
        ${bigOrg.id}::uuid,
        'context_item',
        gen_random_uuid(),
        array[${bigChannels[0]}::uuid],
        'Doc ' || g,
        repeat('deploy production staging pipeline checklist ', 4) || g,
        (select array_agg(sin((g * 0.13 + d * 0.07))::float4)::vector(1024) from generate_series(1, 1024) d),
        'embed-v1',
        now() - (g || ' minutes')::interval
      from generate_series(1, 50) g
    `);
    await db.execute(sql`ANALYZE search_documents`);
    const tinyBefore = await explainVector(pglite, "4", queryVecSql, bigOrg.id, [bigChannels[0] as string]);
    const tinyAfter = await explainVector(pglite, "1.1", queryVecSql, bigOrg.id, [bigChannels[0] as string]);
    expect(tinyAfter.totalBuffers).toBeLessThanOrEqual(tinyBefore.totalBuffers + 5);

    // Transaction-local set_config in search.query must not leak random_page_cost into the session.
    const rpcBefore = (await pglite.query<{ v: string }>("select current_setting('random_page_cost') as v")).rows[0]?.v;
    const bigIndex = await createPostgresSearchResolver(db).forOrg(bigOrg.id);
    const tinyHits = await bigIndex.query({
      text: "",
      embedding: queryVecArr,
      embeddingModel: "embed-v1",
      visibleChannelIds: [bigChannels[0] as string],
      kinds: ["context_item"],
    });
    expect(tinyHits.length).toBeGreaterThan(0);
    const rpcAfter = (await pglite.query<{ v: string }>("select current_setting('random_page_cost') as v")).rows[0]?.v;
    expect(rpcAfter).toBe(rpcBefore);

    // Phase 2: 10,000 rows (9,950 in bigOrg across 4 channels + 50 in smallOrg).
    await db.execute(sql`DROP INDEX search_documents_embedding_idx`);
    await db.execute(sql`
      insert into search_documents (org_id, kind, source_id, channel_ids, title, body, embedding, embedding_model, source_created_at)
      select
        case when g <= 9950 then ${bigOrg.id}::uuid else ${smallOrg.id}::uuid end,
        'context_item',
        gen_random_uuid(),
        case when g <= 9950 then array[(${`{${bigChannels.join(",")}}`}::uuid[])[1 + (g % 4)]] else array[${smallCh.id}::uuid] end,
        'Memory ' || g,
        repeat('deploy production staging pipeline checklist kubernetes docker ', 4) || g,
        (select array_agg(sin((g * 0.13 + d * 0.07))::float4)::vector(1024) from generate_series(1, 1024) d),
        'embed-v1',
        now() - (g || ' minutes')::interval
      from generate_series(51, 10000) g
    `);
    await db.execute(
      sql`CREATE INDEX search_documents_embedding_idx ON search_documents USING hnsw (embedding vector_cosine_ops)`,
    );
    await db.execute(sql`ANALYZE search_documents`);

    // 50% channel visibility on bigOrg: default rpc=4 falls back to Seq Scan; rpc=1.1 selects HNSW Index Scan.
    const bigBefore = await explainVector(pglite, "4", queryVecSql, bigOrg.id, bigChannels.slice(0, 2));
    const bigAfter = await explainVector(pglite, "1.1", queryVecSql, bigOrg.id, bigChannels.slice(0, 2));
    expect(bigBefore.plan).toContain("Seq Scan on search_documents");
    expect(bigAfter.plan).toContain("Index Scan using search_documents_embedding_idx");
    expect(bigAfter.totalBuffers).toBeLessThan(bigBefore.totalBuffers / 10);

    // Small org (50 rows) inside the same 10k multi-tenant DB keeps B-tree scan with zero regression.
    const smallBefore = await explainVector(pglite, "4", queryVecSql, smallOrg.id, [smallCh.id]);
    const smallAfter = await explainVector(pglite, "1.1", queryVecSql, smallOrg.id, [smallCh.id]);
    expect(smallAfter.plan).not.toContain("Seq Scan on search_documents");
    expect(smallAfter.totalBuffers).toBeLessThanOrEqual(smallBefore.totalBuffers + 5);

    // End-to-end query on the 10k table returns top semantic matches cleanly.
    const bigHits = await bigIndex.query({
      text: "",
      embedding: queryVecArr,
      embeddingModel: "embed-v1",
      visibleChannelIds: bigChannels.slice(0, 2),
      kinds: ["context_item"],
      limit: 10,
    });
    expect(bigHits).toHaveLength(10);
  });
});
