import { afterEach, describe, expect, test } from "bun:test";
import { type ApprovalPortal, createMemoryBlobStore, type PortalCard, type PortalList } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import {
  ackRelayInbox,
  addClientMark,
  consolidateByMeaning,
  consolidateOrg,
  createAgent,
  createArtifact,
  createConversationArtifact,
  createFakeJudge,
  deleteArtifact,
  enqueueIdleReflections,
  executeBlockPipeline,
  INBOX_JOB,
  LATER_JOB,
  loadDelegatorAgentStats,
  orchestrateBlockNextStep,
  promoteHowTos,
  purgeDeletedArtifacts,
  purgeExpiredRelayInbox,
  registerAgentMailRelay,
  releaseRelayAddress,
  removeClientMark,
  shareAcrossAgents,
  ValidationError,
} from "../src";
import { type Fixture, setup } from "./fixtures";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const VOICE = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20]);

function must<T>(value: T | null | undefined, label = "value"): T {
  if (value === null || value === undefined) throw new Error(`Expected ${label} to be defined`);
  return value;
}

let f: Fixture | undefined;
afterEach(async () => {
  const current = f;
  f = undefined;
  await current?.close();
});

/** Deterministic microtask yield: lets all concurrently started workers enter before any completes. */
async function yieldMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
}

function createConcurrencyBlobStore(options: { failOnDelete?: Set<string>; failOnPutAt?: number } = {}) {
  const base = createMemoryBlobStore();
  let putInFlight = 0;
  let peakPutInFlight = 0;
  let deleteInFlight = 0;
  let peakDeleteInFlight = 0;
  let putCount = 0;
  const deletedKeys: string[] = [];

  return {
    ...base,
    async put(key: string, body: Uint8Array, opts: { contentType: string }) {
      const callNum = ++putCount;
      putInFlight++;
      if (putInFlight > peakPutInFlight) peakPutInFlight = putInFlight;
      try {
        await yieldMicrotasks();
        if (options.failOnPutAt === callNum) throw new Error(`put failed at ${callNum}`);
        return await base.put(key, body, opts);
      } finally {
        putInFlight--;
      }
    },
    async delete(key: string) {
      deleteInFlight++;
      if (deleteInFlight > peakDeleteInFlight) peakDeleteInFlight = deleteInFlight;
      deletedKeys.push(key);
      try {
        await yieldMicrotasks();
        if (options.failOnDelete?.has(key)) throw new Error(`delete failed for ${key}`);
        return await base.delete(key);
      } finally {
        deleteInFlight--;
      }
    },
    metrics: () => ({
      putInFlight,
      peakPutInFlight,
      deleteInFlight,
      peakDeleteInFlight,
      putCount,
      deletedKeys,
    }),
    resetMetrics: () => {
      putInFlight = 0;
      peakPutInFlight = 0;
      deleteInFlight = 0;
      peakDeleteInFlight = 0;
      putCount = 0;
      deletedKeys.length = 0;
    },
  };
}

function trackDbQueries(db: unknown) {
  const client = (
    db as {
      $client?: {
        query?: (...args: unknown[]) => Promise<unknown>;
        transaction?: (cb: (tx: unknown) => Promise<unknown>) => Promise<unknown>;
      };
    }
  ).$client;
  const counts = { total: 0, outboxInserts: 0, artifactVersionDeletes: 0 };
  const record = (sqlText: unknown) => {
    const s = String(sqlText ?? "").toLowerCase();
    counts.total++;
    if (s.includes('insert into "outbox"')) counts.outboxInserts++;
    if (s.includes('delete from "artifact_versions"')) counts.artifactVersionDeletes++;
  };
  if (client?.query) {
    const orig = client.query.bind(client);
    client.query = (...args: unknown[]) => {
      record(args[0]);
      return orig(...args);
    };
  }
  if (client?.transaction) {
    const origTx = client.transaction.bind(client);
    client.transaction = (cb: (tx: unknown) => Promise<unknown>) =>
      origTx(async (tx: unknown) => {
        const txObj = tx as { query?: (...args: unknown[]) => Promise<unknown> };
        if (txObj?.query) {
          const origTxQuery = txObj.query.bind(txObj);
          const wrapped = Object.create(txObj, {
            query: {
              value: (...args: unknown[]) => {
                record(args[0]);
                return origTxQuery(...args);
              },
            },
          });
          return cb(wrapped);
        }
        return cb(tx);
      });
  }
  return {
    counts,
    reset: () => {
      counts.total = 0;
      counts.outboxInserts = 0;
      counts.artifactVersionDeletes = 0;
    },
  };
}

describe("artifacts dropVersions concurrency and batching", () => {
  test("groups forConfig per storage config, deletes derived blobs with bounded concurrency <= 12, tolerates partial errors, and batches DB delete", async () => {
    const fx = await setup();
    f = fx;
    const q = trackDbQueries(fx.db);
    const failKeys = new Set<string>();
    const defaultStore = createConcurrencyBlobStore({ failOnDelete: failKeys });
    const secondaryStore = createConcurrencyBlobStore({ failOnDelete: failKeys });
    const secondaryConfigId = Bun.randomUUIDv7();
    let forConfigCalls = 0;
    const blobs = {
      async forOrg(orgId: string) {
        return { storageConfigId: null, store: defaultStore, prefix: `orgs/${orgId}/` };
      },
      async forConfig(_orgId: string, configId: string | null) {
        forConfigCalls++;
        if (configId === secondaryConfigId) return secondaryStore;
        return defaultStore;
      },
    };

    const art = await createArtifact(
      { ...fx.artifactDeps, blobs },
      { type: "person", userId: fx.owner.id },
      fx.org.id,
      {
        title: "Report",
        content: { kind: "html", html: "<p>v1</p>" },
      },
    );
    const extraVersions = Array.from({ length: 5 }, (_, i) => ({
      orgId: fx.org.id,
      artifactId: art.id,
      version: i + 2,
      blobKey: `orgs/${fx.org.id}/artifacts/${art.id}/v${i + 2}`,
      contentType: "text/html",
      size: 10,
      sha256: "b".repeat(64),
      storageConfigId: i >= 3 ? secondaryConfigId : null,
      authorType: "person" as const,
      authorId: fx.owner.id,
    }));
    await fx.db.insert(schema.artifactVersions).values(extraVersions);
    await deleteArtifact({ ...fx.artifactDeps, blobs }, fx.owner.id, fx.org.id, art.id);
    await fx.db
      .update(schema.artifacts)
      .set({ deletedAt: new Date(Date.now() - 31 * 86_400_000) })
      .where(eq(schema.artifacts.id, art.id));

    failKeys.add(`orgs/${fx.org.id}/artifacts/${art.id}/v2`);
    failKeys.add(`orgs/${fx.org.id}/artifacts/${art.id}/v5.light.mp4`);
    defaultStore.resetMetrics();
    secondaryStore.resetMetrics();
    forConfigCalls = 0;
    q.reset();

    const dropped = await purgeDeletedArtifacts({ ...fx.artifactDeps, blobs });
    expect(dropped).toBe(6);
    // 2 distinct (orgId, storageConfigId) configs instead of 6 calls.
    expect(forConfigCalls).toBe(2);
    // 4 versions in defaultStore (40 keys) + 2 versions in secondaryStore (20 keys).
    expect(defaultStore.metrics().deletedKeys).toHaveLength(40);
    expect(secondaryStore.metrics().deletedKeys).toHaveLength(20);
    // Bounded concurrency > 1 and <= 12.
    expect(defaultStore.metrics().peakDeleteInFlight).toBeGreaterThan(1);
    expect(defaultStore.metrics().peakDeleteInFlight).toBeLessThanOrEqual(12);
    expect(secondaryStore.metrics().peakDeleteInFlight).toBeGreaterThan(1);
    expect(secondaryStore.metrics().peakDeleteInFlight).toBeLessThanOrEqual(12);
    // Single batched DELETE FROM artifact_versions WHERE id IN (...).
    expect(q.counts.artifactVersionDeletes).toBe(1);
    const remaining = await fx.db
      .select()
      .from(schema.artifactVersions)
      .where(eq(schema.artifactVersions.artifactId, art.id));
    expect(remaining).toEqual([]);
  });
});

