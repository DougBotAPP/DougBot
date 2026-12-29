import { afterEach, expect, test } from "bun:test";
import { createHttpApi } from "@dougbot/client/api/http-client";
import { eq, schema } from "@dougbot/db";
import { createFileArtifact, sendForReview } from "@dougbot/engine";
import { browser, seedOrg, serverEach, signUp } from "./harness";

/**
 * The review player's video over HTTP (docs/adr/doug-0012-editor-delivery.md, addendum 2026-11-27): an editor's master
 * plays at once while its light copy is made, a part at a time.
 */

const createTestServer = serverEach(afterEach);

const MP4 = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 109, 112, 52, 50]);

async function openReview(t: Awaited<ReturnType<typeof createTestServer>>) {
  const b = browser(t);
  await signUp(b, "ana@example.com");
  const { orgId, channelId, agentId } = await seedOrg(b);
  const deps = t.engine.videoReviews;
  const actor = { type: "agent" as const, agentId, channelId, runId: null };
  const master = await createFileArtifact(deps.artifacts, actor, orgId, {
    title: "master.mp4",
    name: "master.mp4",
    bytes: MP4,
    contentType: "video/mp4",
    channelId,
  });
  const { review } = await sendForReview(
    deps,
    { orgId, agentId, runId: crypto.randomUUID(), channelId, threadRootId: "", triggerMessageId: "" },
    { artifactId: master.id, title: "Master" },
  );
  return { b, orgId, review, deps, master };
}

test("the shared client keeps frame areas on typed and spoken notes, separate from their text", async () => {
  const t = await createTestServer({
    env: { GROQ_API_KEY: "groq-key-1234" },
    speechFetch: (async () => Response.json({ text: "Mova a marca" })) as unknown as typeof fetch,
  });
  const { b, orgId, review } = await openReview(t);
  const { videoReviews } = createHttpApi({
    headers: () => ({ cookie: b.cookie(), "x-dougbot-client": "mobile" }),
    fetch: async (url, init) => t.app.request(url, init),
  });
  if (!videoReviews) throw new Error("Missing reviews client");
  const area = { version: 1, atMs: 0, x: 0.25, y: 0.75, areaWidth: 0.5, areaHeight: 0.25 };
  const typed = { ...area, body: "Aumente o título" };
  expect(await videoReviews.addNote(orgId, review.id, typed)).toMatchObject(typed);
  const voice = await videoReviews.addVoiceNote(orgId, review.id, {
    ...area,
    atMs: 7200,
    x: 1 / 3,
    areaWidth: 2 / 3,
    file: new Blob([MP4], { type: "audio/mp4" }),
    fileName: "note.m4a",
  });
  expect(voice).toMatchObject({ body: "Mova a marca", voice: true, atMs: 7200, y: 0.75, areaHeight: 0.25 });
  expect(voice.x).toBeCloseTo(1 / 3);
  expect(voice.areaWidth).toBeCloseTo(2 / 3);
  expect((await videoReviews.get(orgId, review.id)).notes).toMatchObject([typed, voice]);

  for (const invalid of [{ x: null }, { areaWidth: null }, { x: 0.1 }, { atMs: null }]) {
    const res = await b(`/api/app/organizations/${orgId}/video-reviews/${review.id}/notes`, {
      json: { ...typed, ...invalid },
    });
    expect(await res.json()).toMatchObject({ error: { code: "video_review.bad_area" } });
  }
});

test("a master whose light copy is still being made plays at once: the player's parts, a 206 each", async () => {
  const t = await createTestServer();
  const { b, orgId, review, deps, master } = await openReview(t);
  // As an editor's master stands while its copy is made: larger than the server reads whole, the copy pending.
  await deps.db
    .update(schema.artifactVersions)
    .set({ size: 900 * 1024 * 1024 })
    .where(eq(schema.artifactVersions.artifactId, master.id));
  await deps.db
    .update(schema.videoReviewVersions)
    .set({ lightState: "pending" })
    .where(eq(schema.videoReviewVersions.reviewId, review.id));
  const video = `/api/app/organizations/${orgId}/video-reviews/${review.id}/versions/1/video`;

  const feed = `/api/app/organizations/${orgId}/video-reviews`;
  const dismiss = (version: number, dismissed: boolean) =>
    b(`${feed}/${review.id}/dismissal`, { json: { version, dismissed } });
  expect((await dismiss(2, true)).status).toBe(409);
  expect((await dismiss(1, true)).status).toBe(204);
  expect(await (await b(feed)).json()).toMatchObject({ reviews: [{ id: review.id, dismissed: true }] });
  expect((await dismiss(1, false)).status).toBe(204);
  expect(await (await b(feed)).json()).toMatchObject({ reviews: [{ id: review.id, dismissed: false }] });

  // The first read a <video> makes, then a jump: only those bytes, never a 409 while the copy is made.
  const first = await b(video, { headers: { range: "bytes=0-" } });
  expect(first.status).toBe(206);
  expect(first.headers.get("content-range")).toBe(`bytes 0-11/${MP4.length}`);
  expect(first.headers.get("accept-ranges")).toBe("bytes");
  expect(first.headers.get("x-video-quality")).toBe("original");
  expect(first.headers.get("content-security-policy")).toBe("sandbox");
  expect(new Uint8Array(await first.arrayBuffer())).toEqual(MP4);
  const jump = await b(`${video}?quality=original`, { headers: { range: "bytes=4-7" } });
  expect(jump.status).toBe(206);
  expect(jump.headers.get("content-range")).toBe(`bytes 4-7/${MP4.length}`);
  expect(jump.headers.get("content-length")).toBe("4");
  expect(new Uint8Array(await jump.arrayBuffer())).toEqual(MP4.slice(4, 8));
  // Past the end: a 416 with the size.
  const past = await b(video, { headers: { range: "bytes=999999999999-" } });
  expect(past.status).toBe(416);
  // No range at all: the file's own download, which streams.
  const whole = await b(video);
  expect(whole.status).toBe(302);
  expect(whole.headers.get("location")).toBe(`/api/app/organizations/${orgId}/artifacts/${master.id}/file`);
});
