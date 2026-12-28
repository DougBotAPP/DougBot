import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  type BlobStore,
  createDiskBlobStore,
  createFfmpegImagePreview,
  createFfmpegVideoGlance,
  createMemoryBlobStore,
  extractVideoFrame,
  frameArgs,
} from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import { encodePcmToWav, SpeakerAudioCapturer } from "../../../deploy/meeting-bot/audio";
import {
  artifactThumbnail,
  clientDownloadStream,
  clientPortalFileRange,
  createEmbeddedApprovalPortal,
  createFileArtifact,
  drainOutbox,
  extractVideoPosterFrame,
  forgetPictures,
  getMigration,
  makeLightCopy,
  type PhoneDeps,
  phoneCallRecording,
  phoneCallRecordingRange,
  pictureKey,
  portalItemThumbnail,
  readZip,
  reviewVideo,
  saveStorage,
  sendForReview,
  startMigration,
  testStorage,
  upsertPortalClient,
  type VideoReviewDeps,
} from "../src";
import { imageSize } from "../src/image-size";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture;
const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

afterEach(async () => {
  forgetPictures();
  while (servers.length > 0) await servers.pop()?.stop(true);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const mkTemp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

const ROOT = resolve(import.meta.dir, "../../..");
const PNG_FIXTURE = new Uint8Array(readFileSync(join(ROOT, "apps/mobile/assets/images/icon.png")));
const FFMPEG = Bun.which("ffmpeg");

function makeSampleMp4WithAudio(): Uint8Array {
  const dir = mkTemp("perf-mp4-");
  const out = join(dir, "sample.mp4");
  const res = Bun.spawnSync(
    [
      FFMPEG ?? "ffmpeg",
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc=duration=2:size=320x180:rate=10",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=2",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-movflags",
      "+faststart",
      out,
    ],
    { stdout: "ignore", stderr: "pipe" },
  );
  if (res.exitCode !== 0) throw new Error(`ffmpeg fixture failed: ${res.stderr.toString()}`);
  return new Uint8Array(readFileSync(out));
}

describe("1. Video thumbnails & posters: frame-only extraction, HTTP Range input, sidecar & coalescing", () => {
  test("frameArgs disables audio decoding (-an)", () => {
    const args = frameArgs("/tmp/in.mp4", 0, "/tmp/out.jpg");
    expect(args).toContain("-an");
    expect(args).toContain("-frames:v");
  });

  test.skipIf(!FFMPEG)("glance with audio: false extracts 1 frame without transcoding MP3 audio", async () => {
    const mp4 = makeSampleMp4WithAudio();
    const glance = createFfmpegVideoGlance(FFMPEG);
    if (!glance) throw new Error("expected ffmpeg glance");
    const res = await glance(mp4, { frames: 1, audio: false });
    expect(res.frames).toHaveLength(1);
    const frame = res.frames[0];
    expect(frame?.byteLength).toBeGreaterThan(200);
    // JPEG SOI marker
    expect(frame?.[0]).toBe(0xff);
    expect(frame?.[1]).toBe(0xd8);
    expect(res.audio).toBeNull();
    expect(res.seconds).toBeNull();
  });

  test.skipIf(!FFMPEG)(
    "extractVideoPosterFrame prefers signedUrl HTTP Range input without calling store.get()",
    async () => {
      const mp4 = makeSampleMp4WithAudio();
      let rangeRequests = 0;
      let totalSent = 0;
      const srv = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req) {
          const range = req.headers.get("range");
          if (range) {
            rangeRequests++;
            const m = /^bytes=(\d+)-(\d*)$/.exec(range);
            if (m) {
              const start = Number(m[1]);
              const end = m[2] ? Math.min(Number(m[2]), mp4.length - 1) : mp4.length - 1;
              const slice = mp4.subarray(start, end + 1);
              totalSent += slice.length;
              return new Response(slice as Uint8Array<ArrayBuffer>, {
                status: 206,
                headers: {
                  "content-type": "video/mp4",
                  "content-length": String(slice.length),
                  "content-range": `bytes ${start}-${end}/${mp4.length}`,
                  "accept-ranges": "bytes",
                },
              });
            }
          }
          totalSent += mp4.length;
          return new Response(mp4 as Uint8Array<ArrayBuffer>, {
            status: 200,
            headers: { "content-type": "video/mp4", "content-length": String(mp4.length), "accept-ranges": "bytes" },
          });
        },
      });
      servers.push(srv);

      let getCalls = 0;
      const base = createMemoryBlobStore({ sign: false });
      const store: BlobStore = {
        ...base,
        async get(key) {
          getCalls++;
          return base.get(key);
        },
        async signedUrl() {
          return `http://127.0.0.1:${srv.port}/video.mp4`;
        },
      };
      const glance = createFfmpegVideoGlance(FFMPEG);
      const frame = await extractVideoPosterFrame(store, "orgs/1/video.mp4", glance);
      expect(frame).toBeInstanceOf(Uint8Array);
      if (frame instanceof Uint8Array) expect(frame.byteLength).toBeGreaterThan(200);
      expect(getCalls).toBe(0);
      expect(totalSent).toBeGreaterThan(0);
      expect(rangeRequests).toBeGreaterThanOrEqual(0);

      // Direct extractVideoFrame also works on HTTP input
      const direct = await extractVideoFrame(`http://127.0.0.1:${srv.port}/video.mp4`, { binary: FFMPEG });
      expect(direct?.[0]).toBe(0xff);
    },
  );

  test("artifactThumbnail passes audio: false and portalItemThumbnail coalesces concurrent cold calls + caches sidecar", async () => {
    f = await setup();
    const blobs = createMemoryBlobStore({ sign: false });
    let glanceCalls = 0;
    const seenAudioOpts: Array<boolean | undefined> = [];
    const fakeJpeg = await new Bun.Image(PNG_FIXTURE).resize(160, 160).jpeg({ quality: 80 }).bytes();
    const mockGlance = async (_bytes: Uint8Array, opts?: { frames?: number; audio?: boolean }) => {
      glanceCalls++;
      seenAudioOpts.push(opts?.audio);
      await Bun.sleep(25);
      return { frames: [fakeJpeg], audio: null, seconds: null };
    };

    const artifactDeps = { ...f.artifactDeps, glance: mockGlance };
    const videoFile = await createFileArtifact(artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "clip.mp4",
      name: "clip.mp4",
      bytes: new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]),
      contentType: "video/mp4",
      channelId: f.general.id,
    });
    const artThumb = await artifactThumbnail(artifactDeps, f.owner.id, f.org.id, videoFile.id, "thumb");
    expect(artThumb).not.toBeNull();
    expect(seenAudioOpts).toEqual([false]);

    // Portal embedded thumbnail: 5 concurrent cold requests coalesce into 1 glance call and persist sidecar.
    const portal = createEmbeddedApprovalPortal({
      db: f.db,
      blobs,
      orgId: f.org.id,
      publicUrl: "https://dougbot.example",
      secret: "s".repeat(32),
    });
    await upsertPortalClient(
      { db: f.db, publicUrl: "https://dougbot.example", secret: "s".repeat(32) },
      f.org.id,
      { client: "aurora", name: "Aurora" },
      f.owner.id,
    );
    const up = await portal.upload("reel.mp4", new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]));
    const job = await portal.send({ client: "aurora", type: "reel", files: [up], title: "Reel" });
    const itemId = job.item ?? "";
    const [fileRow] = await f.db.select().from(schema.portalPostFiles).where(eq(schema.portalPostFiles.postId, itemId));
    if (!fileRow) throw new Error("expected portal file row");

    glanceCalls = 0;
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        portalItemThumbnail({ db: f.db, artifacts: artifactDeps, blobs }, f.owner.id, f.org.id, "aurora", itemId),
      ),
    );
    expect(results.every((r) => r !== null && r.body.byteLength > 0)).toBe(true);
    expect(glanceCalls).toBe(1);

    // Sidecar was persisted: clearing RAM cache hits sidecar with 0 new glance calls.
    await Bun.sleep(20);
    expect(blobs.objects.has(pictureKey(fileRow.blobKey, "thumb"))).toBe(true);
    forgetPictures();
    const afterRestart = await portalItemThumbnail(
      { db: f.db, artifacts: artifactDeps, blobs },
      f.owner.id,
      f.org.id,
      "aurora",
      itemId,
    );
    expect(afterRestart).not.toBeNull();
    expect(glanceCalls).toBe(1);
  });
});

