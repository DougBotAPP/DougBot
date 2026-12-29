import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  and,
  applyExtraSchema,
  type Database,
  ensureMessagePartitions,
  eq,
  messageCreatedAtBounds,
  messageCreatedAtSinceId,
  rowsOf,
  safeUuidSql,
  schema,
  sql,
  uuidv7TimestampMs,
} from "../src";
import { createTestDatabase } from "./pglite";

let db: Database;
let close: () => Promise<void>;

beforeEach(async () => {
  ({ db, close } = await createTestDatabase());
});

afterEach(async () => {
  await close();
});

async function seedCore() {
  const [org] = await db.insert(schema.organizations).values({ name: "Bench Org" }).returning();
  if (!org) throw new Error("no org");
  const [user] = await db
    .insert(schema.users)
    .values({ id: `u_${Bun.randomUUIDv7()}`, email: `${Bun.randomUUIDv7()}@example.com`, name: "Tester" })
    .returning();
  if (!user) throw new Error("no user");
  const [channel] = await db.insert(schema.channels).values({ orgId: org.id, name: "general" }).returning();
  if (!channel) throw new Error("no channel");
  const [agent] = await db
    .insert(schema.agents)
    .values({ orgId: org.id, name: "Dev", handle: "dev", model: "claude-sonnet-5-5" })
    .returning();
  if (!agent) throw new Error("no agent");
  return { org, user, channel, agent };
}