describe("portal-client-page concurrent uploads, upfront validation, and concurrent cleanup", () => {
  test("validates upfront before any blob upload, preserves exact order with bounded concurrency <= 8, and deletes voice + attachments concurrently", async () => {
    f = await setup();
    const failDeletes = new Set<string>();
    const store = createConcurrencyBlobStore({ failOnDelete: failDeletes });
    const [postRow] = await f.db
      .insert(schema.portalPosts)
      .values({
        orgId: f.org.id,
        client: "acme",
        type: "carousel",
        title: "Campaign",
        caption: "cap",
        status: "sent",
        version: 1,
      })
      .returning();
    const post = must(postRow, "post");
    const row = { orgId: f.org.id, client: "acme", name: "Acme", logo: null };

    // Upfront validation: rejects first bad file before putting any blob.
    await expect(
      addClientMark(
        { db: f.db, blobs: store },
        row,
        post.id,
        {
          version: 1,
          text: "check",
          files: [
            { name: "ok.png", contentType: "image/png", bytes: PNG },
            { name: "bad.exe", contentType: "application/octet-stream", bytes: new Uint8Array([1, 2, 3]) },
            { name: "huge.png", contentType: "image/png", bytes: new Uint8Array(11 * 1024 * 1024) },
          ],
        },
        { text: 5000, files: 10 },
      ),
    ).rejects.toMatchObject({ code: "portal.bad_file" });
    expect(store.metrics().putCount).toBe(0);

    // Oversized file error ordering preserved with zero orphan puts.
    const oversizedPng = new Uint8Array(10 * 1024 * 1024 + 1);
    oversizedPng.set(PNG, 0);
    await expect(
      addClientMark(
        { db: f.db, blobs: store },
        row,
        post.id,
        {
          version: 1,
          text: "check",
          files: [
            { name: "ok.png", contentType: "image/png", bytes: PNG },
            { name: "huge.png", contentType: "image/png", bytes: oversizedPng },
            { name: "bad.exe", contentType: "application/octet-stream", bytes: new Uint8Array([1, 2, 3]) },
          ],
        },
        { text: 5000, files: 10 },
      ),
    ).rejects.toThrow(ValidationError);
    expect(store.metrics().putCount).toBe(0);

    // 10 valid attachments + voice: bounded concurrency <= 8, exact order preserved.
    const files = Array.from({ length: 10 }, (_, i) => ({
      name: `slide-${i}.png`,
      contentType: "image/png",
      bytes: PNG,
    }));
    store.resetMetrics();
    const mark = await addClientMark(
      { db: f.db, blobs: store },
      row,
      post.id,
      {
        version: 1,
        text: "adjustments",
        voice: { bytes: VOICE, contentType: "audio/mp4", seconds: 2.5, wave: [0.3, 0.7] },
        files,
      },
      { text: 5000, files: 10 },
    );
    expect(mark.attachments.map((a) => a.name)).toEqual(files.map((file) => file.name));
    expect(store.metrics().peakPutInFlight).toBe(8);

    // Failure during upload settles all in-flight work before rejecting.
    const failingStore = createConcurrencyBlobStore({ failOnPutAt: 2 });
    await expect(
      addClientMark(
        { db: f.db, blobs: failingStore },
        row,
        post.id,
        { version: 1, text: "fail test", files: files.slice(0, 6) },
        { text: 5000, files: 10 },
      ),
    ).rejects.toThrow("put failed at 2");
    expect(failingStore.metrics().putInFlight).toBe(0);

    // Removing mark deletes voice + 10 attachments concurrently (11 keys) with best-effort error handling.
    failDeletes.add(must(mark.attachments[0], "att0").key);
    failDeletes.add(must(mark.attachments[5], "att5").key);
    store.resetMetrics();
    await removeClientMark({ db: f.db, blobs: store }, row, mark.id);
    expect(store.metrics().deletedKeys).toHaveLength(11);
    expect(store.metrics().peakDeleteInFlight).toBe(8);
  });
});

