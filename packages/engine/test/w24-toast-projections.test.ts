import { afterEach, describe, expect, test } from "bun:test";
import { and, desc, eq, getTableColumns, inArray, isNull, schema, sql } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import {
  ARTIFACT_META_COLUMNS,
  caches,
  clearCaches,
  createArtifact,
  createChannel,
  createChatToolSource,
  deleteArtifact,
  enableCaches,
  getArtifact,
  getRun,
  insertMessage,
  listArtifacts,
  listArtifactsPage,
  listDeletedArtifacts,
  liveFileAccess,
  moveToBackground,
  passedOnTo,
  personAmong,
  reconcileWorks,
  steerWork,
  sweepEndedInboxes,
  touchLiveArtifact,
} from "../src";
import {
  AGENT_RUN_META_COLUMNS,
  MESSAGE_ID_BOUND_PAD_MS,
  messagesCreatedAtBound,
  uuidv7TimestampMs,
} from "../src/run-meta";
import { type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;

afterEach(async () => {
  enableCaches(false);
  clearCaches();
  const current = f;
  f = undefined;
  await current?.close();
});

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

/** True when a SQL statement's SELECT list projects a bare column (e.g. `"transcript"` or `"excerpt"`), not an extracted key or predicate. */
const selectsBareColumn = (stmt: string, column: string) => {
  const selectList = (stmt.toLowerCase().split(" from ")[0] ?? "").replace(/^select\s+/i, "");
  return new RegExp(`(?:^|,)\\s*(?:"[a-z_]+"\\.)?"${column}"(?:\\s+as\\s+"[^"]+")?\\s*(?:,|$)`).test(selectList);
};

describe("TOAST projection column sets", () => {
  test("ARTIFACT_META_COLUMNS contains every artifacts column except excerpt", () => {
    const all = Object.keys(getTableColumns(schema.artifacts)).sort();
    const meta = Object.keys(ARTIFACT_META_COLUMNS).sort();
    expect(meta).toEqual(all.filter((col) => col !== "excerpt"));
    expect("excerpt" in ARTIFACT_META_COLUMNS).toBe(false);
  });

  test("AGENT_RUN_META_COLUMNS contains every agent_runs column except transcript", () => {
    const all = Object.keys(getTableColumns(schema.agentRuns)).sort();
    const meta = Object.keys(AGENT_RUN_META_COLUMNS).sort();
    expect(meta).toEqual(all.filter((col) => col !== "transcript"));
    expect("transcript" in AGENT_RUN_META_COLUMNS).toBe(false);
  });

  test("uuidv7TimestampMs and messagesCreatedAtBound decode UUIDv7 and fall back safely on UUIDv4", () => {
    const before = Date.now();
    const v7 = Bun.randomUUIDv7();
    const after = Date.now();
    const ts = uuidv7TimestampMs(v7);
    expect(ts).not.toBeNull();
    expect(ts as number).toBeGreaterThanOrEqual(before - 5);
    expect(ts as number).toBeLessThanOrEqual(after + 5);

    const v4 = crypto.randomUUID();
    expect(uuidv7TimestampMs(v4)).toBeNull();
    expect(messagesCreatedAtBound(v4)).toBeUndefined();
    expect(messagesCreatedAtBound([v7, v4])).toBeUndefined();
    expect(messagesCreatedAtBound([])).toBeUndefined();
    expect(messagesCreatedAtBound(v7)).toBeDefined();
    expect(MESSAGE_ID_BOUND_PAD_MS).toBe(24 * 3600_000);
  });
});

describe("artifacts.excerpt projection & caches.artifacts RAM footprint", () => {
  test("Drive list, Trash list, and caches.artifacts never select or retain 20 KB excerpt", async () => {
    const fx = await setup();
    f = fx;
    const orgId = fx.org.id;
    const ownerId = fx.owner.id;
    const bigExcerpt = "E".repeat(20 * 1024);
    const now = new Date();

    // Seed 200 active artifacts with 20 KB excerpts and 500 trashed artifacts with 20 KB excerpts.
    const activeRows = Array.from({ length: 200 }, (_, i) => ({
      orgId,
      kind: "html" as const,
      title: `Active Doc ${i}`,
      channelId: fx.general.id,
      threadId: null,
      untrusted: true,
      inDrive: true,
      excerpt: `${i}:${bigExcerpt}`,
      share: "everyone" as const,
      shareUserIds: [] as string[],
      shareRoleIds: [] as string[],
      currentVersion: 1,
      createdByType: "person",
      createdById: ownerId,
      updatedByType: "person",
      updatedById: ownerId,
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
    }));
    const deletedRows = Array.from({ length: 500 }, (_, i) => ({
      orgId,
      kind: "html" as const,
      title: `Trashed Doc ${i}`,
      channelId: fx.general.id,
      threadId: null,
      untrusted: true,
      inDrive: true,
      excerpt: `del-${i}:${bigExcerpt}`,
      share: "everyone" as const,
      shareUserIds: [] as string[],
      shareRoleIds: [] as string[],
      currentVersion: 1,
      createdByType: "person",
      createdById: ownerId,
      updatedByType: "person",
      updatedById: ownerId,
      deletedAt: now,
      createdAt: now,
      updatedAt: now,
    }));
    await fx.db.insert(schema.artifacts).values(activeRows);
    for (let offset = 0; offset < deletedRows.length; offset += 100) {
      await fx.db.insert(schema.artifacts).values(deletedRows.slice(offset, offset + 100));
    }

    // Benchmark BEFORE (SELECT *) vs AFTER (ARTIFACT_META_COLUMNS) on 200 active artifacts.
    const tBeforeActive = performance.now();
    const beforeActive = await fx.db
      .select()
      .from(schema.artifacts)
      .where(and(eq(schema.artifacts.orgId, orgId), isNull(schema.artifacts.deletedAt)))
      .orderBy(desc(schema.artifacts.updatedAt), desc(schema.artifacts.id))
      .limit(200);
    const msBeforeActive = performance.now() - tBeforeActive;

    const tAfterActive = performance.now();
    const afterActive = await fx.db
      .select(ARTIFACT_META_COLUMNS)
      .from(schema.artifacts)
      .where(and(eq(schema.artifacts.orgId, orgId), isNull(schema.artifacts.deletedAt)))
      .orderBy(desc(schema.artifacts.updatedAt), desc(schema.artifacts.id))
      .limit(200);
    const msAfterActive = performance.now() - tAfterActive;

    const bytesBeforeActive = jsonBytes(beforeActive);
    const bytesAfterActive = jsonBytes(afterActive);
    expect(bytesAfterActive).toBeLessThan(bytesBeforeActive / 20);

    // Verify listArtifactsPage and listArtifacts emit ZERO SQL selecting "excerpt".
    const pageStmts = await statementsDuring(async () => {
      const page = await listArtifactsPage(fx.db, ownerId, orgId, {
        limit: 100,
        offset: 0,
        includeCounts: false,
      });
      expect(page.artifacts.length).toBe(100);
    });
    const listStmts = await statementsDuring(async () => {
      const listed = await listArtifacts(fx.db, { type: "person", userId: ownerId }, orgId, { limit: 100 });
      expect(listed.length).toBe(100);
    });
    for (const stmt of [...pageStmts, ...listStmts]) {
      if (stmt.includes('"artifacts"')) expect(stmt).not.toContain('"excerpt"');
    }

    // Benchmark BEFORE (SELECT *) vs AFTER (listDeletedArtifacts) on 500 trashed artifacts.
    const tBeforeTrash = performance.now();
    const beforeTrash = await fx.db
      .select()
      .from(schema.artifacts)
      .where(and(eq(schema.artifacts.orgId, orgId), sql`${schema.artifacts.deletedAt} is not null`))
      .orderBy(desc(schema.artifacts.deletedAt))
      .limit(500);
    const msBeforeTrash = performance.now() - tBeforeTrash;

    const tAfterTrash = performance.now();
    const afterTrash = await fx.db
      .select(ARTIFACT_META_COLUMNS)
      .from(schema.artifacts)
      .where(and(eq(schema.artifacts.orgId, orgId), sql`${schema.artifacts.deletedAt} is not null`))
      .orderBy(desc(schema.artifacts.deletedAt))
      .limit(500);
    const msAfterTrash = performance.now() - tAfterTrash;

    const bytesBeforeTrash = jsonBytes(beforeTrash);
    const bytesAfterTrash = jsonBytes(afterTrash);
    expect(bytesAfterTrash).toBeLessThan(bytesBeforeTrash / 20);

    const trashStmts = await statementsDuring(async () => {
      const trashed = await listDeletedArtifacts(fx.db, ownerId, orgId);
      expect(trashed.length).toBe(500);
    });
    for (const stmt of trashStmts) {
      if (stmt.includes('"artifacts"')) expect(stmt).not.toContain('"excerpt"');
    }

    // Verify caches.artifacts holds ZERO excerpt bytes (both on write-through createArtifact and on getArtifact load).
    enableCaches(true);
    clearCaches();
    const created = await createArtifact(fx.artifactDeps, { type: "person", userId: ownerId }, orgId, {
      title: "Cached Big Doc",
      channelId: fx.general.id,
      content: { kind: "html", html: `<p>${"word ".repeat(5000)}</p>` },
    });
    const cachedAfterCreate = caches.artifacts.get(`${orgId}:${created.id}`) as Record<string, unknown> | undefined;
    expect(cachedAfterCreate).toBeDefined();
    expect("excerpt" in (cachedAfterCreate ?? {})).toBe(false);

    // Clear cache and reload via getArtifact (loadArtifact -> caches.artifacts.getOrLoad).
    caches.artifacts.clear();
    const loadStmts = await statementsDuring(async () => {
      const loaded = await getArtifact(fx.artifactDeps, { type: "person", userId: ownerId }, orgId, created.id);
      expect(loaded.id).toBe(created.id);
    });
    for (const stmt of loadStmts) {
      if (stmt.includes('"artifacts"')) expect(stmt).not.toContain('"excerpt"');
    }
    const cachedAfterLoad = caches.artifacts.get(`${orgId}:${created.id}`) as Record<string, unknown> | undefined;
    expect(cachedAfterLoad).toBeDefined();
    expect("excerpt" in (cachedAfterLoad ?? {})).toBe(false);

    const singleEntryBeforeBytes = jsonBytes({ ...cachedAfterLoad, excerpt: bigExcerpt });
    const singleEntryAfterBytes = jsonBytes(cachedAfterLoad);
    const cache5kBeforeMB = (singleEntryBeforeBytes * 5000) / (1024 * 1024);
    const cache5kAfterMB = (singleEntryAfterBytes * 5000) / (1024 * 1024);
    expect(cache5kAfterMB).toBeLessThan(cache5kBeforeMB / 20);

    console.log(
      [
        `[BENCH artifacts-200] BEFORE=${msBeforeActive.toFixed(1)}ms (${(bytesBeforeActive / 1024).toFixed(0)} KB) -> AFTER=${msAfterActive.toFixed(1)}ms (${(bytesAfterActive / 1024).toFixed(0)} KB) [${(bytesBeforeActive / bytesAfterActive).toFixed(1)}x smaller]`,
        `[BENCH trash-500] BEFORE=${msBeforeTrash.toFixed(1)}ms (${(bytesBeforeTrash / 1024).toFixed(0)} KB) -> AFTER=${msAfterTrash.toFixed(1)}ms (${(bytesAfterTrash / 1024).toFixed(0)} KB) [${(bytesBeforeTrash / bytesAfterTrash).toFixed(1)}x smaller]`,
        `[BENCH caches.artifacts@5000] BEFORE=${cache5kBeforeMB.toFixed(1)} MB -> AFTER=${cache5kAfterMB.toFixed(1)} MB (-${(cache5kBeforeMB - cache5kAfterMB).toFixed(1)} MB)`,
      ].join("\n"),
    );
  }, 30_000);

  test("touchLiveArtifact compares excerpt without caching it and liveFileAccess omits excerpt", async () => {
    const fx = await setup();
    f = fx;
    const orgId = fx.org.id;
    const ownerId = fx.owner.id;
    const id = Bun.randomUUIDv7();
    const now = new Date();
    await fx.db.insert(schema.artifacts).values({
      id,
      orgId,
      kind: "document",
      title: "Live Doc",
      channelId: fx.general.id,
      threadId: null,
      untrusted: false,
      inDrive: true,
      excerpt: "initial searchable excerpt",
      share: "everyone",
      shareUserIds: [],
      shareRoleIds: [],
      currentVersion: 1,
      createdByType: "person",
      createdById: ownerId,
      updatedByType: "person",
      updatedById: ownerId,
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    const accessStmts = await statementsDuring(async () => {
      const access = await liveFileAccess(fx.artifactDeps, { type: "person", userId: ownerId }, orgId, id);
      expect(access?.artifact.id).toBe(id);
      expect("excerpt" in (access?.artifact ?? {})).toBe(false);
    });
    for (const stmt of accessStmts) {
      if (stmt.includes('"artifacts"')) expect(stmt).not.toContain('"excerpt"');
    }

    // Identical excerpt within 60s -> zero updates, zero search.index outbox jobs.
    await touchLiveArtifact(fx.artifactDeps, orgId, id, {
      excerpt: "initial searchable excerpt",
      editedAt: new Date(now.getTime() + 1000),
      by: { type: "person", id: ownerId },
      now: new Date(now.getTime() + 1000),
    });
    const jobsUnchanged = await fx.db
      .select({ id: schema.outbox.id })
      .from(schema.outbox)
      .where(and(eq(schema.outbox.orgId, orgId), eq(schema.outbox.kind, "search.index")));
    expect(jobsUnchanged).toHaveLength(0);

    // Changed excerpt -> updates excerpt in DB and enqueues search.index.
    await touchLiveArtifact(fx.artifactDeps, orgId, id, {
      excerpt: "updated searchable excerpt",
      editedAt: new Date(now.getTime() + 1000),
      by: { type: "person", id: ownerId },
      now: new Date(now.getTime() + 1000),
    });
    const [updated] = await fx.db
      .select({ excerpt: schema.artifacts.excerpt })
      .from(schema.artifacts)
      .where(eq(schema.artifacts.id, id));
    expect(updated?.excerpt).toBe("updated searchable excerpt");
    const jobsChanged = await fx.db
      .select({ id: schema.outbox.id })
      .from(schema.outbox)
      .where(and(eq(schema.outbox.orgId, orgId), eq(schema.outbox.kind, "search.index")));
    expect(jobsChanged).toHaveLength(1);

    // Delete & restore check via listDeletedArtifacts.
    await deleteArtifact(fx.artifactDeps, ownerId, orgId, id);
    const trash = await listDeletedArtifacts(fx.db, ownerId, orgId);
    expect(trash.some((t) => t.id === id)).toBe(true);
  });
});

describe("agent_runs.transcript TOAST projection & messages UUIDv7 partition bounds", () => {
  test("sweepEndedInboxes transfers zero transcript bytes across 30 runs x 1.5 MB transcripts", async () => {
    const fx = await setup();
    f = fx;
    const orgId = fx.org.id;
    const ch = await createChannel(fx.db, fx.owner.id, orgId, { name: "bench-inbox", visibility: "public" });
    const bigTranscript = {
      system: ["System prompt"],
      messages: Array.from({ length: 150 }, (_, i) => ({
        role: i % 2 === 0 ? "user" : "assistant",
        content: `Turn ${i}: ${"X".repeat(10 * 1024)}`,
      })),
    };
    const oldTime = new Date(Date.now() - 10 * 60_000);
    const runCount = 30;
    const runIds: string[] = [];

    for (let i = 0; i < runCount; i++) {
      const trigger = await insertMessage(fx.db, {
        orgId,
        channelId: ch.id,
        threadId: null,
        author: { type: "person", userId: fx.owner.id },
        body: `Trigger ${i}`,
      });
      const pending = await insertMessage(fx.db, {
        orgId,
        channelId: ch.id,
        threadId: trigger.id,
        author: { type: "person", userId: fx.owner.id },
        body: `Unread follow-up ${i}`,
      });
      const runId = Bun.randomUUIDv7();
      runIds.push(runId);
      await fx.db.insert(schema.agentRuns).values({
        id: runId,
        orgId,
        agentId: fx.agent.id,
        channelId: ch.id,
        threadRootId: trigger.id,
        replyInThread: true,
        triggerMessageId: trigger.id,
        trigger: "mention",
        hop: 1,
        status: "done",
        transcript: bigTranscript,
        turns: 10,
        pendingMessageIds: [pending.id],
        afterMessageIds: [],
        createdAt: oldTime,
        startedAt: oldTime,
        finishedAt: oldTime,
        updatedAt: oldTime,
      });
    }

    // Benchmark BEFORE (SELECT *) vs AFTER (AGENT_RUN_META_COLUMNS) over the 30 ended runs.
    const tBefore = performance.now();
    const beforeRuns = await fx.db.select().from(schema.agentRuns).where(inArray(schema.agentRuns.id, runIds));
    const msBefore = performance.now() - tBefore;

    const tAfter = performance.now();
    const afterRuns = await fx.db
      .select(AGENT_RUN_META_COLUMNS)
      .from(schema.agentRuns)
      .where(inArray(schema.agentRuns.id, runIds));
    const msAfter = performance.now() - tAfter;

    const bytesBefore = jsonBytes(beforeRuns);
    const bytesAfter = jsonBytes(afterRuns);
    expect(bytesBefore).toBeGreaterThan(40 * 1024 * 1024);
    expect(bytesAfter).toBeLessThan(100 * 1024);
    expect(bytesBefore / bytesAfter).toBeGreaterThan(500);

    // Run real sweepEndedInboxes and verify ZERO SQL selecting "transcript" from agent_runs,
    // AND verify messages lookups include created_at partition pruning bounds.
    const sweepStmts = await statementsDuring(async () => {
      const swept = await sweepEndedInboxes({ db: fx.db, pubsub: fx.pubsub });
      expect(swept).toBe(runCount);
    });
    const runSelects = sweepStmts.filter((s) => s.includes('from "agent_runs"') && s.startsWith("select"));
    expect(runSelects.length).toBeGreaterThan(0);
    for (const stmt of runSelects) {
      expect(selectsBareColumn(stmt, "transcript")).toBe(false);
    }
    const sweepMainQuery = runSelects.find((s) => s.includes("cardinality("));
    expect(sweepMainQuery).toBeDefined();
    expect(sweepMainQuery).not.toContain('"transcript"');

    // Also verify management.getRun omits transcript completely.
    const firstRunId = runIds[0] ?? "";
    const getRunStmts = await statementsDuring(async () => {
      const detail = await getRun(fx.db, fx.owner.id, orgId, firstRunId);
      expect(detail.run?.id).toBe(firstRunId);
    });
    const getRunSelects = getRunStmts.filter((s) => s.includes('from "agent_runs"') && s.startsWith("select"));
    for (const stmt of getRunSelects) {
      expect(selectsBareColumn(stmt, "transcript")).toBe(false);
    }

    console.log(
      `[BENCH sweepEndedInboxes-30x1.5MB] BEFORE=${msBefore.toFixed(1)}ms (${(bytesBefore / (1024 * 1024)).toFixed(1)} MB) -> AFTER=${msAfter.toFixed(1)}ms (${(bytesAfter / 1024).toFixed(1)} KB) [${(bytesBefore / bytesAfter).toFixed(0)}x smaller]`,
    );
  }, 60_000);

  test("works (moveToBackground, steerWork, reconcileWorks) and run-inbox omit transcript and prune messages partitions", async () => {
    const fx = await setup();
    f = fx;
    const orgId = fx.org.id;
    const bigTranscript = {
      system: ["System"],
      messages: Array.from({ length: 120 }, (_, i) => ({
        role: i % 2 === 0 ? "user" : "assistant",
        content: `Work turn ${i}: ${"W".repeat(12 * 1024)}`,
      })),
    };

    const posted = await insertMessage(fx.db, {
      orgId,
      channelId: fx.general.id,
      threadId: null,
      author: { type: "person", userId: fx.owner.id },
      body: "@ana start work",
    });
    const runId = Bun.randomUUIDv7();
    await fx.db.insert(schema.agentRuns).values({
      id: runId,
      orgId,
      agentId: fx.agent.id,
      channelId: fx.general.id,
      threadRootId: posted.id,
      replyInThread: false,
      triggerMessageId: posted.id,
      trigger: "mention",
      hop: 1,
      status: "running",
      transcript: bigTranscript,
      turns: 5,
      pendingMessageIds: [],
      afterMessageIds: [],
    });

    // chat-tools post_message must never select full transcript on a 1.5 MB run.
    const otherChannel = await createChannel(fx.db, fx.owner.id, orgId, { name: "updates", visibility: "public" });
    const chatSource = createChatToolSource({ artifacts: fx.artifactDeps, pubsub: fx.pubsub });
    const postTool = (
      await chatSource.tools({
        db: fx.db,
        orgId,
        agentId: fx.agent.id,
        channelId: fx.general.id,
        threadRootId: posted.id,
        triggerMessageId: posted.id,
        runId,
      })
    ).find((t) => t.name === "post_message");
    if (!postTool) throw new Error("post_message tool missing");
    const tBeforeSingle = performance.now();
    const [singleBefore] = await fx.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, runId));
    const msBeforeSingle = performance.now() - tBeforeSingle;
    const tAfterSingle = performance.now();
    const [singleAfter] = await fx.db
      .select(AGENT_RUN_META_COLUMNS)
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.id, runId));
    const msAfterSingle = performance.now() - tAfterSingle;
    const singleBytesBefore = jsonBytes(singleBefore);
    const singleBytesAfter = jsonBytes(singleAfter);
    expect(singleBytesBefore / singleBytesAfter).toBeGreaterThan(500);

    const chatToolStmts = await statementsDuring(async () => {
      const out = await postTool.execute(
        { channel: otherChannel.name, text: "Status update" },
        {
          db: fx.db,
          orgId,
          agentId: fx.agent.id,
          channelId: fx.general.id,
          threadRootId: posted.id,
          triggerMessageId: posted.id,
          runId,
        },
      );
      expect(out.isError).not.toBe(true);
    });
    for (const stmt of chatToolStmts) {
      if (stmt.includes('from "agent_runs"') && stmt.startsWith("select")) {
        expect(selectsBareColumn(stmt, "transcript")).toBe(false);
      }
    }

    // moveToBackground should never SELECT "transcript" for a person-requested run.
    let workId = "";
    const moveStmts = await statementsDuring(async () => {
      const moved = await moveToBackground({ db: fx.db, pubsub: fx.pubsub }, runId, {
        how: "agent",
        title: "Heavy report",
        say: "Working on it",
      });
      if (!moved) throw new Error("moveToBackground returned null");
      workId = moved.work.id;
    });
    for (const stmt of moveStmts) {
      if (stmt.includes('from "agent_runs"') && stmt.startsWith("select")) {
        expect(selectsBareColumn(stmt, "transcript")).toBe(false);
      }
    }

    // Steer the running work from a second message: verify zero transcript select and created_at bounds on messages!
    const followUp = await insertMessage(fx.db, {
      orgId,
      channelId: fx.general.id,
      threadId: null,
      author: { type: "person", userId: fx.owner.id },
      body: "Also add Q4",
    });
    const replyRunId = Bun.randomUUIDv7();
    await fx.db.insert(schema.agentRuns).values({
      id: replyRunId,
      orgId,
      agentId: fx.agent.id,
      channelId: fx.general.id,
      threadRootId: followUp.id,
      replyInThread: false,
      triggerMessageId: followUp.id,
      trigger: "mention",
      hop: 1,
      status: "running",
      transcript: bigTranscript,
      turns: 1,
      pendingMessageIds: [],
      afterMessageIds: [],
    });

    const steerStmts = await statementsDuring(async () => {
      const res = await steerWork(
        { db: fx.db, pubsub: fx.pubsub },
        {
          id: replyRunId,
          orgId,
          agentId: fx.agent.id,
          channelId: fx.general.id,
          triggerMessageId: followUp.id,
          pendingMessageIds: [],
        },
        workId,
      );
      expect(res.ok).toBe(true);
    });
    for (const stmt of steerStmts) {
      if (stmt.includes('from "agent_runs"') && stmt.startsWith("select")) {
        expect(selectsBareColumn(stmt, "transcript")).toBe(false);
      }
    }
    const steerMsgQueries = steerStmts.filter((s) => s.includes('from "messages"') || s.includes('update "messages"'));
    expect(steerMsgQueries.length).toBeGreaterThan(0);
    for (const stmt of steerMsgQueries) {
      expect(stmt).toContain('"created_at"');
    }

    // personAmong and passedOnTo should include created_at bounds for UUIDv7 IDs.
    const inboxStmts = await statementsDuring(async () => {
      expect(await personAmong(fx.db, orgId, [followUp.id])).toBe(true);
      expect(await passedOnTo(fx.db, orgId, workId, [followUp.id])).toEqual([followUp.id]);
    });
    expect(inboxStmts.length).toBe(2);
    for (const stmt of inboxStmts) {
      expect(stmt).toContain('"created_at" >=');
      expect(stmt).toContain('"created_at" <=');
    }

    // Mark the work run failed and run reconcileWorks -> zero full transcript column selected.
    await fx.db
      .update(schema.agentRuns)
      .set({ status: "failed", error: "network timeout", finishedAt: new Date() })
      .where(eq(schema.agentRuns.id, runId));
    const endStmts = await statementsDuring(async () => {
      const closed = await reconcileWorks({ db: fx.db, pubsub: fx.pubsub });
      expect(closed).toBe(1);
    });
    for (const stmt of endStmts) {
      if (stmt.includes('from "agent_runs"') && stmt.startsWith("select")) {
        expect(selectsBareColumn(stmt, "transcript")).toBe(false);
      }
    }

    console.log(
      `[BENCH single-run-1.5MB (chat-tools/works)] BEFORE=${msBeforeSingle.toFixed(1)}ms (${(singleBytesBefore / 1024).toFixed(0)} KB) -> AFTER=${msAfterSingle.toFixed(1)}ms (${singleBytesAfter} B) [${(singleBytesBefore / singleBytesAfter).toFixed(0)}x smaller]`,
    );
  }, 30_000);
});
