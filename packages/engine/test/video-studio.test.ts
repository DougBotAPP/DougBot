import { afterEach, expect, test } from "bun:test";
import { createFakeZimMedia, findFfmpeg, findFfprobe } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import type { StudioAction, StudioProject, StudioStart } from "@dougbot/ui/app-api";
import { createFileArtifact, fileBytesOf } from "../src/artifacts";
import { ConflictError, NotFoundError, ValidationError } from "../src/errors";
import { addReviewNote, decideVideoReview, updateReviewScenes } from "../src/video-reviews";
import { actStudio, getStudio, listStudio, startStudio, studioWorker } from "../src/video-studio";
import { addMember, type Fixture, setup } from "./fixtures";

function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("Missing test fixture");
  return value;
}
let f: Fixture;
afterEach(async () => {
  await f?.close();
});
const input: StudioStart = {
  brief: "Do amanhecer ao pôr do sol",
  client: "Horta",
  count: 2,
  language: "pt",
  preference: "balanced",
  aspect: "16:9",
  bible: "",
  sources: [],
  mode: "plan",
  remember: true,
};
const responses = [
  {
    title: "Um dia na horta",
    bible: "Vasos verdes",
    beats: ["Sol", "Lua"].map((label) => ({ label, action: "Muda a luz", narration: "" })),
  },
  { shots: ["Luz direta", "Luz refletida"].map((prompt) => ({ prompt, camera: "Tripé" })) },
  { cuts: [0, 1].map((index) => ({ index, seconds: 3, caption: "" })) },
  { summary: "Dois momentos de luz.", fixes: [] },
];
const clip = () => {
  const { stdout, exitCode } = Bun.spawnSync([
    required(findFfmpeg()),
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=olive:size=144x96:rate=30:duration=3",
    "-c:v",
    "libx264",
    "-threads",
    "1",
    "-pix_fmt",
    "yuv420p",
    "-movflags",
    "frag_keyframe+empty_moov",
    "-f",
    "mp4",
    "pipe:1",
  ]);
  expect(exitCode).toBe(0);
  return stdout;
};
const create = (changes: Partial<StudioStart> = {}) =>
  startStudio(f.db, f.org.id, f.owner.id, { ...input, ...changes });
const act = (p: StudioProject, action: StudioAction) =>
  actStudio(f.db, f.org.id, f.owner.id, p.id, { revision: p.revision, action });
