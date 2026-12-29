import { afterEach, describe, expect, test } from "bun:test";
import { createFakeWhatsAppGateway } from "@dougbot/adapters";
import {
  AGENT_PHOTO_LIMITS,
  ARTIFACT_LIMITS,
  createFileArtifact,
  LIVE_ASSET_BYTES,
  REVIEW_VOICE_BYTES,
  sendForReview,
  WHATSAPP_DIRECTION_AUDIO_MAX_BYTES,
  WHATSAPP_DIRECTION_MAX,
} from "@dougbot/engine";
import { browser, createTestServer, ORIGIN, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer | undefined;
afterEach(async () => {
  await t?.close();
  t = undefined;
});

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const MP4 = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 109, 112, 52, 50]);

/**
 * Builds a multipart `Request` with `highWaterMark: 0` so `pulledBytes` stays 0 unless the server actually reads from
 * the stream, and intercepts `request.arrayBuffer()` so we can prove zero full-body buffering on 413/429 rejections.
 */
function trackedMultipartRequest(
  path: string,
  options: {
    method?: "POST" | "PUT";
    cookie: string;
    contentType?: string;
    contentLength?: number | null;
    chunks: Uint8Array[];
  },
) {
  let pulledBytes = 0;
  let arrayBufferCalls = 0;
  let index = 0;
  const headers: Record<string, string> = {
    cookie: options.cookie,
    origin: ORIGIN,
    "content-type": options.contentType ?? "multipart/form-data; boundary=----streamcheck",
  };
  if (options.contentLength !== null && options.contentLength !== undefined) {
    headers["content-length"] = String(options.contentLength);
  }
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (index >= options.chunks.length) {
          controller.close();
          return;
        }
        const chunk = options.chunks[index++];
        if (!chunk) {
          controller.close();
          return;
        }
        pulledBytes += chunk.byteLength;
        controller.enqueue(chunk);
      },
    },
    { highWaterMark: 0 },
  );
  const req = new Request(`http://localhost${path}`, {
    method: options.method ?? "POST",
    headers,
    body,
  });
  const origArrayBuffer = Request.prototype.arrayBuffer;
  Object.defineProperty(req, "arrayBuffer", {
    configurable: true,
    value() {
      arrayBufferCalls++;
      return origArrayBuffer.call(this);
    },
  });
  return {
    req,
    stats: () => ({ pulledBytes, arrayBufferCalls }),
  };
}

/** Encodes a `FormData` payload into raw multipart bytes plus its `Content-Type` header. */
async function encodeForm(fields: Record<string, string | File>) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const res = new Response(form);
  return {
    contentType: res.headers.get("content-type") ?? "",
    bytes: new Uint8Array(await res.arrayBuffer()),
  };
}

