import { afterEach, describe, expect, test } from "bun:test";
import type { BlobStore, BlobStoreResolver } from "@dougbot/adapters";
import { and, countQueries, type Database, eq, inArray, isNull, schema } from "@dougbot/db";
import {
  addChannelMember,
  applyMemoryCleanup,
  createAgent,
  createArtifact,
  createChannel,
  createFolder,
  createWikiPage,
  decideProposal,
  deleteAgentRoutines,
  deleteChannelRoutines,
  deleteFolder,
  ForbiddenError,
  fileArtifacts,
  getWikiPage,
  importWikiPages,
  insertContextItem,
  insertLiveArtifact,
  insertMessage,
  listFolders,
  listProposals,
  listWikiVersions,
  memorySource,
  NotFoundError,
  openAgentDm,
  openPersonAgentDm,
  proposeChange,
  proposeMemoryCorrection,
  proposeSettings,
  renameWikiPage,
  revertMemoryCleanup,
  setWikiFolderAudience,
  surfaceRoomFiles,
  WAITING_GROUP,
} from "../src";
import { newLiveDoc } from "../src/live/preview";
import { addMember, type Fixture, makeAdmin, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const DEFAULTS = { model: "claude-sonnet-5-5" };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function countTxAndSql<T>(db: Database, fn: () => Promise<T>) {
  let tx = 0;
  const origTx = db.transaction.bind(db);
  (db as unknown as { transaction: Database["transaction"] }).transaction = ((
    ...args: Parameters<Database["transaction"]>
  ) => {
    tx++;
    return origTx(...args);
  }) as Database["transaction"];
  try {
    const { result, queries } = await countQueries(fn);
    return { result, sql: queries, tx };
  } finally {
    (db as unknown as { transaction: Database["transaction"] }).transaction = origTx;
  }
}

describe("artifacts batching", () => {
  test("fileArtifacts batches reads, checks and audit writes with atomic refusal parity", async () => {
    f = await setup({});
    const owner = { type: "person" as const, userId: f.owner.id };
    const member = await addMember(f.db, f.org.id, "member", "Bia");
    const memberActor = { type: "person" as const, userId: member.id };
    const folder = await createFolder(f.artifactDeps, owner, f.org.id, { name: "Arquivos" });

    const ids = Array.from({ length: 50 }, () => Bun.randomUUIDv7());
    await f.db.insert(schema.artifacts).values(
      ids.map((id, i) => ({
        id,
        orgId: f.org.id,
        kind: "table" as const,
        title: `Tabela ${i}`,
        channelId: f.general.id,
        createdByType: "person",
        createdById: f.owner.id,
        updatedByType: "person",
        updatedById: f.owner.id,
      })),
    );

    const {
      result: moved,
      sql,
      tx,
    } = await countTxAndSql(f.db, () => fileArtifacts(f.artifactDeps, owner, f.org.id, ids, folder.id));
    expect(moved).toHaveLength(50);
    expect(moved.every((a) => a.folderId === folder.id)).toBe(true);
    expect(sql).toBeLessThanOrEqual(12);
    expect(tx).toBe(1);

    const audits = await f.db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "artifact.filed"));
    expect(audits).toHaveLength(50);

    // Private channel file unreadable by member: entire call refuses and moves nothing.
    const secretChan = await createChannel(f.db, f.owner.id, f.org.id, { name: "privado", visibility: "private" });
    const secretFile = await createArtifact(f.artifactDeps, owner, f.org.id, {
      title: "Secreto",
      channelId: secretChan.id,
      content: { kind: "table", columns: ["a"], rows: [["1"]] },
    });
    const firstId = ids[0] ?? "";
    const folder2 = await createFolder(f.artifactDeps, owner, f.org.id, { name: "Destino" });
    await expect(
      fileArtifacts(f.artifactDeps, memberActor, f.org.id, [firstId, secretFile.id], folder2.id),
    ).rejects.toBeInstanceOf(NotFoundError);
    const [unchanged] = await f.db.select().from(schema.artifacts).where(eq(schema.artifacts.id, firstId));
    expect(unchanged?.folderId).toBe(folder.id);

    // Agent actor: files in its channel succeed in O(1) SQL; out-of-reach file refuses atomically.
    const agentActor = { type: "agent" as const, agentId: f.agent.id, channelId: f.general.id };
    const agentRes = await countTxAndSql(f.db, () =>
      fileArtifacts(f.artifactDeps, agentActor, f.org.id, ids.slice(0, 20), folder2.id),
    );
    expect(agentRes.result).toHaveLength(20);
    expect(agentRes.sql).toBeLessThanOrEqual(14);
    expect(agentRes.tx).toBe(1);

    // File in private Drive (not shared with everyone, made by person) is unreadable/unwritable to agent.
    const driveOnly = await createArtifact(f.artifactDeps, owner, f.org.id, {
      title: "Drive Privado",
      channelId: null,
      content: { kind: "table", columns: ["a"], rows: [["x"]] },
    });
    await f.db.update(schema.artifacts).set({ share: "conversation" }).where(eq(schema.artifacts.id, driveOnly.id));
    await expect(
      fileArtifacts(f.artifactDeps, agentActor, f.org.id, [firstId, driveOnly.id], null),
    ).rejects.toBeInstanceOf(NotFoundError);
    // File in private channel readable via share="everyone" is readable but NOT writable to agent -> ForbiddenError.
    await f.db.update(schema.artifacts).set({ share: "everyone" }).where(eq(schema.artifacts.id, secretFile.id));
    await expect(
      fileArtifacts(f.artifactDeps, agentActor, f.org.id, [firstId, secretFile.id], null),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  test("surfaceRoomFiles batches stuck room files per org while skipping connector files and restricted users", async () => {
    f = await setup({});
    const agent2 = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Helper", handle: "helper", role: "assistant", instructions: "help" },
      DEFAULTS,
    );
    const room = await openAgentDm(f.db, f.org.id, f.agent.id, agent2.id);

    // Create a member who cannot talk to agents.
    const silentMember = await addMember(f.db, f.org.id, "member", "Silent");
    const [everyoneRole] = await f.db
      .select()
      .from(schema.orgRoles)
      .where(and(eq(schema.orgRoles.orgId, f.org.id), eq(schema.orgRoles.kind, "everyone")));
    if (!everyoneRole) throw new Error("missing everyone role");
    await f.db
      .update(schema.orgRoles)
      .set({ permissions: everyoneRole.permissions.filter((p) => p !== "talk_to_agents") })
      .where(eq(schema.orgRoles.id, everyoneRole.id));

    const makeRun = async (userId: string) => {
      const msg = await insertMessage(f.db, {
        orgId: f.org.id,
        channelId: f.general.id,
        author: { type: "person", userId },
        body: "make file",
      });
      const [run] = await f.db
        .insert(schema.agentRuns)
        .values({
          orgId: f.org.id,
          agentId: f.agent.id,
          channelId: room.id,
          threadRootId: msg.id,
          triggerMessageId: msg.id,
          trigger: "dm",
          hop: 1,
          status: "done",
        })
        .returning();
      if (!run) throw new Error("missing run");
      return run.id;
    };

    const goodIds = Array.from({ length: 15 }, () => Bun.randomUUIDv7());
    const fromEmailId = Bun.randomUUIDv7();
    const silentId = Bun.randomUUIDv7();
    const goodRunIds = await Promise.all(goodIds.map(() => makeRun(f.owner.id)));
    const emailRunId = await makeRun(f.owner.id);
    const silentRunId = await makeRun(silentMember.id);

    await f.db.insert(schema.artifacts).values(
      [...goodIds, fromEmailId, silentId].map((id, i) => ({
        id,
        orgId: f.org.id,
        kind: "table" as const,
        title: `Room file ${i}`,
        channelId: room.id,
        inDrive: true,
        createdByType: "agent",
        createdById: f.agent.id,
        updatedByType: "agent",
        updatedById: f.agent.id,
      })),
    );
    await f.db.insert(schema.artifactVersions).values([
      ...goodIds.map((id, i) => ({
        orgId: f.org.id,
        artifactId: id,
        version: 1,
        blobKey: `k/${id}`,
        contentType: "application/json",
        size: 10,
        sha256: "a".repeat(64),
        authorType: "agent",
        authorId: f.agent.id,
        runId: goodRunIds[i] ?? null,
      })),
      {
        orgId: f.org.id,
        artifactId: fromEmailId,
        version: 1,
        blobKey: `k/${fromEmailId}`,
        contentType: "application/json",
        size: 10,
        sha256: "b".repeat(64),
        note: "From Gmail",
        authorType: "agent",
        authorId: f.agent.id,
        runId: emailRunId,
      },
      {
        orgId: f.org.id,
        artifactId: silentId,
        version: 1,
        blobKey: `k/${silentId}`,
        contentType: "application/json",
        size: 10,
        sha256: "c".repeat(64),
        authorType: "agent",
        authorId: f.agent.id,
        runId: silentRunId,
      },
    ]);

    const { result: moved, sql, tx } = await countTxAndSql(f.db, () => surfaceRoomFiles(f.db));
    expect(moved).toBe(15);
    expect(sql).toBeLessThanOrEqual(20);
    expect(tx).toBeLessThanOrEqual(2);

    const [stayedEmail] = await f.db.select().from(schema.artifacts).where(eq(schema.artifacts.id, fromEmailId));
    const [stayedSilent] = await f.db.select().from(schema.artifacts).where(eq(schema.artifacts.id, silentId));
    expect(stayedEmail?.channelId).toBe(room.id);
    expect(stayedSilent?.channelId).toBe(room.id);

    const movedRows = await f.db.select().from(schema.artifacts).where(inArray(schema.artifacts.id, goodIds));
    const targetChannels = new Set(movedRows.map((r) => r.channelId));
    expect(targetChannels.size).toBe(1);
    expect(targetChannels.has(room.id)).toBe(false);

    const audits = await f.db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "artifact.surfaced"));
    expect(audits).toHaveLength(15);
    const outboxRows = await f.db
      .select()
      .from(schema.outbox)
      .where(and(eq(schema.outbox.orgId, f.org.id), eq(schema.outbox.kind, "search.index")));
    const indexedIds = new Set(outboxRows.map((r) => (r.payload as { sourceId?: string }).sourceId));
    for (const id of goodIds) expect(indexedIds.has(id)).toBe(true);
  });

  test("storeLivePictures and copyLiveAssets bound concurrency, cache forConfig, preserve order and propagate errors", async () => {
    f = await setup({});
    let forConfigCalls = 0;
    let activeOps = 0;
    let maxConcurrent = 0;
    let failOnPutKey: string | null = null;

    const baseBlobs = f.artifactDeps.blobs;
    const wrapStore = (store: BlobStore): BlobStore => ({
      ...store,
      async get(key) {
        activeOps++;
        maxConcurrent = Math.max(maxConcurrent, activeOps);
        try {
          await sleep(10);
          return await store.get(key);
        } finally {
          activeOps--;
        }
      },
      async put(key, body, opts) {
        activeOps++;
        maxConcurrent = Math.max(maxConcurrent, activeOps);
        try {
          await sleep(10);
          if (failOnPutKey && key.includes(failOnPutKey)) throw new Error("injected S3 put failure");
          return await store.put(key, body, opts);
        } finally {
          activeOps--;
        }
      },
    });
    const blobs: BlobStoreResolver = {
      async forOrg(orgId) {
        const loc = await baseBlobs.forOrg(orgId);
        return { ...loc, store: wrapStore(loc.store) };
      },
      async forConfig(orgId, configId) {
        forConfigCalls++;
        const store = await baseBlobs.forConfig(orgId, configId);
        return wrapStore(store);
      },
    };
    const deps = { ...f.artifactDeps, blobs };
    const owner = { type: "person" as const, userId: f.owner.id };
    const pictures = Array.from({ length: 16 }, (_, i) => ({
      id: Bun.randomUUIDv7(),
      bytes: new Uint8Array([137, 80, 78, 71, i]),
      contentType: "image/png",
      width: 100 + i,
      height: 200 + i,
    }));

    const doc1 = newLiveDoc("slides");
    const created = await insertLiveArtifact(deps, owner, f.org.id, {
      kind: "slides",
      title: "Deck Original",
      doc: doc1,
      pictures,
    });
    doc1.destroy();

    expect(maxConcurrent).toBeGreaterThan(1);
    expect(maxConcurrent).toBeLessThanOrEqual(8);

    const origAssets = await f.db.select().from(schema.liveAssets).where(eq(schema.liveAssets.artifactId, created.id));
    expect(origAssets).toHaveLength(16);

    // Add 1 dangling asset row whose blob is missing — copy must skip it while keeping the remaining 16.
    const missingId = Bun.randomUUIDv7();
    await f.db.insert(schema.liveAssets).values({
      id: missingId,
      orgId: f.org.id,
      artifactId: created.id,
      storageConfigId: null,
      blobKey: "does/not/exist",
      contentType: "image/png",
      size: 10,
      sha256: "0".repeat(64),
      source: "imported",
      createdByType: "person",
      createdById: f.owner.id,
    });

    forConfigCalls = 0;
    maxConcurrent = 0;
    const doc2 = newLiveDoc("slides");
    const cloned = await insertLiveArtifact(deps, owner, f.org.id, {
      kind: "slides",
      title: "Deck Clone",
      doc: doc2,
      assetsFrom: created.id,
    });
    doc2.destroy();

    expect(forConfigCalls).toBe(1);
    expect(maxConcurrent).toBeGreaterThan(1);
    expect(maxConcurrent).toBeLessThanOrEqual(8);
    const copiedAssets = await f.db.select().from(schema.liveAssets).where(eq(schema.liveAssets.artifactId, cloned.id));
    expect(copiedAssets).toHaveLength(16);
    expect(copiedAssets.some((a) => a.id === missingId)).toBe(false);
    expect(new Set(copiedAssets.map((a) => a.id))).toEqual(new Set(pictures.map((p) => p.id)));

    // Error propagation check on storeLivePictures.
    failOnPutKey = pictures[3]?.id ?? null;
    const doc3 = newLiveDoc("slides");
    await expect(
      insertLiveArtifact(deps, owner, f.org.id, {
        kind: "slides",
        title: "Deck Fail",
        doc: doc3,
        pictures: pictures.slice(0, 6),
      }),
    ).rejects.toThrow("injected S3 put failure");
    doc3.destroy();
  });
});