const get = (id: string) => getStudio(f.db, f.org.id, f.owner.id, id);
function harness() {
  const media = createFakeZimMedia({ credits: 2000 });
  const deps = {
    reviews: {
      db: f.db,
      artifacts: f.artifactDeps,
      pubsub: f.pubsub,
      engines: () => [],
      publicUrl: "https://studio.example",
    },
    media: { db: f.db, artifacts: f.artifactDeps, zimMedia: media },
    gateway: f.gateway,
    voice: null,
  };
  const step = studioWorker(deps);
  const advance = async (p: StudioProject, expected?: StudioProject["stage"]) => {
    const [job] = await f.db
      .select()
      .from(schema.outbox)
      .where(eq(schema.outbox.dedupeKey, `studio/${p.id}/${p.revision}`));
    if (!job) throw new Error(`Missing job ${p.revision} ${p.stage}`);
    let failure: unknown;
    await step(job, {
      finalAttempt: true,
      failed: (e) => {
        failure = e;
      },
    });
    const next = await get(p.id);
    if (failure && expected !== "failed") throw failure;
    if (expected) expect(next.stage).toBe(expected);
    return next;
  };
  return { advance, media, step };
}
test("a draft is private and a late worker or a repeated browser action cannot restart a cancelled project", async () => {
  f = await setup();
  const other = await addMember(f.db, f.org.id, "member");
  const p = await create();
  expect(await listStudio(f.db, f.org.id, other.id)).toEqual([]);
  await expect(getStudio(f.db, f.org.id, other.id, p.id)).rejects.toBeInstanceOf(NotFoundError);
  await expect(
    actStudio(f.db, f.org.id, other.id, p.id, { revision: 1, action: { kind: "stop" } }),
  ).rejects.toBeInstanceOf(NotFoundError);
  await expect(act(p, { kind: "produce", credits: 0 })).rejects.toBeInstanceOf(ConflictError);
  const stopped = await act(p, { kind: "stop" });
  await expect(act(p, { kind: "stop" })).rejects.toBeInstanceOf(ConflictError);
  const { advance } = harness();
  expect(await advance(p)).toEqual(stopped);
  expect(f.provider.calls).toHaveLength(0);
  await expect(create({ mode: "auto" })).rejects.toBeInstanceOf(ValidationError);
  expect((await act(stopped, { kind: "retry" })).stage).toBe("planning");
});
test("recurrence creates a new storyboard only, survives duplicate execution and stops on request", async () => {
  f = await setup({ reply: (_, n) => ({ chunks: [JSON.stringify(responses[(n - 1) % 4])] }) });
  const { advance, step, media } = harness();
  const p = await advance(await create(), "draft");
  const date = new Date(Date.now() + 300);
  const q = await act(p, { kind: "schedule", cadence: "weekly", firstAt: date.toISOString() });
  const [job] = await f.db
    .select()
    .from(schema.outbox)
    .where(eq(schema.outbox.dedupeKey, `studio/schedule/${q.id}/${q.revision}`));
  if (!job) throw new Error("missing recurrence");
  await Bun.sleep(350);
  await step(job, { finalAttempt: true });
  await step(job, { finalAttempt: true });
  const list = await listStudio(f.db, f.org.id, f.owner.id);
  expect(list).toHaveLength(2);
  const child = await get(required(list.find((item) => item.id !== p.id)).id);
  expect(child.cadence).toBe("off");
  expect(child.input.bible).toBe("Vasos verdes");
  await advance(child, "draft");
  const saved = await get(p.id);
  expect(Date.parse(required(saved.nextAt)) - date.getTime()).toBe(7 * 86400000);
  expect((await act(saved, { kind: "schedule", cadence: "off" })).nextAt).toBeUndefined();
  expect(media.calls).toHaveLength(0);
});
const render = test.skipIf(!findFfmpeg() || !findFfprobe());
render(
  "uploads → local assembly → MP4, cover, chapter review and vertical trailer without model calls",
  async () => {
    f = await setup();
    const { advance } = harness();
    const file = await createFileArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "Horta",
      name: "horta.mp4",
      contentType: "video/mp4",
      bytes: clip(),
    });
    const p = await advance(await create({ mode: "local", sources: [file.id] }), "rendering");
    const final = await advance(await advance(p), "ready");
    expect(final.review?.scenes[0]?.endMs).toBe(3000);
    expect(final.outputs[0]?.coverId).toBeTruthy();
    const cut = await fileBytesOf(
      f.artifactDeps,
      { type: "person", userId: f.owner.id },
      f.org.id,
      required(final.outputs[0]).artifactId,
    );
    expect(cut.contentType).toBe("video/mp4");
    const derivative = await act(final, { kind: "derive", format: "trailer", aspect: "9:16", scene: 0 });
    const delivered = await advance(await advance(derivative), "ready");
    expect(delivered.outputs[1]).toMatchObject({ kind: "trailer", aspect: "9:16" });
    expect(delivered.outputs[1]?.reviewId).not.toBe(final.outputs[0]?.reviewId);
    const out = required(final.outputs[0]);
    const split = [
      { label: "Chegada", startMs: 0, endMs: 1500, approved: true },
      { label: "Partida", startMs: 1500, endMs: 3000, approved: false },
    ];
    await updateReviewScenes(f, f.owner.id, f.org.id, out.reviewId, 1, {
      previous: required(final.review).scenes,
      scenes: split,
      durationMs: 3000,
    });
    const short = await act(delivered, { kind: "derive", format: "short", aspect: "9:16", scene: 1 });
    const reel = await advance(await advance(short), "ready");
    expect(Math.abs(required(reel.outputs[2]).durationMs - 1500)).toBeLessThan(80);
    const fromReview = { id: out.reviewId, version: 1 };
    const copy = await advance(await create({ fromReview, sources: [out.artifactId] }), "draft");
    expect(copy.board?.scenes.map((s) => [s.label, s.startMs, s.endMs])).toEqual([
      ["Chegada", 0, 1500],
      ["Partida", 1500, 3000],
    ]);
    expect(copy.review).toBeUndefined();
    expect(copy.spent).toBe(0);
    expect((await get(final.id)).review?.scenes).toEqual(split);
    await advance(await create({ fromReview, sources: [file.id] }), "failed");
    expect(f.provider.calls).toHaveLength(0);
  },
  30000,
);
render(
  "two generated scenes, only the changed one billed next round, client memory learns from approved shots and results",
  async () => {
    f = await setup({ reply: (_, n) => ({ chunks: [JSON.stringify(responses[(n - 1) % 4])] }) });
    const { advance, media } = harness();
    const bytes = clip();
    media.file = async () => ({ bytes, contentType: "video/mp4" });
    const generate = media.generate;
    media.generate = async (org, request) => {
      const r = await generate(org, request);
      media.finish(org, r.generation.id);
      return r;
    };
    const draft = await advance(await create(), "draft");
    const first = await advance(await act(draft, { kind: "quote", board: required(draft.board) }), "quoted");
    expect(first.prices?.map((q) => q?.credits)).toEqual([60, 60]);
    expect(media.balanceOf(f.org.id)).toBe(2000);
    await expect(act(first, { kind: "produce", credits: 119 })).rejects.toBeInstanceOf(ConflictError);
    const produce = async (q: StudioProject, credits: number) => {
      let cur = await act(q, { kind: "produce", credits });
      for (let i = 0; i < 9 && cur.stage !== "ready"; i++) cur = await advance(cur);
      expect(cur.stage).toBe("ready");
      return cur;
    };
    const v1 = await produce(first, 120);
    const previous = required(v1.review).scenes;
    const review = required(v1.outputs[0]);
    await updateReviewScenes(f, f.owner.id, f.org.id, review.reviewId, 1, {
      previous,
      scenes: previous.map((s, i) => ({ ...s, approved: i === 0 })),
      durationMs: review.durationMs,
    });
    await addReviewNote(f, f.owner.id, f.org.id, review.reviewId, { version: 1, body: "Mudar a luz", atMs: 4000 });
    await decideVideoReview(f, f.owner.id, f.org.id, review.reviewId, { version: 1, decision: "changes" });
    const changed = structuredClone(required(v1.board));
    required(changed.scenes[0]).prompt = "Mudar o início";
    await expect(act(v1, { kind: "quote", board: changed })).rejects.toBeInstanceOf(ConflictError);
    required(changed.scenes[0]).prompt = required(required(v1.board).scenes[0]).prompt;
    required(changed.scenes[1]).prompt = "Agora luz azul";
    const second = await advance(await act(v1, { kind: "quote", board: changed }), "quoted");
    expect(second.prices?.map((q) => q?.credits ?? 0)).toEqual([0, 60]);
    const v2 = await produce(second, 60);
    expect(v2.review?.scenes[0]?.approved).toBe(true);
    expect(v2.outputs[1]?.version).toBe(2);
    expect(v2.spent).toBe(180);
    expect(media.balanceOf(f.org.id)).toBe(1820);
    expect(v2.clips[0]).toBe(v1.clips[0]);
    await act(v2, { kind: "metrics", metrics: { views: 5000, retention: 71, dropAtMs: 4000, notes: "final" } });
    const follow = await advance(await create({ client: " HORTA " }), "draft");
    expect(follow.memory).toContain("Tripé");
    expect(follow.memory).toContain("Mudar a luz");
    expect(follow.memory).toContain("71%");
    expect(follow.input.bible).toBe("Vasos verdes");
    expect((await advance(await create({ remember: false }))).memory).toBe("");
    expect((await advance(await create({ client: "Outra" }))).memory).toBe("");
  },
  60000,
);

