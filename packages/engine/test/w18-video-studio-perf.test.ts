import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createFakeZimMedia,
  findFfmpeg,
  findFfprobe,
  type MediaModel,
  probeStudioMedia,
  renderStudioVideo,
  type SpeechEngine,
  sampleStudioMedia,
  type VoiceOut,
} from "@dougbot/adapters";
import { countQueries, desc, eq, schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import type { StudioBoard, StudioProject, StudioStart } from "@dougbot/ui/app-api";
import { createFileArtifact } from "../src/artifacts";
import { ValidationError } from "../src/errors";
import { createOrganization } from "../src/organizations";
import { filmReviewIds, requireFilmSlot } from "../src/review-film";
import { inspectSources, renderCut, withStudioDisk } from "../src/studio-cut";
import { produceStudioShot, quoteStudioShot, quoteStudioShots, type StudioShot } from "../src/studio-media";
import {
  clientKey,
  masterOf,
  masterReview,
  type StudioRow,
  type StudioWork,
  scope,
  studioHistory,
  summaryOf,
  workOf,
} from "../src/studio-project";
import { submitStudioReview } from "../src/studio-review";
import { addReviewNote, decideVideoReview } from "../src/video-reviews";
import { actStudio, getStudio, listStudio, startStudio, studioWorker } from "../src/video-studio";
import { type Fixture, setup } from "./fixtures";

let shared: Fixture;
beforeAll(async () => {
  shared = await setup();
});
afterAll(async () => {
  await shared?.close();
});

function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("Missing test fixture");
  return value;
}

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

function makeLavfiClip(color: string, durationSec: number, withAudio = false) {
  const ffmpeg = required(findFfmpeg());
  const args = [
    ffmpeg,
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    `color=c=${color}:size=160x90:rate=30:duration=${durationSec}`,
    ...(withAudio ? ["-f", "lavfi", "-i", `sine=f=440:r=48000:d=${durationSec}`] : []),
    "-c:v",
    "libx264",
    "-threads",
    "1",
    "-pix_fmt",
    "yuv420p",
    ...(withAudio ? ["-c:a", "aac", "-b:a", "96k"] : []),
    "-movflags",
    "frag_keyframe+empty_moov",
    "-f",
    "mp4",
    "pipe:1",
  ];
  const out = Bun.spawnSync(args);
  expect(out.exitCode).toBe(0);
  return out.stdout;
}

function makeToneMp3(durationSec = 0.25) {
  const ffmpeg = required(findFfmpeg());
  const out = Bun.spawnSync([
    ffmpeg,
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    `sine=f=660:r=24000:d=${durationSec}`,
    "-c:a",
    "libmp3lame",
    "-b:a",
    "48k",
    "-f",
    "mp3",
    "pipe:1",
  ]);
  expect(out.exitCode).toBe(0);
  return out.stdout;
}

function sampleFrameLuma(file: string, atSec: number) {
  const ffmpeg = required(findFfmpeg());
  const out = Bun.spawnSync([
    ffmpeg,
    "-v",
    "error",
    "-ss",
    String(atSec),
    "-i",
    file,
    "-frames:v",
    "1",
    "-vf",
    "scale=16:16,format=gray",
    "-f",
    "rawvideo",
    "pipe:1",
  ]);
  expect(out.exitCode).toBe(0);
  return out.stdout[0] ?? -1;
}