describe("wiki batching", () => {
  test("importWikiPages batches inserts, links, claimLinks, and outbox within SQL budget", async () => {
    f = await setup({});
    const me = { type: "person" as const, userId: f.owner.id };
    const deps = { db: f.db, pubsub: f.pubsub };
    await createWikiPage(deps, me, f.org.id, {
      title: "Glossário",
      body: "Dangling links to [[Note 5]] and [[Alias Zero]].",
    });

    const notes = [
      { title: "Glossário", body: "From vault." },
      { title: "Dup", body: "First dup." },
      { title: "Dup", body: "Second dup." },
      { title: "###", body: "bad title" },
      { title: "Huge", body: "x".repeat(200_001) },
      ...Array.from({ length: 45 }, (_, i) => ({
        title: `Note ${i}`,
        folder: i % 2 === 0 ? "Docs" : "Guides",
        body: `Body ${i} links to [[Note ${(i + 1) % 45}]] and [[Glossário]].`,
        aliases: i === 0 ? ["Alias Zero"] : [],
      })),
    ];

    const { result, sql, tx } = await countTxAndSql(f.db, () =>
      importWikiPages(deps, f.owner.id, f.org.id, {
        source: { type: "obsidian", name: "Vault" },
        onConflict: "keep_both",
        importId: "imp-1",
        notes,
      }),
    );

    expect(result.created).toHaveLength(48);
    expect(result.failed).toEqual([
      { title: "###", reason: "title" },
      { title: "Huge", reason: "too_long" },
    ]);
    expect(result.created.some((p) => p.title === "Glossário (Vault)")).toBe(true);
    expect(
      result.created
        .filter((p) => p.title === "Dup")
        .map((p) => p.slug)
        .sort(),
    ).toEqual(["dup", "dup-2"]);
    expect(sql).toBeLessThanOrEqual(20);
    expect(tx).toBe(1);

    // Pre-existing dangling links were claimed!
    const glossario = await getWikiPage(f.db, me, f.org.id, "glossario");
    expect(glossario.links.every((l) => l.exists)).toBe(true);
    const note5 = await getWikiPage(f.db, me, f.org.id, "note-5");
    expect(note5.backlinks.some((b) => b.kind === "page" && b.slug === "glossario")).toBe(true);
    const note0 = await getWikiPage(f.db, me, f.org.id, "alias-zero");
    expect(note0.slug).toBe("note-0");

    // Retry with same importId is idempotent (deduplicated per folder/title: Glossário (Vault), Dup, Note 0).
    const retry = await importWikiPages(deps, f.owner.id, f.org.id, {
      source: { type: "obsidian", name: "Vault" },
      onConflict: "keep_both",
      importId: "imp-1",
      notes: notes.slice(0, 6),
    });
    expect(retry.created.length).toBe(3);
  });

  test("renameWikiPage batches backlink rewrites, versions, links, and outbox", async () => {
    f = await setup({});
    const me = { type: "person" as const, userId: f.owner.id };
    const deps = { db: f.db, pubsub: f.pubsub };
    const hub = await createWikiPage(deps, me, f.org.id, {
      title: "Old Hub",
      body: "Self link [[Old Hub]] and code `[[Old Hub]]`.",
    });
    await importWikiPages(deps, f.owner.id, f.org.id, {
      source: { type: "files", name: "Seed" },
      onConflict: "keep_both",
      notes: Array.from({ length: 30 }, (_, i) => ({
        title: `Ref ${i}`,
        body: `Check [[Old Hub#sec|the hub]] for info ${i}.`,
      })),
    });

    const {
      result: renamed,
      sql,
      tx,
    } = await countTxAndSql(f.db, () => renameWikiPage(deps, me, f.org.id, hub.id, { title: "New Hub" }));
    expect(renamed.title).toBe("New Hub");
    expect(renamed.slug).toBe("new-hub");
    expect(renamed.body).toBe("Self link [[New Hub]] and code `[[Old Hub]]`.");
    expect(sql).toBeLessThanOrEqual(30);
    expect(tx).toBe(1);

    const ref0 = await getWikiPage(f.db, me, f.org.id, "ref-0");
    expect(ref0.body).toBe("Check [[New Hub#sec|the hub]] for info 0.");
    expect(ref0.version).toBe(2);
    const versions = await listWikiVersions(f.db, me, f.org.id, "ref-0");
    expect(versions[0]?.noteCode).toBe("link_updated");
  });

  test("setWikiFolderAudience groups page updates by audience key", async () => {
    f = await setup({});
    const deps = { db: f.db, pubsub: f.pubsub };
    const bia = await addMember(f.db, f.org.id, "member", "Bia");
    await importWikiPages(deps, f.owner.id, f.org.id, {
      source: { type: "files", name: "Seed" },
      onConflict: "keep_both",
      folder: "Financeiro",
      notes: Array.from({ length: 60 }, (_, i) => ({
        title: `Fin ${i}`,
        body: `Body ${i}`,
      })),
    });

    const { result, sql, tx } = await countTxAndSql(f.db, () =>
      setWikiFolderAudience(
        deps,
        f.owner.id,
        f.org.id,
        "Financeiro",
        { roleIds: [], userIds: [f.owner.id, bia.id] },
        null,
      ),
    );
    expect(result.pages).toBe(60);
    expect(sql).toBeLessThanOrEqual(20);
    expect(tx).toBe(1);

    const rows = await f.db
      .select()
      .from(schema.wikiPages)
      .where(and(eq(schema.wikiPages.orgId, f.org.id), eq(schema.wikiPages.folder, "Financeiro")));
    expect(
      rows.every(
        (r) =>
          r.restricted &&
          r.audienceFolder === "Financeiro" &&
          r.audienceUserIds.includes(f.owner.id) &&
          r.audienceUserIds.includes(bia.id),
      ),
    ).toBe(true);
  });
});