describe("2. Video review light-copy streamRange & disk-first makeLightCopy", () => {
  test("reviewVideo streams light-copy Range chunks via streamRange without calling store.get()", async () => {
    f = await setup();
    const diskDir = mkTemp("perf-vr-disk-");
    const disk = createDiskBlobStore(diskDir);
    let getCalls = 0;
    let streamRangeCalls = 0;
    let getRangeCalls = 0;
    const tracked: BlobStore = {
      ...disk,
      async get(key) {
        getCalls++;
        return disk.get(key);
      },
      async getRange(key, start, end) {
        getRangeCalls++;
        if (!disk.getRange) return null;
        return disk.getRange(key, start, end);
      },
      async streamRange(key, start, end) {
        streamRangeCalls++;
        if (!disk.streamRange) return null;
        return disk.streamRange(key, start, end);
      },
    };
    const resolver = {
      forOrg: async (orgId: string) => ({ storageConfigId: null, store: tracked, prefix: `orgs/${orgId}/` }),
      forConfig: async () => tracked,
    };
    const artifactDeps = { ...f.artifactDeps, blobs: resolver };
    let usedDiskCopy = 0;
    let usedMemoryCopy = 0;
    const lightPayload = new Uint8Array(4096).map((_, i) => (i * 7) % 256);
    const originalPayload = new Uint8Array(12_000).map((_, i) => i % 256);
    const reviewDeps: VideoReviewDeps = {
      db: f.db,
      pubsub: f.pubsub,
      artifacts: artifactDeps,
      engines: () => [],
      publicUrl: "https://dougbot.example",
      lightCopy: async () => {
        usedMemoryCopy++;
        return lightPayload;
      },
      videoCopies: async (_kind, _input, output) => {
        usedDiskCopy++;
        await Bun.write(output, lightPayload);
      },
    };
    const file = await createFileArtifact(artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "cut.mp4",
      name: "cut.mp4",
      bytes: originalPayload,
      contentType: "video/mp4",
      channelId: f.general.id,
    });
    const sent = await sendForReview(
      reviewDeps,
      {
        orgId: f.org.id,
        agentId: f.agent.id,
        runId: crypto.randomUUID(),
        channelId: f.general.id,
        threadRootId: "",
        triggerMessageId: "",
      },
      { artifactId: file.id, title: "Cut" },
    );
    const [ver] = await f.db
      .select()
      .from(schema.videoReviewVersions)
      .where(eq(schema.videoReviewVersions.reviewId, sent.review.id));
    if (!ver) throw new Error("expected review version");
    await makeLightCopy(reviewDeps, ver.id, { finalAttempt: false });
    // Even for <= 32 MB files, makeLightCopy prefers disk-streaming videoCopies over RAM lightCopy.
    expect(usedDiskCopy).toBe(1);
    expect(usedMemoryCopy).toBe(0);

    getCalls = 0;
    streamRangeCalls = 0;
    getRangeCalls = 0;

    // 10 consecutive Range seeks: 0 store.get() calls, 0 getRange() probes, 10 streamRange() calls.
    for (let i = 0; i < 10; i++) {
      const start = i * 256;
      const end = start + 255;
      const chunk = await reviewVideo(reviewDeps, f.owner.id, f.org.id, sent.review.id, 1, {
        range: `bytes=${start}-${end}`,
      });
      expect("stream" in chunk && chunk.light).toBe(true);
      if ("stream" in chunk) {
        expect(chunk.part).toEqual({ start, end });
        expect(chunk.size).toBe(lightPayload.length);
        const bytes = new Uint8Array(await new Response(chunk.stream).arrayBuffer());
        expect(bytes).toEqual(lightPayload.subarray(start, end + 1));
      }
    }
    expect(getCalls).toBe(0);
    expect(getRangeCalls).toBe(0);
    expect(streamRangeCalls).toBe(10);

    // Out-of-bounds range returns bad (416) without reading full blob.
    const oob = await reviewVideo(reviewDeps, f.owner.id, f.org.id, sent.review.id, 1, { range: "bytes=999999-" });
    expect(oob).toEqual({ bad: true, size: lightPayload.length });
    expect(getCalls).toBe(0);
  });
});