describe("agent-mail-relay concurrent blob cleanup", () => {
  test("ackRelayInbox, purgeExpiredRelayInbox, and releaseRelayAddress delete blobs with bounded concurrency <= 8 and tolerate errors", async () => {
    f = await setup();
    const failKeys = new Set<string>();
    const store = createConcurrencyBlobStore({ failOnDelete: failKeys });
    const { instanceId } = await registerAgentMailRelay(f.db, {});
    const [instRow] = await f.db
      .select()
      .from(schema.agentMailRelayInstallations)
      .where(eq(schema.agentMailRelayInstallations.id, instanceId));
    const inst = must(instRow, "installation");
    const now = new Date();

    const makeRows = (prefix: string, count: number, expiresOffsetMs: number) =>
      Array.from({ length: count }, (_, i) => ({
        id: Bun.randomUUIDv7(),
        installationId: inst.id,
        address: "dev.acme@mail.test",
        deliveryId: `${prefix}-${i}`,
        fromAddress: "sender@example.com",
        rawKey: `agent-mail-relay/${inst.id}/${prefix}-${i}.eml`,
        size: 64,
        receivedAt: now,
        expiresAt: new Date(now.getTime() + expiresOffsetMs),
      }));

    // 1. ackRelayInbox
    const ackRows = makeRows("ack", 16, 86_400_000);
    await f.db.insert(schema.agentMailRelayInbox).values(ackRows);
    failKeys.add(must(ackRows[3], "ackRow3").rawKey);
    store.resetMetrics();
    const acked = await ackRelayInbox(
      { db: f.db, blobs: store },
      inst,
      ackRows.map((r) => r.id),
      now,
    );
    expect(acked).toBe(16);
    expect(store.metrics().deletedKeys).toHaveLength(16);
    expect(store.metrics().peakDeleteInFlight).toBe(8);

    // 2. purgeExpiredRelayInbox (includes acked + newly expired rows)
    const expRows = makeRows("exp", 12, -1_000);
    await f.db.insert(schema.agentMailRelayInbox).values(expRows);
    failKeys.add(must(expRows[1], "expRow1").rawKey);
    store.resetMetrics();
    const purged = await purgeExpiredRelayInbox({ db: f.db, blobs: store, now });
    expect(purged).toBe(28);
    expect(store.metrics().deletedKeys).toHaveLength(28);
    expect(store.metrics().peakDeleteInFlight).toBe(8);

    // 3. releaseRelayAddress
    await f.db.insert(schema.agentMailRelayAddresses).values({
      installationId: inst.id,
      remoteOrgId: f.org.id,
      address: "dev.acme@mail.test",
    });
    const waitRows = makeRows("wait", 10, 86_400_000);
    await f.db.insert(schema.agentMailRelayInbox).values(waitRows);
    store.resetMetrics();
    const released = await releaseRelayAddress({ db: f.db, blobs: store }, inst, "dev.acme@mail.test");
    expect(released).toBe(true);
    expect(store.metrics().deletedKeys).toHaveLength(10);
    expect(store.metrics().peakDeleteInFlight).toBe(8);
  });
});