describe("routines batching", () => {
  test("deleteAgentRoutines and deleteChannelRoutines batch updates, cleanup checks, and audit writes", async () => {
    f = await setup({});
    const routineDeps = { db: f.db, pubsub: f.pubsub };
    const inserted = await f.db
      .insert(schema.routines)
      .values(
        Array.from({ length: 25 }, (_, i) => ({
          orgId: f.org.id,
          agentId: f.agent.id,
          name: `Agent Routine ${i}`,
          prompt: "do work",
          target: { type: "channel", channelId: f.general.id },
          triggerType: "schedule",
          cron: "0 9 * * *",
          timezone: "UTC",
          active: i < 15,
          pausedReason: i === 20 ? "completed" : i === 21 ? "manual" : null,
          createdByUserId: f.owner.id,
        })),
      )
      .returning();

    // Attach 1 open routine_run to routine[0] to verify halt still runs for routines with open runs.
    const firstRoutine = inserted[0];
    const completedRoutine = inserted[20];
    const manualRoutine = inserted[21];
    if (!firstRoutine || !completedRoutine || !manualRoutine) throw new Error("missing routines");
    await f.db.insert(schema.routineRuns).values({
      orgId: f.org.id,
      routineId: firstRoutine.id,
      at: new Date(),
      trigger: "schedule",
      status: "queued",
    });

    await deleteAgentRoutines(routineDeps, f.owner.id, f.org.id, f.agent.id);

    const afterAgent = await f.db
      .select()
      .from(schema.routines)
      .where(
        inArray(
          schema.routines.id,
          inserted.map((r) => r.id),
        ),
      );
    expect(afterAgent.every((r) => !r.active && r.deletedAt !== null && r.nextRunAt === null)).toBe(true);
    expect(afterAgent.find((r) => r.id === completedRoutine.id)?.pausedReason).toBeNull();
    expect(afterAgent.find((r) => r.id === manualRoutine.id)?.pausedReason).toBe("manual");

    const [haltedRun] = await f.db
      .select()
      .from(schema.routineRuns)
      .where(eq(schema.routineRuns.routineId, firstRoutine.id));
    expect(haltedRun?.status).toBe("canceled");

    // Clean batch via deleteChannelRoutines: verify strict SQL & tx budget (<= 12 SQL, 1 tx for 25 routines).
    await f.db.insert(schema.routines).values(
      Array.from({ length: 25 }, (_, i) => ({
        orgId: f.org.id,
        agentId: f.agent.id,
        name: `Channel Routine ${i}`,
        prompt: "check channel",
        target: { type: "channel", channelId: f.general.id },
        triggerType: "schedule",
        cron: "0 10 * * *",
        timezone: "UTC",
        active: i < 15,
        createdByUserId: f.owner.id,
      })),
    );
    const { sql, tx } = await countTxAndSql(f.db, () =>
      deleteChannelRoutines(routineDeps, f.owner.id, f.org.id, f.general.id),
    );
    expect(sql).toBeLessThanOrEqual(12);
    expect(tx).toBe(1);

    const audits = await f.db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "routine.deleted"));
    expect(audits).toHaveLength(50);
  });
});