test("listStudio projects only summary columns instead of full state JSONB blobs with exact parity", async () => {
  const { organization: org } = await createOrganization(shared.db, shared.owner.id, { name: "ListBench" });
  const baseInput: StudioStart = {
    brief: "Campaign production brief",
    client: "Aurora",
    language: "pt",
    aspect: "16:9",
    preference: "balanced",
    count: 40,
    bible: "B".repeat(2500),
    sources: [],
    mode: "plan",
    remember: true,
  };
  const bigBoard: StudioBoard = {
    title: "Production Board",
    bible: "B".repeat(2500),
    summary: "S".repeat(2500),
    scenes: Array.from({ length: 40 }, (_, i) => ({
      label: `Scene ${i + 1}`,
      prompt: `Detailed camera and lighting direction for shot ${i + 1} ${"x".repeat(800)}`,
      seconds: 5,
      camera: `Tripod 85mm setup ${i + 1}`,
      narration: `Narration line ${i + 1} ${"y".repeat(200)}`,
      caption: `Caption ${i + 1}`,
    })),
  };

  const rowsToInsert = Array.from({ length: 60 }, (_, idx) => {
    const scheduled = idx % 3 === 0;
    const nextAt = scheduled ? new Date(Date.now() + (idx + 1) * 60_000).toISOString() : undefined;
    const state: StudioWork = {
      input: baseInput,
      title: `Episode ${idx + 1}`,
      client: idx % 2 === 0 ? "Aurora" : "",
      stage: idx % 4 === 0 ? "ready" : idx % 4 === 1 ? "draft" : idx % 4 === 2 ? "quoted" : "stopped",
      cadence: scheduled ? "weekly" : "off",
      ...(nextAt ? { nextAt } : {}),
      sources: [],
      memory: "M".repeat(3500),
      board: bigBoard,
      previous: {
        board: bigBoard,
        timing: bigBoard.scenes.map((s, i) => ({
          startMs: i * 5000,
          endMs: (i + 1) * 5000,
          label: s.label,
          approved: false,
        })),
        clips: bigBoard.scenes.map(() => null),
      },
      clips: bigBoard.scenes.map(() => null),
      prices: bigBoard.scenes.map(() => ({ model: "movie", quality: "720p", seconds: 5, credits: 50 })),
      spent: 2000,
      outputs: [],
    };
    return {
      orgId: org.id,
      userId: shared.owner.id,
      clientKey: clientKey(state.client),
      revision: idx + 1,
      state: { ...state },
      updatedAt: new Date(Date.now() - idx * 1000),
    };
  });
  await shared.db.insert(schema.videoProductions).values(rowsToInsert);

  // Baseline: full row select + summaryOf (what listStudio used to run).
  let fullRowsBytes = 0;
  let fullResult: ReturnType<typeof summaryOf>[] = [];
  const beforeStart = performance.now();
  for (let i = 0; i < 5; i++) {
    const rawRows = await shared.db
      .select()
      .from(schema.videoProductions)
      .where(scope(org.id, shared.owner.id))
      .orderBy(desc(schema.videoProductions.updatedAt))
      .limit(200);
    if (i === 0) fullRowsBytes = Buffer.byteLength(JSON.stringify(rawRows));
    fullResult = rawRows.map(summaryOf);
  }
  const beforeMs = (performance.now() - beforeStart) / 5;

  // After: narrow SQL projection via listStudio.
  let narrowResult: Awaited<ReturnType<typeof listStudio>> = [];
  let sqlSeen: string[] = [];
  const afterStart = performance.now();
  for (let i = 0; i < 5; i++) {
    if (i === 0) {
      sqlSeen = await statementsDuring(async () => {
        narrowResult = await listStudio(shared.db, org.id, shared.owner.id);
      });
    } else {
      narrowResult = await listStudio(shared.db, org.id, shared.owner.id);
    }
  }
  const afterMs = (performance.now() - afterStart) / 5;
  const narrowBytes = Buffer.byteLength(JSON.stringify(narrowResult));

  expect(narrowResult).toEqual(fullResult);
  expect(narrowResult).toHaveLength(60);
  const listSql = required(sqlSeen.find((q) => q.includes("video_productions")));
  expect(listSql).toContain("->>'title'");
  expect(listSql).not.toMatch(/select[^f]*,"state"/i);
  expect(narrowBytes).toBeLessThan(fullRowsBytes * 0.02);

  console.log(
    `[bench:listStudio] 60 rows: payload ${fullRowsBytes} B -> ${narrowBytes} B (${(fullRowsBytes / narrowBytes).toFixed(1)}x smaller), latency ${beforeMs.toFixed(2)}ms -> ${afterMs.toFixed(2)}ms`,
  );
});