describe("context consolidate batching, bounded period summaries, and relatedIds Set parity", () => {
  test("batches outbox inserts for duplicate merges and stale archives, folds multi-dup survivors accurately, and runs period summaries with concurrency <= 3", async () => {
    const fx = await setup();
    f = fx;
    const q = trackDbQueries(fx.db);
    const now = new Date();
    const at = now.toISOString();
    const old = new Date(now.getTime() - 45 * 86_400_000);
    const orgId = fx.org.id;
    const ownerId = fx.owner.id;

    // One survivor + 3 duplicates (one low-trust to verify trust propagation) + 20 stale items.
    const dupText = "release checklist verify canary deploy metrics";
    const insertedDups = await fx.db
      .insert(schema.contextItems)
      .values([
        {
          orgId,
          kind: "note",
          scopeType: "org",
          scopeId: orgId,
          subjectKey: "release-check",
          title: "Release",
          content: dupText,
          sourceIds: [Bun.randomUUIDv7()],
          evidence: [{ type: "human", ref: "m1", at }],
          trust: "high",
          verified: true,
          recurrence: 1,
          confidence: 0.6,
          relevance: 0.5,
          createdByKind: "agent",
          createdAt: new Date(now.getTime() - 5000),
          updatedAt: old,
        },
        {
          orgId,
          kind: "note",
          scopeType: "org",
          scopeId: orgId,
          subjectKey: "release-check",
          title: "Release",
          content: dupText,
          sourceIds: [Bun.randomUUIDv7()],
          evidence: [{ type: "outcome", ref: "r1", at }],
          trust: "high",
          verified: true,
          recurrence: 2,
          confidence: 0.9,
          relevance: 0.7,
          createdByKind: "agent",
          createdAt: new Date(now.getTime() - 4000),
          updatedAt: old,
        },
        {
          orgId,
          kind: "note",
          scopeType: "org",
          scopeId: orgId,
          subjectKey: "release-check",
          title: "Release",
          content: dupText,
          sourceIds: [Bun.randomUUIDv7()],
          evidence: [{ type: "agent", ref: "a1", at }],
          trust: "low",
          verified: false,
          recurrence: 1,
          confidence: 0.4,
          relevance: 0.9,
          createdByKind: "agent",
          createdAt: new Date(now.getTime() - 3000),
          updatedAt: old,
        },
        {
          orgId,
          kind: "note",
          scopeType: "org",
          scopeId: orgId,
          subjectKey: "release-check",
          title: "Release",
          content: dupText,
          sourceIds: [Bun.randomUUIDv7()],
          evidence: [{ type: "human", ref: "m1", at }],
          trust: "high",
          verified: true,
          recurrence: 3,
          confidence: 0.5,
          relevance: 0.6,
          createdByKind: "agent",
          createdAt: new Date(now.getTime() - 2000),
          updatedAt: old,
        },
      ])
      .returning();
    const keep = must(insertedDups[0], "keep");
    const dup1 = must(insertedDups[1], "dup1");
    const dup2 = must(insertedDups[2], "dup2");
    const dup3 = must(insertedDups[3], "dup3");

    const staleItems = await fx.db
      .insert(schema.contextItems)
      .values(
        Array.from({ length: 20 }, (_, i) => ({
          orgId,
          kind: "note" as const,
          scopeType: "org",
          scopeId: orgId,
          subjectKey: `stale-${i}`,
          title: `Stale ${i}`,
          content: `unique stale record ${i} alpha${i * 11} beta${i * 13}`,
          trust: "high" as const,
          verified: false,
          confidence: 0.5,
          relevance: 0.05,
          createdByKind: "agent",
          createdAt: old,
          updatedAt: old,
        })),
      )
      .returning();

    // 5 busy channels (30 messages each); channel 2 will fail its summary call.
    for (let c = 0; c < 5; c++) {
      const [chRow] = await fx.db
        .insert(schema.channels)
        .values({ orgId, name: `busy-${c}`, kind: "channel", visibility: "public" })
        .returning();
      const ch = must(chRow, `busy-${c}`);
      await fx.db.insert(schema.messages).values(
        Array.from({ length: 30 }, (_, m) => ({
          orgId,
          channelId: ch.id,
          authorType: "person" as const,
          authorUserId: ownerId,
          body: `channel-${c} msg ${m}`,
          createdAt: new Date(now.getTime() - (30 - m) * 1000),
        })),
      );
    }

    let summaryInFlight = 0;
    let peakSummaryInFlight = 0;
    let summaryWaiters: (() => void)[] = [];
    const syncSummaryBatch = () =>
      new Promise<void>((resolve) => {
        summaryWaiters.push(resolve);
        if (summaryWaiters.length >= 3) {
          const release = summaryWaiters;
          summaryWaiters = [];
          for (const done of release) done();
        } else {
          setTimeout(resolve, 25);
        }
      });
    const concurrentGateway = {
      ...fx.context.gateway,
      async complete(req: { messages: { content: string }[] }) {
        summaryInFlight++;
        if (summaryInFlight > peakSummaryInFlight) peakSummaryInFlight = summaryInFlight;
        try {
          await syncSummaryBatch();
          if (req.messages[0]?.content.includes("channel-2 ")) throw new Error("transient failure");
          return { text: "Period summary ok.", usage: { inputTokens: 10, outputTokens: 5 } };
        } finally {
          summaryInFlight--;
        }
      },
    } as unknown as typeof fx.context.gateway;

    await fx.db.delete(schema.outbox);
    q.reset();
    const res = await consolidateOrg({ ...fx.context, gateway: concurrentGateway }, orgId, now);
    expect(res.merged).toBe(3);
    expect(res.archived).toBe(20);
    // Concurrency across busy channels is > 1 and <= 3.
    expect(peakSummaryInFlight).toBe(3);
    // 4 succeeded period summaries created despite channel-2 throwing.
    const summaries = await fx.db
      .select()
      .from(schema.contextItems)
      .where(eq(schema.contextItems.kind, "period_summary"));
    expect(summaries).toHaveLength(4);
    // Outbox inserts: 1 for dup merges + 1 for 20 stale items + 4 from insertContextItem (period summaries) = 6 (not 30+).
    expect(q.counts.outboxInserts).toBe(6);

    // Verify exact folded fields on survivor.
    const [updatedKeep] = await fx.db.select().from(schema.contextItems).where(eq(schema.contextItems.id, keep.id));
    expect(updatedKeep?.recurrence).toBe(7);
    expect(updatedKeep?.trust).toBe("low");
    expect(updatedKeep?.verified).toBe(false);
    expect(updatedKeep?.confidence).toBeCloseTo(0.9, 5);
    expect(updatedKeep?.relevance).toBeCloseTo(0.9, 5);
    expect(updatedKeep?.evidence).toHaveLength(3);
    expect(updatedKeep?.sourceIds).toHaveLength(4);

    // Every duplicate archived pointing to survivor.
    for (const dup of [dup1, dup2, dup3]) {
      const [row] = await fx.db.select().from(schema.contextItems).where(eq(schema.contextItems.id, dup.id));
      expect(row?.status).toBe("archived");
      expect(row?.supersededBy).toBe(keep.id);
    }

    // All 24 touched items (keep + 3 dups + 20 stale) have search.index jobs.
    const indexedIds = new Set(
      (await fx.db.select().from(schema.outbox))
        .filter((j) => j.kind === "search.index")
        .map((j) => String(j.payload.sourceId)),
    );
    for (const id of [keep.id, dup1.id, dup2.id, dup3.id, ...staleItems.map((s) => s.id)]) {
      expect(indexedIds.has(id)).toBe(true);
    }

    // Also verify reviewer-active branch (interval > 0) refreshes busy channels with bounded concurrency <= 3.
    await fx.db.delete(schema.contextItems).where(eq(schema.contextItems.kind, "period_summary"));
    await fx.db
      .insert(schema.organizationSettings)
      .values({ orgId, memoryReviewInterval: 10 })
      .onConflictDoUpdate({ target: schema.organizationSettings.orgId, set: { memoryReviewInterval: 10 } });
    peakSummaryInFlight = 0;
    const revRes = await consolidateOrg({ ...fx.context, gateway: concurrentGateway }, orgId, now);
    expect(revRes).toEqual({
      merged: 0,
      archived: 0,
      expired: 0,
      unconfirmed: 0,
      proposals: 0,
      linked: 0,
      skills: 0,
      shared: 0,
      skillsArchived: 0,
    });
    expect(peakSummaryInFlight).toBe(3);
  });

  test("consolidateByMeaning skips relatedIds via Set and batches winner/loser outbox inserts; enqueueIdleReflections batches with dedupe", async () => {
    f = await setup();
    const q = trackDbQueries(f.db);
    const now = new Date();
    const oldDate = new Date(now.getTime() - 5 * 86_400_000);
    const seeded = await f.db
      .insert(schema.contextItems)
      .values([
        {
          orgId: f.org.id,
          kind: "fact",
          scopeType: "org",
          scopeId: f.org.id,
          subjectKey: "deploy schedule",
          title: "Deploy schedule",
          content: "Production deploys happen on Tuesday mornings.",
          createdAt: new Date(oldDate.getTime() - 2_000),
          updatedAt: new Date(oldDate.getTime() - 2_000),
        },
        {
          orgId: f.org.id,
          kind: "fact",
          scopeType: "org",
          scopeId: f.org.id,
          subjectKey: "deploy schedule",
          title: "Deploy schedule",
          content: "We ship production deploys every Tuesday.",
          createdAt: oldDate,
          updatedAt: oldDate,
        },
      ])
      .returning();
    const alreadyLinked = must(seeded[0], "alreadyLinked");
    const olderMatch = must(seeded[1], "olderMatch");

    await f.db.insert(schema.contextItems).values({
      orgId: f.org.id,
      kind: "fact",
      scopeType: "org",
      scopeId: f.org.id,
      subjectKey: "deploy schedule",
      title: "Deploy schedule",
      content: "Production deploys run on Tuesdays.",
      relatedIds: [alreadyLinked.id],
      createdAt: new Date(now.getTime() - 2_000),
      updatedAt: new Date(now.getTime() - 1_000),
    });

    const judge = createFakeJudge((kind) => (kind === "memory_relation" ? "same" : undefined));

    await f.db.delete(schema.outbox);
    q.reset();
    const judged = await consolidateByMeaning({ ...f.context, judge }, f.org.id, now);
    expect(judged.moved).toBe(1);
    // `alreadyLinked` was skipped; only `olderMatch` was sent to the judge.
    const judgedTexts = judge.calls.flatMap((c) =>
      ((c.state.existing_items as { content?: string }[] | undefined) ?? []).map((item) => item.content ?? ""),
    );
    expect(judgedTexts.some((t) => t.includes("Tuesday mornings"))).toBe(false);
    expect(judgedTexts.some((t) => t.includes("every Tuesday"))).toBe(true);
    // Both winner & loser enqueued in a single batched INSERT INTO outbox.
    expect(q.counts.outboxInserts).toBe(1);
    const outboxJobs = await f.db.select().from(schema.outbox);
    expect(outboxJobs).toHaveLength(2);
    expect(outboxJobs.map((j) => j.payload.sourceId)).toContain(olderMatch.id);

    // enqueueIdleReflections batches multiple idle threads into 1 outbox INSERT and dedupes on rerun.
    const idleTime = new Date(now.getTime() - 3 * 3600_000);
    for (let t = 0; t < 4; t++) {
      const rootId = Bun.randomUUIDv7();
      await f.db.insert(schema.messages).values([
        {
          id: rootId,
          orgId: f.org.id,
          channelId: f.general.id,
          threadId: rootId,
          authorType: "person",
          authorUserId: f.owner.id,
          body: `thread ${t} start`,
          createdAt: idleTime,
        },
        {
          orgId: f.org.id,
          channelId: f.general.id,
          threadId: rootId,
          authorType: "person",
          authorUserId: f.owner.id,
          body: `thread ${t} reply`,
          createdAt: new Date(idleTime.getTime() + 1000),
        },
      ]);
    }
    await f.db.delete(schema.outbox);
    q.reset();
    const queued1 = await enqueueIdleReflections(f.context, now);
    expect(queued1).toBe(4);
    expect(q.counts.outboxInserts).toBe(1);
    expect((await f.db.select().from(schema.outbox)).length).toBe(4);
    // Re-running with same state hits onConflictDoNothing without adding duplicate rows.
    await enqueueIdleReflections(f.context, now);
    expect((await f.db.select().from(schema.outbox)).length).toBe(4);
  });
});