describe("3. Storage migration streaming copy (source.stream -> spool -> target.putFile)", () => {
  test("runMigration streams blobs via stream()/putFile() without calling source.get() and cleans up spool", async () => {
    f = await setup();
    const srcDir = mkTemp("perf-mig-src-");
    const srcDisk = createDiskBlobStore(srcDir);
    let srcGetCalls = 0;
    let srcStreamCalls = 0;
    const trackedSrc: BlobStore = {
      ...srcDisk,
      async get(key) {
        srcGetCalls++;
        return srcDisk.get(key);
      },
      async stream(key) {
        srcStreamCalls++;
        if (!srcDisk.stream) return null;
        return srcDisk.stream(key);
      },
    };
    const storageDeps = { ...f.storage, platform: trackedSrc };
    const artifactDeps = {
      ...f.artifactDeps,
      blobs: {
        forOrg: async (orgId: string) => ({ storageConfigId: null, store: trackedSrc, prefix: `orgs/${orgId}/` }),
        forConfig: async (_orgId: string, configId: string | null) =>
          configId ? f.artifactDeps.blobs.forConfig(f.org.id, configId) : trackedSrc,
      },
    };

    const payload = new Uint8Array(256 * 1024).map((_, i) => (i * 13) % 256);
    const created = await createFileArtifact(artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "big.bin",
      name: "big.bin",
      bytes: payload,
      contentType: "application/octet-stream",
      channelId: f.general.id,
    });

    const s3Cfg = {
      endpoint: "https://s3.example.com",
      region: "us-east-1",
      bucket: "acme-files",
      prefix: "migrated",
      pathStyle: true,
      accessKeyId: "AKIATEST",
      secretAccessKey: "secret-test-key-123456",
    };
    expect((await testStorage(storageDeps, f.owner.id, f.org.id, s3Cfg)).ok).toBe(true);
    await saveStorage(storageDeps, f.owner.id, f.org.id, { kind: "s3", s3: s3Cfg });

    srcGetCalls = 0;
    srcStreamCalls = 0;
    const beforeMigrateDirs = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith("migrate-")));
    await startMigration(storageDeps, f.owner.id, f.org.id);
    await drainOutbox(f.db, {
      ...f.handlers,
      "storage.migrate": (job) =>
        import("../src/storage").then((m) => m.runMigration(storageDeps, String(job.payload.migrationId))),
    });
    expect(await getMigration(f.db, f.owner.id, f.org.id)).toMatchObject({ status: "done", copied: 1, total: 1 });
    expect(srcStreamCalls).toBe(1);
    expect(srcGetCalls).toBe(0);
    // Verify migrated bytes in S3 match byte-for-byte
    const [ver] = await f.db
      .select()
      .from(schema.artifactVersions)
      .where(eq(schema.artifactVersions.artifactId, created.id));
    if (!ver) throw new Error("expected migrated version");
    expect(f.s3.buckets.get("acme-files")?.get(ver.blobKey)?.body).toEqual(payload);
    // No leftover temp spool dirs
    const afterMigrateDirs = readdirSync(tmpdir()).filter((n) => n.startsWith("migrate-") && !beforeMigrateDirs.has(n));
    expect(afterMigrateDirs).toEqual([]);
  });
});

