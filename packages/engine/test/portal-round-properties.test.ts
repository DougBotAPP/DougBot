import { afterEach, expect, test } from "bun:test";
import type { PortalItem } from "@dougbot/adapters";
import { countQueries, eq, schema, sql } from "@dougbot/db";
import { exhaust, product } from "@dougbot/ui/testing/property";
import { EDITOR_FINAL_JOB, queueEditorFinals, retryEditorFinal } from "../src/editor-delivery";
import { answerRounds, bringClientNotes, ROUND_NOTIFY_JOB } from "../src/review-rounds";
import { clientStageOf, decideVideoReview } from "../src/video-reviews";
import { type Fixture, setupEach } from "./fixtures";

const setup = setupEach(afterEach);
const { videoReviews, videoReviewNotes, videoReviewRounds, outbox, issues } = schema;
function piece(f: Fixture, client = "a", item = "b") {
  return {
    id: crypto.randomUUID(),
    orgId: f.org.id,
    channelId: f.general.id,
    senderUserId: f.owner.id,
    title: item,
    version: 3,
    portalClient: client,
    client,
    portalVersions: { "1": 1, "2": 3, "3": 9 },
    delivery: { state: "sent", item, stage: "approved" },
  };
}
function post(client = "a", id = "b") {
  return {
    client,
    id,
    status: "adjust_requested",
    version: 2,
    clientNotes: [
      {
        id: "mark" as string,
        version: 2,
        text: client,
        atSeconds: 2.0006,
        page: null,
        x: null,
        y: 0.5,
        files: Array.from({ length: 10 }, (_, i) => `https://example.test/${i}`),
        by: "Z",
        at: null,
        voice: true,
      },
    ],
  } as const satisfies Pick<PortalItem, "id" | "client" | "status" | "version" | "clientNotes">;
}
for (const op of ["portal", "team", "final", "retry"]) {
  test(`${op} rolls back the entire transition when the queue refuses a job`, async () => {
    const f = await setup();
    const { db, org, owner } = f;
    const r = piece(f);
    const taskId = crypto.randomUUID();
    await db
      .insert(issues)
      .values({ id: taskId, orgId: org.id, number: 1, title: "T", createdByType: "person", createdById: owner.id });
    await db.insert(videoReviews).values({
      ...r,
      taskId,
      delivery: op === "team" ? null : r.delivery,
      final: op === "retry" ? { state: "failed" } : null,
    });
    const read = () => db.select().from(videoReviews).where(eq(videoReviews.id, r.id));
    const before = await read();
    await db.execute(
      sql`alter table outbox add constraint simulated check (kind not in ('review_round.notify','editor_delivery.final'))`,
    );
    const run = () =>
      op === "portal"
        ? bringClientNotes(db, org.id, [post()])
        : op === "team"
          ? decideVideoReview(f, owner.id, org.id, r.id, { decision: "changes", message: "Cut" })
          : op === "retry"
            ? retryEditorFinal(f, owner.id, org.id, r.id)
            : queueEditorFinals(db, org.id);
    await expect(run()).rejects.toMatchObject({ cause: { code: "23514" } });
    expect(await read()).toEqual(before);
    expect(await db.select().from(videoReviewNotes)).toHaveLength(0);
    expect(await db.select().from(videoReviewRounds)).toHaveLength(0);
    await db.execute(sql`alter table outbox drop constraint simulated`);
    await run();
    const kind = op === "team" || op === "portal" ? ROUND_NOTIFY_JOB : EDITOR_FINAL_JOB;
    expect(await db.select().from(outbox).where(eq(outbox.kind, kind))).toHaveLength(1);
  });
}

test("only a strictly newer version answers each open round, once", async () => {
  const f = await setup();
  const r = piece(f);
  await f.db.insert(videoReviews).values(r);
  await f.db
    .insert(videoReviewRounds)
    .values([1, 2, 3].map((version) => ({ orgId: r.orgId, reviewId: r.id, version })));
  const answers = new Map<number, number>();
  for (const v of [1, 2, 2, 1, 3, 5, 4]) {
    await answerRounds(f.db, r.id, v);
    const rows = await f.db.select().from(videoReviewRounds);
    exhaust(rows, (row) => {
      if (row.version < v && !answers.has(row.version)) answers.set(row.version, v);
      expect(row.answeredVersion).toBe(answers.get(row.version) ?? null);
      expect(Boolean(row.answeredAt)).toBe(answers.has(row.version));
    });
  }
});