describe("learned-skills pre-bucketing, clustering edge cases, and outbox batching", () => {
  test("promoteHowTos preserves agent isolation, overlap edge cases, and batches cluster search.index enqueues", async () => {
    const fx = await setup();
    f = fx;
    const q = trackDbQueries(fx.db);
    const agentB = await createAgent(
      fx.db,
      fx.owner.id,
      fx.org.id,
      {
        name: "Beta",
        handle: "beta",
        instructions: "help",
        model: fx.agent.model,
      },
      { model: fx.agent.model },
    );

    const notes = await fx.db
      .insert(schema.contextItems)
      .values([
        // Agent A: qualifying seed + matching sibling (high trust) + excluded low-trust + excluded disputed + Agent B
        {
          orgId: fx.org.id,
          kind: "note",
          scopeType: "agent",
          scopeId: fx.agent.id,
          agentId: fx.agent.id,
          subjectKey: "howto deploy staging cluster",
          title: "Deploy 1",
          content: "Step 1",
          trust: "high",
          verified: true,
          relevance: 0.9,
          recurrence: 4,
          createdByKind: "agent",
        },
        {
          orgId: fx.org.id,
          kind: "note",
          scopeType: "agent",
          scopeId: fx.agent.id,
          agentId: fx.agent.id,
          subjectKey: "howto deploy staging verification",
          title: "Deploy 2",
          content: "Step 2",
          trust: "high",
          verified: true,
          relevance: 0.9,
          recurrence: 1,
          createdByKind: "agent",
        },
        {
          orgId: fx.org.id,
          kind: "note",
          scopeType: "agent",
          scopeId: fx.agent.id,
          agentId: fx.agent.id,
          subjectKey: "howto deploy staging cluster",
          title: "Deploy Low Trust",
          content: "Untrusted step",
          trust: "low",
          verified: false,
          relevance: 0.9,
          recurrence: 1,
          createdByKind: "agent",
        },
        {
          orgId: fx.org.id,
          kind: "note",
          scopeType: "agent",
          scopeId: fx.agent.id,
          agentId: fx.agent.id,
          subjectKey: "howto deploy staging cluster",
          title: "Deploy Disputed",
          content: "Disputed step",
          trust: "high",
          disputed: true,
          verified: true,
          relevance: 0.9,
          recurrence: 1,
          createdByKind: "agent",
        },
        // Agent B: identical subjectKey must NOT be pulled into Agent A's cluster
        {
          orgId: fx.org.id,
          kind: "note",
          scopeType: "agent",
          scopeId: agentB.id,
          agentId: agentB.id,
          subjectKey: "howto deploy staging cluster",
          title: "Beta Deploy",
          content: "Beta step",
          trust: "high",
          verified: true,
          relevance: 0.9,
          recurrence: 1,
          createdByKind: "agent",
        },
      ])
      .returning();
    const note0 = must(notes[0], "note0");
    const note1 = must(notes[1], "note1");

    const runs = await fx.db
      .insert(schema.agentRuns)
      .values([
        {
          orgId: fx.org.id,
          agentId: fx.agent.id,
          channelId: fx.general.id,
          threadRootId: Bun.randomUUIDv7(),
          triggerMessageId: Bun.randomUUIDv7(),
          trigger: "mention",
          hop: 1,
          status: "done",
          createdAt: new Date("2026-12-01T10:00:00Z"),
        },
        {
          orgId: fx.org.id,
          agentId: fx.agent.id,
          channelId: fx.general.id,
          threadRootId: Bun.randomUUIDv7(),
          triggerMessageId: Bun.randomUUIDv7(),
          trigger: "mention",
          hop: 1,
          status: "done",
          createdAt: new Date("2026-12-02T10:00:00Z"),
        },
      ])
      .returning();
    await fx.db.insert(schema.contextUsage).values([
      { orgId: fx.org.id, runId: must(runs[0], "run0").id, itemId: note0.id },
      { orgId: fx.org.id, runId: must(runs[1], "run1").id, itemId: note0.id },
    ]);

    const prompts: string[] = [];
    const skillGateway = {
      ...fx.context.gateway,
      async complete(req: { messages: { content: string }[] }) {
        prompts.push(req.messages[0]?.content ?? "");
        return {
          text: JSON.stringify({
            name: "staging-deploy",
            description: "Deploy safely to staging cluster",
            body: "# Steps\n1. Run deploy.\n2. Verify staging.",
          }),
          usage: { inputTokens: 10, outputTokens: 20 },
        };
      },
    } as unknown as typeof fx.context.gateway;
    const safeJudge = createFakeJudge(() => undefined);

    await fx.db.delete(schema.outbox);
    q.reset();
    const promoted = await promoteHowTos({ ...fx.context, gateway: skillGateway, judge: safeJudge }, fx.org.id, 3);
    expect(promoted).toBe(1);
    // Prompt includes ONLY Agent A's two eligible matching notes in exact order.
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("n1 Deploy 1: Step 1");
    expect(prompts[0]).toContain("n2 Deploy 2: Step 2");
    expect(prompts[0]).not.toContain("Deploy Low Trust");
    expect(prompts[0]).not.toContain("Deploy Disputed");
    expect(prompts[0]).not.toContain("Beta Deploy");
    // Outbox: 1 batched search.index insert for the 2 cluster notes + 1 learned-line enqueue = 2 (not 3).
    expect(q.counts.outboxInserts).toBe(2);
    const searchJobs = (await fx.db.select().from(schema.outbox)).filter((j) => j.kind === "search.index");
    expect(searchJobs.map((j) => j.payload.sourceId).sort()).toEqual([note0.id, note1.id].sort());
  });

  test("shareAcrossAgents groups in-place without spread copies and batches outbox inserts", async () => {
    const fx = await setup();
    f = fx;
    const q = trackDbQueries(fx.db);
    const agentB = await createAgent(
      fx.db,
      fx.owner.id,
      fx.org.id,
      {
        name: "Beta",
        handle: "beta",
        instructions: "help",
        model: fx.agent.model,
      },
      { model: fx.agent.model },
    );
    const agentC = await createAgent(
      fx.db,
      fx.owner.id,
      fx.org.id,
      {
        name: "Gamma",
        handle: "gamma",
        instructions: "help",
        model: fx.agent.model,
      },
      { model: fx.agent.model },
    );
    const agentIds = [fx.agent.id, agentB.id, agentC.id];
    const baseTime = Date.now() - 100_000;
    const orgId = fx.org.id;
    const channelId = fx.general.id;
    const at = new Date(baseTime).toISOString();

    // 12 lessons on same subject across 3 agents + 2 lessons for single agent only
    await fx.db.insert(schema.contextItems).values([
      ...Array.from({ length: 12 }, (_, i) => {
        const agentId = must(agentIds[i % 3], "agentId");
        return {
          orgId,
          kind: "lesson" as const,
          scopeType: "agent",
          scopeId: agentId,
          agentId,
          subjectKey: "invoice-format",
          title: `Invoice ${i}`,
          content: `Use ISO dates on invoices v${i}`,
          channelIds: [channelId],
          trust: "high" as const,
          verified: true,
          confidence: i === 5 ? 0.95 : 0.7,
          pinned: i === 9,
          evidence: [{ type: "human" as const, ref: `ev-${i}`, at }],
          createdByKind: "agent",
          updatedAt: new Date(baseTime + i * 1000),
        };
      }),
      // Single-agent only: must NOT be shared
      {
        orgId,
        kind: "lesson" as const,
        scopeType: "agent",
        scopeId: fx.agent.id,
        agentId: fx.agent.id,
        subjectKey: "solo-topic",
        title: "Solo 1",
        content: "Solo",
        channelIds: [channelId],
        trust: "high" as const,
        verified: true,
        createdByKind: "agent",
      },
      {
        orgId,
        kind: "lesson" as const,
        scopeType: "agent",
        scopeId: fx.agent.id,
        agentId: fx.agent.id,
        subjectKey: "solo-topic",
        title: "Solo 2",
        content: "Solo",
        channelIds: [channelId],
        trust: "high" as const,
        verified: true,
        createdByKind: "agent",
      },
    ]);

    await fx.db.delete(schema.outbox);
    q.reset();
    const shared = await shareAcrossAgents(fx.context, orgId);
    expect(shared).toBe(1);
    // 1 outbox insert inside insertContextItem (shared item) + 1 batched insert for all 12 archived items = 2 (not 13).
    expect(q.counts.outboxInserts).toBe(2);
    const outboxJobs = (await fx.db.select().from(schema.outbox)).filter((j) => j.kind === "search.index");
    expect(outboxJobs).toHaveLength(13);

    const [orgLesson] = await fx.db.select().from(schema.contextItems).where(eq(schema.contextItems.scopeType, "org"));
    expect(orgLesson?.content).toBe("Use ISO dates on invoices v11");
    expect(orgLesson?.confidence).toBeCloseTo(0.95, 5);
    expect(orgLesson?.pinned).toBe(true);
    expect(orgLesson?.evidence).toHaveLength(12);
  });
});