render(
  "one prompt edits uploaded footage from sampled frames and renders an independently translated cut",
  async () => {
    const plans = [
      {
        title: "Luz",
        bible: "",
        beats: [{ sourceIndex: 0, label: "Horta", action: "Manter o plano aberto", narration: "" }],
      },
      { shots: [{ camera: "Plano aberto", prompt: "Horta" }] },
      { cuts: [{ index: 0, startMs: 500, endMs: 2000, trimSilence: false, caption: "Horta" }] },
      { summary: "Cortei a abertura", fixes: [] },
      { lines: [{ caption: "Garden", narration: "" }] },
    ];
    f = await setup({ reply: (_, n) => ({ chunks: [JSON.stringify(plans[n - 1])] }) });
    const { advance, media } = harness();
    const file = await createFileArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "Horta",
      name: "horta.mp4",
      contentType: "video/mp4",
      bytes: clip(),
    });
    const p = await advance(
      await create({
        mode: "auto",
        sources: [file.id],
        brief: "Tire o primeiro meio segundo, corte em 2 s e escreva Horta.",
      }),
      "rendering",
    );
    expect(f.provider.calls).toHaveLength(4);
    const message = required(f.provider.calls[2]).request.messages;
    expect(message[0]?.content).toContain('"atMs":1500');
    expect(JSON.stringify(message[2]?.content)).toContain("image/jpeg");
    const v = await advance(await advance(p), "ready");
    expect(v.outputs[0]?.durationMs).toBe(1500);
    const d = await act(v, { kind: "derive", format: "translation", aspect: "1:1", language: "en", scene: 0 });
    const next = await advance(await advance(d), "ready");
    expect(next.outputs[1]).toMatchObject({ kind: "translation", aspect: "1:1", durationMs: 1500 });
    expect(media.calls).toHaveLength(0);
  },
  30000,
);

