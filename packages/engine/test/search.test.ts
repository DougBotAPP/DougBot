import { afterEach, describe, expect, test } from "bun:test";
import { createPostgresSearchResolver } from "@dougbot/adapters";
import { schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import {
  agentVisibleChannels,
  archiveThread,
  createChannel,
  drainOutbox,
  joinChannel,
  postPersonMessage,
  reindexOrg,
  searchForUser,
  searchVisible,
  unarchiveThread,
} from "../src";
import { deliverNotice } from "../src/delivery";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(() => f?.close());

const post = (fx: Fixture, channelId: string, body: string) =>
  postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, channelId, { body });

describe("search index (Postgres, hybrid)", () => {
  test("messages are indexed through the outbox; results respect channel visibility and the org", async () => {
    f = await setup({ embeddings: true });
    const secret = await createChannel(f.db, f.owner.id, f.org.id, { name: "secret", visibility: "private" });
    await post(f, f.general.id, "launch window is friday after the review");
    await post(f, secret.id, "launch budget is 100%_secret");
    await post(f, f.general.id, "lunch menu: lasagna");
    await drainOutbox(f.db, f.handlers);
    expect(await f.db.select().from(schema.searchDocuments)).toHaveLength(3);
    const deps = { db: f.db, search: f.search, gateway: f.gateway };

    const general = await searchVisible(deps, { orgId: f.org.id, text: "launch", visibleChannelIds: [f.general.id] });
    expect(general.map((h) => h.snippet)).toEqual(["launch window is friday after the review"]);
    const both = await searchVisible(deps, {
      orgId: f.org.id,
      text: "launch",
      visibleChannelIds: [f.general.id, secret.id],
    });
    expect(both).toHaveLength(2);
    expect(await searchVisible(deps, { orgId: f.org.id, text: "launch", visibleChannelIds: [] })).toEqual([]);
    // Query syntax is safe (websearch syntax, no injection).
    expect(
      await searchVisible(deps, { orgId: f.org.id, text: "100%_' or 1=1 --", visibleChannelIds: [secret.id] }),
    ).toBeArray();
    // Another org sees nothing, even with the channel ids.
    const other = await createPostgresSearchResolver(f.db).forOrg(crypto.randomUUID());
    expect(await other.query({ text: "launch", visibleChannelIds: [f.general.id] })).toEqual([]);
    // A notice only its agent reads (what a person decided on its proposal) is nobody's to find.
    await f.db.transaction((tx) =>
      deliverNotice(tx, {
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadId: null,
        hop: 1,
        stretchId: null,
        notice: { kind: "proposal_result", text: "ana created the launch agent" },
        wake: false,
      }),
    );
    await drainOutbox(f.db, f.handlers);
    expect(await f.db.select().from(schema.searchDocuments)).toHaveLength(3);
    // Embeddings were computed and recorded as usage (kind embedding, no agent).
    const usage = (await f.db.select().from(schema.usageRecords)).filter((u) => u.kind === "embedding");
    expect(usage.length).toBeGreaterThanOrEqual(3);
    expect(usage.every((u) => u.agentId === null && u.orgId === f.org.id)).toBe(true);
  });

  test("vector similarity finds what full-text misses; without embeddings it falls back to full-text", async () => {
    f = await setup({ embeddings: true });
    await post(f, f.general.id, "the deploy pipeline broke on staging");
    await drainOutbox(f.db, f.handlers);
    const deps = { db: f.db, search: f.search, gateway: f.gateway };
    // "pipeline staging deploys" shares words but not the exact phrase; full-text AND would miss "deploys".
    const hybrid = await searchVisible(deps, {
      orgId: f.org.id,
      text: "pipeline staging deploys",
      visibleChannelIds: [f.general.id],
    });
    expect(hybrid.map((h) => h.snippet)).toEqual(["the deploy pipeline broke on staging"]);
    await f.close();

    f = await setup();
    await post(f, f.general.id, "the deploy pipeline broke on staging");
    await drainOutbox(f.db, f.handlers);
    const textOnly = { db: f.db, search: f.search, gateway: f.gateway };
    expect(
      await searchVisible(textOnly, {
        orgId: f.org.id,
        text: "pipeline staging deploys",
        visibleChannelIds: [f.general.id],
      }),
    ).toEqual([]);
    expect(
      (await searchVisible(textOnly, { orgId: f.org.id, text: "pipeline staging", visibleChannelIds: [f.general.id] }))
        .length,
    ).toBe(1);
  });

  test("a person searches what they can read; an agent what its channels show; reindex rebuilds", async () => {
    f = await setup();
    const eng = await createChannel(f.db, f.owner.id, f.org.id, { name: "eng", visibility: "private" });
    await post(f, eng.id, "postgres upgrade on tuesday");
    await drainOutbox(f.db, f.handlers);
    const deps = { db: f.db, search: f.search, gateway: f.gateway };
    const member = await addMember(f.db, f.org.id, "member");
    expect(await searchForUser(deps, member.id, f.org.id, { text: "postgres" })).toEqual([]);
    expect(await searchForUser(deps, f.owner.id, f.org.id, { text: "postgres" })).toHaveLength(1);
    expect(await agentVisibleChannels(f.db, f.org.id, f.agent.id)).toEqual([f.general.id]);
    await joinChannel(f.db, member.id, f.org.id, f.general.id);

    await f.db.delete(schema.searchDocuments);
    expect(await reindexOrg(deps, f.org.id)).toBe(1);
    expect(await searchForUser(deps, f.owner.id, f.org.id, { text: "postgres" })).toHaveLength(1);
  });

  test("an archived thread's replies are out of a person's search, as its toast says, until it's unarchived", async () => {
    f = await setup();
    const root = await post(f, f.general.id, "release checklist");
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "the rollback plan is ready",
      threadId: root.id,
    });
    await post(f, f.general.id, "rollback drill on monday");
    await drainOutbox(f.db, f.handlers);
    const deps = { db: f.db, search: f.search, gateway: f.gateway };
    const found = async (filters: { channelIds?: string[] } = {}) =>
      (await searchForUser(deps, f.owner.id, f.org.id, { text: "rollback", ...filters })).map((h) => h.snippet).sort();
    expect(await found()).toEqual(["rollback drill on monday", "the rollback plan is ready"]);

    await archiveThread({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, root.id);
    expect(await found()).toEqual(["rollback drill on monday"]);
    expect(await found({ channelIds: [f.general.id] })).toEqual(["rollback drill on monday"]);
    // Its root stays in the channel's timeline, so it stays found.
    expect((await searchForUser(deps, f.owner.id, f.org.id, { text: "checklist" })).length).toBe(1);

    await unarchiveThread({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, root.id);
    expect(await found()).toEqual(["rollback drill on monday", "the rollback plan is ready"]);
  });

  test("a hit reads only what it shows: the same snippet by text, date and vector, never the vector or the tsv", async () => {
    f = await setup();
    const index = await createPostgresSearchResolver(f.db).forOrg(f.org.id);
    const embedding = Array.from({ length: 1024 }, (_, i) => (i === 0 ? 1 : 0));
    // The emoji is two UTF-16 units, the 300th and the 301st: Postgres counts it as one character, the snippet as two.
    const start = "launch ".padEnd(299, "a");
    const body = `${start}\u{1F680}${"b".repeat(400)}`;
    await index.upsert([
      {
        orgId: f.org.id,
        kind: "wiki",
        sourceId: crypto.randomUUID(),
        channelIds: [f.general.id],
        title: "Launch plan",
        keywords: "rocket schedule",
        body,
        embedding,
        embeddingModel: "test",
        createdAt: new Date(),
      },
    ]);
    const visibleChannelIds = [f.general.id];
    const paths = {
      text: { text: "launch", visibleChannelIds },
      date: { text: "launch", visibleChannelIds, sort: "newest" as const },
      vector: { text: "", embedding, visibleChannelIds },
    };
    // Warm up pgvector version check once before counting per-query round trips.
    await index.query({ text: "", embedding, visibleChannelIds });
    for (const [path, query] of Object.entries(paths)) {
      let hits: Awaited<ReturnType<typeof index.query>> = [];
      const statements = await statementsDuring(async () => {
        hits = await index.query(query);
      });
      expect({ path, hits: hits.map((h) => [h.title, h.snippet, h.channelIds]) }).toEqual({
        path,
        hits: [["Launch plan", body.slice(0, 300), [f.general.id]]],
      });
      expect(hits[0]?.createdAt).toBeInstanceOf(Date);
      if (path === "vector") {
        // One combined set_config + one CTE query projecting the display columns (no post-COMMIT refetch).
        expect(statements).toHaveLength(2);
        expect(statements[0]).toContain("statement_timeout");
        const outerSelect = statements[1]?.split(/\)\s*select\s+/i)[1]?.split(/\s+from\s+nearest\b/i)[0] ?? "";
        expect(outerSelect).not.toContain("embedding");
        expect(outerSelect).not.toContain("tsv");
        expect(outerSelect).toContain("left(");
      } else {
        const reads = statements.filter((s) => /^select .*"body"/s.test(s) && s.includes('from "search_documents"'));
        expect({ path, reads: reads.length }).toEqual({ path, reads: 1 });
        const columns = reads[0]?.split(' from "search_documents"')[0] ?? "";
        expect(columns).not.toContain('"embedding"');
        expect(columns).not.toContain('"tsv"');
        // Cut by Postgres only where nothing is sorted: before a sort it would cut every match.
        expect({ path, cut: columns.includes("left(") }).toEqual({ path, cut: false });
      }
    }
  });

  test("vector search preserves distance ordering, maxDistance cutoff, empty channelIds, and all-kinds date sorting", async () => {
    f = await setup();
    const index = await createPostgresSearchResolver(f.db).forOrg(f.org.id);
    const unit = (axis: number) => Array.from({ length: 1024 }, (_, i) => (i === axis ? 1 : 0));
    const nearVec = Array.from({ length: 1024 }, (_, i) => (i === 0 ? 0.95 : i === 1 ? 0.31 : 0));
    const t1 = new Date("2026-01-01T00:00:00Z");
    const t2 = new Date("2026-01-02T00:00:00Z");
    const t3 = new Date("2026-01-03T00:00:00Z");
    await index.upsert([
      {
        orgId: f.org.id,
        kind: "wiki",
        sourceId: crypto.randomUUID(),
        channelIds: [],
        title: "Exact match",
        body: "closest document",
        embedding: unit(0),
        embeddingModel: "m1",
        createdAt: t1,
      },
      {
        orgId: f.org.id,
        kind: "issue",
        sourceId: crypto.randomUUID(),
        channelIds: [f.general.id],
        title: "Near match",
        body: "second closest document",
        embedding: nearVec,
        embeddingModel: "m1",
        createdAt: t2,
      },
      {
        orgId: f.org.id,
        kind: "file",
        sourceId: crypto.randomUUID(),
        channelIds: [f.general.id],
        title: "Orthogonal",
        body: "orthogonal document excluded by maxDistance",
        embedding: unit(2),
        embeddingModel: "m1",
        createdAt: t3,
      },
    ]);

    const vecHits = await index.query({
      text: "",
      embedding: unit(0),
      embeddingModel: "m1",
      visibleChannelIds: [f.general.id],
      maxDistance: 0.5,
    });
    expect(vecHits.map((h) => [h.title, h.kind, h.channelIds, h.createdAt.toISOString()])).toEqual([
      ["Exact match", "wiki", [], t1.toISOString()],
      ["Near match", "issue", [f.general.id], t2.toISOString()],
    ]);

    // All-kinds date sorting uses search_documents_org_source_created_idx cleanly in both directions.
    const newest = await index.query({
      text: "",
      after: new Date("2025-12-31T00:00:00Z"),
      sort: "newest",
      visibleChannelIds: [f.general.id],
    });
    expect(newest.map((h) => h.title)).toEqual(["Orthogonal", "Near match", "Exact match"]);
    const oldest = await index.query({
      text: "",
      after: new Date("2025-12-31T00:00:00Z"),
      sort: "oldest",
      visibleChannelIds: [f.general.id],
    });
    expect(oldest.map((h) => h.title)).toEqual(["Exact match", "Near match", "Orthogonal"]);
  });
});