describe("agent-status loadDelegatorAgentStats O(N) parity", () => {
  test("computes identical status, queuedMessages, turnStartedAt, waitingFor order, and lastActivityAt across all wait reasons and edge cases", async () => {
    f = await setup();
    const orgId = f.org.id;
    const channelId = f.general.id;
    const model = f.agent.model;
    const createdAgents = await f.db
      .insert(schema.agents)
      .values(
        Array.from({ length: 7 }, (_, i) => ({
          orgId,
          name: `Agent ${i}`,
          handle: `agent${i}`,
          instructions: "work",
          model,
        })),
      )
      .returning();
    const a0 = must(createdAgents[0], "a0").id;
    const a1 = must(createdAgents[1], "a1").id;
    const a2 = must(createdAgents[2], "a2").id;
    const a3 = must(createdAgents[3], "a3").id;
    const a4 = must(createdAgents[4], "a4").id;
    const a5 = must(createdAgents[5], "a5").id;
    const a6 = must(createdAgents[6], "a6").id;

    const ts0 = new Date("2026-12-20T10:00:00.000Z");
    const ts1 = new Date("2026-12-20T10:01:00.000Z");
    const ts2 = new Date("2026-12-20T10:02:00.000Z");
    const ts3 = new Date("2026-12-20T10:03:00.000Z");

    const baseRun = (agentId: string) => ({
      orgId,
      agentId,
      channelId,
      threadRootId: Bun.randomUUIDv7(),
      triggerMessageId: Bun.randomUUIDv7(),
      trigger: "mention" as const,
      hop: 1,
    });

    const insertedRuns = await f.db
      .insert(schema.agentRuns)
      .values([
        // Agent 0: two running runs (different start timestamps) + queued run + pending/after msgs
        {
          ...baseRun(a0),
          status: "running",
          workingSince: ts2,
          startedAt: ts0,
          createdAt: ts0,
          heartbeatAt: ts3,
          updatedAt: ts1,
          pendingMessageIds: [Bun.randomUUIDv7(), Bun.randomUUIDv7()],
          afterMessageIds: [Bun.randomUUIDv7()],
        },
        {
          ...baseRun(a0),
          status: "running",
          workingSince: null,
          startedAt: ts1,
          createdAt: ts0,
          heartbeatAt: ts1,
          updatedAt: ts2,
        },
        {
          ...baseRun(a0),
          status: "queued",
          createdAt: ts0,
          updatedAt: ts1,
        },
        // Agent 1: waiting_approval + waiting_input (plain input wait)
        {
          ...baseRun(a1),
          status: "waiting_approval",
          createdAt: ts0,
          updatedAt: ts1,
        },
        {
          ...baseRun(a1),
          status: "waiting_input",
          createdAt: ts0,
          updatedAt: ts2,
        },
        // Agent 2: waiting_input with secret request (should have "secret" NOT "input")
        {
          ...baseRun(a2),
          status: "waiting_input",
          createdAt: ts0,
          updatedAt: ts1,
        },
        // Agent 3: waiting_input with computer wait (waitingMachineId) + open question (both "computer" and "input")
        {
          ...baseRun(a3),
          status: "waiting_input",
          waitingMachineId: Bun.randomUUIDv7(),
          createdAt: ts0,
          updatedAt: ts1,
        },
        // Agent 4: done run only (status "ready", lastActivityAt from finishedAt)
        {
          ...baseRun(a4),
          status: "done",
          finishedAt: ts2,
          createdAt: ts0,
          updatedAt: ts1,
        },
      ])
      .returning();

    // Open secret for Agent 2's run
    await f.db.insert(schema.secretRequests).values({
      orgId,
      runId: must(insertedRuns[5], "run5").id,
      agentId: a2,
      channelId,
      toolUseId: "tool-secret-1",
      requestedForUserId: f.owner.id,
      name: "API_KEY",
      purpose: "need api key",
      targetKind: "env",
      publicKey: "fake-public-key",
      status: "pending",
      expiresAt: new Date(Date.now() + 60_000),
      createdAt: new Date(),
    });
    // Open question for Agent 3's run
    await f.db.insert(schema.agentQuestions).values({
      orgId,
      runId: must(insertedRuns[6], "run6").id,
      agentId: a3,
      channelId,
      toolUseId: "tool-question-1",
      text: "Proceed?",
      status: "open",
      expiresAt: new Date(Date.now() + 60_000),
    });
    // Pending wakes: Agent 5 has task_limit wake (queued), Agent 0 has normal wake, Agent 6 has nothing (ready)
    await f.db.insert(schema.outbox).values([
      {
        orgId,
        kind: INBOX_JOB,
        payload: { agentId: a5, parkReason: "task_limit" },
        status: "pending",
        createdAt: ts3,
        nextAttemptAt: ts3,
      },
      {
        orgId,
        kind: LATER_JOB,
        payload: { agentId: a0 },
        status: "pending",
        createdAt: ts1,
        nextAttemptAt: ts1,
      },
    ]);

    // Include duplicate agentId in input to verify deduplication & map key order.
    const stats = await loadDelegatorAgentStats(f.db, orgId, [a0, a1, a2, a3, a4, a5, a6, a0]);
    expect([...stats.keys()]).toEqual([a0, a1, a2, a3, a4, a5, a6]);

    expect(stats.get(a0)).toEqual({
      agentId: a0,
      status: "working",
      // 1 queued run + 1 pending wake + 2 pendingMessageIds + 1 afterMessageIds = 5
      queuedMessages: 5,
      // min(ts2, ts1) = ts1
      turnStartedAt: ts1.toISOString(),
      waitingFor: [],
      lastActivityAt: ts3.toISOString(),
    });
    expect(stats.get(a1)).toEqual({
      agentId: a1,
      status: "ready",
      queuedMessages: 0,
      turnStartedAt: null,
      waitingFor: ["approval", "input"],
      lastActivityAt: ts2.toISOString(),
    });
    expect(stats.get(a2)).toEqual({
      agentId: a2,
      status: "ready",
      queuedMessages: 0,
      turnStartedAt: null,
      waitingFor: ["secret"],
      lastActivityAt: ts1.toISOString(),
    });
    expect(stats.get(a3)).toEqual({
      agentId: a3,
      status: "ready",
      queuedMessages: 0,
      turnStartedAt: null,
      waitingFor: ["computer", "input"],
      lastActivityAt: ts1.toISOString(),
    });
    expect(stats.get(a4)).toEqual({
      agentId: a4,
      status: "ready",
      queuedMessages: 0,
      turnStartedAt: null,
      waitingFor: [],
      lastActivityAt: ts2.toISOString(),
    });
    expect(stats.get(a5)).toEqual({
      agentId: a5,
      status: "queued",
      queuedMessages: 1,
      turnStartedAt: null,
      waitingFor: ["task_limit"],
      lastActivityAt: ts3.toISOString(),
    });
    expect(stats.get(a6)).toEqual({
      agentId: a6,
      status: "ready",
      queuedMessages: 0,
      turnStartedAt: null,
      waitingFor: [],
      lastActivityAt: null,
    });
  });
});