test("studioHistory batches reviews and top-12 sent notes in 3 SQL queries with exact parity and bible fallback", async () => {
  const { organization: org } = await createOrganization(shared.db, shared.owner.id, { name: "HistoryBench" });
  const reviewDeps = {
    db: shared.db,
    artifacts: shared.artifactDeps,
    pubsub: shared.pubsub,
    engines: () => [],
    publicUrl: "https://studio.example",
  };
  const mp4 = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 1, 2, 3, 4]);
  const makeVideo = async (name: string) =>
    (
      await createFileArtifact(shared.artifactDeps, { type: "person", userId: shared.owner.id }, org.id, {
        title: name,
        name,
        contentType: "video/mp4",
        bytes: mp4,
      })
    ).id;

  const baseInput: StudioStart = {
    brief: "Serie Aurora",
    client: "Aurora",
    language: "pt",
    aspect: "16:9",
    preference: "balanced",
    count: 2,
    bible: "",
    sources: [],
    mode: "plan",
    remember: true,
  };

  // Seed 12 prior rows: active completed (with 14 sent notes + 1 unsent), archived, stale version, remember=false, no-previous draft.
  const now = Date.now();
  for (let i = 0; i < 12; i++) {
    const updatedAt = new Date(now - (i + 1) * 10_000);
    if (i === 10) {
      await shared.db.insert(schema.videoProductions).values({
        orgId: org.id,
        userId: shared.owner.id,
        clientKey: clientKey("Aurora"),
        updatedAt,
        state: {
          input: baseInput,
          title: "Draft without previous",
          client: "Aurora",
          stage: "draft",
          cadence: "off",
          sources: [],
          memory: "",
          clips: [],
          spent: 0,
          outputs: [],
        },
      });
      continue;
    }

    const artifactId = await makeVideo(`cut-${i}.mp4`);
    const board: StudioBoard = {
      title: `Cut ${i}`,
      bible: `Bible from Cut ${i}`,
      summary: `Summary ${i}`,
      scenes: [
        { label: `Open ${i}`, prompt: "Shot A", seconds: 4, camera: `Cam ${i}`, narration: "" },
        { label: `Close ${i}`, prompt: "Shot B", seconds: 5, camera: "Wide", narration: "" },
      ],
    };
    const timing = [
      { startMs: 0, endMs: 4000, label: `Open ${i}`, approved: false },
      { startMs: 4000, endMs: 9000, label: `Close ${i}`, approved: false },
    ];
    const receipt = await submitStudioReview(reviewDeps, org.id, shared.owner.id, {
      artifactId,
      title: board.title,
      client: "Aurora",
      brief: baseInput.brief,
      note: board.summary,
      scenes: timing,
    });

    for (let n = 0; n < 14; n++) {
      const note = await addReviewNote(reviewDeps, shared.owner.id, org.id, receipt.reviewId, {
        version: 1,
        atMs: n * 500,
        body: `Note ${i}-${n}`,
      });
      await shared.db
        .update(schema.videoReviewNotes)
        .set({ createdAt: new Date(now - (20 - n) * 1000) })
        .where(eq(schema.videoReviewNotes.id, note.id));
    }

    if (i === 1) {
      await shared.db
        .update(schema.videoReviews)
        .set({ status: "archived" })
        .where(eq(schema.videoReviews.id, receipt.reviewId));
    } else if (i % 2 === 0) {
      await decideVideoReview(reviewDeps, shared.owner.id, org.id, receipt.reviewId, {
        version: 1,
        decision: "approve",
      });
    } else {
      await decideVideoReview(reviewDeps, shared.owner.id, org.id, receipt.reviewId, {
        version: 1,
        decision: "changes",
      });
    }
    await addReviewNote(reviewDeps, shared.owner.id, org.id, receipt.reviewId, {
      version: 1,
      atMs: 100,
      body: `Unsent ${i}`,
    });

    const staleVersion = i === 2;
    const state: StudioWork = {
      input: { ...baseInput, remember: i !== 9 },
      title: board.title,
      client: "Aurora",
      stage: "ready",
      cadence: "off",
      sources: [],
      memory: "old-memory".repeat(200),
      board,
      previous: { board, timing, clips: [artifactId, artifactId] },
      clips: [artifactId, artifactId],
      spent: 100,
      metrics: { views: 1000 + i, retention: 70 + i, dropAtMs: 3000, notes: `metric-${i}` },
      outputs: [
        {
          artifactId,
          reviewId: receipt.reviewId,
          version: staleVersion ? 99 : receipt.version,
          durationMs: 9000,
          aspect: "16:9",
          kind: "master",
          createdAt: updatedAt.toISOString(),
        },
      ],
    };
    await shared.db.insert(schema.videoProductions).values({
      orgId: org.id,
      userId: shared.owner.id,
      clientKey: clientKey("Aurora"),
      updatedAt,
      state: { ...state },
    });
  }

  const [currentRow] = await shared.db
    .insert(schema.videoProductions)
    .values({
      orgId: org.id,
      userId: shared.owner.id,
      clientKey: clientKey("Aurora"),
      updatedAt: new Date(now + 10_000),
      state: {
        input: { ...baseInput },
        title: "New episode",
        client: "Aurora",
        stage: "planning",
        cadence: "off",
        sources: [],
        memory: "",
        clips: [],
        spent: 0,
        outputs: [],
      },
    })
    .returning();
  const row = required(currentRow);

  async function legacyStudioHistory(target: StudioRow) {
    const w = workOf(target);
    const old = await shared.db
      .select()
      .from(schema.videoProductions)
      .where(scope(target.orgId, target.userId))
      .orderBy(desc(schema.videoProductions.updatedAt))
      .limit(12);
    const lines: string[] = [];
    for (const prev of old) {
      const before = workOf(prev);
      if (prev.id === target.id || !before.input.remember || !before.previous) continue;
      const r = await masterReview(shared.db, target.orgId, before, true);
      if (!r || r.version !== masterOf(before)?.version || r.status === "archived") continue;
      const board = before.previous.board;
      const timing = before.previous.timing;
      const approved = board.scenes.filter(
        (_, i) =>
          r.status === "approved" ||
          (r.scenes[i]?.approved &&
            r.scenes[i]?.startMs === timing[i]?.startMs &&
            r.scenes[i]?.endMs === timing[i]?.endMs),
      );
      const items: string[] = [];
      if (approved.length) {
        items.push(
          "Aprovado · " +
            before.input.aspect +
            " · " +
            approved
              .slice(0, 3)
              .map((s) => [s.label, s.camera, `${s.seconds}s`].filter(Boolean).join(" / "))
              .join(", "),
        );
        if (!w.input.bible) w.input.bible = board.bible;
      }
      if (r.notes.length) items.push(`Ajustes pedidos · ${r.notes.slice(0, 4).join(" / ")}`);
      const m = before.metrics;
      if (m)
        items.push(
          `Retenção ${m.retention}% · ${m.views} views${m.dropAtMs !== undefined ? ` · queda ${m.dropAtMs / 1000}s` : ""} · ${m.notes}`,
        );
      if (items.length) lines.push(`${board.title}\n${items.join("\n")}`);
      if (lines.length >= 5) break;
    }
    return lines.join("\n\n").slice(0, 4000);
  }

  const legacyRow = structuredClone(row);
  const legacy = await countQueries(() => legacyStudioHistory(legacyRow));

  const optimizedRow = structuredClone(row);
  const optimized = await countQueries(() => studioHistory(shared.db, optimizedRow));

  expect(optimized.result).toBe(legacy.result);
  expect(workOf(optimizedRow).input.bible).toBe("Bible from Cut 0");
  expect(workOf(optimizedRow).input.bible).toBe(workOf(legacyRow).input.bible);
  expect(optimized.result).toContain("Cut 0");
  expect(optimized.result).not.toContain("Cut 1");
  expect(optimized.result).not.toContain("Cut 2");
  expect(optimized.result).not.toContain("Unsent");
  expect(optimized.result.split("\n\n")).toHaveLength(5);
  expect(optimized.queries).toBeLessThanOrEqual(3);
  expect(legacy.queries).toBeGreaterThanOrEqual(15);

  console.log(`[bench:studioHistory] SQL queries: ${legacy.queries} -> ${optimized.queries}`);
});