describe("memory cleanup batching", () => {
  test("applyMemoryCleanup and revertMemoryCleanup batch writes with byte-for-byte revert parity", async () => {
    f = await setup({});
    const origInstructions = "# Role\nWork hard.\n\n## Learned\n- Keep notes short.";
    await f.db.update(schema.agents).set({ instructions: origInstructions }).where(eq(schema.agents.id, f.agent.id));

    const itemIds: string[] = [];
    for (let i = 0; i < 50; i++) {
      const it = await insertContextItem(f.db, {
        orgId: f.org.id,
        agentId: f.agent.id,
        scopeType: "agent",
        scopeId: f.agent.id,
        kind: "fact",
        title: `Fact ${i}`,
        content: `Fact content ${i}.`,
        inclusion: i % 2 === 0 ? "essential" : "searchable",
        userControlled: false,
        createdByKind: "job",
      });
      itemIds.push(it.id);
    }
    const protectedRule = await insertContextItem(f.db, {
      orgId: f.org.id,
      agentId: f.agent.id,
      scopeType: "agent",
      scopeId: f.agent.id,
      kind: "rule",
      title: "Protected",
      content: "Must never be archived.",
      inclusion: "essential",
      userControlled: true,
      createdByKind: "person",
      createdById: f.owner.id,
    });

    const beforeRows = await f.db.select().from(schema.contextItems).where(inArray(schema.contextItems.id, itemIds));
    const beforeById = new Map(beforeRows.map((r) => [r.id, r]));

    const plan = {
      archive: [...itemIds.slice(0, 30), protectedRule.id].map((itemId) => ({ itemId, reason: "stale" })),
      merge: Array.from({ length: 10 }, (_, i) => ({
        sourceIds: [itemIds[30 + i * 2] ?? "", itemIds[30 + i * 2 + 1] ?? ""],
        content: `Merged summary ${i}.`,
        inclusion: "essential" as const,
        kind: "preference" as const,
      })),
      promoteToSkill: [],
      rewriteInstructions: {
        before: origInstructions,
        after: "# Role\nWork hard.\n- Keep notes short.",
        summary: "Folded learned rule",
      },
    };
    const [proposal] = await f.db
      .insert(schema.memoryCleanupProposals)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        status: "proposed",
        plan: plan as unknown as Record<string, unknown>,
        snapshot: null,
      })
      .returning();
    if (!proposal) throw new Error("missing proposal");

    const applied = await countTxAndSql(f.db, () => applyMemoryCleanup(f.db, f.owner.id, f.org.id, proposal.id));
    expect(applied.result.status).toBe("applied");
    const createdIds = applied.result.snapshot?.createdItemIds ?? [];
    expect(createdIds).toHaveLength(10);
    expect(applied.sql).toBeLessThanOrEqual(16);
    expect(applied.tx).toBe(1);

    const rowsAfterApply = await f.db
      .select()
      .from(schema.contextItems)
      .where(and(eq(schema.contextItems.orgId, f.org.id), eq(schema.contextItems.agentId, f.agent.id)));
    const applyById = new Map(rowsAfterApply.map((r) => [r.id, r]));
    expect(applyById.get(protectedRule.id)?.status).toBe("active");
    for (const id of itemIds.slice(0, 30)) expect(applyById.get(id)?.status).toBe("archived");
    for (let i = 0; i < 10; i++) {
      const mergedId = createdIds[i] ?? "";
      const srcA = itemIds[30 + i * 2] ?? "";
      const srcB = itemIds[30 + i * 2 + 1] ?? "";
      expect(applyById.get(mergedId)?.status).toBe("active");
      expect(applyById.get(mergedId)?.verified).toBe(true);
      expect(applyById.get(srcA)?.supersededBy).toBe(mergedId);
      expect(applyById.get(srcB)?.supersededBy).toBe(mergedId);
    }

    const reverted = await countTxAndSql(f.db, () => revertMemoryCleanup(f.db, f.owner.id, f.org.id, proposal.id));
    expect(reverted.result.status).toBe("reverted");
    expect(reverted.sql).toBeLessThanOrEqual(14);
    expect(reverted.tx).toBe(1);

    const rowsAfterRevert = await f.db
      .select()
      .from(schema.contextItems)
      .where(and(eq(schema.contextItems.orgId, f.org.id), eq(schema.contextItems.agentId, f.agent.id)));
    const revertById = new Map(rowsAfterRevert.map((r) => [r.id, r]));
    for (const id of itemIds) {
      const orig = beforeById.get(id);
      const nowRow = revertById.get(id);
      expect(orig).toBeDefined();
      expect(nowRow?.status).toBe(orig?.status);
      expect(nowRow?.supersededBy).toBeNull();
      expect(nowRow?.inclusion).toBe(orig?.inclusion);
      expect(nowRow?.updatedAt.toISOString()).toBe(orig?.updatedAt.toISOString());
    }
    for (const mergedId of createdIds) {
      expect(revertById.get(mergedId)?.status).toBe("archived");
    }
    const [agentBack] = await f.db.select().from(schema.agents).where(eq(schema.agents.id, f.agent.id));
    expect(agentBack?.instructions).toBe(origInstructions);
  });
});

