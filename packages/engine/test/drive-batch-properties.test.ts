import { afterEach, expect, test } from "bun:test";
import { channelTopic, orgTopic } from "@dougbot/adapters";
import { and, asc, countQueries, eq, inArray, schema } from "@dougbot/db";
import {
  archiveReviewsForRemovedArtifacts,
  archiveReviewsWithRemovedFiles,
  createFolder,
  FILE_BATCH_MAX,
  ForbiddenError,
  fileArtifacts,
  liveArtifactIds,
  NotFoundError,
  recordAuditBatch,
  reopenReviewsForRestoredArtifacts,
  setPortalCardFiles,
  trashExpiredDrafts,
  trashOwnFiles,
  ValidationError,
  verifyAuditChain,
} from "../src";
import { enableCaches } from "../src/cache";
import { addMember, type Fixture, setupEach } from "./fixtures";
import { waitForWriter } from "./wait-for-writer";

const setup = setupEach(afterEach);
afterEach(() => {
  setPortalCardFiles(null);
  enableCaches(false);
});

const person = (f: Fixture) => ({ type: "person", userId: f.owner.id }) as const;
const agent = (f: Fixture) => ({ type: "agent", agentId: f.agent.id, channelId: f.general.id }) as const;
const makeFiles = (f: Fixture, n: number) =>
  Array.from({ length: n }, (_, i) => ({
    id: crypto.randomUUID() as string,
    orgId: f.org.id,
    title: `file ${i}`,
    kind: "file" as const,
    channelId: f.general.id,
    createdByType: "agent",
    createdById: f.agent.id,
    updatedByType: "agent",
    updatedById: f.agent.id,
  }));
const audits = (f: Fixture, action: string) =>
  f.db
    .select()
    .from(schema.auditLog)
    .where(and(eq(schema.auditLog.orgId, f.org.id), eq(schema.auditLog.action, action)))
    .orderBy(asc(schema.auditLog.seq));

test("90b514024f one Drive notice per filing, one ordered audit per changed row, no partial moves", async () => {
  const f = await setup();
  const files = makeFiles(f, FILE_BATCH_MAX);
  await f.db.insert(schema.artifacts).values(files);
  const ids = files.map((a) => a.id);
  const folder = await createFolder(f.artifactDeps, person(f), f.org.id, { name: "Filed" });
  const changes: unknown[] = [];
  f.pubsub.subscribe(orgTopic(f.org.id), (event) => {
    if (event.type === "org.broadcast" && (event.event as { type?: string })?.type === "artifacts.changed")
      changes.push(event.event);
  });
  const move = (list: string[], folderId: string | null) =>
    fileArtifacts(f.artifactDeps, person(f), f.org.id, list, folderId);
  for (const at of [0, 5, 12]) {
    const bad = ids.slice(0, 12);
    bad.splice(at, 0, crypto.randomUUID());
    await expect(move(bad, folder.id)).rejects.toBeInstanceOf(NotFoundError);
  }
  await expect(move([...ids, crypto.randomUUID()], folder.id)).rejects.toBeInstanceOf(ValidationError);
  expect(await move([], folder.id)).toEqual([]);
  expect(await audits(f, "artifact.filed")).toEqual([]);
  expect(changes).toEqual([]);
  expect((await f.db.select().from(schema.artifacts)).every((a) => a.folderId === null)).toBe(true);
  const expected: string[] = [];
  for (const n of [1, 9, FILE_BATCH_MAX]) {
    const group = ids.slice(0, n).reverse();
    const { result, queries } = await countQueries(() =>
      move([...group, ...group.map((id) => id.toUpperCase())], folder.id),
    );
    expect(result.map((a) => a.id).sort()).toEqual(group.sort());
    expect(result.every((a) => a.folderId === folder.id)).toBe(true);
    expected.push(...result.map((a) => a.id));
    expect((await audits(f, "artifact.filed")).map((a) => a.targetId)).toEqual(expected);
    expect(queries).toBeLessThanOrEqual(12);
  }
  expect(changes).toEqual(Array(3).fill({ type: "artifacts.changed" }));
  expect(await verifyAuditChain(f.db, f.org.id)).toMatchObject({ ok: true });
}, 30_000);

