import { afterEach, expect, test } from "bun:test";
import { unavailableMeasure, VIDEO_ANALYZER_VERSION } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import {
  addFileVersion,
  addReviewNote,
  createFileArtifact,
  createOrganization,
  decideVideoReview,
  deleteArtifact,
  getVideoReview,
  listVideoReviews,
  REVIEW_LIGHT_JOB,
  reviewVideo,
  storedFileOfArtifact,
  updateReviewScenes,
  type VideoReviewDeps,
} from "../src";
import { submitStudioReview } from "../src/studio-review";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  await f?.close();
  f = undefined as unknown as Fixture;
});

const deps = (): VideoReviewDeps => ({
  db: f.db,
  artifacts: f.artifactDeps,
  pubsub: f.pubsub,
  publicUrl: "https://doug.example",
  engines: () => [],
});

const bytes = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 1, 2, 3, 4]);
async function render(userId = f.owner.id, name = "cut.mp4") {
  const file = await createFileArtifact(f.artifactDeps, { type: "person", userId }, f.org.id, {
    name,
    title: name,
    bytes,
    contentType: name.endsWith(".mp4") ? "video/mp4" : "image/png",
  });
  return file.id;
}

const scenes = [
  { startMs: 0, endMs: 3000, label: "Chegada", approved: false },
  { startMs: 3000, endMs: 5000, label: "Partida", approved: false },
];
const cut = (artifactId: string) => ({
  title: "Viagem",
  brief: "Dois momentos na estação",
  client: "Aurora",
  note: "Corte do Estúdio",
  artifactId,
  scenes,
});
const send = (input: Parameters<typeof submitStudioReview>[3]) =>
  submitStudioReview(deps(), f.org.id, f.owner.id, input);

test("a Drive render enters team review as its maker without any agents, tasks or client delivery", async () => {
  f = await setup();
  const { db, org, owner } = f;
  await db.delete(schema.agents).where(eq(schema.agents.orgId, org.id));
  const lead = await addMember(db, org.id, "member", "lia");
  const measured: Uint8Array[] = [];
  const d: VideoReviewDeps = {
    ...deps(),
    lightCopy: async (bytes) => bytes,
    videoMeasurer: async (path) => {
      measured.push(await Bun.file(path).bytes());
      return unavailableMeasure("unreadable");
    },
  };
  const input = { ...cut(await render()), scenes: scenes.map((s) => ({ ...s, approved: true })) };
  const first = await submitStudioReview(d, org.id, owner.id, input);
  expect(first.version).toBe(1);
  expect(await submitStudioReview(d, org.id, owner.id, input)).toEqual(first);
  expect(measured).toEqual([bytes]);
  const [version] = await db.select().from(schema.videoReviewVersions);
  expect(version?.qa).toMatchObject({ passed: false, analyzerVersion: VIDEO_ANALYZER_VERSION });
  expect(version?.lightState).toBe("pending");
  expect(await db.select().from(schema.outbox).where(eq(schema.outbox.kind, REVIEW_LIGHT_JOB))).toHaveLength(1);
  const view = await getVideoReview(d, lead.id, org.id, first.reviewId);
  expect(view).toMatchObject({
    sender: { id: owner.id },
    agent: null,
    task: null,
    portal: null,
    delivery: null,
    channelId: f.general.id,
    status: "in_review",
    title: input.title,
    client: input.client,
    brief: input.brief,
  });
  expect(view.versions[0]).toMatchObject({ scenes, note: input.note, editedBy: { id: owner.id } });
  expect(await reviewVideo(d, lead.id, org.id, first.reviewId, 1)).toMatchObject({ body: bytes });
  await addReviewNote(d, lead.id, org.id, first.reviewId, { version: 1, atMs: 200, body: "Outro início" });
  await decideVideoReview(d, lead.id, org.id, first.reviewId, {
    decision: "changes",
    version: 1,
  });
  const next = await send({ ...cut(await render()), ...first, priorScenes: scenes });
  expect(next).toEqual({ reviewId: first.reviewId, version: 2 });
  expect(await getVideoReview(d, lead.id, org.id, first.reviewId)).toMatchObject({
    status: "in_review",
    decidedBy: null,
    decidedAt: null,
    notes: [{ version: 1, atMs: 200, sent: true }],
    rounds: [{ version: 1, answeredVersion: 2 }],
  });
  const approved = await decideVideoReview(d, lead.id, org.id, next.reviewId, { decision: "approve", version: 2 });
  expect(approved.status).toBe("approved");
  expect(await submitStudioReview(d, org.id, owner.id, input)).toEqual(first);
  await expect(send({ ...cut(await render()), ...next, priorScenes: scenes })).rejects.toMatchObject({
    code: "video_review.not_open",
  });
  expect(await db.select().from(schema.messages)).toHaveLength(4);
});