test("notes are keyed by review and external id, only fresh current requests count", async () => {
  const f = await setup();
  const { db, org } = f;
  const cases = Array.from(
    product(
      ["adjust_requested", "adjusting", "approved"] as const,
      [1, 2, 3, 4],
      ["approve", "adjust", undefined] as const,
      [false, true],
    ),
  );
  const pairs: [string, string][] = [
    ["a/b", "c"],
    ["a", "b/c"],
    ["__proto__", "c"],
  ];
  const samples = cases.map((params, i) => ({ params, r: piece(f, ...(pairs[i] ?? [`c${i}`, "c"])) }));
  await db.insert(videoReviews).values(samples.map(({ r }) => r));
  const items = samples.map(({ r, params: [status, version, kind, old] }) => {
    const item = post(r.client, r.title);
    const note = { ...item.clientNotes[0], version, kind };
    return {
      ...item,
      status,
      version: old ? 5 : version,
      clientNotes: [note, { ...note, text: "ignored" }, { ...note, id: "ok", kind: "approve" as const }],
    };
  });
  const run = () => bringClientNotes(db, org.id, items);
  const { result, queries } = await countQueries(() => Promise.all([run(), run()]));
  expect(result.reduce((a, b) => a + b)).toBe(2 * cases.length);
  expect(await countQueries(run)).toEqual({ result: 0, queries: 1 });
  const rounds = await db.select().from(videoReviewRounds);
  const notes = await db.select().from(videoReviewNotes);
  const rows = await db.select().from(videoReviews);
  exhaust(samples, ({ r, params: [status, version, kind, old] }) => {
    const change = status !== "approved" && version !== 1 && kind !== "approve" && !old;
    const asked = rounds.filter((x) => x.reviewId === r.id);
    expect(asked.map((x) => [x.version, x.notes])).toEqual(change ? [[3, 1]] : []);
    expect(rows.find((x) => x.id === r.id)?.status).toBe(change ? "changes" : "in_review");
    const saved = notes.filter((x) => x.reviewId === r.id);
    expect(saved).toHaveLength(2);
    for (const n of saved) {
      expect(n).toMatchObject({
        body: r.client,
        version: version === 1 ? 1 : 3,
        voice: true,
        fromClient: true,
        atMs: 2001,
        y: null,
      });
      expect(n.sentAt).toBeInstanceOf(Date);
      expect(n.attachments).toHaveLength(8);
    }
  });
  expect(queries).toBeLessThanOrEqual(12);
  const first = items.find((i) => i.status === "adjusting" && i.version === 2 && i.clientNotes[0]?.kind === "adjust");
  if (!first?.clientNotes[0]) throw Error("missing adjustable post");
  first.clientNotes.push({ ...first.clientNotes[0], id: "second" });
  expect(await run()).toBe(1);
  expect(await db.select().from(videoReviewRounds)).toHaveLength(rounds.length + 1);
});

test("competing ticks claim exactly the eligible posts once and count only their own jobs", async () => {
  const f = await setup();
  const { db, org } = f;
  const cases = Array.from(
    product(
      [null, 1, "", "approved", "adjusting", "scheduled", "posted"],
      ["posted", "seen"],
      ["card", "other", ""],
      ["portal", "other"],
      ["sent", "failed"],
    ),
  );
  const tasks = cases.map(([, stage, , type], i) => ({
    id: crypto.randomUUID(),
    orgId: org.id,
    number: i + 1,
    title: "T",
    createdByType: "person" as const,
    createdById: f.owner.id,
    source: { type, cardId: "card", synced: { card: { stage } } },
  }));
  await db.insert(issues).values(tasks);
  const reviews = cases.map(([stage, , portalCard, , state], i) => ({
    ...piece(f),
    taskId: tasks[i]?.id,
    portalCard,
    delivery: { stage, state },
  }));
  await db.insert(videoReviews).values(reviews);
  const eligible = reviews
    .filter(
      (r, i) =>
        r.delivery.state === "sent" &&
        ["approved", "scheduled", "posted"].includes(clientStageOf(r, tasks[i]?.source) ?? ""),
    )
    .map((r) => r.id)
    .sort();
  const run = () => queueEditorFinals(db, org.id);
  const { result, queries } = await countQueries(() => Promise.all([run(), run()]));
  const jobs = await db.select().from(outbox).where(eq(outbox.kind, EDITOR_FINAL_JOB));
  expect(jobs.map((j) => j.payload.reviewId).sort()).toEqual(eligible);
  expect(result.reduce((a, b) => a + b)).toBe(eligible.length);
  expect(await countQueries(run)).toEqual({ result: 0, queries: 1 });
  expect(queries).toBeLessThanOrEqual(2);
});