test("9fd26fc9d0 reading a portal attachment grants no additional filing rights to an agent", async () => {
  const f = await setup();
  const files = makeFiles(f, 5);
  const privateFile = {
    ...(files[0] as (typeof files)[number]),
    channelId: null,
    createdByType: "person",
    createdById: f.owner.id,
  };
  await f.db.insert(schema.artifacts).values([privateFile, ...files.slice(1)]);
  setPortalCardFiles(async () => new Set([privateFile.id]));
  for (const cached of [false, true]) {
    enableCaches(cached);
    for (const i of [0, 2, 4]) {
      const group = files.slice(1).map((a) => a.id);
      group.splice(i, 0, privateFile.id);
      await expect(fileArtifacts(f.artifactDeps, agent(f), f.org.id, group, null)).rejects.toBeInstanceOf(
        ForbiddenError,
      );
    }
  }
  expect(await audits(f, "artifact.filed")).toEqual([]);
});

test("90b514024f the trash, reindexing, events and audit agree on unique moved files, including UUID aliases", async () => {
  const f = await setup();
  const files = makeFiles(f, 7);
  const other = { ...(makeFiles(f, 1)[0] as (typeof files)[number]), createdByType: "person", createdById: f.owner.id };
  await f.db.insert(schema.artifacts).values([...files, other]);
  const ids = files.map((a) => a.id).reverse();
  const deleted: string[] = [];
  f.pubsub.subscribe(channelTopic(f.general.id), (event) => {
    if (event.type === "artifact.deleted" && typeof event.artifactId === "string") deleted.push(event.artifactId);
  });
  const input = [other.id, ...ids, ...ids.map((id) => id.toUpperCase()), "missing"];
  const remove = () => trashOwnFiles(f.artifactDeps, agent(f), f.org.id, input, "  cleanup  ");
  const out = await remove();
  expect(out.trashed.map((a) => a.id)).toEqual(ids);
  expect(out.refused.map((a) => a.id)).toEqual([other.id, "missing"]);
  expect((await remove()).trashed).toEqual([]);
  const log = await audits(f, "artifact.deleted");
  expect(log.map((a) => a.targetId)).toEqual(ids);
  expect(log.every((a) => a.details.why === "cleanup")).toBe(true);
  expect(deleted).toEqual(ids);
  const jobs = await f.db.select().from(schema.outbox).where(eq(schema.outbox.kind, "search.index"));
  expect(
    jobs
      .filter((j) => j.payload.kind === "file")
      .map((j) => j.payload.sourceId)
      .sort(),
  ).toEqual([...ids].sort());
  expect(await verifyAuditChain(f.db, f.org.id)).toMatchObject({ ok: true });
});

test("draft sweeps emit one audit and one index job per expired file in bounded round trips", async () => {
  const f = await setup();
  const now = new Date();
  for (const n of [1, 7, 500]) {
    const group = makeFiles(f, n + 1).map((a, i) => ({
      ...a,
      expiresAt: new Date(now.getTime() + (i === n ? 10000 : -i)),
    }));
    await f.db.insert(schema.artifacts).values(group);
    const { result, queries } = await countQueries(() => trashExpiredDrafts(f.artifactDeps, now));
    expect(result).toBe(n);
    const ids = group
      .slice(0, n)
      .map((a) => a.id)
      .sort();
    const log = await audits(f, "artifact.deleted");
    expect(
      log
        .filter((a) => a.targetId && ids.includes(a.targetId))
        .map((a) => a.targetId)
        .sort(),
    ).toEqual(ids);
    expect(log.every((a) => a.actorType === "system" && a.details.why === "draft_expired")).toBe(true);
    expect(queries).toBeLessThanOrEqual(10);
    expect(await trashExpiredDrafts(f.artifactDeps, now)).toBe(0);
  }
  expect(await verifyAuditChain(f.db, f.org.id)).toMatchObject({ ok: true });
}, 30_000);

async function reviewSet(f: Fixture, n: number) {
  const files = makeFiles(f, n);
  const orgId = f.org.id;
  await f.db.insert(schema.artifacts).values(files);
  await f.db.insert(schema.artifactVersions).values(
    files.map((a) => ({
      orgId,
      artifactId: a.id,
      version: 1,
      blobKey: a.id,
      contentType: "image/png",
      size: 1,
      sha256: "test",
      authorType: "agent",
      authorId: f.agent.id,
    })),
  );
  const reviews = files.map((a, i) => ({
    orgId,
    id: crypto.randomUUID() as string,
    title: a.title,
    channelId: f.general.id,
    medium: i % 3 === 0 ? ("video" as const) : ("design" as const),
    version: 1 + (i % 2),
  }));
  await f.db.insert(schema.videoReviews).values(reviews);
  const versions = reviews.map((r, i) => {
    const main = files[i]?.id as string;
    const next = files[(i + 1) % n]?.id as string;
    return {
      orgId,
      reviewId: r.id,
      version: r.version,
      artifactId: i % 3 === 0 ? main : next,
      sourceArtifactId: i % 3 === 1 ? main : null,
      pages: i % 3 === 2 ? [main, main, next].map((artifactId) => ({ artifactId })) : [],
    };
  });
  await f.db.insert(schema.videoReviewVersions).values(versions);
  return { files, reviews, versions };
}