test("quoteStudioShots coalesces reference reads/uploads, runs with bounded concurrency (8) and matches sequential quotes", async () => {
  const ref = await createFileArtifact(
    shared.artifactDeps,
    { type: "person", userId: shared.owner.id },
    shared.org.id,
    {
      title: "Shared Ref",
      name: "ref.png",
      contentType: "image/png",
      bytes: PNG,
    },
  );

  const model: MediaModel = {
    id: "movie",
    kind: "video",
    label: "Movie",
    description: "",
    qualities: ["720p"],
    defaultQuality: "720p",
    aspects: ["16:9"],
    durations: { min: 3, max: 10, default: 5 },
    audio: "none",
    prices: { "720p": { perSecond: true, credits: 20, silentCredits: 20 } },
    inputs: { images: 1, firstFrame: false, lastFrame: false, videos: 0, audios: 0 },
    modesByQuality: { "720p": ["multi_reference"] },
  };
  const zim = createFakeZimMedia({ models: [model], credits: 5000 });
  const baseUploadRef = zim.uploadRef.bind(zim);
  const baseQuote = zim.quote.bind(zim);

  let uploadCalls = 0;
  let inFlightQuotes = 0;
  let maxConcurrentQuotes = 0;
  zim.uploadRef = async (orgId, bytes, ct) => {
    uploadCalls++;
    await Bun.sleep(15);
    return baseUploadRef(orgId, bytes, ct);
  };
  zim.quote = async (req) => {
    inFlightQuotes++;
    maxConcurrentQuotes = Math.max(maxConcurrentQuotes, inFlightQuotes);
    await Bun.sleep(15);
    try {
      return await baseQuote(req);
    } finally {
      inFlightQuotes--;
    }
  };

  let blobGetCalls = 0;
  const baseForConfig = shared.artifactDeps.blobs.forConfig.bind(shared.artifactDeps.blobs);
  const trackedBlobs = {
    ...shared.artifactDeps.blobs,
    async forConfig(orgId: string, configId: string | null) {
      const store = await baseForConfig(orgId, configId);
      const baseGet = store.get.bind(store);
      return {
        ...store,
        async get(key: string) {
          blobGetCalls++;
          return baseGet(key);
        },
      };
    },
  };
  const deps = {
    db: shared.db,
    artifacts: { ...shared.artifactDeps, blobs: trackedBlobs },
    zimMedia: zim,
  };
  const shots: StudioShot[] = Array.from({ length: 16 }, (_, i) => ({
    prompt: `Shot ${i + 1} with shared hero`,
    seconds: 3 + (i % 5),
    aspect: "16:9",
    preference: "balanced",
    referenceId: ref.id,
  }));

  const beforeStart = performance.now();
  const seqQuotes = [];
  for (const s of shots) seqQuotes.push(await quoteStudioShot(deps, shared.org.id, shared.owner.id, s));
  const beforeMs = performance.now() - beforeStart;
  const beforeUploads = uploadCalls;
  const beforeBlobGets = blobGetCalls;

  uploadCalls = 0;
  blobGetCalls = 0;
  maxConcurrentQuotes = 0;

  const afterStart = performance.now();
  const batchQuotes = await quoteStudioShots(deps, shared.org.id, shared.owner.id, shots);
  const afterMs = performance.now() - afterStart;

  expect(batchQuotes).toEqual(seqQuotes);
  expect(JSON.stringify(batchQuotes)).not.toContain("ref_");
  expect(beforeUploads).toBe(16);
  expect(beforeBlobGets).toBe(16);
  expect(uploadCalls).toBe(1);
  expect(blobGetCalls).toBe(1);
  expect(maxConcurrentQuotes).toBeGreaterThan(1);
  expect(maxConcurrentQuotes).toBeLessThanOrEqual(8);

  await expect(quoteStudioShots(deps, shared.org.id, shared.owner.id, shots, AbortSignal.abort())).rejects.toThrow();

  console.log(
    `[bench:quoteStudioShots] 16 shots: uploadRef ${beforeUploads} -> ${uploadCalls}, blob.get ${beforeBlobGets} -> ${blobGetCalls}, maxConc=${maxConcurrentQuotes}, latency ${beforeMs.toFixed(1)}ms -> ${afterMs.toFixed(1)}ms (${(beforeMs / afterMs).toFixed(1)}x faster)`,
  );
});