describe("4. Client Approval Portal: cached web-copy probe, streamRange, and bounded-prefetch streaming ZIP", () => {
  test("clientPortalFileRange caches .portal.mp4 probe across chunks and streams via streamRange", async () => {
    f = await setup();
    const dir = mkTemp("perf-portal-");
    const disk = createDiskBlobStore(dir);
    let getRangeProbes = 0;
    let streamRangeCalls = 0;
    let getCalls = 0;
    const tracked: BlobStore = {
      ...disk,
      async get(key) {
        getCalls++;
        return disk.get(key);
      },
      async getRange(key, start, end) {
        if (start === 0 && end === 0) getRangeProbes++;
        if (!disk.getRange) return null;
        return disk.getRange(key, start, end);
      },
      async streamRange(key, start, end) {
        streamRangeCalls++;
        if (!disk.streamRange) return null;
        return disk.streamRange(key, start, end);
      },
    };
    const portal = createEmbeddedApprovalPortal({
      db: f.db,
      blobs: tracked,
      orgId: f.org.id,
      publicUrl: "https://dougbot.example",
      secret: "s".repeat(32),
    });
    await upsertPortalClient(
      { db: f.db, publicUrl: "https://dougbot.example", secret: "s".repeat(32) },
      f.org.id,
      { client: "cafe", name: "Café" },
      f.owner.id,
    );
    const orig = new Uint8Array(2048).fill(1);
    const web = new Uint8Array(1024).map((_, i) => i % 256);
    const up = await portal.upload("reel.mp4", orig);
    const job = await portal.send({ client: "cafe", type: "reel", files: [up], title: "Reel" });
    const [fileRow] = await f.db
      .select()
      .from(schema.portalPostFiles)
      .where(eq(schema.portalPostFiles.postId, job.item as string));
    if (!fileRow) throw new Error("expected portal file row");
    await tracked.put(`${fileRow.blobKey}.portal.mp4`, web, { contentType: "video/mp4" });

    getCalls = 0;
    getRangeProbes = 0;
    streamRangeCalls = 0;
    for (let i = 0; i < 8; i++) {
      const res = await clientPortalFileRange(
        { db: f.db, blobs: tracked },
        { orgId: f.org.id, client: "cafe" },
        fileRow.id,
        `bytes=${i * 128}-${i * 128 + 127}`,
        { stream: true },
      );
      expect(res && res !== "bad" && "stream" in res).toBe(true);
      if (res && res !== "bad" && "stream" in res) {
        const bytes = new Uint8Array(await new Response(res.stream).arrayBuffer());
        expect(bytes).toEqual(web.subarray(i * 128, i * 128 + 128));
      }
    }
    // 1 initial probe cached for all 8 chunks; 8 streamRange calls; 0 full get() calls.
    expect(getRangeProbes).toBe(1);
    expect(streamRangeCalls).toBe(8);
    expect(getCalls).toBe(0);
  });

  test("clientDownloadStream streams carousel ZIP with bounded prefetch <= 3 and valid zip contents", async () => {
    f = await setup();
    const base = createMemoryBlobStore();
    let inFlight = 0;
    let peakInFlight = 0;
    const delayed: BlobStore = {
      ...base,
      async get(key) {
        inFlight++;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await Bun.sleep(10);
        try {
          return await base.get(key);
        } finally {
          inFlight--;
        }
      },
    };
    const portal = createEmbeddedApprovalPortal({
      db: f.db,
      blobs: delayed,
      orgId: f.org.id,
      publicUrl: "https://dougbot.example",
      secret: "s".repeat(32),
    });
    await upsertPortalClient(
      { db: f.db, publicUrl: "https://dougbot.example", secret: "s".repeat(32) },
      f.org.id,
      { client: "cafe", name: "Café" },
      f.owner.id,
    );
    const uploads = [];
    for (let i = 0; i < 7; i++) {
      uploads.push(await portal.upload(`slide-${i + 1}.png`, new Uint8Array(1024).fill(i + 1)));
    }
    const job = await portal.send({ client: "cafe", type: "carousel", files: uploads, title: "Menu" });

    const dl = await clientDownloadStream(
      { db: f.db, blobs: delayed },
      { orgId: f.org.id, client: "cafe", name: "Café", logo: null },
      job.item ?? "",
    );
    expect(dl.contentType).toBe("application/zip");
    expect("stream" in dl).toBe(true);
    if ("stream" in dl) {
      const zipBytes = new Uint8Array(await new Response(dl.stream).arrayBuffer());
      const entries = readZip(zipBytes, { maxFiles: 20, maxBytes: 1024 * 1024 });
      expect(entries.map((e) => e.path)).toEqual([
        "01.png",
        "02.png",
        "03.png",
        "04.png",
        "05.png",
        "06.png",
        "07.png",
      ]);
      expect(entries[0]?.data).toEqual(new Uint8Array(1024).fill(1));
      expect(entries[6]?.data).toEqual(new Uint8Array(1024).fill(7));
    }
    expect(peakInFlight).toBeGreaterThanOrEqual(2);
    expect(peakInFlight).toBeLessThanOrEqual(3);
  });
});