test("187f88f736 only the last removed slide closes a review and only automatic closures reopen", async () => {
  const f = await setup();
  const { files, reviews } = await reviewSet(f, 24);
  const actor = { type: "person" as const, id: f.owner.id };
  const ids = files.map((a) => a.id);
  const manual = reviews[0]?.id as string;
  await f.db
    .update(schema.videoReviews)
    .set({ status: "archived", archivedReason: "by_agent" })
    .where(eq(schema.videoReviews.id, manual));
  const read = async () => new Map((await f.db.select().from(schema.videoReviews)).map((r) => [r.id, r]));
  const closed = new Set<string>();
  for (const removed of [true, false]) {
    const change = removed ? archiveReviewsForRemovedArtifacts : reopenReviewsForRestoredArtifacts;
    const deleted = new Set(removed ? [] : ids);
    for (const parity of [0, 1]) {
      const group = ids.filter((_, i) => i % 2 === parity);
      for (const id of group)
        if (removed) deleted.add(id);
        else deleted.delete(id);
      await f.db
        .update(schema.artifacts)
        .set({ deletedAt: removed ? new Date() : null })
        .where(inArray(schema.artifacts.id, group));
      const before = closed.size;
      for (const [i, r] of reviews.entries()) {
        if (!i) continue;
        if (deleted.has(ids[i] as string) && (i % 3 !== 2 || deleted.has(ids[(i + 1) % ids.length] as string)))
          closed.add(r.id);
        else closed.delete(r.id);
      }
      const run = () => change(f.db, f.org.id, group, actor);
      const { result, queries } = await countQueries(run);
      expect(result).toBe(Math.abs(closed.size - before));
      expect(await run()).toBe(0);
      const actual = await read();
      for (const r of reviews)
        expect(actual.get(r.id)?.archivedReason).toBe(
          r.id === manual ? "by_agent" : closed.has(r.id) ? "files_removed" : null,
        );
      expect(queries).toBeLessThanOrEqual(9);
    }
    const log = await audits(f, removed ? "video_review.archived" : "video_review.restored");
    expect(log.map((a) => a.targetId).sort()).toEqual(
      reviews
        .slice(1)
        .map((r) => r.id)
        .sort(),
    );
  }
  expect(await verifyAuditChain(f.db, f.org.id)).toMatchObject({ ok: true });
});

test("187f88f736 boot repairs mixed versions in one batch and the next pass is a no-op", async () => {
  const f = await setup();
  const { files } = await reviewSet(f, 32);
  await f.db
    .update(schema.artifacts)
    .set({ currentVersion: 2 })
    .where(
      inArray(
        schema.artifacts.id,
        files.map((a) => a.id),
      ),
    );
  const { result, queries } = await countQueries(() => archiveReviewsWithRemovedFiles(f.db));
  expect(result).toBe(files.length);
  expect(await archiveReviewsWithRemovedFiles(f.db)).toBe(0);
  expect((await audits(f, "video_review.archived")).every((a) => a.actorType === "system")).toBe(true);
  expect(queries).toBeLessThanOrEqual(9);
});

test.skipIf(!process.env.TEST_DATABASE_URL)(
  "a replacement version arriving while archival waits remains open",
  async () => {
    const f = await setup();
    const { files, reviews, versions } = await reviewSet(f, 2);
    const target = reviews[0]?.id as string;
    await f.db
      .update(schema.artifacts)
      .set({ deletedAt: new Date() })
      .where(eq(schema.artifacts.id, files[0]?.id as string));
    let archive: Promise<number> | undefined;
    await f.db.transaction(async (tx) => {
      await tx.update(schema.videoReviews).set({ version: 2 }).where(eq(schema.videoReviews.id, target));
      await tx.insert(schema.videoReviewVersions).values({
        ...(versions[1] as (typeof versions)[number]),
        artifactId: files[1]?.id as string,
        reviewId: target,
      });
      archive = archiveReviewsWithRemovedFiles(f.db);
      await waitForWriter(tx);
    });
    expect(await archive).toBe(0);
    expect(await audits(f, "video_review.archived")).toEqual([]);
    const [r] = await f.db.select().from(schema.videoReviews).where(eq(schema.videoReviews.id, target));
    expect(r).toMatchObject({ version: 2, status: "in_review" });
  },
  30000,
);