test("produceStudioShot uses O(1) PK seek when knownId is provided, falls back on miss, and worker persists generationId", async () => {
  const f = await setup({
    reply: (_, n) => ({
      chunks: [
        JSON.stringify(
          [
            {
              title: "Luz",
              bible: "Sol",
              beats: [{ label: "Abertura", action: "Luz sobe", narration: "" }],
            },
            { shots: [{ prompt: "Sol nascente", camera: "Fixa" }] },
            { cuts: [{ index: 0, seconds: 3, caption: "" }] },
            { summary: "Uma cena.", fixes: [] },
          ][(n - 1) % 4],
        ),
      ],
    }),
  });
  try {
    const zim = createFakeZimMedia({ credits: 2000 });
    const mediaDeps = { db: f.db, artifacts: f.artifactDeps, zimMedia: zim };
    const shot: StudioShot = { prompt: "Morning sky", seconds: 5, aspect: "16:9", preference: "balanced" };
    const quote = await quoteStudioShot(mediaDeps, f.org.id, f.owner.id, shot);

    const started = await produceStudioShot(mediaDeps, f.org.id, f.owner.id, shot, quote, "pk-test-key");
    expect(started.artifactId).toBeNull();
    expect(started.generationId).toBeTruthy();

    const pkQueries = await statementsDuring(() =>
      produceStudioShot(mediaDeps, f.org.id, f.owner.id, shot, quote, "pk-test-key", started.generationId),
    );
    const mediaSelects = pkQueries.filter(
      (q) => q.includes("media_generations") && q.toLowerCase().startsWith("select"),
    );
    expect(mediaSelects.some((q) => q.includes('"media_generations"."id" ='))).toBe(true);
    expect(mediaSelects.some((q) => q.includes("studioKey"))).toBe(false);

    const fallbackQueries = await statementsDuring(async () => {
      const res = await produceStudioShot(
        mediaDeps,
        f.org.id,
        f.owner.id,
        shot,
        quote,
        "pk-test-key",
        crypto.randomUUID(),
      );
      expect(res.generationId).toBe(started.generationId);
    });
    expect(fallbackQueries.some((q) => q.includes("studioKey"))).toBe(true);

    const other = await produceStudioShot(mediaDeps, f.org.id, f.owner.id, shot, quote, "other-key");
    const resolved = await produceStudioShot(
      mediaDeps,
      f.org.id,
      f.owner.id,
      shot,
      quote,
      "pk-test-key",
      other.generationId,
    );
    expect(resolved.generationId).toBe(started.generationId);

    const deps = {
      reviews: {
        db: f.db,
        artifacts: f.artifactDeps,
        pubsub: f.pubsub,
        engines: () => [],
        publicUrl: "https://studio.example",
      },
      media: mediaDeps,
      gateway: f.gateway,
      voice: null,
    };
    const step = studioWorker(deps);
    const advance = async (p: StudioProject) => {
      const [job] = await f.db
        .select()
        .from(schema.outbox)
        .where(eq(schema.outbox.dedupeKey, `studio/${p.id}/${p.revision}`));
      await step(required(job), { finalAttempt: true });
      return getStudio(f.db, f.org.id, f.owner.id, p.id);
    };
    const created = await startStudio(f.db, f.org.id, f.owner.id, {
      brief: "Sol",
      client: "Luz",
      language: "pt",
      aspect: "16:9",
      preference: "balanced",
      count: 1,
      bible: "",
      sources: [],
      mode: "plan",
      remember: false,
    });
    const draft = await advance(created);
    const quoted = await advance(
      await actStudio(f.db, f.org.id, f.owner.id, draft.id, {
        revision: draft.revision,
        action: { kind: "quote", board: required(draft.board) },
      }),
    );
    const generating = await actStudio(f.db, f.org.id, f.owner.id, quoted.id, {
      revision: quoted.revision,
      action: { kind: "produce", credits: required(quoted.prices?.[0]).credits },
    });
    const firstPoll = await advance(generating);
    const [savedRow] = await f.db
      .select()
      .from(schema.videoProductions)
      .where(eq(schema.videoProductions.id, firstPoll.id));
    const pending = workOf(required(savedRow)).pending;
    expect(pending?.at).toBe(0);
    expect(pending?.generationId).toBeTruthy();

    const secondPollSql = await statementsDuring(() => advance(firstPoll));
    const secondMediaSelects = secondPollSql.filter(
      (q) => q.includes("media_generations") && q.toLowerCase().startsWith("select"),
    );
    expect(secondMediaSelects.some((q) => q.includes('"media_generations"."id" ='))).toBe(true);
    expect(secondMediaSelects.some((q) => q.includes("studioKey"))).toBe(false);
  } finally {
    await f.close();
  }
});

test("review-film uses index-friendly IN (active statuses) instead of status <> archived", async () => {
  const scopeInput = { orgId: shared.org.id, channelId: shared.general.id, agentId: shared.agent.id };
  const baseTime = Date.now();
  const makeReview = async (part: number, status: schema.VideoReviewStatus) => {
    const [row] = await shared.db
      .insert(schema.videoReviews)
      .values({
        orgId: shared.org.id,
        channelId: shared.general.id,
        agentId: shared.agent.id,
        title: `Part ${part}`,
        medium: "video",
        status,
        film: { title: "Series", part, total: 4 },
        createdAt: new Date(baseTime + part * 1000),
      })
      .returning();
    return required(row);
  };
  const r1 = await makeReview(1, "in_review");
  const r2 = await makeReview(2, "changes");
  const r3 = await makeReview(3, "approved");
  await makeReview(4, "archived");

  const sqlSlot = await statementsDuring(async () => {
    await requireFilmSlot(shared.db, scopeInput, { title: "Series", part: 4, total: 4 });
    await expect(requireFilmSlot(shared.db, scopeInput, { title: "Series", part: 2, total: 4 })).rejects.toBeInstanceOf(
      ValidationError,
    );
  });
  const sqlIds = await statementsDuring(async () => {
    const siblings = await filmReviewIds(shared.db, r1);
    expect(siblings).toEqual([r2.id, r3.id]);
  });

  for (const sqlList of [sqlSlot, sqlIds]) {
    const reviewQueries = sqlList.filter((q) => q.includes('"video_reviews"'));
    expect(reviewQueries.length).toBeGreaterThan(0);
    for (const q of reviewQueries) {
      expect(q).toContain('"video_reviews"."status" in');
      expect(q).not.toContain('"video_reviews"."status" <>');
    }
  }
});