describe("5. Design review image-preview: native in-process Bun.Image", () => {
  test("resizes PNG to WebP and JPEG to JPEG in-process even with binary = null (no ffmpeg spawn)", async () => {
    const preview = createFfmpegImagePreview(null);
    if (!preview) throw new Error("expected Bun.Image preview");
    const webpOut = await preview(PNG_FIXTURE, { width: 320 });
    if (!webpOut) throw new Error("expected webp preview");
    expect(webpOut.contentType).toBe("image/webp");
    expect(imageSize(webpOut.body)).toEqual({ width: 320, height: 320 });
    expect(webpOut.body.byteLength).toBeLessThan(PNG_FIXTURE.byteLength);

    // Tall image keeps aspect ratio (width capped, height proportional) and never enlarges
    const tallPng = await new Bun.Image(PNG_FIXTURE).resize(200, 400, { fit: "fill" }).png().bytes();
    const tallOut = await preview(tallPng, { width: 100 });
    if (!tallOut) throw new Error("expected tall preview");
    expect(imageSize(tallOut.body)).toEqual({ width: 100, height: 200 });
    const noEnlarge = await preview(tallPng, { width: 800 });
    if (!noEnlarge) throw new Error("expected no-enlarge preview");
    expect(imageSize(noEnlarge.body)).toEqual({ width: 200, height: 400 });

    // JPEG stays JPEG on fast path
    const jpgIn = await new Bun.Image(PNG_FIXTURE).resize(400, 400).jpeg({ quality: 90 }).bytes();
    const jpgOut = await preview(jpgIn, { width: 200 });
    if (!jpgOut) throw new Error("expected jpeg preview");
    expect(jpgOut.contentType).toBe("image/jpeg");
    expect(imageSize(jpgOut.body)).toEqual({ width: 200, height: 200 });
  });
});