test("9fd26fc9d0 filing in bulk agrees with individual reads across shares, private channels and portal cards", async () => {
  const f = await setup();
  const member = await addMember(f.db, f.org.id, "member", "bia");
  const orgId = f.org.id;
  const privateId = crypto.randomUUID();
  await f.db.insert(schema.channels).values({ id: privateId, orgId, name: "private-test", visibility: "private" });
  const rows = makeFiles(f, 7).map((a, i) => ({
    ...a,
    channelId: i < 4 ? privateId : i === 4 ? f.general.id : null,
    createdByType: "person",
    createdById: i === 5 ? member.id : f.owner.id,
    share: i === 0 ? ("everyone" as const) : i === 1 ? ("people" as const) : ("conversation" as const),
    shareUserIds: i === 1 ? [member.id] : [],
  }));
  await f.db.insert(schema.artifacts).values(rows);
  const ids = rows.map((r) => r.id);
  setPortalCardFiles(async () => new Set(ids.slice(2, 3)));
  const actor = { type: "person" as const, userId: member.id };
  const move = (group: string[]) => fileArtifacts(f.artifactDeps, actor, orgId, group, null);
  for (const cached of [false, true]) {
    enableCaches(cached);
    for (const [i, id] of ids.entries()) {
      for (const group of [[id], [ids[0] as string, id, ids[4] as string]]) {
        if (i === 3 || i === 6) await expect(move(group)).rejects.toBeInstanceOf(NotFoundError);
        else expect((await move(group)).map((a) => a.id).sort()).toEqual([...new Set(group)].sort());
      }
    }
  }
});

test.skipIf(!process.env.TEST_DATABASE_URL)(
  "a deletion during filing rolls back all other files and their audit",
  async () => {
    const f = await setup();
    const files = makeFiles(f, 3);
    await f.db.insert(schema.artifacts).values(files);
    const folder = await createFolder(f.artifactDeps, person(f), f.org.id, { name: "Filed" });
    const ids = files.map((a) => a.id);
    let result: Promise<unknown> | undefined;
    await f.db.transaction(async (tx) => {
      await tx
        .update(schema.artifacts)
        .set({ deletedAt: new Date() })
        .where(eq(schema.artifacts.id, ids[1] as string));
      result = fileArtifacts(f.artifactDeps, person(f), f.org.id, ids, folder.id).catch((error) => error);
      await waitForWriter(tx);
    });
    expect(await result).toBeInstanceOf(NotFoundError);
    expect(await audits(f, "artifact.filed")).toEqual([]);
    expect((await f.db.select().from(schema.artifacts)).every((a) => a.folderId === null)).toBe(true);
  },
  30000,
);

test("large repairs use bounded statements and retain audit order across insert boundaries", async () => {
  const f = await setup();
  const { files } = await reviewSet(f, 1);
  const id = files[0]?.id as string;
  const ids = Array.from({ length: 32768 }, () => crypto.randomUUID());
  expect(await liveArtifactIds(f.db, f.org.id, [...ids, id])).toEqual(new Set([id]));
  const rows = ids.slice(0, 1001).map((id) => ({
    action: "test.repair",
    actor: { type: "system" as const, id: null },
    target: { type: "artifact", id },
  }));
  const { queries } = await countQueries(() => recordAuditBatch(f.db, f.org.id, rows));
  expect(queries).toBeLessThanOrEqual(6);
  expect((await audits(f, "test.repair")).map((a) => a.targetId)).toEqual(ids.slice(0, 1001));
  expect(await verifyAuditChain(f.db, f.org.id)).toMatchObject({ ok: true });
}, 30000);

test("filing a batch from one agent conversation reads the files together and keeps refusal order", async () => {
  const f = await setup();
  const rows = makeFiles(f, FILE_BATCH_MAX);
  await f.db.insert(schema.artifacts).values(rows);
  enableCaches();
  const move = (ids: string[]) => fileArtifacts(f.artifactDeps, agent(f), f.org.id, ids, null);
  const ids = rows.map((a) => a.id);
  const { result, queries } = await countQueries(() => move(ids));
  expect(result.map((a) => a.id).sort()).toEqual([...ids].sort());
  expect(queries).toBeLessThanOrEqual(12);
  for (const n of [0, 2, 5]) {
    const missing = crypto.randomUUID();
    await expect(move([...ids.slice(0, n), missing, crypto.randomUUID()])).rejects.toThrow(missing);
  }
});