test("a scene edited during measurement blocks the save and only the identical approved scene carries forward", async () => {
  f = await setup();
  const first = await send(cut(await render()));
  const approved = scenes.map((scene, i) => (i === 1 ? { ...scene, label: "Fim", approved: true } : scene));
  const next = { ...cut(await render()), ...first, priorScenes: scenes, unchanged: [1] };
  const d: VideoReviewDeps = {
    ...deps(),
    videoMeasurer: async () => {
      await updateReviewScenes(deps(), f.owner.id, f.org.id, first.reviewId, 1, {
        durationMs: 5000,
        previous: scenes,
        scenes: approved,
      });
      return unavailableMeasure("no_ffmpeg");
    },
  };
  await expect(submitStudioReview(d, f.org.id, f.owner.id, next)).rejects.toMatchObject({
    code: "video_review.stale_scenes",
  });
  await expect(send({ ...next, priorScenes: undefined })).rejects.toMatchObject({ code: "video_review.stale_scenes" });
  const current = { ...next, priorScenes: approved };
  const shifted = (endMs: number) => [
    { startMs: 0, endMs: 4100, label: "Outro início", approved: true },
    { startMs: 4100, endMs, label: "Partida", approved: false },
  ];
  for (const change of [{ unchanged: [0] }, { scenes: scenes.slice(0, 1) }, { scenes: shifted(6135) }]) {
    await expect(send({ ...current, ...change })).rejects.toMatchObject({ code: "video_review.approved_scene" });
  }
  const input = { ...current, scenes: shifted(6133) };
  const [second, retry] = await Promise.all([send(input), send(input)]);
  expect(retry).toEqual(second);
  const view = await getVideoReview(deps(), f.owner.id, f.org.id, first.reviewId);
  expect(view.versions).toHaveLength(2);
  expect(view.versions[0]?.scenes).toEqual(approved);
  expect(view.versions[1]?.scenes).toEqual([
    { startMs: 0, endMs: 4100, label: "Outro início", approved: false },
    { startMs: 4100, endMs: 6133, label: "Fim", approved: true },
  ]);
  expect(await f.db.select().from(schema.messages)).toHaveLength(2);
});