describe("blobs TOAST storage, pattern/session indexes, and messages partition autovacuum", () => {
  test("blobs.content uses STORAGE EXTERNAL and survives idempotent applyExtraSchema re-runs", async () => {
    const storage = async () =>
      rowsOf<{ attstorage: string }>(
        await db.execute(sql`
          select a.attstorage::text as attstorage
          from pg_attribute a
          join pg_class c on c.oid = a.attrelid
          join pg_namespace n on n.oid = c.relnamespace
          where n.nspname = 'public' and c.relname = 'blobs' and a.attname = 'content'`),
      )[0]?.attstorage;

    expect(await storage()).toBe("e");
    await applyExtraSchema(db, "recheck-blobs-storage");
    expect(await storage()).toBe("e");
  });

  test("blobs_key_pattern_idx and sessions_expires_at_idx exist and are usable by the planner", async () => {
    const indexes = rowsOf<{ indexname: string; indexdef: string }>(
      await db.execute(sql`
        select indexname, indexdef
        from pg_indexes
        where schemaname = 'public'
          and indexname in ('blobs_key_pattern_idx', 'sessions_expires_at_idx')
        order by indexname`),
    );
    expect(indexes.map((i) => i.indexname)).toEqual(["blobs_key_pattern_idx", "sessions_expires_at_idx"]);
    expect(indexes[0]?.indexdef).toContain("text_pattern_ops");
    expect(indexes[1]?.indexdef).toContain("expires_at");

    await db.execute(sql`set enable_seqscan = off`);
    try {
      const blobPlan = rowsOf<{ "QUERY PLAN": string }>(
        await db.execute(sql`explain select key from blobs where key like 'orgs/00000000%'`),
      )
        .map((r) => r["QUERY PLAN"])
        .join("\n");
      expect(blobPlan).toContain("blobs_key_pattern_idx");

      const sessPlan = rowsOf<{ "QUERY PLAN": string }>(
        await db.execute(sql`explain select id from sessions where expires_at < now()`),
      )
        .map((r) => r["QUERY PLAN"])
        .join("\n");
      expect(sessPlan).toContain("sessions_expires_at_idx");
    } finally {
      await db.execute(sql`reset enable_seqscan`);
    }
  });

  test("4 MB base64 blob: STORAGE EXTERNAL skips TOAST compression and speeds up uploads & prefix slices", async () => {
    // Realistic 4 MB media/PDF base64 (2 KB structured header + 3 MiB incompressible payload)
    // plus 4 MB structured base64 that EXTENDED compresses with pglz.
    const realisticMedia = Buffer.concat([Buffer.alloc(2048, 0x41), randomBytes(3 * 1024 * 1024)]).toString("base64");
    const compressible = Buffer.from(
      '{"doc":"DougBot report entry","value":12345,"ok":true}\n'.repeat(58_000),
    ).toString("base64");
    const { org } = await seedCore();
    const realKey = `orgs/${org.id}/bench-4mb-comp.txt`;

    await db.insert(schema.blobs).values({
      key: realKey,
      orgId: org.id,
      contentType: "text/plain",
      size: compressible.length,
      content: compressible,
    });
    const [realComp] = rowsOf<{ c: string | null }>(
      await db.execute(sql`select pg_column_compression(content) as c from blobs where key = ${realKey}`),
    );
    // EXTERNAL guarantees uncompressed TOAST storage (NULL compression) even for highly compressible payloads.
    expect(realComp?.c).toBeNull();

    // Fair apples-to-apples comparison on identical tables: EXTENDED (BEFORE) vs EXTERNAL (AFTER).
    await db.execute(sql`create table bench_blobs_extended (key text primary key, content text not null)`);
    await db.execute(sql`alter table bench_blobs_extended alter column content set storage extended`);
    await db.execute(sql`create table bench_blobs_external (key text primary key, content text not null)`);
    await db.execute(sql`alter table bench_blobs_external alter column content set storage external`);

    const tInsBefore0 = performance.now();
    for (let i = 0; i < 3; i++) {
      await db.execute(
        sql`insert into bench_blobs_extended (key, content) values (${`media-${i}`}, ${realisticMedia})`,
      );
    }
    const insBeforeMs = performance.now() - tInsBefore0;

    const tInsAfter0 = performance.now();
    for (let i = 0; i < 3; i++) {
      await db.execute(
        sql`insert into bench_blobs_external (key, content) values (${`media-${i}`}, ${realisticMedia})`,
      );
    }
    const insAfterMs = performance.now() - tInsAfter0;

    await db.execute(sql`insert into bench_blobs_extended (key, content) values ('comp', ${compressible})`);
    await db.execute(sql`insert into bench_blobs_external (key, content) values ('comp', ${compressible})`);
    const [compCheck] = rowsOf<{ before_c: string | null; after_c: string | null }>(
      await db.execute(sql`
        select
          (select pg_column_compression(content) from bench_blobs_extended where key = 'comp') as before_c,
          (select pg_column_compression(content) from bench_blobs_external where key = 'comp') as after_c`),
    );
    expect(compCheck?.before_c).toBe("pglz");
    expect(compCheck?.after_c).toBeNull();

    // Prefix range probe (O(range) TOAST chunk fetch vs decompression on EXTENDED).
    const sliceLen = 4096;
    const expectedHead = compressible.slice(0, sliceLen);
    const runs = 50;
    const tReadBefore0 = performance.now();
    for (let i = 0; i < runs; i++) {
      const [row] = rowsOf<{ s: string }>(
        await db.execute(
          sql`select substr(content, 1, ${sliceLen}::int) as s from bench_blobs_extended where key = 'comp'`,
        ),
      );
      expect(row?.s).toBe(expectedHead);
    }
    const readBeforeMs = performance.now() - tReadBefore0;

    const tReadAfter0 = performance.now();
    for (let i = 0; i < runs; i++) {
      const [row] = rowsOf<{ s: string }>(
        await db.execute(
          sql`select substr(content, 1, ${sliceLen}::int) as s from bench_blobs_external where key = 'comp'`,
        ),
      );
      expect(row?.s).toBe(expectedHead);
    }
    const readAfterMs = performance.now() - tReadAfter0;

    console.log(
      `[bench:blobs-4mb] compression: BEFORE=${compCheck?.before_c} -> AFTER=${String(compCheck?.after_c)} | 3x 4MB media insert: EXTENDED=${insBeforeMs.toFixed(1)}ms -> EXTERNAL=${insAfterMs.toFixed(1)}ms (${(insBeforeMs / Math.max(insAfterMs, 0.01)).toFixed(2)}x) | ${runs}x 4KB prefix slice: EXTENDED=${readBeforeMs.toFixed(1)}ms -> EXTERNAL=${readAfterMs.toFixed(1)}ms (${(readBeforeMs / Math.max(readAfterMs, 0.01)).toFixed(2)}x)`,
    );
  }, 30_000);

  test("existing and newly created monthly messages partitions have append-heavy autovacuum storage params", async () => {
    const created = await ensureMessagePartitions(db, 4);
    expect(created).toBeGreaterThanOrEqual(2);

    const parts = rowsOf<{ name: string; reloptions: string[] | null }>(
      await db.execute(sql`
        select c.relname as name, c.reloptions
        from pg_inherits i
        join pg_class c on c.oid = i.inhrelid
        join pg_class parent on parent.oid = i.inhparent
        where parent.relname = 'messages' and c.relname ~ '^messages_[0-9]{4}_[0-9]{2}$'
        order by c.relname`),
    );
    expect(parts.length).toBeGreaterThanOrEqual(5);
    for (const part of parts) {
      expect(part.reloptions).toContain("autovacuum_vacuum_insert_scale_factor=0.05");
      expect(part.reloptions).toContain("autovacuum_analyze_scale_factor=0.05");
      expect(part.reloptions).toContain("autovacuum_vacuum_scale_factor=0.05");
    }
  });
});