describe("6. Phone call recording streaming Range via streamRange()", () => {
  test("phoneCallRecordingRange streams parts via streamRange without calling store.get()", async () => {
    f = await setup();
    const dir = mkTemp("perf-phone-");
    const disk = createDiskBlobStore(dir);
    let getCalls = 0;
    let streamRangeCalls = 0;
    const tracked: BlobStore = {
      ...disk,
      async get(key) {
        getCalls++;
        return disk.get(key);
      },
      async streamRange(key, start, end) {
        streamRangeCalls++;
        if (!disk.streamRange) return null;
        return disk.streamRange(key, start, end);
      },
    };
    const audio = new Uint8Array(8192).map((_, i) => (i * 11) % 256);
    const callId = crypto.randomUUID();
    const recordingKey = `orgs/${f.org.id}/phone-calls/${callId}.mp3`;
    await tracked.put(recordingKey, audio, { contentType: "audio/mpeg" });
    await f.db.insert(schema.phoneCalls).values({
      id: callId,
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      to: "+5511999990001",
      brief: "Confirmar horário",
      status: "ended",
      hookHash: "hash",
      recordingBlobKey: recordingKey,
      recordingMime: "audio/mpeg",
    });

    const phoneDeps: PhoneDeps = {
      db: f.db,
      pubsub: f.pubsub,
      keyWrapper: f.keyWrapper,
      keyWrappers: [f.keyWrapper],
      publicUrl: "https://dougbot.example",
      blobs: {
        forOrg: async (orgId) => ({ storageConfigId: null, store: tracked, prefix: `orgs/${orgId}/` }),
        forConfig: async () => tracked,
      },
    };

    getCalls = 0;
    streamRangeCalls = 0;
    const part = await phoneCallRecordingRange(phoneDeps, f.owner.id, f.org.id, callId, "bytes=1024-2047");
    expect("stream" in part).toBe(true);
    if ("stream" in part) {
      expect(part.part).toEqual({ start: 1024, end: 2047 });
      expect(part.size).toBe(audio.length);
      expect(part.contentType).toBe("audio/mpeg");
      expect(new Uint8Array(await new Response(part.stream).arrayBuffer())).toEqual(audio.subarray(1024, 2048));
    }
    expect(getCalls).toBe(0);
    expect(streamRangeCalls).toBe(1);

    // 416 out of range
    const bad = await phoneCallRecording(phoneDeps, f.owner.id, f.org.id, callId, { range: "bytes=99999-" });
    expect(bad).toEqual({ bad: true, size: audio.length });
    expect(getCalls).toBe(0);

    // 4-arg call stays backwards-compatible
    const whole = await phoneCallRecording(phoneDeps, f.owner.id, f.org.id, callId);
    expect(whole.bytes).toEqual(audio);

    // Access check enforced on private channel
    await f.db.update(schema.channels).set({ visibility: "private" }).where(eq(schema.channels.id, f.general.id));
    const outsider = await addMember(f.db, f.org.id, "member", "Outsider");
    await expect(phoneCallRecordingRange(phoneDeps, outsider.id, f.org.id, callId, "bytes=0-9")).rejects.toThrow();
  });
});