describe("drive folders batching", () => {
  test("deleteFolder resolves case-insensitive clashes and moves subfolders in 1 bulk UPDATE", async () => {
    f = await setup({});
    const owner = { type: "person" as const, userId: f.owner.id };
    const parent = await createFolder(f.artifactDeps, owner, f.org.id, { name: "Projetos" });
    await createFolder(f.artifactDeps, owner, f.org.id, { name: "Dup" });
    await createFolder(f.artifactDeps, owner, f.org.id, { name: "dup (2)" });
    for (let i = 0; i < 4; i++) {
      await createFolder(f.artifactDeps, owner, f.org.id, { name: `Clash ${i}` });
    }
    // Child with same name as parent, child with multi-step clash, plus 28 more children.
    await createFolder(f.artifactDeps, owner, f.org.id, { name: "projetos", parentId: parent.id });
    await createFolder(f.artifactDeps, owner, f.org.id, { name: "Dup", parentId: parent.id });
    for (let i = 0; i < 28; i++) {
      await createFolder(f.artifactDeps, owner, f.org.id, { name: `Clash ${i}`, parentId: parent.id });
    }

    const { result, sql, tx } = await countTxAndSql(f.db, () =>
      deleteFolder(f.artifactDeps, owner, f.org.id, parent.id),
    );
    expect(result).toEqual({ files: 0, folders: 30 });
    expect(sql).toBeLessThanOrEqual(14);
    expect(tx).toBe(1);

    const all = await listFolders(f.db, owner, f.org.id);
    const names = new Set(all.map((x) => x.name));
    expect(names.has("Projetos")).toBe(false);
    expect(names.has("projetos (2)")).toBe(true);
    expect(names.has("Dup (3)")).toBe(true);
    expect(names.has("Clash 0 (2)")).toBe(true);
    expect(names.has("Clash 3 (2)")).toBe(true);
    expect(names.has("Clash 4")).toBe(true);
    expect(all.every((x) => x.parentId === null)).toBe(true);
  });
});