test("preview frames have a separate approval, wallet debit and reusable images without sending a movie", async () => {
  f = await setup({ reply: (_, n) => ({ chunks: [JSON.stringify(responses[(n - 1) % 4])] }) });
  const { advance, media } = harness();
  const generate = media.generate;
  media.generate = async (org, request) => {
    const result = await generate(org, request);
    media.finish(org, result.generation.id);
    return result;
  };
  const draft = await advance(await create({ aspect: "1:1" }), "draft");
  const q = await advance(
    await act(draft, { kind: "quote", board: required(draft.board), framesOnly: true }),
    "quoted",
  );
  expect(q.prices?.map((price) => price?.credits)).toEqual([10, 10]);
  await expect(act(q, { kind: "produce", credits: 20 })).rejects.toBeInstanceOf(ConflictError);
  expect(media.balanceOf(f.org.id)).toBe(2000);
  let cur = await act(q, { kind: "produce", credits: 20, framesOnly: true });
  for (let i = 0; i < 6 && cur.stage === "generating"; i++) cur = await advance(cur);
  expect(cur.stage).toBe("draft");
  expect(cur.spent).toBe(20);
  expect(cur.frames?.filter(Boolean)).toHaveLength(2);
  expect(cur.outputs).toHaveLength(0);
  expect(cur.clips).toEqual([null, null]);
  expect(cur.framesOnly).toBeUndefined();
  expect(media.balanceOf(f.org.id)).toBe(1980);
  const moved = await act(cur, {
    kind: "save",
    board: { ...required(cur.board), scenes: required(cur.board).scenes.slice().reverse() },
  });
  expect(moved.frames).toEqual(cur.frames?.slice().reverse());
});