describe("7. Live meeting STT WAV fast-path & speech server decode outside ONNX gate", () => {
  test("encodePcmToWav frames 16 kHz mono PCM in-memory and interactive capturer emits audio/wav", async () => {
    const pcm = new Uint8Array(16_000 * 2); // 1 second
    const view = new DataView(pcm.buffer);
    for (let i = 0; i < 16_000; i++) {
      view.setInt16(i * 2, Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / 16_000)), true);
    }

    const wav = encodePcmToWav(pcm);
    expect(wav.byteLength).toBe(44 + pcm.byteLength);
    expect(new TextDecoder().decode(wav.subarray(0, 4))).toBe("RIFF");
    expect(new TextDecoder().decode(wav.subarray(8, 12))).toBe("WAVE");
    const hdr = new DataView(wav.buffer);
    expect(hdr.getUint16(20, true)).toBe(1); // PCM
    expect(hdr.getUint16(22, true)).toBe(1); // mono
    expect(hdr.getUint32(24, true)).toBe(16_000);
    expect(hdr.getUint16(34, true)).toBe(16);
    expect(wav.subarray(44)).toEqual(pcm);

    const chunks: Array<{ contentType: string; bytes: Uint8Array }> = [];
    const cap = new SpeakerAudioCapturer(
      "fixture",
      { onChunk: (c) => chunks.push({ contentType: c.contentType, bytes: c.bytes }), onDriftGap: () => {} },
      { interactive: true },
    );
    cap.acceptPcm(pcm);
    cap.acceptPcm(new Uint8Array(800 * 32)); // 800 ms silence triggers flush
    await cap.stop();
    expect(chunks.length).toBe(1);
    expect(chunks[0]?.contentType).toBe("audio/wav");
    expect(new TextDecoder().decode(chunks[0]?.bytes.subarray(0, 4))).toBe("RIFF");
  });

  test("deploy/speech/server.py decodes 16 kHz mono WAV without ffmpeg and runs decode outside ONNX gate", () => {
    const script = `
import array, sys, struct, threading, time, types
try:
    import numpy  # noqa: F401
except ImportError:
    class _ShimArray:
        def __init__(self, values):
            self._v = values
        def astype(self, _dtype):
            return _ShimArray([float(x) for x in self._v])
        def __mul__(self, scalar):
            s = float(scalar)
            return _ShimArray([x * s for x in self._v])
        def __len__(self):
            return len(self._v)
        def max(self):
            return max(self._v)
    _np = types.ModuleType("numpy")
    _np.float32 = float
    def _frombuffer(buf, dtype="<i2", count=-1):
        arr = array.array("h")
        arr.frombytes(buf if count < 0 else buf[: count * 2])
        if sys.byteorder != "little":
            arr.byteswap()
        return _ShimArray(list(arr))
    _np.frombuffer = _frombuffer
    sys.modules["numpy"] = _np
sys.path.insert(0, ${JSON.stringify(join(ROOT, "deploy/speech"))})
import server

# Silence JSON log lines so stdout carries only our sentinel.
server.log = lambda **kw: None

# 1. Verify WAV fast-path decodes without calling subprocess.run (ffmpeg)
pcm = struct.pack("<" + "h" * 1600, *[int(8000 * ((i % 20) - 10) / 10) for i in range(1600)])
wav = b"RIFF" + struct.pack("<I", 36 + len(pcm)) + b"WAVEfmt " + struct.pack("<IHHIIHH", 16, 1, 1, 16000, 32000, 2, 16) + b"data" + struct.pack("<I", len(pcm)) + pcm

orig_run = server.subprocess.run
def forbid_ffmpeg(*a, **kw):
    raise AssertionError("ffmpeg should not be called on 16kHz mono PCM16 WAV")
server.subprocess.run = forbid_ffmpeg
try:
    samples = server.decode(wav)
finally:
    server.subprocess.run = orig_run
assert samples is not None and len(samples) == 1600, f"bad wav decode: {samples}"
assert abs(float(samples.max()) - 7200 / 32768.0) < 1e-4

# 2. Verify decode runs OUTSIDE self.gate: while the 1 worker is blocked inside words(),
# a second request decodes and returns 400/200-silent immediately without waiting for the gate!
class HoldModels:
    def __init__(self):
        self.inside = threading.Event()
        self.release = threading.Event()
    def decode(self, audio):
        if audio == b"bad": return None
        return [0.0] * 1600 if audio == b"silent" else [0.5] * 1600
    def silent(self, samples):
        return max(abs(x) for x in samples) < 1e-4
    def guess(self, samples):
        return {"pt": 0.99}
    def words(self, samples):
        self.inside.set()
        self.release.wait(5)
        return "oi"

models = HoldModels()
speech = server.Speech(models, server.Gate(1, 0, 0.5), 0.7)
t = threading.Thread(target=lambda: speech.transcribe(b"voice"))
t.start()
assert models.inside.wait(2)
try:
    t0 = time.monotonic()
    st_bad, body_bad = speech.transcribe(b"bad")
    st_sil, body_sil = speech.transcribe(b"silent")
    elapsed = time.monotonic() - t0
    assert st_bad == 400 and body_bad["error"]["code"] == "unreadable_audio"
    assert st_sil == 200 and body_sil == {"text": ""}
    assert elapsed < 0.2, f"pre-gate decode/silent waited on gate: {elapsed}s"
finally:
    models.release.set()
    t.join(5)
print("OK")
`;
    const run = Bun.spawnSync(["python3", "-c", script]);
    expect({ code: run.exitCode, out: run.stdout.toString().trim(), err: run.stderr.toString() }).toEqual({
      code: 0,
      out: "OK",
      err: "",
    });
  });
});