test("concurrent first sends share one receipt and competing cuts cannot both replace a version", async () => {
  f = await setup();
  const input = cut(await render());
  const [first, retry] = await Promise.all([send(input), send(input)]);
  expect(first).toEqual(retry);
  expect(await listVideoReviews(deps(), f.owner.id, f.org.id)).toHaveLength(1);
  const submit = (artifactId: string) => send({ ...cut(artifactId), ...first, priorScenes: scenes });
  const a = await render();
  const b = await render();
  const results = await Promise.allSettled([submit(a), submit(b)]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(results.find((r) => r.status === "rejected")).toMatchObject({
    reason: { code: "video_review.stale_version" },
  });
  expect(await f.db.select().from(schema.videoReviewVersions)).toHaveLength(2);
  expect(await f.db.select().from(schema.messages)).toHaveLength(2);
});

test("only the sender can continue an open, internal review with a readable video they made", async () => {
  f = await setup();
  const { db, org, owner } = f;
  const other = await addMember(db, org.id, "member", "lia");
  const file = await render(other.id);
  await expect(send(cut(file))).rejects.toMatchObject({ code: "not_found" });
  await expect(send(cut(await render(owner.id, "cover.png")))).rejects.toMatchObject({
    code: "video_review.not_video",
  });
  const missing = await render();
  const src = await storedFileOfArtifact(f.artifactDeps, { type: "person", userId: owner.id }, org.id, missing);
  await (await f.artifactDeps.blobs.forConfig(org.id, src.storageConfigId)).delete(src.blobKey);
  await expect(send(cut(missing))).rejects.toMatchObject({ code: "not_found" });
  const broken = scenes.map((s) => ({ ...s, startMs: s.startMs + 1 }));
  await expect(send({ ...cut(await render()), scenes: broken })).rejects.toMatchObject({
    code: "video_review.bad_scenes",
  });
  const first = await send(cut(await render()));
  const next = { ...cut(await render()), ...first, priorScenes: scenes };
  await expect(submitStudioReview(deps(), org.id, other.id, { ...next, artifactId: file })).rejects.toMatchObject({
    code: "video_review.not_yours",
  });
  await expect(send({ ...next, version: undefined })).rejects.toMatchObject({ code: "video_review.stale_version" });
  const target = eq(schema.videoReviews.id, first.reviewId);
  await db.update(schema.videoReviews).set({ status: "archived" }).where(target);
  await expect(send(next)).rejects.toMatchObject({ code: "video_review.not_open" });
  await db
    .update(schema.videoReviews)
    .set({ status: "changes", delivery: { state: "sent", item: "post", stage: "adjusting" } })
    .where(target);
  await expect(send(next)).rejects.toMatchObject({ code: "editor_delivery.with_client" });
  await db
    .update(schema.videoReviews)
    .set({ delivery: null, portalVersions: { "1": 1 } })
    .where(target);
  await expect(send(next)).rejects.toMatchObject({ code: "editor_delivery.with_client" });
  expect(await db.select().from(schema.videoReviewVersions)).toHaveLength(1);
  expect(await db.select().from(schema.messages)).toHaveLength(1);
});

test("the render stays in its own workspace and must survive until the review commits", async () => {
  f = await setup();
  const { db, org, owner, artifactDeps } = f;
  const actor = { type: "person" as const, userId: owner.id };
  const other = await createOrganization(db, owner.id, { name: "Elsewhere" });
  const artifactId = await render();
  await expect(submitStudioReview(deps(), other.organization.id, owner.id, cut(artifactId))).rejects.toMatchObject({
    code: "not_found",
  });
  const first = await send(cut(artifactId));
  const here = await createFileArtifact(artifactDeps, actor, other.organization.id, {
    name: "other.mp4",
    title: "Other",
    bytes,
  });
  await expect(
    submitStudioReview(deps(), other.organization.id, owner.id, {
      ...cut(here.id),
      ...first,
      priorScenes: scenes,
    }),
  ).rejects.toMatchObject({ code: "not_found" });
  expect(await listVideoReviews(deps(), owner.id, other.organization.id)).toHaveLength(0);
  const pending = await render();
  const d: VideoReviewDeps = {
    ...deps(),
    videoMeasurer: async () => {
      // Videos are snapshots. A replacement needs its own file and a new submission.
      await expect(
        addFileVersion(artifactDeps, actor, org.id, pending, { name: "other.mp4", bytes }),
      ).rejects.toMatchObject({ code: "artifact.not_versioned" });
      await deleteArtifact(artifactDeps, owner.id, org.id, pending);
      return unavailableMeasure("no_ffmpeg");
    },
  };
  await expect(
    submitStudioReview(d, org.id, owner.id, { ...cut(pending), ...first, priorScenes: scenes }),
  ).rejects.toMatchObject({ code: "not_found" });
  expect(await db.select().from(schema.videoReviewVersions)).toHaveLength(1);
});

test("a stopped production cannot submit a late team review after inspection", async () => {
  f = await setup();
  const [production] = await f.db
    .insert(schema.videoProductions)
    .values({ orgId: f.org.id, userId: f.owner.id, state: {}, clientKey: "", revision: 2 })
    .returning();
  if (!production) throw new Error("Missing production");
  await expect(send({ ...cut(await render()), production: { id: production.id, revision: 1 } })).rejects.toThrow(
    "production changed",
  );
  expect(await f.db.select().from(schema.videoReviews)).toHaveLength(0);
});