describe("content-pipeline card counting and zero-RegExp ownerAgent parity", () => {
  test("computes exact cardCount per plan list and matches ownerAgent on all word-boundary and metacharacter edge cases", async () => {
    const fx = await setup();
    f = fx;
    const defaults = { model: fx.agent.model };
    const jose = await createAgent(
      fx.db,
      fx.owner.id,
      fx.org.id,
      { name: "José", handle: "jose", instructions: "design", model: fx.agent.model },
      defaults,
    );
    const rosa = await createAgent(
      fx.db,
      fx.owner.id,
      fx.org.id,
      { name: "Rosa", handle: "designer-rosa", instructions: "design", model: fx.agent.model },
      defaults,
    );
    const jo = await createAgent(
      fx.db,
      fx.owner.id,
      fx.org.id,
      { name: "Jo", handle: "jo", instructions: "design", model: fx.agent.model },
      defaults,
    );
    const dotted = await createAgent(
      fx.db,
      fx.owner.id,
      fx.org.id,
      { name: "Cia.Verde", handle: "ciaverde", instructions: "design", model: fx.agent.model },
      defaults,
    );
    const fallback = await createAgent(
      fx.db,
      fx.owner.id,
      fx.org.id,
      { name: "Lucas", handle: "lucas", instructions: "video", model: fx.agent.model },
      defaults,
    );

    const listsByClient: Record<string, PortalList[]> = {
      "cafe-a": [
        { id: "l-00000001", name: "Semana 1", kind: "plan", week: { from: "2026-12-14", to: "2026-12-20" } },
        { id: "l-00000002", name: "Semana 2", kind: "plan", week: { from: "2026-12-21", to: "2026-12-27" } },
        { id: "l-00000003", name: "Materiais", kind: "materials" },
      ],
      "cafe-b": [{ id: "l-00000004", name: "Semana 1", kind: "plan", week: { from: "2026-12-14", to: "2026-12-20" } }],
    };
    const makeCard = (partial: {
      id: string;
      client: string;
      list: string | null;
      title: string;
      type: PortalCard["type"];
      updatedAt: number;
      material?: boolean;
    }): PortalCard =>
      ({
        ...partial,
        caption: "",
        state: "todo",
        members: [],
        files: [],
      }) as unknown as PortalCard;
    const cards: PortalCard[] = [
      makeCard({
        id: "c-00000001",
        client: "cafe-a",
        list: "l-00000001",
        title: "A1",
        type: "carousel",
        updatedAt: 10,
      }),
      makeCard({
        id: "c-00000002",
        client: "cafe-a",
        list: "l-00000001",
        title: "A2",
        type: "carousel",
        updatedAt: 20,
      }),
      makeCard({
        id: "c-00000003",
        client: "cafe-a",
        list: "l-00000001",
        title: "A3",
        type: "carousel",
        updatedAt: 30,
      }),
      makeCard({
        id: "c-00000004",
        client: "cafe-a",
        list: "l-00000003",
        title: "Mat",
        type: "image",
        material: true,
        updatedAt: 40,
      }),
      makeCard({ id: "c-00000005", client: "cafe-a", list: null, title: "Unlisted", type: "image", updatedAt: 50 }),
      makeCard({ id: "c-00000006", client: "cafe-b", list: "l-00000004", title: "B1", type: "reel", updatedAt: 60 }),
    ];
    const createdByTitle = new Map<string, string[]>();
    const fakePortal = {
      async clients() {
        return Object.keys(listsByClient);
      },
      async lists(c: string) {
        return listsByClient[c] ?? [];
      },
      async cards(c?: string) {
        return c ? cards.filter((x) => x.client === c) : cards;
      },
      async items() {
        return [];
      },
      async clientLooks() {
        return { colors: {}, logos: {} };
      },
      async createCard(
        c: string,
        data: {
          title: string;
          type: PortalCard["type"];
          state: PortalCard["state"];
          list?: string;
          members?: string[];
        },
      ) {
        createdByTitle.set(data.title, data.members ?? []);
        return {
          id: `c-${(100 + createdByTitle.size).toString(16).padStart(8, "0")}`,
          client: c,
          list: data.list ?? null,
          title: data.title,
          caption: "",
          type: data.type,
          state: data.state,
          members: data.members ?? [],
          files: [],
          updatedAt: Date.now(),
        };
      },
    } as unknown as ApprovalPortal;

    const grid = await createConversationArtifact(
      fx.artifactDeps,
      { type: "agent", agentId: fx.agent.id, channelId: fx.general.id, runId: null },
      fx.org.id,
      {
        title: "Grade",
        content: {
          kind: "block",
          spec: {
            parts: [
              {
                type: "schedule_grid",
                name: "grade",
                account: "@cafe-a",
                items: [
                  { id: "p1", day: "2026-12-15", title: "Accent exact", format: "Carrossel", owner: "Jose" },
                  { id: "p2", day: "2026-12-15", title: "Inside word miss", format: "Carrossel", owner: "Rosana" },
                  {
                    id: "p3",
                    day: "2026-12-15",
                    title: "Second occurrence hit",
                    format: "Carrossel",
                    owner: "Rosana e Rosa",
                  },
                  { id: "p4", day: "2026-12-15", title: "Alnum suffix miss", format: "Carrossel", owner: "Rosa2" },
                  { id: "p5", day: "2026-12-15", title: "Hyphen boundary hit", format: "Carrossel", owner: "Rosa-2" },
                  { id: "p6", day: "2026-12-15", title: "At prefix hit", format: "Carrossel", owner: "Equipe @jose" },
                  { id: "p7", day: "2026-12-15", title: "Short exact hit", format: "Carrossel", owner: "Jo" },
                  { id: "p8", day: "2026-12-15", title: "Short word miss", format: "Carrossel", owner: "Jo e Maria" },
                  {
                    id: "p9",
                    day: "2026-12-15",
                    title: "Dot metachar miss",
                    format: "Carrossel",
                    owner: "Equipe CiaXVerde",
                  },
                  {
                    id: "p10",
                    day: "2026-12-15",
                    title: "Dot metachar hit",
                    format: "Carrossel",
                    owner: "Equipe Cia.Verde",
                  },
                  { id: "p11", day: "2026-12-15", title: "No owner fallback", format: "Carrossel" },
                ],
              },
            ],
          },
        },
      },
    );

    const deps = { ...fx.artifactDeps, portal: fakePortal, pubsub: fx.pubsub };
    const plan = await orchestrateBlockNextStep(deps, fx.owner.id, fx.org.id, grid.id);
    // Exact card counts per plan list across clients (including 0-card list).
    const cafeALists = plan.options.listsByClient["cafe-a"] ?? [];
    expect(cafeALists.map((l) => [l.id, l.cardCount]).sort()).toEqual([
      ["l-00000001", 3],
      ["l-00000002", 0],
    ]);
    const cafeBLists = plan.options.listsByClient["cafe-b"] ?? [];
    expect(cafeBLists.map((l) => [l.id, l.cardCount])).toEqual([["l-00000004", 1]]);

    const exec = await executeBlockPipeline(deps, fx.owner.id, fx.org.id, grid.id, {
      version: 1,
      clientRequestId: "owner-boundary-parity",
      action: "batch_schedule_cards",
      agentId: fallback.id,
      client: "cafe-a",
      listId: "l-00000001",
    });
    expect(exec.execution.createdCards).toHaveLength(11);
    expect(createdByTitle.get("Accent exact")).toEqual([jose.id]);
    expect(createdByTitle.get("Inside word miss")).toEqual([]);
    expect(createdByTitle.get("Second occurrence hit")).toEqual([rosa.id]);
    expect(createdByTitle.get("Alnum suffix miss")).toEqual([]);
    expect(createdByTitle.get("Hyphen boundary hit")).toEqual([rosa.id]);
    expect(createdByTitle.get("At prefix hit")).toEqual([jose.id]);
    expect(createdByTitle.get("Short exact hit")).toEqual([jo.id]);
    expect(createdByTitle.get("Short word miss")).toEqual([]);
    expect(createdByTitle.get("Dot metachar miss")).toEqual([]);
    expect(createdByTitle.get("Dot metachar hit")).toEqual([dotted.id]);
    expect(createdByTitle.get("No owner fallback")).toEqual([fallback.id]);
  });
});