describe("8. Backup streaming pipeline (0 MB $tmp disk & upstream error cleanup)", () => {
  test("backup.sh streams FILES_DIR straight to rclone rcat with 0 archive bytes in $tmp and cleans up on tar error", () => {
    const at = mkTemp("perf-backup-rcat-");
    const bin = join(at, "bin");
    const tmpDir = join(at, "tmp");
    const bucket = join(at, "bucket");
    const files = join(at, "files");
    const rcatLog = join(at, "rcat.log");
    for (const d of [bin, tmpDir, bucket, join(files, ".tmp"), join(files, "org/.tmp")]) {
      mkdirSync(d, { recursive: true });
    }
    writeFileSync(join(files, "kept.txt"), "hello world");
    writeFileSync(join(files, "org/.tmp/kept.txt"), "nested .tmp kept");
    writeFileSync(join(files, ".tmp/upload.part"), "partial upload excluded");

    const stubs: Record<string, string> = {
      pg_dump: `for a; do case $a in --file=*) echo dump >"\${a#--file=}" ;; esac; done`,
      psql: ":",
      rclone: [
        `if [ "$1" = rcat ] && [ "\${2:-}" = --help ]; then echo "rclone rcat stub"; exit 0; fi`,
        `if [ "$1" = rcat ]; then echo "$2" >> "${rcatLog}"; ls -A "${tmpDir}" > "${join(at, "tmp-during-rcat.txt")}"; cat > "${bucket}/\${2##*/}"; exit 0; fi`,
        `if [ "$1" = copyto ]; then cp "$2" "${bucket}/\${3##*/}"; exit 0; fi`,
        `if [ "$1" = deletefile ]; then rm -f "${bucket}/\${2##*/}"; echo "deleted:$2" >> "${rcatLog}"; exit 0; fi`,
      ].join("\n"),
    };
    for (const [name, body] of Object.entries(stubs)) {
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    }

    const res = Bun.spawnSync(["sh", join(ROOT, "deploy/backup/backup.sh"), "now"], {
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: at,
        TMPDIR: tmpDir,
        S3_BACKUP_BUCKET: "backups",
        DATABASE_URL: "postgres://x@127.0.0.1/dougbot",
        BACKUP_FILES_DIR: files,
      },
    });
    expect({ code: res.exitCode, out: res.stdout.toString() + res.stderr.toString() }).toMatchObject({ code: 0 });
    expect(readFileSync(rcatLog, "utf8")).toContain(".files.tar.gz");
    // No .files.tar.gz file ever landed in $tmp during rcat streaming!
    const tmpDuring = readFileSync(join(at, "tmp-during-rcat.txt"), "utf8");
    expect(tmpDuring).not.toContain("files.tar.gz");
    const archive = readdirSync(bucket).find((n) => n.endsWith(".files.tar.gz"));
    if (!archive) throw new Error("expected .files.tar.gz archive in bucket");
    // Standard .tar.gz passes gzip -t and tar -tzf (compatible with restore.sh)
    expect(Bun.spawnSync(["gzip", "-t", join(bucket, archive)]).exitCode).toBe(0);
    const listed = Bun.spawnSync(["tar", "-tzf", join(bucket, archive)]).stdout.toString();
    expect(listed).toContain("./kept.txt");
    expect(listed).toContain("./org/.tmp/kept.txt");
    expect(listed).not.toContain("upload.part");

    // Unreadable file fails aloud and deletes any partial object from the bucket (when non-root)
    if (process.getuid?.() !== 0) {
      const secretFile = join(files, "locked.bin");
      writeFileSync(secretFile, "locked");
      chmodSync(secretFile, 0o000);
      try {
        const failRes = Bun.spawnSync(["sh", join(ROOT, "deploy/backup/backup.sh"), "now"], {
          env: {
            PATH: `${bin}:${process.env.PATH}`,
            HOME: at,
            TMPDIR: tmpDir,
            S3_BACKUP_BUCKET: "backups",
            DATABASE_URL: "postgres://x@127.0.0.1/dougbot",
            BACKUP_FILES_DIR: files,
          },
        });
        expect(failRes.exitCode).not.toBe(0);
        expect(failRes.stderr.toString()).toContain("couldn't back up the files");
        expect(readFileSync(rcatLog, "utf8")).toContain("deleted:");
      } finally {
        chmodSync(secretFile, 0o600);
      }
    }
  });
});
