import { afterEach, expect, test } from "bun:test";
import { createHttpApi } from "@dougbot/client/api/http-client";
import { eq, schema } from "@dougbot/db";
import { createFileArtifact, sendForReview } from "@dougbot/engine";
import { browser, createTestServer, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
afterEach(async () => {
  await t?.close();
});

async function setup() {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  const ana = browser(t);
  await signUp(ana, "ana@example.com");
  const { orgId, channelId, agentId } = await seedOrg(ana);
  const deps = t.engine.videoReviews;
  const send = async (reviewId?: string) => {
    const name = reviewId ? "film-v2.mp4" : "film.mp4";
    const file = await createFileArtifact(deps.artifacts, { type: "agent", agentId, channelId, runId: null }, orgId, {
      title: name,
      name,
      bytes: new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 109, 112, 52, 50]),
      contentType: "video/mp4",
      channelId,
    });
    return sendForReview(
      deps,
      { orgId, agentId, runId: crypto.randomUUID(), channelId, threadRootId: "", triggerMessageId: "" },
      { artifactId: file.id, title: "Film", reviewId },
    );
  };
  const { review } = await send();
  const base = `/api/app/organizations/${orgId}/video-reviews/${review.id}`;
  const url = `${base}/versions/1/scenes`;
  const { videoReviews } = createHttpApi({
    headers: () => ({ cookie: ana.cookie(), "x-dougbot-client": "mobile" }),
    fetch: async (url, init) => t.app.request(url, init),
  });
  if (!videoReviews?.updateScenes) throw new Error("Missing scenes client");
  const read = () => videoReviews.get(orgId, review.id);
  const save = videoReviews.updateScenes.bind(videoReviews, orgId, review.id);
  const put = (json: unknown, version = 1) => ana(`${base}/versions/${version}/scenes`, { method: "PUT", json });
  const qa = (qa: Record<string, unknown>) =>
    t.db.update(schema.videoReviewVersions).set({ qa }).where(eq(schema.videoReviewVersions.reviewId, review.id));
  return { ana, send, base, url, read, put, save, qa, review, channelId };
}

const scene = (startMs: number, endMs: number, label = "", approved = false) => ({ startMs, endMs, label, approved });

test("chapter suggestions are versioned, compare-and-set, and preserve only approved ranges on a change request", async () => {
  const { ana, send, base, read, put, save, qa, review, channelId } = await setup();
  const durationMs = 130_000;
  const messages = () =>
    t.db.select({ body: schema.messages.body }).from(schema.messages).where(eq(schema.messages.channelId, channelId));
  await qa({
    measured: { durationMs, cutTimesMs: [5_000, 43_200, 86_800, 129_100] },
    findings: [
      { code: "caption_unsafe_zone", atMs: 2000, message: "private QA" },
      { code: "low_caption_contrast", atMs: 0, endMs: 1200, fixHint: "private QA" },
      { code: "low_caption_contrast", atMs: -1 },
      { code: "caption_unsafe_zone" },
      { code: "other", atMs: 100 },
    ],
  });
  const initial = await read();
  expect(initial.versions[0]?.captionAlerts).toEqual([
    { code: "low_caption_contrast", atMs: 0, endMs: 1200 },
    { code: "caption_unsafe_zone", atMs: 2000 },
  ]);
  expect(JSON.stringify(initial)).not.toContain("private QA");
  const suggested = [scene(0, 43_200), scene(43_200, 86_800), scene(86_800, durationMs)];
  expect(initial.versions[0]?.scenes).toEqual(suggested);
  const timeline = {
    version: 1,
    durationMs,
    fps: 30,
    tracks: [{ id: "v", code: "V1", name: "Video", kind: "video" }],
    clips: [],
    markers: [
      { id: "one", atMs: 76_500, kind: "chapter", label: "Final" },
      { id: "two", atMs: 12_300, kind: "chapter", label: "Meio" },
      { id: "three", atMs: 25_000, kind: "beat", label: "Beat" },
    ],
  };
  const replace = (markers: unknown[]) =>
    ana(`${base}/versions/1/timeline`, { method: "PUT", json: { timeline: { ...timeline, markers } } });
  expect((await replace(timeline.markers)).status).toBe(200);
  const previous = [scene(0, 12_300), scene(12_300, 76_500, "Meio"), scene(76_500, durationMs, "Final")];
  expect((await read()).versions[0]?.scenes).toEqual(previous);
  expect((await put({ durationMs, previous: suggested, scenes: suggested })).status).toBe(409);
  expect((await put({ durationMs, previous: [], scenes: previous })).status).toBe(409);

  const before = await messages();
  const edits = ["A", "B"].map((label) => [scene(0, 12_300, label, true), scene(12_300, durationMs)]);
  const results = await Promise.all(edits.map((scenes) => put({ durationMs, previous, scenes })));
  expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(await results.find((r) => !r.ok)?.json()).toMatchObject({ error: { code: "video_review.stale_scenes" } });
  const winner = edits[results.findIndex((r) => r.ok)];
  expect((await read()).versions[0]?.scenes).toEqual(winner);
  const all = [scene(0, 12_300, "@someone", true), scene(12_300, durationMs, "", true)];
  expect((await put({ durationMs, previous: winner, scenes: all })).status).toBe(200);
  expect((await replace([])).status).toBe(200);
  const saved = await read();
  expect(saved.versions[0]?.scenes).toEqual(all);
  expect(saved).toMatchObject({ status: "in_review", decidedAt: null, delivery: null, final: null });
  expect(await messages()).toEqual(before);

  const scenes = [scene(0, 12_345, "@someone", true), scene(12_345, durationMs)];
  const edit = { durationMs, previous: all, scenes };
  expect(await save({ version: 1, ...edit })).toEqual({ scenes });
  const ask = await ana(`${base}/decision`, { json: { version: 1, decision: "changes", message: "Refaça o fim." } });
  expect(ask.status).toBe(200);
  const note = (await messages()).find(({ body }) => body.includes("Refaça o fim."))?.body;
  expect(note).toContain("Preserve");
  expect(note).toContain("[0:00.0–0:12.345]");
  expect(note).not.toContain("@someone");
  expect(note).not.toContain("[0:12.345–2:10.0]");
  const closed = await put({ ...edit, previous: scenes });
  expect(closed.status).toBe(409);
  expect(await closed.json()).toMatchObject({ error: { code: "video_review.not_open" } });

  await send(review.id);
  expect((await read()).versions.map((v) => v.scenes)).toEqual([scenes, []]);
  const stale = await put({ ...edit, previous: scenes });
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ error: { code: "video_review.stale_version" } });
  expect((await ana(`${base}/decision`, { json: { version: 2, decision: "approve" } })).status).toBe(200);
  expect((await put({ ...edit, previous: [] }, 2)).status).toBe(409);
});