test("withStudioDisk coalesces concurrent downloads and enforces strict 8 GB cap", async () => {
  const bytes = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 1, 2, 3, 4]);
  const a = await createFileArtifact(shared.artifactDeps, { type: "person", userId: shared.owner.id }, shared.org.id, {
    title: "Clip A",
    name: "clip-a.mp4",
    contentType: "video/mp4",
    bytes,
  });
  const b = await createFileArtifact(shared.artifactDeps, { type: "person", userId: shared.owner.id }, shared.org.id, {
    title: "Clip B",
    name: "clip-b.mp4",
    contentType: "video/mp4",
    bytes,
  });

  let blobReads = 0;
  const baseForConfig = shared.artifactDeps.blobs.forConfig.bind(shared.artifactDeps.blobs);
  const slowBlobs = {
    ...shared.artifactDeps.blobs,
    async forConfig(orgId: string, configId: string | null) {
      const store = await baseForConfig(orgId, configId);
      const baseGet = store.get.bind(store);
      const baseStream = store.stream?.bind(store);
      return {
        ...store,
        stream: baseStream
          ? async (key: string) => {
              blobReads++;
              await Bun.sleep(15);
              return baseStream(key);
            }
          : undefined,
        async get(key: string) {
          blobReads++;
          await Bun.sleep(15);
          return baseGet(key);
        },
      };
    },
  };
  const deps = {
    reviews: {
      db: shared.db,
      artifacts: { ...shared.artifactDeps, blobs: slowBlobs },
      pubsub: shared.pubsub,
      engines: () => [],
      publicUrl: "https://studio.example",
    },
    media: { db: shared.db, artifacts: shared.artifactDeps, zimMedia: null },
    gateway: shared.gateway,
    voice: null,
  };
  const [row] = await shared.db
    .insert(schema.videoProductions)
    .values({
      orgId: shared.org.id,
      userId: shared.owner.id,
      clientKey: "",
      state: {
        input: {
          brief: "Test",
          client: "",
          language: "en",
          aspect: "16:9",
          preference: "economy",
          count: 1,
          bible: "",
          sources: [a.id, b.id],
          mode: "local",
          remember: false,
        },
        title: "Test",
        client: "",
        stage: "planning",
        cadence: "off",
        sources: [],
        memory: "",
        clips: [],
        spent: 0,
        outputs: [],
      },
    })
    .returning();
  const studioRow = required(row);
  const w = workOf(studioRow);

  await withStudioDisk(deps, studioRow, w, new AbortController().signal, async (_dir, pathOf, fileOf) => {
    const same = await Promise.all(Array.from({ length: 6 }, () => fileOf(a.id)));
    expect(new Set(same.map((x) => x.path)).size).toBe(1);
    expect(same[0]?.name).toBe("clip-a.mp4");
    expect(blobReads).toBe(1);
    const [pa, pb] = await Promise.all([pathOf(a.id), pathOf(b.id)]);
    expect(pa).not.toBe(pb);
    expect(blobReads).toBe(2);
  });

  // Strict 8 GB cumulative cap across concurrent downloads (5 x 2 GB > 8 GiB).
  const hugeIds = await Promise.all(
    Array.from({ length: 5 }, async (_, i) => {
      const h = await createFileArtifact(
        shared.artifactDeps,
        { type: "person", userId: shared.owner.id },
        shared.org.id,
        {
          title: `Huge ${i}`,
          name: `huge-${i}.mp4`,
          contentType: "video/mp4",
          bytes,
        },
      );
      await shared.db
        .update(schema.artifactVersions)
        .set({ size: 2_000_000_000 })
        .where(eq(schema.artifactVersions.artifactId, h.id));
      return h.id;
    }),
  );
  await expect(
    withStudioDisk(deps, studioRow, w, new AbortController().signal, async (_dir, pathOf) => {
      await Promise.all(hugeIds.map((id) => pathOf(id)));
    }),
  ).rejects.toBeInstanceOf(ValidationError);
});