describe("streamed multipart upload routes reject oversized and rate-limited requests without buffering", () => {
  test("POST /imports/files: validates fields, refuses JSON (415) and oversized uploads (413) with zero reads", async () => {
    t = await createTestServer({ reply: () => ({ chunks: ["ok"] }) });
    const b = browser(t);
    await signUp(b, "owner@example.com");
    const { orgId, agentId } = await seedOrg(b);
    const path = `/api/app/organizations/${orgId}/imports/files`;

    // Wrong content type -> 415 without reading body.
    const jsonRes = await b(path, { json: { agentId, path: "notes.md" } });
    expect(jsonRes.status).toBe(415);

    // Missing file field -> 400 artifact.file_required.
    const noFile = new FormData();
    noFile.set("agentId", agentId);
    noFile.set("path", "notes.md");
    const missingFileRes = await b(path, { method: "POST", body: noFile });
    expect(missingFileRes.status).toBe(400);
    expect(await missingFileRes.json()).toMatchObject({ error: { code: "artifact.file_required" } });

    // Invalid agentId -> 400 invalid_request.
    const badField = new FormData();
    badField.set("agentId", "not-a-uuid");
    badField.set("path", "notes.md");
    badField.set("file", new File(["hi"], "notes.md", { type: "text/markdown" }));
    const badFieldRes = await b(path, { method: "POST", body: badField });
    expect(badFieldRes.status).toBe(400);
    expect(await badFieldRes.json()).toMatchObject({ error: { code: "invalid_request" } });

    // Oversized by Content-Length -> 413 with 0 bytes pulled and 0 arrayBuffer calls.
    const oversized = trackedMultipartRequest(path, {
      cookie: b.cookie(),
      contentLength: ARTIFACT_LIMITS.heldFileBytes + 128 * 1024,
      chunks: [new Uint8Array(65536)],
    });
    const overRes = await t.app.request(oversized.req);
    expect(overRes.status).toBe(413);
    expect(await overRes.json()).toMatchObject({
      error: { code: "artifact.file_too_large", params: { maxMb: 50 } },
    });
    expect(oversized.stats()).toEqual({ pulledBytes: 0, arrayBufferCalls: 0 });
  });

  test("POST /video-reviews/{reviewId}/notes/voice: checks rate limit before reading upload and validates fields", async () => {
    t = await createTestServer({
      env: { GROQ_API_KEY: "groq-key-1234" },
      speechFetch: (async () => Response.json({ text: "Ajustar corte" })) as unknown as typeof fetch,
    });
    const b = browser(t);
    await signUp(b, "ana@example.com");
    const { orgId, channelId, agentId } = await seedOrg(b);
    const deps = t.engine.videoReviews;
    const master = await createFileArtifact(deps.artifacts, { type: "agent", agentId, channelId, runId: null }, orgId, {
      title: "cut.mp4",
      name: "cut.mp4",
      bytes: MP4,
      contentType: "video/mp4",
      channelId,
    });
    const { review } = await sendForReview(
      deps,
      { orgId, agentId, runId: crypto.randomUUID(), channelId, threadRootId: "", triggerMessageId: "" },
      { artifactId: master.id, title: "Cut" },
    );
    const path = `/api/app/organizations/${orgId}/video-reviews/${review.id}/notes/voice`;

    // Wrong content type -> 415.
    expect((await b(path, { json: { version: 1 } })).status).toBe(415);

    // Missing file -> 400 video_review.bad_type.
    const noFile = new FormData();
    noFile.set("version", "1");
    const noFileRes = await b(path, { method: "POST", body: noFile });
    expect(noFileRes.status).toBe(400);
    expect(await noFileRes.json()).toMatchObject({ error: { code: "video_review.bad_type" } });

    // Invalid version -> 400 invalid_request.
    const badVersion = new FormData();
    badVersion.set("version", "0");
    badVersion.set("file", new File([MP4], "n.m4a", { type: "audio/mp4" }));
    const badVerRes = await b(path, { method: "POST", body: badVersion });
    expect(badVerRes.status).toBe(400);
    expect(await badVerRes.json()).toMatchObject({ error: { code: "invalid_request" } });

    // Malformed attachments JSON -> 400 video_review.bad_attachment.
    const badAtt = new FormData();
    badAtt.set("version", "1");
    badAtt.set("attachments", "{broken");
    badAtt.set("file", new File([MP4], "n.m4a", { type: "audio/mp4" }));
    const badAttRes = await b(path, { method: "POST", body: badAtt });
    expect(badAttRes.status).toBe(400);
    expect(await badAttRes.json()).toMatchObject({ error: { code: "video_review.bad_attachment" } });

    // Oversized past REVIEW_VOICE_BYTES (within route slack so it hits readStreamedUpload) -> 413 with 0 arrayBuffer calls.
    const header = new TextEncoder().encode(
      `------streamcheck\r\nContent-Disposition: form-data; name="version"\r\n\r\n1\r\n------streamcheck\r\nContent-Disposition: form-data; name="file"; filename="long.m4a"\r\nContent-Type: audio/mp4\r\n\r\n`,
    );
    const tail = new TextEncoder().encode("\r\n------streamcheck--\r\n");
    const chunkSize = 1024 * 1024;
    const oneMb = new Uint8Array(chunkSize);
    const overChunks = [header, ...Array.from({ length: 26 }, () => oneMb), tail];
    const overChunked = trackedMultipartRequest(path, {
      cookie: b.cookie(),
      contentLength: REVIEW_VOICE_BYTES + 1024,
      chunks: overChunks,
    });
    const overRes = await t.app.request(overChunked.req);
    expect(overRes.status).toBe(413);
    expect(await overRes.json()).toMatchObject({ error: { code: "video_review.too_large" } });
    expect(overChunked.stats().arrayBufferCalls).toBe(0);

    // Exhaust rate limit -> 429 with 0 bytes pulled and 0 arrayBuffer calls.
    const me = (await (await b("/api/app/me")).json()) as { user: { id: string } };
    for (let i = 0; i < 30; i++) {
      await t.adapters.rateLimiter.consume(`video-review-voice:${me.user.id}`, { limit: 30, windowMs: 60_000 });
    }
    const encoded = await encodeForm({ version: "1", file: new File([MP4], "voice.m4a", { type: "audio/mp4" }) });
    const rlReq = trackedMultipartRequest(path, {
      cookie: b.cookie(),
      contentType: encoded.contentType,
      contentLength: encoded.bytes.byteLength,
      chunks: [encoded.bytes],
    });
    const rlRes = await t.app.request(rlReq.req);
    expect(rlRes.status).toBe(429);
    expect(await rlRes.json()).toMatchObject({ error: { code: "rate_limited" } });
    expect(rlReq.stats()).toEqual({ pulledBytes: 0, arrayBufferCalls: 0 });
  });

  test("POST /artifacts/{artifactId}/assets: rejects JSON (415), missing file (400), and oversized (413) with zero reads", async () => {
    t = await createTestServer({ reply: () => ({ chunks: ["ok"] }) });
    const b = browser(t);
    await signUp(b, "owner@example.com");
    const { orgId } = await seedOrg(b);
    const created = (await (
      await b(`/api/app/organizations/${orgId}/live-files`, { json: { kind: "canvas", title: "Board" } })
    ).json()) as { id: string };
    const path = `/api/app/organizations/${orgId}/artifacts/${created.id}/assets`;

    expect((await b(path, { json: { file: "x" } })).status).toBe(415);

    const noFile = new FormData();
    noFile.set("other", "1");
    const noFileRes = await b(path, { method: "POST", body: noFile });
    expect(noFileRes.status).toBe(400);
    expect(await noFileRes.json()).toMatchObject({ error: { code: "artifact.file_required" } });

    const oversized = trackedMultipartRequest(path, {
      cookie: b.cookie(),
      contentLength: LIVE_ASSET_BYTES + 128 * 1024,
      chunks: [new Uint8Array(65536)],
    });
    const overRes = await t.app.request(oversized.req);
    expect(overRes.status).toBe(413);
    expect(await overRes.json()).toMatchObject({ error: { code: "live.asset_too_large", params: { max: 25 } } });
    expect(oversized.stats()).toEqual({ pulledBytes: 0, arrayBufferCalls: 0 });
  });

  test("POST /whatsapp/accounts/{accountId}/instructions/draft: streams audio, checks rate limit and size with zero reads", async () => {
    t = await createTestServer({
      whatsapp: createFakeWhatsAppGateway(),
      env: { GROQ_API_KEY: "groq-key-1234" },
      speechFetch: (async () => Response.json({ text: "Sempre responda com cordialidade" })) as unknown as typeof fetch,
      reply: () => ({ chunks: [JSON.stringify({ instructions: "# Atendimento\n- Seja cordial." })] }),
    });
    const b = browser(t);
    await signUp(b, "owner@example.com");
    const { orgId, agentId } = await seedOrg(b);
    const account = (await (
      await b(`/api/app/organizations/${orgId}/whatsapp/accounts`, { json: { label: "Suporte" } })
    ).json()) as { id: string };
    await b(`/api/app/organizations/${orgId}/whatsapp/accounts/${account.id}`, {
      method: "PATCH",
      json: { agentId },
    });
    const path = `/api/app/organizations/${orgId}/whatsapp/accounts/${account.id}/instructions/draft`;

    // Wrong content type -> 415.
    expect((await b(path, { json: { text: "oi" } })).status).toBe(415);

    // Text exceeding max length -> 400 invalid_request.
    const tooLong = new FormData();
    tooLong.set("text", "a".repeat(WHATSAPP_DIRECTION_MAX + 1));
    const tooLongRes = await b(path, { method: "POST", body: tooLong });
    expect(tooLongRes.status).toBe(400);
    expect(await tooLongRes.json()).toMatchObject({ error: { code: "invalid_request" } });

    // Audio upload in the `audio` field succeeds and transcribes.
    const withAudio = new FormData();
    withAudio.set("audio", new File([MP4], "dir.m4a", { type: "audio/mp4" }));
    withAudio.set("seconds", "3.5");
    withAudio.set("current", "# Atendimento");
    const okRes = await b(path, { method: "POST", body: withAudio });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      heard: "Sempre responda com cordialidade",
      instructions: "# Atendimento\n- Seja cordial.",
    });

    // Oversized audio by Content-Length -> 413 too_large with 0 bytes pulled and 0 arrayBuffer calls.
    const oversized = trackedMultipartRequest(path, {
      cookie: b.cookie(),
      contentLength: WHATSAPP_DIRECTION_AUDIO_MAX_BYTES + 256 * 1024,
      chunks: [new Uint8Array(65536)],
    });
    const overRes = await t.app.request(oversized.req);
    expect(overRes.status).toBe(413);
    expect(await overRes.json()).toMatchObject({ error: { code: "too_large" } });
    expect(oversized.stats()).toEqual({ pulledBytes: 0, arrayBufferCalls: 0 });

    // Exhaust rate limit -> 429 rate_limited with 0 bytes pulled and 0 arrayBuffer calls.
    const me = (await (await b("/api/app/me")).json()) as { user: { id: string } };
    for (let i = 0; i < 20; i++) {
      await t.adapters.rateLimiter.consume(`whatsapp-draft:${me.user.id}`, { limit: 20, windowMs: 60 * 60_000 });
    }
    const encoded = await encodeForm({ audio: new File([MP4], "dir.m4a", { type: "audio/mp4" }) });
    const rlReq = trackedMultipartRequest(path, {
      cookie: b.cookie(),
      contentType: encoded.contentType,
      contentLength: encoded.bytes.byteLength,
      chunks: [encoded.bytes],
    });
    const rlRes = await t.app.request(rlReq.req);
    expect(rlRes.status).toBe(429);
    expect(await rlRes.json()).toMatchObject({ error: { code: "rate_limited" } });
    expect(rlReq.stats()).toEqual({ pulledBytes: 0, arrayBufferCalls: 0 });
  });

  test("PUT /agents/{agentId}/photo: checks rate limit before reading upload and rejects oversized with zero reads", async () => {
    t = await createTestServer({ reply: () => ({ chunks: ["ok"] }) });
    const b = browser(t);
    await signUp(b, "owner@example.com");
    const { orgId, agentId } = await seedOrg(b);
    const path = `/api/app/organizations/${orgId}/agents/${agentId}/photo`;

    // Wrong content type -> 415.
    expect((await b(path, { method: "PUT", json: { file: "x" } })).status).toBe(415);

    // Missing file -> 400 agent_photo.file.
    const empty = new FormData();
    empty.set("other", "x");
    const emptyRes = await b(path, { method: "PUT", body: empty });
    expect(emptyRes.status).toBe(400);
    expect(await emptyRes.json()).toMatchObject({ error: { code: "agent_photo.file" } });

    // Oversized by Content-Length -> 413 agent_photo.too_large with 0 bytes pulled and 0 arrayBuffer calls.
    const oversized = trackedMultipartRequest(path, {
      method: "PUT",
      cookie: b.cookie(),
      contentLength: AGENT_PHOTO_LIMITS.maxBytes + 128 * 1024,
      chunks: [new Uint8Array(65536)],
    });
    const overRes = await t.app.request(oversized.req);
    expect(overRes.status).toBe(413);
    expect(await overRes.json()).toMatchObject({ error: { code: "agent_photo.too_large" } });
    expect(oversized.stats()).toEqual({ pulledBytes: 0, arrayBufferCalls: 0 });

    // Exhaust rate limit -> 429 rate_limited with 0 bytes pulled and 0 arrayBuffer calls.
    for (let i = 0; i < 20; i++) {
      await t.adapters.rateLimiter.consume(`agent-photo:${agentId}`, { limit: 20, windowMs: 3600_000 });
    }
    const encoded = await encodeForm({ file: new File([PNG], "photo.png", { type: "image/png" }) });
    const rlReq = trackedMultipartRequest(path, {
      method: "PUT",
      cookie: b.cookie(),
      contentType: encoded.contentType,
      contentLength: encoded.bytes.byteLength,
      chunks: [encoded.bytes],
    });
    const rlRes = await t.app.request(rlReq.req);
    expect(rlRes.status).toBe(429);
    expect(await rlRes.json()).toMatchObject({ error: { code: "rate_limited" } });
    expect(rlReq.stats()).toEqual({ pulledBytes: 0, arrayBufferCalls: 0 });
  });

  test("OpenAPI keeps multipart/form-data request schemas for all five streamed upload routes", async () => {
    t = await createTestServer({ reply: () => ({ chunks: ["ok"] }) });
    const res = await t.app.request("/api/openapi.json");
    expect(res.status).toBe(200);
    const doc = (await res.json()) as {
      paths: Record<
        string,
        Record<
          string,
          {
            requestBody?: {
              content?: { "multipart/form-data"?: { schema?: { properties?: Record<string, unknown> } } };
            };
          }
        >
      >;
    };

    const props = (route: string, method: "post" | "put") =>
      Object.keys(
        doc.paths[route]?.[method]?.requestBody?.content?.["multipart/form-data"]?.schema?.properties ?? {},
      ).sort();

    expect(props("/app/organizations/{orgId}/imports/files", "post")).toEqual(["agentId", "file", "note", "path"]);
    expect(props("/app/organizations/{orgId}/video-reviews/{reviewId}/notes/voice", "post")).toEqual([
      "areaHeight",
      "areaWidth",
      "atMs",
      "attachments",
      "endMs",
      "file",
      "kind",
      "language",
      "page",
      "version",
      "x",
      "y",
    ]);
    expect(props("/app/organizations/{orgId}/artifacts/{artifactId}/assets", "post")).toEqual(["file"]);
    expect(props("/app/organizations/{orgId}/whatsapp/accounts/{accountId}/instructions/draft", "post")).toEqual([
      "audio",
      "current",
      "seconds",
      "text",
    ]);
    expect(props("/app/organizations/{orgId}/agents/{agentId}/photo", "put")).toEqual(["file"]);
  });
});