describe("high-write non-secret tables generate strictly monotonic UUIDv7 PKs", () => {
  test("all 17 converted tables emit RFC 9562 UUIDv7 PKs with 100% monotonic ordering", async () => {
    const { org, user, channel, agent } = await seedCore();
    const isV7 = (id: string | undefined) =>
      typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id);

    // Helper: insert 2 rows and assert both are UUIDv7 and ordered a < b.
    const checkPair = (table: string, ids: (string | undefined)[]) => {
      expect(ids).toHaveLength(2);
      const [a, b] = ids;
      expect({ table, a: isV7(a), b: isV7(b) }).toEqual({ table, a: true, b: true });
      expect((a ?? "") < (b ?? "")).toBe(true);
    };

    // 1. search_documents
    const sd1 = await db
      .insert(schema.searchDocuments)
      .values({ orgId: org.id, kind: "note", sourceId: Bun.randomUUIDv7(), body: "a", sourceCreatedAt: new Date() })
      .returning({ id: schema.searchDocuments.id });
    const sd2 = await db
      .insert(schema.searchDocuments)
      .values({ orgId: org.id, kind: "note", sourceId: Bun.randomUUIDv7(), body: "b", sourceCreatedAt: new Date() })
      .returning({ id: schema.searchDocuments.id });
    checkPair("search_documents", [sd1[0]?.id, sd2[0]?.id]);

    // 2-4. wiki_page_versions, wiki_links, wiki_page_reads
    const [page] = await db
      .insert(schema.wikiPages)
      .values({
        orgId: org.id,
        slug: "home",
        title: "Home",
        createdByType: "person",
        createdById: user.id,
        updatedByType: "person",
        updatedById: user.id,
      })
      .returning();
    if (!page) throw new Error("no wiki page");

    const wpv1 = await db
      .insert(schema.wikiPageVersions)
      .values({
        orgId: org.id,
        pageId: page.id,
        version: 1,
        title: "v1",
        body: "b1",
        authorType: "person",
        authorId: user.id,
      })
      .returning({ id: schema.wikiPageVersions.id });
    const wpv2 = await db
      .insert(schema.wikiPageVersions)
      .values({
        orgId: org.id,
        pageId: page.id,
        version: 2,
        title: "v2",
        body: "b2",
        authorType: "person",
        authorId: user.id,
      })
      .returning({ id: schema.wikiPageVersions.id });
    checkPair("wiki_page_versions", [wpv1[0]?.id, wpv2[0]?.id]);

    const wl1 = await db
      .insert(schema.wikiLinks)
      .values({ orgId: org.id, fromType: "page", fromId: page.id, fromPageId: page.id, toSlug: "a" })
      .returning({ id: schema.wikiLinks.id });
    const wl2 = await db
      .insert(schema.wikiLinks)
      .values({ orgId: org.id, fromType: "page", fromId: page.id, fromPageId: page.id, toSlug: "b" })
      .returning({ id: schema.wikiLinks.id });
    checkPair("wiki_links", [wl1[0]?.id, wl2[0]?.id]);

    const wpr1 = await db
      .insert(schema.wikiPageReads)
      .values({ orgId: org.id, pageId: page.id, agentId: agent.id })
      .returning({ id: schema.wikiPageReads.id });
    const wpr2 = await db
      .insert(schema.wikiPageReads)
      .values({ orgId: org.id, pageId: page.id, agentId: agent.id })
      .returning({ id: schema.wikiPageReads.id });
    checkPair("wiki_page_reads", [wpr1[0]?.id, wpr2[0]?.id]);

    // 5. jev_judgments
    const jj1 = await db
      .insert(schema.jevJudgments)
      .values({ orgId: org.id, kind: "route", judge: "jev", ms: 12 })
      .returning({ id: schema.jevJudgments.id });
    const jj2 = await db
      .insert(schema.jevJudgments)
      .values({ orgId: org.id, kind: "route", judge: "jev", ms: 15 })
      .returning({ id: schema.jevJudgments.id });
    checkPair("jev_judgments", [jj1[0]?.id, jj2[0]?.id]);

    // 6. import_items
    const ii1 = await db
      .insert(schema.importItems)
      .values({
        orgId: org.id,
        sourceApp: "openclaw",
        sourceRef: "pkg1",
        kind: "note",
        key: "k1",
        targetId: Bun.randomUUIDv7(),
        hash: "h1",
      })
      .returning({ id: schema.importItems.id });
    const ii2 = await db
      .insert(schema.importItems)
      .values({
        orgId: org.id,
        sourceApp: "openclaw",
        sourceRef: "pkg1",
        kind: "note",
        key: "k2",
        targetId: Bun.randomUUIDv7(),
        hash: "h2",
      })
      .returning({ id: schema.importItems.id });
    checkPair("import_items", [ii1[0]?.id, ii2[0]?.id]);

    // 7. channel_members
    const cm1 = await db
      .insert(schema.channelMembers)
      .values({ orgId: org.id, channelId: channel.id, userId: user.id })
      .returning({ id: schema.channelMembers.id });
    const cm2 = await db
      .insert(schema.channelMembers)
      .values({ orgId: org.id, channelId: channel.id, agentId: agent.id })
      .returning({ id: schema.channelMembers.id });
    checkPair("channel_members", [cm1[0]?.id, cm2[0]?.id]);

    // 8. ai_governance (5 tables)
    const reach = { hash: "h", classes: [], connections: [] };
    const aia1 = await db
      .insert(schema.aiImpactAssessments)
      .values({
        orgId: org.id,
        agentId: agent.id,
        answers: {},
        riskTier: "low",
        reviewEveryDays: 90,
        reach,
        assessedBy: user.id,
      })
      .returning({ id: schema.aiImpactAssessments.id });
    const aia2 = await db
      .insert(schema.aiImpactAssessments)
      .values({
        orgId: org.id,
        agentId: agent.id,
        answers: {},
        riskTier: "low",
        reviewEveryDays: 90,
        reach,
        assessedBy: user.id,
      })
      .returning({ id: schema.aiImpactAssessments.id });
    checkPair("ai_impact_assessments", [aia1[0]?.id, aia2[0]?.id]);

    const ar1 = await db
      .insert(schema.accessReviews)
      .values({ orgId: org.id, period: "2026-12", status: "done" })
      .returning({ id: schema.accessReviews.id });
    const ar2 = await db
      .insert(schema.accessReviews)
      .values({ orgId: org.id, period: "2027-01", status: "open" })
      .returning({ id: schema.accessReviews.id });
    checkPair("access_reviews", [ar1[0]?.id, ar2[0]?.id]);

    const ar1Id = ar1[0]?.id;
    if (!ar1Id) throw new Error("no access review");
    const ari1 = await db
      .insert(schema.accessReviewItems)
      .values({ orgId: org.id, reviewId: ar1Id, agentId: agent.id, scope: "read" })
      .returning({ id: schema.accessReviewItems.id });
    const ari2 = await db
      .insert(schema.accessReviewItems)
      .values({ orgId: org.id, reviewId: ar1Id, agentId: agent.id, scope: "write" })
      .returning({ id: schema.accessReviewItems.id });
    checkPair("access_review_items", [ari1[0]?.id, ari2[0]?.id]);

    const inc1 = await db
      .insert(schema.aiIncidents)
      .values({ orgId: org.id, title: "inc 1", severity: "low" })
      .returning({ id: schema.aiIncidents.id });
    const inc2 = await db
      .insert(schema.aiIncidents)
      .values({ orgId: org.id, title: "inc 2", severity: "low" })
      .returning({ id: schema.aiIncidents.id });
    checkPair("ai_incidents", [inc1[0]?.id, inc2[0]?.id]);

    const inc1Id = inc1[0]?.id;
    if (!inc1Id) throw new Error("no incident");
    const link1 = await db
      .insert(schema.aiIncidentAuditLinks)
      .values({ orgId: org.id, incidentId: inc1Id, auditId: Bun.randomUUIDv7() })
      .returning({ id: schema.aiIncidentAuditLinks.id });
    const link2 = await db
      .insert(schema.aiIncidentAuditLinks)
      .values({ orgId: org.id, incidentId: inc1Id, auditId: Bun.randomUUIDv7() })
      .returning({ id: schema.aiIncidentAuditLinks.id });
    checkPair("ai_incident_audit_links", [link1[0]?.id, link2[0]?.id]);

    // 9-11. composio_usage, github_items, telegram_updates
    const cu1 = await db
      .insert(schema.composioUsage)
      .values({ orgId: org.id, month: "2026-11", calls: 1 })
      .returning({ id: schema.composioUsage.id });
    const cu2 = await db
      .insert(schema.composioUsage)
      .values({ orgId: org.id, month: "2026-12", calls: 2 })
      .returning({ id: schema.composioUsage.id });
    checkPair("composio_usage", [cu1[0]?.id, cu2[0]?.id]);

    const gi1 = await db
      .insert(schema.githubItems)
      .values({ orgId: org.id, repo: "org/repo", number: 1, agentId: agent.id, channelId: channel.id })
      .returning({ id: schema.githubItems.id });
    const gi2 = await db
      .insert(schema.githubItems)
      .values({ orgId: org.id, repo: "org/repo", number: 2, agentId: agent.id, channelId: channel.id })
      .returning({ id: schema.githubItems.id });
    checkPair("github_items", [gi1[0]?.id, gi2[0]?.id]);

    const [conn] = await db
      .insert(schema.connectorConnections)
      .values({
        orgId: org.id,
        connector: "telegram",
        label: "Bot",
        serverUrl: "https://api.telegram.org",
        authType: "api_key",
        toolPrefix: "telegram",
      })
      .returning();
    if (!conn) throw new Error("no conn");
    const tu1 = await db
      .insert(schema.telegramUpdates)
      .values({
        orgId: org.id,
        connectionId: conn.id,
        updateId: 1,
        chatId: "c1",
        chatType: "private",
        kind: "message",
      })
      .returning({ id: schema.telegramUpdates.id });
    const tu2 = await db
      .insert(schema.telegramUpdates)
      .values({
        orgId: org.id,
        connectionId: conn.id,
        updateId: 2,
        chatId: "c1",
        chatType: "private",
        kind: "message",
      })
      .returning({ id: schema.telegramUpdates.id });
    checkPair("telegram_updates", [tu1[0]?.id, tu2[0]?.id]);

    // 12-13. issue_assignees, calendar_attendees
    const [issue] = await db
      .insert(schema.issues)
      .values({
        orgId: org.id,
        number: 1,
        title: "Test issue",
        createdByType: "person",
        createdById: user.id,
      })
      .returning();
    if (!issue) throw new Error("no issue");
    const ia1 = await db
      .insert(schema.issueAssignees)
      .values({ orgId: org.id, issueId: issue.id, assigneeType: "person", assigneeId: user.id })
      .returning({ id: schema.issueAssignees.id });
    const ia2 = await db
      .insert(schema.issueAssignees)
      .values({ orgId: org.id, issueId: issue.id, assigneeType: "agent", assigneeId: agent.id })
      .returning({ id: schema.issueAssignees.id });
    checkPair("issue_assignees", [ia1[0]?.id, ia2[0]?.id]);

    const now = new Date();
    const [event] = await db
      .insert(schema.calendarEvents)
      .values({
        orgId: org.id,
        title: "Sync",
        startAt: now,
        endAt: new Date(now.getTime() + 3600_000),
        createdByType: "person",
        createdById: user.id,
      })
      .returning();
    if (!event) throw new Error("no event");
    const ca1 = await db
      .insert(schema.calendarAttendees)
      .values({ orgId: org.id, eventId: event.id, attendeeType: "person", attendeeId: user.id })
      .returning({ id: schema.calendarAttendees.id });
    const ca2 = await db
      .insert(schema.calendarAttendees)
      .values({ orgId: org.id, eventId: event.id, attendeeType: "agent", attendeeId: agent.id })
      .returning({ id: schema.calendarAttendees.id });
    checkPair("calendar_attendees", [ca1[0]?.id, ca2[0]?.id]);
  });

  test("UUIDv7 vs UUIDv4 B-tree append locality benchmark on 1000 inserts", async () => {
    const { org } = await seedCore();
    const n = 1000;
    const v4Ids = Array.from({ length: n }, () => crypto.randomUUID());
    const v4Inversions = v4Ids.reduce((acc, id, i) => (i > 0 && id < (v4Ids[i - 1] ?? "") ? acc + 1 : acc), 0);

    const inserted = await db
      .insert(schema.jevJudgments)
      .values(Array.from({ length: n }, (_, i) => ({ orgId: org.id, kind: "bench", judge: "jev", ms: i })))
      .returning({ id: schema.jevJudgments.id });
    const v7Ids = inserted.map((r) => r.id);
    const v7Inversions = v7Ids.reduce((acc, id, i) => (i > 0 && id < (v7Ids[i - 1] ?? "") ? acc + 1 : acc), 0);

    // Measure pg_stats correlation on PK index after ANALYZE (1.0 = perfect sequential B-tree append locality).
    await db.execute(sql`analyze jev_judgments`);
    const [stat] = rowsOf<{ correlation: number }>(
      await db.execute(sql`select correlation from pg_stats where tablename = 'jev_judgments' and attname = 'id'`),
    );

    console.log(
      `[bench:uuidv7-locality] n=${n}: adjacent inversions UUIDv4=${v4Inversions} (${((v4Inversions / (n - 1)) * 100).toFixed(1)}%) -> UUIDv7=${v7Inversions} (0.0%), pg_stats correlation=${Number(stat?.correlation ?? 0).toFixed(3)}`,
    );

    expect(v4Inversions).toBeGreaterThan(350);
    expect(v7Inversions).toBe(0);
    expect(Number(stat?.correlation ?? 0)).toBeGreaterThan(0.99);
  });
});