test("only members may save contiguous scenes on an open video, even without a complete measurement", async () => {
  const { url, put, qa, read, review } = await setup();
  const durationMs = 1_200_000;
  const scenes = [scene(0, 10_000, "a".repeat(120)), scene(10_000, durationMs)];
  const json = { durationMs, previous: [], scenes };
  const outsider = browser(t);
  await signUp(outsider, "other@example.com");
  expect((await outsider(url, { method: "PUT", json })).status).toBe(404);
  expect((await browser(t)(url, { method: "PUT", json })).status).toBe(401);

  const partial = { findings: [{ code: "partial_measure" }] };
  await qa({ ...partial, measured: { durationMs: 600_000, fullDurationMs: durationMs, cutTimesMs: [44_100, 91_500] } });
  const suggested = (await read()).versions[0]?.scenes;
  expect(suggested?.[0]?.endMs).toBe(44_100);
  expect(suggested?.at(-1)?.endMs).toBe(durationMs);
  expect((await put({ previous: suggested, durationMs: 600_000, scenes: [scene(0, 600_000)] })).status).toBe(400);
  // A legacy partial measurement has no reliable end. The browser may supply the full length.
  await qa({ ...partial, measured: { durationMs: 600_000 } });
  expect((await read()).versions[0]?.scenes).toEqual([]);
  for (const bad of [
    [],
    [scene(1, durationMs)],
    [scene(0, durationMs - 1)],
    [scene(0, 1.5), scene(1.5, durationMs)],
    [scene(0, 10), scene(9, durationMs)],
    [scene(0, 10), scene(11, durationMs)],
    [scene(0, 10), scene(10, 10), scene(10, durationMs)],
    [scene(0, durationMs, "x".repeat(121))],
    [scene(0, durationMs, "\0")],
    [{ ...scene(0, durationMs), approved: 1 }],
    Array.from({ length: 201 }, (_, i) => scene(i, i === 200 ? durationMs : i + 1)),
  ])
    expect((await put({ ...json, scenes: bad })).status).toBe(400);
  expect((await put({ durationMs, scenes })).status).toBe(400);
  expect((await put({ ...json, durationMs: 0 })).status).toBe(400);
  expect((await put({ ...json, durationMs: 21_600_001, scenes: [scene(0, 21_600_001)] })).status).toBe(400);
  expect((await put(json)).status).toBe(200);
  expect((await read()).versions[0]?.scenes).toEqual(scenes);
  expect((await put(json)).status).toBe(409);
  await t.db.update(schema.videoReviews).set({ medium: "design" }).where(eq(schema.videoReviews.id, review.id));
  expect((await put({ ...json, previous: scenes })).status).toBe(400);
  expect((await read()).versions[0]?.scenes).toBeUndefined();
});
