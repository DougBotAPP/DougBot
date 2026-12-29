import { afterEach, expect, test } from "bun:test";
import { and, eq, schema } from "@dougbot/db";
import {
  archiveChannel,
  claimJobs,
  createChannel,
  deleteChannel,
  indexSource,
  postPersonMessage,
  purgeChannel,
  queueEmbeddingBackfill,
  reindexOrg,
  searchForUser,
  searchVisible,
  unarchiveChannel,
} from "../src";
import { type Fixture, setup } from "./fixtures";

let fixture: Fixture | undefined;
afterEach(async () => {
  const open = fixture;
  fixture = undefined;
  await open?.close();
});

// 9e55b9263b orders both indexing paths against deletion at the final write.
for (const job of ["search.index", "search.reindex"] as const) {
  test(`4bb826bcb7: a late ${job} loses purged messages and keeps archived ones`, async () => {
    fixture = await setup();
    const { db, pubsub, owner, org, search, context } = fixture;
    const gone = await createChannel(db, owner.id, org.id, { name: "gone", visibility: "private" });
    const kept = await createChannel(db, owner.id, org.id, { name: "kept" });
    const post = (channelId: string) =>
      postPersonMessage({ db, pubsub }, owner.id, org.id, channelId, { body: "Plano do lançamento" });
    const lost = await post(gone.id);
    const saved = await post(kept.id);
    await archiveChannel(db, owner.id, org.id, kept.id);

    // Both paths have read the message by the time they ask for vectors. Finish the purge before the write.
    const deps = {
      db,
      search,
      gateway: {
        async embed() {
          await deleteChannel({ db, pubsub }, owner.id, org.id, gone.id, gone.name);
          await purgeChannel({ db }, org.id, gone.id);
          return null;
        },
      },
    };
    if (job === "search.index") {
      await indexSource(context, { orgId: org.id, kind: "message", sourceId: saved.id });
      await indexSource(deps, { orgId: org.id, kind: "message", sourceId: lost.id });
    } else {
      await reindexOrg(deps, org.id, { kinds: ["message"] });
    }

    expect(await db.select().from(schema.messages).where(eq(schema.messages.id, lost.id))).toEqual([]);
    const docs = schema.searchDocuments;
    expect(await db.select({ id: docs.sourceId }).from(docs).where(eq(docs.kind, "message"))).toEqual([
      { id: saved.id },
    ]);
    const archived = await searchVisible(context, { orgId: org.id, text: "Plano", visibleChannelIds: [kept.id] });
    expect(archived.map((hit) => hit.sourceId)).toEqual([saved.id]);
    await unarchiveChannel(db, owner.id, org.id, kept.id);
    const hits = await searchForUser(context, owner.id, org.id, { text: "Plano", channelIds: [kept.id] });
    expect(hits.map((hit) => hit.sourceId)).toEqual([saved.id]);
  });
}

test("491d561bb9, 8cc71a1a50: new and restarted backfills are claimable at the time the worker reads from the queue", async () => {
  fixture = await setup();
  const { db, org, owner, pubsub, general, context } = fixture;
  const message = await postPersonMessage({ db, pubsub }, owner.id, org.id, general.id, {
    body: "Plano do lançamento",
  });
  await indexSource(context, { orgId: org.id, kind: "message", sourceId: message.id });
  const jobs = schema.outbox;
  for (const model of ["v1", "v2", "v3"]) {
    for (const phase of ["initial", "retry"]) {
      const kinds = phase === "initial" ? (["message", "wiki", "message"] as const) : (["wiki", "message"] as const);
      expect(await queueEmbeddingBackfill(db, { model, kinds })).toBe(1);
      expect(await queueEmbeddingBackfill(db, { model, kinds: [...kinds].reverse() })).toBe(0);
      const [job] = await db
        .select()
        .from(jobs)
        .where(and(eq(jobs.kind, "search.reindex"), eq(jobs.status, "pending")));
      if (!job) throw new Error("Missing reindex job");
      const at = job.nextAttemptAt;
      const claim = async (now: Date) => (await claimJobs(db, { workerId: "index", now })).some((j) => j.id === job.id);
      expect(await claim(new Date(at.getTime() - 1))).toBe(false);
      expect(await claim(at)).toBe(true);
      expect(await claim(at)).toBe(false);
      if (phase === "initial") await db.update(jobs).set({ status: "failed" }).where(eq(jobs.id, job.id));
    }
  }
});