describe("proposals batching", () => {
  test("listProposals, settled(), and announce() batch cards, channels, memberships and waiting checks", async () => {
    f = await setup({ rightHand: true });
    const admins: string[] = [f.owner.id];
    for (let i = 0; i < 14; i++) {
      const m = await addMember(f.db, f.org.id, "member", `Admin${i}`);
      await makeAdmin(f.db, f.org.id, m.id);
      admins.push(m.id);
    }
    const requester = await addMember(f.db, f.org.id, "member", "Req");
    await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { userId: requester.id });
    const rightHand = (await f.db.select().from(schema.agents).where(eq(schema.agents.orgId, f.org.id))).find(
      (a) => a.builtin !== null,
    );
    if (!rightHand) throw new Error("missing right hand");
    const dm = await openPersonAgentDm(f.db, f.org.id, requester.id, rightHand.id);

    // 12 unsent agent_settings cards in requester's DM (hidden from admins, visible to requester).
    for (let i = 0; i < 12; i++) {
      const ag = await createAgent(
        f.db,
        f.owner.id,
        f.org.id,
        { name: `Bot ${i}`, handle: `bot${i}`, role: "helper", instructions: "do stuff" },
        DEFAULTS,
      );
      const res = await proposeSettings(
        { db: f.db },
        {
          orgId: f.org.id,
          agentId: rightHand.id,
          targets: [{ agentId: ag.id, lines: [{ field: "budget", to: (i + 1) * 1_000_000_000 }] }],
          rationale: `Budget ${i}`,
          requesterId: requester.id,
        },
      );
      const pid = res.proposals[0]?.id;
      if (!pid) throw new Error("missing settings proposal");
      await insertMessage(f.db, {
        orgId: f.org.id,
        channelId: dm.id,
        author: { type: "agent", agentId: rightHand.id, runId: null, hop: 1, stretchId: null },
        body: `Card ${i}`,
        meta: { actionCard: { kind: "settings_proposal", forUserId: requester.id, proposalIds: [pid] } },
      });
    }

    // 2 instruction proposals + 1 memory correction proposal.
    const p1 = await proposeChange(
      { db: f.db, pubsub: f.pubsub },
      {
        orgId: f.org.id,
        agentId: f.agent.id,
        target: "agent_instructions",
        change: "Always greet warmly.",
        rationale: "Rule 1",
        requesterId: requester.id,
      },
    );
    const p2 = await proposeChange(
      { db: f.db, pubsub: f.pubsub },
      {
        orgId: f.org.id,
        agentId: f.agent.id,
        target: "agent_instructions",
        change: "Always add a summary.",
        rationale: "Rule 2",
        requesterId: requester.id,
      },
    );
    const p1Id = p1.proposals[0]?.id;
    const p2Id = p2.proposals[0]?.id;
    if (!p1Id || !p2Id) throw new Error("missing instruction proposals");

    const mem = await insertContextItem(f.db, {
      orgId: f.org.id,
      agentId: f.agent.id,
      scopeType: "agent",
      scopeId: f.agent.id,
      kind: "fact",
      title: "SLA",
      content: "SLA is 48 hours.",
      channelIds: [f.general.id],
      createdByKind: "agent",
    });
    const triggerMsg = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: requester.id },
      body: "Qual o SLA?",
    });
    const [citeRun] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: triggerMsg.id,
        triggerMessageId: triggerMsg.id,
        trigger: "mention",
        hop: 1,
        status: "done",
      })
      .returning();
    if (!citeRun) throw new Error("missing citeRun");
    await f.db.insert(schema.contextUsage).values({ orgId: f.org.id, runId: citeRun.id, itemId: mem.id });
    const citeMsg = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "agent", agentId: f.agent.id, runId: citeRun.id, hop: 1 },
      body: "SLA is 48 hours.",
      meta: { origins: [{ origin: { kind: "memory", id: mem.id }, text: "SLA is 48 hours." }] },
    });
    const src = await memorySource(f.db, requester.id, {
      orgId: f.org.id,
      messageId: citeMsg.id,
      memoryId: mem.id,
    });
    if (!src.base) throw new Error("missing memory correction base");
    const memPropId = await proposeMemoryCorrection(
      { db: f.db, pubsub: f.pubsub },
      requester.id,
      { orgId: f.org.id, messageId: citeMsg.id, memoryId: mem.id },
      { base: src.base, text: "SLA is 24 hours." },
    );

    // Owner sees only the 3 decidable proposals (all 12 unsent DM settings cards hidden) in O(1) SQL.
    const adminList = await countTxAndSql(f.db, () => listProposals(f.db, f.owner.id, f.org.id, { status: "pending" }));
    expect(adminList.result.map((p) => p.id).sort()).toEqual([p1Id, p2Id, memPropId].sort());
    expect(adminList.result.every((p) => p.canDecide)).toBe(true);
    expect(adminList.sql).toBeLessThanOrEqual(12);

    // Requester sees all 12 unsent settings cards + 2 instructions + 1 memory correction, none decidable.
    const reqList = await listProposals(f.db, requester.id, f.org.id, { status: "pending" });
    expect(reqList.filter((p) => p.target === "agent_settings")).toHaveLength(12);
    expect(reqList.every((p) => !p.canDecide)).toBe(true);

    // Deciding p1 leaves p2 + memory correction pending: waiting notifications stay open, SQL stays O(1)!
    const d1 = await countTxAndSql(f.db, () =>
      decideProposal(f.db, f.owner.id, f.org.id, p1Id, "reject", { pubsub: f.pubsub }),
    );
    expect(d1.sql).toBeLessThanOrEqual(30);
    const openAfter1 = await f.db
      .select()
      .from(schema.notifications)
      .where(
        and(
          eq(schema.notifications.orgId, f.org.id),
          eq(schema.notifications.groupKey, WAITING_GROUP),
          isNull(schema.notifications.doneAt),
        ),
      );
    expect(openAfter1.length).toBe(admins.length);

    // Deciding p2 and memProp resolves waiting notifications for all 15 admins!
    await decideProposal(f.db, f.owner.id, f.org.id, p2Id, "reject", { pubsub: f.pubsub });
    await decideProposal(f.db, f.owner.id, f.org.id, memPropId, "reject", { pubsub: f.pubsub });
    const openAfterAll = await f.db
      .select()
      .from(schema.notifications)
      .where(
        and(
          eq(schema.notifications.orgId, f.org.id),
          eq(schema.notifications.groupKey, WAITING_GROUP),
          isNull(schema.notifications.doneAt),
        ),
      );
    expect(openAfterAll).toHaveLength(0);
  });
});
