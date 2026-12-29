import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema, sql } from "@dougbot/db";
import { exhaust, product } from "@dougbot/ui/testing/property";
import { syncEditorStages } from "../src/editor-delivery";
import { decideVideoReview, deleteReviewNote, findReviews, listVideoReviews } from "../src/video-reviews";
import { type Fixture, setupEach } from "./fixtures";

const setup = setupEach(afterEach);
const { videoReviews, videoReviewVersions, videoReviewNotes, videoReviewRounds } = schema;
async function piece(f: Fixture, person: boolean) {
  const id = crypto.randomUUID();
  await f.db.insert(videoReviews).values({
    id,
    orgId: f.org.id,
    channelId: f.general.id,
    title: "Abertura",
    version: 2,
    ...(person ? { senderUserId: f.owner.id } : { agentId: f.agent.id }),
  });
  await f.db.insert(videoReviewNotes).values(
    [1, 2, 2].map((version, i) => ({
      orgId: f.org.id,
      reviewId: id,
      version,
      body: `Cut ${i}`,
      authorUserId: f.owner.id,
      atMs: i * 100,
    })),
  );
  return id;
}

test("decision invariant: failed note writes roll back each kind of decision and author", async () => {
  const f = await setup();
  await f.db.execute(sql`alter table video_review_notes add constraint simulate_failure check (sent_at is null)`);
  for (const [person, decision] of product([false, true], ["approve", "changes"] as const)) {
    const id = await piece(f, person);
    const read = async () => f.db.select().from(videoReviews).where(eq(videoReviews.id, id));
    const before = await read();
    await expect(
      decideVideoReview({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, id, { decision, version: 2 }),
    ).rejects.toMatchObject({ cause: { code: "23514" } });
    expect(await read()).toEqual(before);
  }
});

test("decision invariant: a stale decision cannot consume notes again, and the previous cut stays open for notes", async () => {
  const f = await setup();
  const id = await piece(f, true);
  const decide = (decision: "approve" | "changes") =>
    decideVideoReview({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, id, { decision, version: 2 });
  const results = await Promise.allSettled([decide("approve"), decide("changes")]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  const [review] = await f.db.select().from(videoReviews).where(eq(videoReviews.id, id));
  const notes = await f.db.select().from(videoReviewNotes).where(eq(videoReviewNotes.reviewId, id));
  expect(review?.decidedAt).toBeInstanceOf(Date);
  for (const note of notes) {
    expect(note.sentAt).toEqual(note.version === 2 ? (review?.decidedAt ?? null) : null);
    if (note.version === 2)
      await expect(
        deleteReviewNote({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, id, note.id),
      ).rejects.toMatchObject({
        code: "video_review.sent",
      });
  }
});

test("summary invariant: latest illustrated design, current artifact and unsent count are independent of history", async () => {
  const f = await setup();
  const orgId = f.org.id;
  await f.db.insert(schema.portalClients).values({ orgId, client: "test", name: " Test ", handle: " @@team " });
  const cases = Array.from(product(["video", "design"] as const, [0, 1, 2, 3], [false, true], [false, true]));
  const refs = cases.map(([medium, pictures, missing, caption], i) => ({
    id: crypto.randomUUID(),
    orgId,
    medium,
    channelId: f.general.id,
    title: `Edição ${i}`,
    version: 3,
    client: "Conta",
    portalClient: "TEST",
    senderUserId: f.owner.id,
    brief: " Brief  text ",
    post: caption ? { caption: " Caption   text " } : {},
    updatedAt: new Date(1_700_000_000_000 + i * 1000),
    pictures,
    missing,
    caption,
  }));
  await f.db.insert(videoReviews).values(refs.map(({ pictures, missing, caption, ...r }) => r));
  const cuts = refs.flatMap((r) =>
    [2, 3, 1]
      .filter((v) => !r.missing || v !== 3)
      .map((version) => ({
        orgId,
        reviewId: r.id,
        version,
        artifactId: crypto.randomUUID(),
        note: ` Note ${version}`,
        pages:
          version <= r.pictures ? Array.from({ length: version }, () => ({ artifactId: crypto.randomUUID() })) : [],
      })),
  );
  await f.db.insert(videoReviewVersions).values(cuts);
  await f.db.insert(videoReviewNotes).values(
    refs.flatMap((r) =>
      [1, 2, 3, 3, 3].map((version, i) => ({
        orgId,
        reviewId: r.id,
        version,
        body: "Mark",
        sentAt: i === 4 ? new Date() : null,
      })),
    ),
  );
  await f.db.insert(videoReviewRounds).values(
    refs.flatMap((r) =>
      [1, 2].map((version) => ({
        orgId,
        reviewId: r.id,
        version,
        askedAt: new Date(1000 * version),
      })),
    ),
  );
  const { result: rows, queries } = await countQueries(() => listVideoReviews({ db: f.db }, f.owner.id, orgId));
  expect(rows.map((r) => r.id)).toEqual(refs.map((r) => r.id).reverse());
  exhaust(refs, (r) => {
    const current = cuts.find((c) => c.reviewId === r.id && c.version === 3);
    const cover =
      r.medium === "design"
        ? cuts.filter((c) => c.reviewId === r.id && c.pages.length).sort((a, b) => b.version - a.version)[0]
        : undefined;
    expect(rows.find((s) => s.id === r.id)).toMatchObject({
      artifactId: current?.artifactId ?? null,
      cover: cover?.pages[0]?.artifactId ?? null,
      coverVersion: cover?.version ?? null,
      pageCount: cover?.pages.length ?? 0,
      openNotes: 2,
      excerpt: r.caption ? "Caption text" : current ? "Note 3" : "Brief text",
      dismissed: false,
      account: { name: "Test", handle: "team" },
      round: { version: 2 },
    });
  });
  expect(queries).toBeLessThanOrEqual(4);
});

test("4b59426178 search invariant: filter after the newest thousand, count before truncating, omit personal fields", async () => {
  const f = await setup();
  const { org, db, general } = f;
  await db.execute(sql`insert into video_reviews (id,org_id,channel_id,title,status,created_at,updated_at)
 select gen_random_uuid(),${org.id},${general.id},case when i=0 then 'too old' else 'Edição '||i end,
 case when i%3=0 then 'archived' else 'in_review' end, now(), now()+i*interval '1 minute'
 from generate_series(0,1000) i`);
  const search = (query: string, status?: "archived") =>
    findReviews({ db, publicUrl: "https://example.test/" }, org.id, { query, status, limit: 30 });
  const visible = await search("edicao");
  expect(visible.total).toBe(667);
  expect(visible.reviews.map((r) => r.title)).toEqual(
    [1000, 998, 997, 995, 994, 992, 991, 989, 988, 986].map((i) => `Edição ${i}`),
  );
  for (const row of visible.reviews)
    expect(Object.hasOwn(row, "dismissed") || Object.hasOwn(row, "excerpt")).toBe(false);
  expect((await search("edicao", "archived")).total).toBe(333);
  expect((await search("too old", "archived")).total).toBe(0);
  const miss = await countQueries(() => search("absent"));
  expect(miss.result).toEqual({ reviews: [], total: 0 });
  expect(miss.queries).toBeLessThanOrEqual(2);
});

test("portal invariant: the first exact pair wins and a tick preserves all other delivery fields in bounded SQL", async () => {
  const { org, owner, db, general } = await setup();
  const cases = Array.from(
    product(
      ["acme", "acme/a", "ACME", "__proto__"],
      ["a/b", "b", "unknown", "constructor"],
      [true, false],
      ["posted", "approval", null],
    ),
  );
  const rows = cases.map(([portalClient, item, sent, stage], i) => ({
    id: crypto.randomUUID(),
    orgId: org.id,
    channelId: general.id,
    title: String(i),
    portalClient,
    senderUserId: sent ? owner.id : null,
    delivery: { item, stage, extra: { i } },
  }));
  await db.insert(videoReviews).values(rows);
  const items = [
    { client: "acme", id: "a/b", status: "published" },
    { client: "acme", id: "a/b", status: "sent" },
    { client: "acme/a", id: "b", status: "seen" },
    { client: "__proto__", id: "constructor", status: "seen" },
  ] satisfies Parameters<typeof syncEditorStages>[2];
  const run = () => syncEditorStages(db, org.id, items);
  const { queries, result } = await countQueries(run);
  const updated = await db.select().from(videoReviews).where(eq(videoReviews.orgId, org.id));
  let count = 0;
  exhaust(rows, (r) => {
    const match = items.find((i) => r.senderUserId && i.client === r.portalClient && i.id === r.delivery.item);
    const stage = match ? (match.status === "published" ? "posted" : "approval") : r.delivery.stage;
    if (stage !== r.delivery.stage) count++;
    expect(updated.find((u) => u.id === r.id)?.delivery).toEqual({ ...r.delivery, stage });
  });
  expect(result).toBe(count);
  expect(await run()).toBe(0);
  expect(queries).toBeLessThanOrEqual(1);
});

test("selection invariant: tied timestamps give the same deterministic top ten on the feed and in search", async () => {
  const { org, owner, general, db } = await setup();
  const updatedAt = new Date(1700000000000);
  const ids = Array.from({ length: 15 }, (_, i) => `00000000-0000-4000-8000-${String((i * 7) % 15).padStart(12, "0")}`);
  await db
    .insert(videoReviews)
    .values(ids.map((id) => ({ id, orgId: org.id, channelId: general.id, updatedAt, title: "Title" })));
  const expected = [...ids].sort().reverse();
  const list = await listVideoReviews({ db }, owner.id, org.id);
  expect(list.map((r) => r.id)).toEqual(expected);
  for (const limit of [-1, 1, 7, 10, 11]) {
    const result = await findReviews({ db, publicUrl: "https://example.test" }, org.id, { limit });
    expect(result.total).toBe(ids.length);
    expect(result.reviews.map((r) => r.id)).toEqual(expected.slice(0, Math.max(1, Math.min(limit, 10))));
  }
});