describe.skipIf(!findFfmpeg() || !findFfprobe())("FFmpeg & studio-cut parallelism and parity", () => {
  test("sampleStudioMedia extracts samples in parallel, preserves [0..n-1] order and honors pre-probed durationMs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "w18-sample-"));
    try {
      const videoPath = join(dir, "long.mp4");
      await Bun.write(videoPath, makeLavfiClip("navy", 24, true));
      const probed = await probeStudioMedia(videoPath);
      expect(probed.durationMs).toBe(24_000);
      expect(probed.hasAudio).toBe(true);

      const signal = new AbortController().signal;
      const startSeq = performance.now();
      for (let i = 0; i < 6; i++) {
        await sampleStudioMedia(videoPath, 1, true, signal);
      }
      const seqMs = performance.now() - startSeq;

      const startPar = performance.now();
      const samples = await sampleStudioMedia(videoPath, 6, true, signal, probed);
      const parallelMs = performance.now() - startPar;

      const startAuto = performance.now();
      const autoSamples = await sampleStudioMedia(videoPath, 6, true, signal);
      const autoMs = performance.now() - startAuto;

      expect(samples).toHaveLength(6);
      expect(samples.map((s) => [s.atMs, s.startMs, s.endMs])).toEqual(
        autoSamples.map((s) => [s.atMs, s.startMs, s.endMs]),
      );
      for (let i = 1; i < samples.length; i++) {
        expect(required(samples[i]).atMs).toBeGreaterThan(required(samples[i - 1]).atMs);
      }
      for (const s of samples) {
        expect(s.frame.byteLength).toBeGreaterThan(100);
        expect(s.audio?.byteLength ?? 0).toBeGreaterThan(500);
      }

      console.log(
        `[bench:sampleStudioMedia] 6 frame+speech extractions: seq-6x1=${seqMs.toFixed(1)}ms -> parallel(pre-probed)=${parallelMs.toFixed(1)}ms (${(seqMs / parallelMs).toFixed(2)}x speedup), parallel(full-probe)=${autoMs.toFixed(1)}ms`,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("renderStudioVideo renders unique clips in parallel with per-clip captions and preserves exact clip order", async () => {
    const dir = await mkdtemp(join(tmpdir(), "w18-render-"));
    try {
      const colors = ["black", "white", "black", "white", "black", "white"];
      const paths = await Promise.all(
        colors.map(async (color, i) => {
          const p = join(dir, `clip-${i}.mp4`);
          await Bun.write(p, makeLavfiClip(color, 1));
          return p;
        }),
      );
      const clips = paths.map((path, i) => ({
        path,
        label: `Shot ${i}`,
        caption: `Unique Caption ${i} with % and 'quotes'`,
      }));

      const seqStart = performance.now();
      for (let i = 0; i < clips.length; i++) {
        await renderStudioVideo({
          clips: [required(clips[i])],
          aspect: "16:9",
          output: join(dir, `seq-${i}.mp4`),
        });
      }
      const seqMs = performance.now() - seqStart;

      const outPath = join(dir, "parallel.mp4");
      const parStart = performance.now();
      const result = await renderStudioVideo({ clips, aspect: "16:9", output: outPath });
      const parMs = performance.now() - parStart;

      expect(result.durationMs).toBe(6000);
      expect(result.scenes).toEqual(
        clips.map((c, i) => ({ startMs: i * 1000, endMs: (i + 1) * 1000, label: c.label, approved: false })),
      );
      for (let i = 0; i < colors.length; i++) {
        const luma = sampleFrameLuma(outPath, i + 0.5);
        if (colors[i] === "black") expect(luma).toBeLessThan(20);
        else expect(luma).toBeGreaterThan(230);
      }

      console.log(
        `[bench:renderStudioVideo] 6 unique captioned clips: seq-6x1=${seqMs.toFixed(1)}ms -> parallel=${parMs.toFixed(1)}ms (${(seqMs / parMs).toFixed(2)}x speedup)`,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("inspectSources avoids duplicate storedFileOfArtifact/ffprobe and runs STT concurrently in deterministic order", async () => {
    const bytes = makeLavfiClip("teal", 2, true);
    const ids = await Promise.all(
      [0, 1, 2].map(async (i) => {
        const a = await createFileArtifact(
          shared.artifactDeps,
          { type: "person", userId: shared.owner.id },
          shared.org.id,
          {
            title: `Src ${i}`,
            name: `src-${i}.mp4`,
            contentType: "video/mp4",
            bytes,
          },
        );
        return a.id;
      }),
    );

    let sttInFlight = 0;
    let sttMaxConcurrent = 0;
    let sttCalls = 0;
    const fakeSpeech: SpeechEngine = {
      id: "local",
      model: "fake",
      nanoUsdPerHour: 0,
      minBilledSeconds: 0,
      async file() {
        sttCalls++;
        sttInFlight++;
        sttMaxConcurrent = Math.max(sttMaxConcurrent, sttInFlight);
        const call = sttCalls;
        await Bun.sleep(25);
        try {
          return { text: `heard-${call}` };
        } finally {
          sttInFlight--;
        }
      },
    };
    const deps = {
      reviews: {
        db: shared.db,
        artifacts: shared.artifactDeps,
        pubsub: shared.pubsub,
        engines: () => [fakeSpeech],
        publicUrl: "https://studio.example",
      },
      media: { db: shared.db, artifacts: shared.artifactDeps, zimMedia: null },
      gateway: shared.gateway,
      voice: null,
    };
    const [row] = await shared.db
      .insert(schema.videoProductions)
      .values({
        orgId: shared.org.id,
        userId: shared.owner.id,
        clientKey: "",
        state: {
          input: {
            brief: "Edit 3 clips",
            client: "",
            language: "en",
            aspect: "16:9",
            preference: "economy",
            count: 3,
            bible: "",
            sources: ids,
            mode: "auto",
            remember: false,
          },
          title: "Edit 3 clips",
          client: "",
          stage: "planning",
          cadence: "off",
          sources: [],
          memory: "",
          clips: [],
          spent: 0,
          outputs: [],
        },
      })
      .returning();
    const studioRow = required(row);
    const w = workOf(studioRow);

    let inspectResult: Awaited<ReturnType<typeof inspectSources>> | undefined;
    const inspectSql = await statementsDuring(async () => {
      inspectResult = await inspectSources(deps, studioRow, w, new AbortController().signal);
    });
    const { sources, samples } = required(inspectResult);
    const artifactVersionSelects = inspectSql.filter((q) => q.includes('"artifact_versions"'));
    expect(artifactVersionSelects).toHaveLength(3);
    expect(sources.map((s) => s.name)).toEqual(["src-0.mp4", "src-1.mp4", "src-2.mp4"]);
    expect(sources.every((s) => s.durationMs === 2000)).toBe(true);
    expect(samples).toHaveLength(3);
    expect(samples.map((s) => s.sourceIndex)).toEqual([0, 1, 2]);
    expect(sttMaxConcurrent).toBeGreaterThan(1);
    expect(sttMaxConcurrent).toBeLessThanOrEqual(6);
  }, 30_000);

  test("renderCut runs makeClips TTS (conc 6) and translated LLM batches (conc 4) concurrently in exact scene order", async () => {
    let llmInFlight = 0;
    let llmMaxConcurrent = 0;
    const f = await setup({
      reply: (req) => {
        llmInFlight++;
        llmMaxConcurrent = Math.max(llmMaxConcurrent, llmInFlight);
        const text = String(req.messages[0]?.content ?? "");
        const match = text.match(/\[[\s\S]*\]/);
        const lines = JSON.parse(required(match?.[0])) as { caption: string; narration: string }[];
        return {
          before: Bun.sleep(30).finally(() => {
            llmInFlight--;
          }),
          chunks: [
            JSON.stringify({
              lines: lines.map((l) => ({
                caption: l.caption ? `TR:${l.caption}` : "",
                narration: l.narration ? `TR:${l.narration}` : "",
              })),
            }),
          ],
        };
      },
    });
    try {
      const clipBytes = makeLavfiClip("olive", 1);
      const toneBytes = makeToneMp3(0.2);
      const file = await createFileArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
        title: "Base",
        name: "base.mp4",
        contentType: "video/mp4",
        bytes: clipBytes,
      });

      let ttsInFlight = 0;
      let ttsMaxConcurrent = 0;
      const spokenLines: string[] = [];
      const fakeVoice: VoiceOut = {
        id: "elevenlabs",
        voices: async () => [],
        defaultVoice: async () => "voice-1",
        async speak({ text }) {
          ttsInFlight++;
          ttsMaxConcurrent = Math.max(ttsMaxConcurrent, ttsInFlight);
          spokenLines.push(text);
          await Bun.sleep(25);
          try {
            return { bytes: toneBytes, mimeType: "audio/mpeg" };
          } finally {
            ttsInFlight--;
          }
        },
        stream: async () => new ReadableStream(),
        preview: async () => null,
      };
      const deps = {
        reviews: {
          db: f.db,
          artifacts: f.artifactDeps,
          pubsub: f.pubsub,
          engines: () => [],
          publicUrl: "https://studio.example",
        },
        media: { db: f.db, artifacts: f.artifactDeps, zimMedia: null },
        gateway: f.gateway,
        voice: fakeVoice,
      };

      // 26 scenes -> 3 translation LLM batches (12 + 12 + 2) and 8 narrated scenes (TTS conc 6).
      const scenes = Array.from({ length: 26 }, (_, i) => ({
        label: `Scene ${i + 1}`,
        prompt: `Prompt ${i + 1}`,
        seconds: 1,
        camera: "Fixed",
        narration: i < 8 ? `Line ${i + 1}` : "",
        caption: i < 8 ? `Cap ${i + 1}` : "Shared Cap",
        sourceIndex: 0,
        startMs: 0,
        endMs: 200,
      }));
      const board: StudioBoard = { title: "Multi", bible: "", summary: "Summary", scenes };
      const timing = scenes.map((s, i) => ({
        startMs: i * 200,
        endMs: (i + 1) * 200,
        label: s.label,
        approved: false,
      }));
      const state: StudioWork = {
        input: {
          brief: "Multi",
          client: "",
          language: "pt",
          aspect: "16:9",
          preference: "economy",
          count: 26,
          bible: "",
          sources: [file.id],
          mode: "plan",
          remember: false,
          voice: "voice-1",
        },
        title: "Multi",
        client: "",
        stage: "rendering",
        cadence: "off",
        sources: [{ name: "base.mp4", durationMs: 1000 }],
        memory: "",
        board,
        previous: { board, timing, clips: scenes.map(() => file.id) },
        clips: scenes.map(() => file.id),
        spent: 0,
        outputs: [
          {
            artifactId: file.id,
            reviewId: crypto.randomUUID(),
            version: 1,
            durationMs: 26 * 200,
            aspect: "16:9",
            kind: "master",
            createdAt: new Date().toISOString(),
          },
        ],
        derivative: { kind: "derive", format: "translation", aspect: "16:9", scene: 0, language: "en" },
      };
      const [row] = await f.db
        .insert(schema.videoProductions)
        .values({ orgId: f.org.id, userId: f.owner.id, clientKey: "", state: { ...state } })
        .returning();
      const studioRow = required(row);

      const cut = await renderCut(deps, studioRow, workOf(studioRow), new AbortController().signal);
      expect(cut.scenes).toHaveLength(26);
      expect(cut.scenes.map((s) => s.label)).toEqual(scenes.map((s) => s.label));
      expect(llmMaxConcurrent).toBeGreaterThan(1);
      expect(llmMaxConcurrent).toBeLessThanOrEqual(4);
      expect(ttsMaxConcurrent).toBeGreaterThan(1);
      expect(ttsMaxConcurrent).toBeLessThanOrEqual(6);
      expect(spokenLines).toHaveLength(8);
      expect(spokenLines.every((t) => t.startsWith("TR:Line "))).toBe(true);

      console.log(
        `[bench:studioCut] 26-scene translation: llmMaxConc=${llmMaxConcurrent} (3 batches), ttsMaxConc=${ttsMaxConcurrent} (8 narrated clips)`,
      );
    } finally {
      await f.close();
    }
  }, 60_000);
});
