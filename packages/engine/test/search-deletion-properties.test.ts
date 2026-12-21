import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import {
  archiveChannel,
  createChannel,
  deleteChannel,
  indexSource,
  postPersonMessage,
  purgeChannel,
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