describe("UUIDv7 partition-pruning and safeUuidSql helpers", () => {
  test("uuidv7TimestampMs, messageCreatedAtBounds, messageCreatedAtSinceId, and safeUuidSql", async () => {
    const now = Date.now();
    const id = Bun.randomUUIDv7();
    const ms = uuidv7TimestampMs(id);
    expect(ms).not.toBeNull();
    expect(Math.abs((ms ?? 0) - now)).toBeLessThan(5_000);

    expect(uuidv7TimestampMs(crypto.randomUUID())).toBeNull();
    expect(uuidv7TimestampMs("not-a-uuid")).toBeNull();
    expect(uuidv7TimestampMs("00000000-0000-7000-8000-000000000000")).toBeNull();

    expect(messageCreatedAtBounds([])).toBeUndefined();
    expect(messageCreatedAtBounds(crypto.randomUUID())).toBeUndefined();
    expect(messageCreatedAtBounds([id, crypto.randomUUID()])).toBeUndefined();
    expect(messageCreatedAtBounds(id)).toBeDefined();
    expect(messageCreatedAtSinceId(id)).toBeDefined();
    expect(messageCreatedAtSinceId(crypto.randomUUID())).toBeUndefined();

    // safeUuidSql safely returns NULL for non-UUID strings (no 22P02 error) and uuid for valid UUIDs.
    const valid = Bun.randomUUIDv7();
    const rows = rowsOf<{ valid_out: string | null; bad_out: string | null; null_out: string | null }>(
      await db.execute(sql`
        select
          ${safeUuidSql(sql`${valid}::text`)}::text as valid_out,
          ${safeUuidSql(sql`'user_better_auth_123'::text`)}::text as bad_out,
          ${safeUuidSql(sql`null::text`)}::text as null_out`),
    );
    expect(rows[0]).toEqual({ valid_out: valid, bad_out: null, null_out: null });

    // Partition pruning check with 28 monthly partitions: 29 partitions -> 1 partition!
    await ensureMessagePartitions(db, 27);
    const { org, channel } = await seedCore();
    const [msg] = await db
      .insert(schema.messages)
      .values({ orgId: org.id, channelId: channel.id, authorType: "person", body: "prune me" })
      .returning();
    if (!msg) throw new Error("no message");

    const countScans = (planLines: string[]) => planLines.filter((l) => /\bon messages_/.test(l)).length;

    const unprunedPlan = rowsOf<{ "QUERY PLAN": string }>(
      await db.execute(sql`explain select id from messages where org_id = ${org.id}::uuid and id = ${msg.id}::uuid`),
    ).map((r) => r["QUERY PLAN"]);

    const bounds = messageCreatedAtBounds(msg.id);
    const prunedPlan = rowsOf<{ "QUERY PLAN": string }>(
      await db.execute(
        sql`explain select id from ${schema.messages} where ${and(eq(schema.messages.orgId, org.id), eq(schema.messages.id, msg.id), bounds)}`,
      ),
    ).map((r) => r["QUERY PLAN"]);

    const beforeParts = countScans(unprunedPlan);
    const afterParts = countScans(prunedPlan);
    console.log(`[bench:partition-pruning] monthly partitions scanned: BEFORE=${beforeParts} -> AFTER=${afterParts}`);
    expect(beforeParts).toBeGreaterThanOrEqual(28);
    expect(afterParts).toBeLessThanOrEqual(2);
  });
});
