import { afterEach, describe, expect, test } from "bun:test";
import {
  unavailableMeasure,
  VIDEO_ANALYZER_VERSION,
  type VideoAudioMeasure,
  type VideoCameraEvent,
  type VideoEvidenceSheet,
  type VideoMeasure,
  type VideoMeasurer,
  type VideoShot,
} from "@dougbot/adapters";
import { and, eq, schema } from "@dougbot/db";
import {
  ANALYZE_REFERENCE_VIDEO_TOOL,
  analyzeReferenceVideo,
  buildReferenceBlueprint,
  CHECK_VIDEO_EDIT_TOOL,
  catalogList,
  checkReviewEdit,
  checkVideoEdit,
  createFileArtifact,
  createVideoReviewToolSource,
  describeCapabilities,
  describeTools,
  FIND_REVIEWS_TOOL,
  mcpListing,
  parseVideoTimeline,
  REFERENCE_BLUEPRINT_VERSION,
  type ReferenceBlueprint,
  resolveVideoReference,
  SEND_FOR_REVIEW_TOOL,
  searchTools,
  sendForReview,
  ValidationError,
  type VideoReviewDeps,
  type VideoTimelineProject,
} from "../src";
import { type Fixture, setup } from "./fixtures";

/*
 * An edit checked in code before the team sees it (docs/adr/doug-0007-video-review.md, addendum 2026-12-15): a
 * reference read as a blueprint, the edit held to it, and `send_for_review` refusing one with something to fix. The
 * measures here are built by hand, as the analyzer would read them; the analyzer itself is tested in the adapters.
 */

// ---------- measures as the analyzer reads them ----------

/** Sound mastered as the house asks: -14 LUFS, a true peak under -1 dBTP, a clean floor. */
const sound = (durationMs: number, over: Partial<VideoAudioMeasure> = {}): VideoAudioMeasure => ({
  codec: "aac",
  channels: 2,
  sampleRate: 48_000,
  durationMs,
  integratedLufs: -14,
  loudnessRangeLu: 6,
  truePeakDbtp: -1.5,
  silentTrack: false,
  silences: [],
  noiseFloorDb: -62,
  speechLevelDb: -18,
  snrDb: 40,
  ...over,
});

const band = { medianLuma: 90, p90Luma: 160, brightBgFrac: 0.1, textFrac: 0 };

/**
 * A portrait render, its shots given as [length in ms, setup]: setup 0 is the talking head (the A-roll), any other an
 * insert. Clean everywhere else: steady 30 fps, the sound mastered, captions readable.
 */
function render(spec: Array<[number, number]>, over: Partial<VideoMeasure> = {}): VideoMeasure {
  let at = 0;
  const shots: VideoShot[] = spec.map(([length, group]) => {
    const shot = {
      startMs: at,
      endMs: at + length,
      durationMs: length,
      signature: "",
      group,
      aRoll: group === 0,
      flat: false,
      meanLuma: 110,
    };
    at += length;
    return shot;
  });
  return {
    analyzerVersion: VIDEO_ANALYZER_VERSION,
    coverage: "full",
    gaps: [],
    durationMs: at,
    container: { format: "mov,mp4,m4a,3gp,3g2,mj2", sizeBytes: 4_000_000, bitRate: 6_000_000 },
    picture: {
      codec: "h264",
      width: 1080,
      height: 1920,
      fps: 30,
      variableFrameRate: false,
      pixelFormat: "yuv420p",
      durationMs: at,
      frames: Math.round((at * 30) / 1000),
      grid: { width: 108, height: 192 },
    },
    audio: sound(at),
    avDeltaMs: 0,
    timing: { monotonic: true, nonMonotonicAtMs: [], droppedFrames: 0, dropsAtMs: [] },
    cutsMs: shots.slice(1).map((s) => s.startMs),
    shots,
    microFlashShots: [],
    duplicateShots: [],
    camera: [],
    flashes: [],
    blacks: [],
    freezes: [],
    crop: null,
    captionBand: { band, top: band, bottom: band, lowContrast: [], unsafeText: [] },
    ...over,
  };
}

const punch = (atMs: number, scale: number): VideoCameraEvent => ({
  kind: "punch_in",
  atMs,
  endMs: atMs + 33,
  scaleRatio: scale,
  correlation: 0.98,
  gainOverTranslation: 0.15,
  via: "adjacent",
});

const reset = (atMs: number, scale: number): VideoCameraEvent => ({ ...punch(atMs, 1 / scale), kind: "reset" });

/** The codes of what must be fixed. */
const fixes = (measure: VideoMeasure, reference: ReferenceBlueprint | null = null, timeline: unknown = null) =>
  checkVideoEdit({ measure, reference, timeline: timeline ? parseVideoTimeline(timeline) : null })
    .findings.filter((f) => f.level === "fix")
    .map((f) => f.code);

// A calm talking head: the face, an insert now and then, and a camera that never punches in.
const calm = () =>
  render([
    [4000, 0],
    [2500, 1],
    [5000, 0],
    [2000, 2],
    [6000, 0],
  ]);
const calmEdit = (over: Partial<VideoMeasure> = {}) =>
  render(
    [
      [3500, 0],
      [2500, 1],
      [5500, 0],
      [2200, 2],
      [5800, 0],
    ],
    over,
  );

// A protocolar talking head: the face and a B-roll in turn, a punch-in to stress a word now and then, room between.
const protocolarShots = (): Array<[number, number]> => [
  ...Array.from(
    { length: 6 },
    (_, i): Array<[number, number]> => [
      [6000, 0],
      [3000, i + 1],
    ],
  ).flat(),
  [6000, 0],
];
const protocolar = () =>
  render(protocolarShots(), {
    camera: [punch(10_000, 1.12), reset(14_500, 1.12), punch(28_000, 1.12), reset(32_500, 1.12), punch(46_000, 1.1)],
  });

describe("a reference read as a blueprint, an edit held to it", () => {
  test("a calm reference holds its framing: not one punch-in, no flash of B-roll, no B-roll twice, readable captions, mastered sound", () => {
    const reference = buildReferenceBlueprint(calm());
    expect(reference).toMatchObject({
      style: "steady",
      orientation: "portrait",
      camera: { maxPunchesPerMin: 0, allowAlternatingZoom: false, zoomByDefault: false },
      cadence: { cuts: 4, pureFace: false, reusesBroll: false },
      moves: { scaleChanges: 0 },
    });
    expect(reference.rules[0]).toContain("hold the framing");
    expect(reference.marks?.atMs).toEqual([4000, 6500, 11_500, 13_500]);

    // As calm as the reference: ready, nothing to say.
    const clean = checkVideoEdit({ measure: calmEdit(), reference });
    expect(clean).toMatchObject({ checked: true, passed: true, score: 100, findings: [] });
    expect(clean.policy).toMatchObject({ source: "reference", mode: "steady", maxPunchesPerMin: 0 });
    expect(clean.summary).toBe("Ready for review: nothing found.");

    // A single punch-in, its reset answering it: one fix.
    const punched = checkVideoEdit({
      measure: calmEdit({ camera: [punch(7000, 1.12), reset(9500, 1.12)] }),
      reference,
    });
    expect(punched.passed).toBe(false);
    expect(punched.findings).toEqual([
      expect.objectContaining({ code: "unmotivated_punch_in", level: "fix", atMs: 7000 }),
    ]);
    expect(punched.findings[0]?.message).toContain("the reference holds its framing");

    // A B-roll flashed for 0.4 s between two looks at the face.
    const flashed = render([
      [3500, 0],
      [400, 1],
      [5500, 0],
      [2200, 2],
      [5800, 0],
    ]);
    expect(fixes(flashed, reference)).toEqual(["micro_flash_cut"]);

    // The same B-roll twice.
    const twice = calmEdit({
      duplicateShots: [
        {
          group: 1,
          similarity: 0.97,
          uses: [
            { startMs: 3500, endMs: 6000 },
            { startMs: 11_500, endMs: 13_700 },
          ],
        },
      ],
    });
    expect(fixes(twice, reference)).toEqual(["duplicate_broll_reuse"]);

    // White words on a light wall.
    const faint = calmEdit({
      captionBand: {
        band,
        top: band,
        bottom: band,
        lowContrast: [{ startMs: 2000, endMs: 4000, backgroundLuma: 205, contrastRatio: 1.7 }],
        unsafeText: [],
      },
    });
    expect(fixes(faint, reference)).toEqual(["low_caption_contrast"]);

    // Sound 5 LU under the target, and one with no margin at the top.
    expect(fixes(calmEdit({ audio: sound(19_500, { integratedLufs: -19 }) }), reference)).toEqual([
      "audio_loudness_out_of_range",
    ]);
    const near = checkVideoEdit({
      measure: calmEdit({ audio: sound(19_500, { integratedLufs: -14.8, truePeakDbtp: -0.9 }) }),
      reference,
    });
    expect(near.passed).toBe(true);
    expect(near.findings.map((f) => `${f.level}:${f.code}`)).toEqual([
      "look:audio_loudness_out_of_range",
      "look:audio_true_peak_clip",
    ]);
  });

  test("a protocolar reference: spaced punch-ins at its scale pass; in-and-out spam, a scale past it or a cadence far off it don't", () => {
    const reference = buildReferenceBlueprint(protocolar());
    expect(reference).toMatchObject({
      style: "protocolar_spaced_punch_in",
      camera: { minPunchSpacingMs: 4500, maxScale: 1.15, allowAlternatingZoom: false, zoomByDefault: false },
      cadence: { medianShotMs: 3000 },
      moves: { scaleChanges: 5, minSpacingMs: 4500, alternates: false },
    });
    expect(reference.camera.maxPunchesPerMin).toBe(5);

    // The reference's own moves, moved to other words: ready.
    const spaced = render(protocolarShots(), {
      camera: [punch(19_000, 1.12), reset(23_500, 1.12), punch(37_000, 1.14), reset(41_500, 1.14)],
    });
    expect(checkVideoEdit({ measure: spaced, reference })).toMatchObject({ passed: true, findings: [] });

    // In, out, in, out, in, a second apart on one shot.
    const spam = render(protocolarShots(), {
      camera: [punch(18_500, 1.12), reset(19_500, 1.12), punch(20_500, 1.12), reset(21_500, 1.12), punch(22_500, 1.12)],
    });
    const bounced = checkVideoEdit({ measure: spam, reference });
    expect(bounced.passed).toBe(false);
    expect(bounced.findings[0]).toMatchObject({ code: "aba_zoom_oscillation", atMs: 18_500, endMs: 22_500 });
    expect(bounced.findings[0]?.message).toContain("5 scale changes");

    // A punch-in to 1.3×, past the 1.15× the reference reaches.
    const deep = render(protocolarShots(), { camera: [punch(19_000, 1.3), reset(23_500, 1.3)] });
    expect(fixes(deep, reference)).toEqual(["unmotivated_punch_in"]);

    // Shots of a second where the reference holds three.
    const hurried = render(
      Array.from({ length: 60 }, (_, i): [number, number] => [1000, i % 2 === 0 ? 0 : 1 + (i % 7)]),
    );
    expect(fixes(hurried, reference)).toEqual(["reference_cadence_drift"]);
  });

  test("a kinetic reference: cuts on the beat are its style, never a micro flash; a talking head flags them unless the timeline says so", () => {
    const beats = Array.from({ length: 40 }, (_, i): [number, number] => [500, i % 6]);
    const reference = buildReferenceBlueprint(render(beats));
    expect(reference).toMatchObject({ style: "kinetic", camera: { allowAlternatingZoom: true, zoomByDefault: true } });
    expect(reference.cadence.medianShotMs).toBe(500);

    const edit = render(Array.from({ length: 44 }, (_, i): [number, number] => [450, i % 5]));
    expect(checkVideoEdit({ measure: edit, reference })).toMatchObject({ passed: true });

    // With no reference, the same beats are flashes a talking head shouldn't have...
    expect(fixes(edit)).toContain("micro_flash_cut");
    // ...unless the timeline marks them as cut on the beat.
    const timeline = {
      version: 1,
      fps: 30,
      durationMs: edit.durationMs,
      resolution: { width: 1080, height: 1920 },
      tracks: [{ id: "v1", code: "V1", name: "Beats", kind: "video" }],
      clips: edit.shots.map((s, i) => ({
        id: `c${i}`,
        trackId: "v1",
        label: `Beat ${i + 1}`,
        kind: "footage",
        startMs: s.startMs,
        endMs: s.endMs,
        kineticBeat: true,
      })),
    };
    expect(fixes(edit, null, timeline)).not.toContain("micro_flash_cut");
  });

  test("what can't be measured here decides nothing; what can't be read as a video is a fix", () => {
    const away = checkVideoEdit({ measure: unavailableMeasure("no_ffmpeg") });
    expect(away).toMatchObject({ checked: false, passed: false, findings: [] });
    expect(away.summary).toContain("Not checked");
    const broken = checkVideoEdit({ measure: unavailableMeasure("unreadable") });
    expect(broken).toMatchObject({ checked: true, passed: false });
    expect(broken.findings.map((f) => f.code)).toEqual(["unreadable_media"]);
  });

  test("the check and the templates each load before the rest of the engine: their cycle through `artifacts` reads nothing early", () => {
    // A fresh process for each, since this file has already loaded the whole engine in its own order.
    for (const name of ["video-check", "video-templates"]) {
      const code = `import ${JSON.stringify(`${import.meta.dir}/../src/${name}.ts`)}; console.log("loaded");`;
      const run = Bun.spawnSync([process.execPath, "-e", code]);
      const failure = run.stderr.toString().match(/\w*Error: [^\n]*/)?.[0] ?? null;
      expect({ name, out: run.stdout.toString().trim(), failure }).toEqual({ name, out: "loaded", failure: null });
    }
  }, 30_000);
});

// ---------- the tools and the gate, on a workspace ----------

let f: Fixture;
afterEach(async () => {
  await f?.close();
  f = undefined as unknown as Fixture;
});

const jpeg = (kind: VideoEvidenceSheet["kind"]): VideoEvidenceSheet => ({
  kind,
  atMs: [0],
  mimeType: "image/jpeg",
  bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70]),
});

/** A measurer that knows each test file by its bytes, and what it was asked. */
function fakeMeasurer(measures: Record<string, VideoMeasure>) {
  const asked: Array<{ file: string; evidence: boolean }> = [];
  const measurer: VideoMeasurer = async (file, options = {}) => {
    const key = await Bun.file(file).text();
    asked.push({ file: key, evidence: Boolean(options.evidence) });
    const measure = measures[key] ?? unavailableMeasure("unreadable");
    return options.evidence ? { ...measure, evidence: [jpeg("cuts"), jpeg("overview")] } : measure;
  };
  return { measurer, asked };
}

const MEASURES = {
  "calm reference": calm(),
  "protocolar reference": protocolar(),
  "calm edit": calmEdit(),
  "punched edit": calmEdit({ camera: [punch(7000, 1.12), reset(9500, 1.12)] }),
  "spaced edit": render(protocolarShots(), {
    camera: [punch(19_000, 1.12), reset(23_500, 1.12), punch(37_000, 1.14), reset(41_500, 1.14)],
  }),
};

const drawn: unknown[] = [];

const reviewDeps = (measurer: VideoMeasurer | null): VideoReviewDeps => ({
  db: f.db,
  pubsub: f.pubsub,
  artifacts: f.artifactDeps,
  engines: () => [],
  publicUrl: "https://doug.example/",
  videoMeasurer: measurer,
  videoEvidence: async (_file, marks) => {
    drawn.push(marks);
    return [jpeg("cuts"), jpeg("overview")];
  },
});

/**
 * A video uploaded to #general, its bytes naming the measure it reads as: by the agent (its own render) unless a
 * person of the team uploaded it (a human editor's cut, which the check never refuses).
 */
const upload = (
  content: keyof typeof MEASURES,
  name = `${content.replace(/ /g, "-")}.mp4`,
  by: "agent" | "person" = "agent",
) =>
  createFileArtifact(
    f.artifactDeps,
    by === "person"
      ? { type: "person", userId: f.owner.id }
      : { type: "agent", agentId: f.agent.id, channelId: f.general.id },
    f.org.id,
    {
      title: name,
      name,
      bytes: new TextEncoder().encode(content),
      contentType: "video/mp4",
      channelId: f.general.id,
    },
  );

/** The agent's tool call, as from a run in #general. */
const ctx = () => ({
  db: f.db,
  orgId: f.org.id,
  agentId: f.agent.id,
  runId: crypto.randomUUID(),
  channelId: f.general.id,
  threadRootId: "",
  triggerMessageId: "",
});

const toolOf = async (deps: VideoReviewDeps, name: string) => {
  const tool = (await createVideoReviewToolSource(deps).tools(ctx() as never)).find((t) => t.name === name);
  if (!tool) throw new Error(`no ${name}`);
  return tool;
};

describe("measuring a reference and checking an edit, as tools", () => {
  test("only where this server measures videos, and in a routine's background run too: both only read", async () => {
    f = await setup();
    const none = await createVideoReviewToolSource(reviewDeps(null)).tools(ctx() as never);
    expect(none.map((t) => t.name)).not.toContain(CHECK_VIDEO_EDIT_TOOL);
    const deps = reviewDeps(fakeMeasurer(MEASURES).measurer);
    const background = await createVideoReviewToolSource(deps).tools({ ...ctx(), background: true } as never);
    expect(background.map((t) => t.name)).toEqual([
      FIND_REVIEWS_TOOL,
      "read_review",
      ANALYZE_REFERENCE_VIDEO_TOOL,
      CHECK_VIDEO_EDIT_TOOL,
    ]);
    const catalog = catalogList(background);
    const listed = catalog.map((t) => t.name);
    const prompt = describeCapabilities(background, [], false, { compact: true });
    expect(listed).toContain("tool_call");
    for (const name of [ANALYZE_REFERENCE_VIDEO_TOOL, CHECK_VIDEO_EDIT_TOOL]) {
      expect(listed).not.toContain(name);
      expect(prompt).toContain(name);
      const schema = background.find((t) => t.name === name)?.inputSchema;
      expect(searchTools(background, { query: name })[0]?.inputSchema).toBe(schema);
      expect(describeTools(background, { name })[0]?.inputSchema).toBe(schema);
    }
    if (process.env.WEIGHT_REPORT) {
      const video = background.filter((t) => [ANALYZE_REFERENCE_VIDEO_TOOL, CHECK_VIDEO_EDIT_TOOL].includes(t.name));
      console.log(
        "Video QA listing characters",
        mcpListing(video).map((t) => [t.name, JSON.stringify(t).length]),
      );
    }
    const send = await toolOf(deps, SEND_FOR_REVIEW_TOOL);
    expect(send.description).toContain(CHECK_VIDEO_EDIT_TOOL);
    expect((await toolOf(reviewDeps(null), SEND_FOR_REVIEW_TOOL)).description).not.toContain(CHECK_VIDEO_EDIT_TOOL);
  });

  test("a reference is measured once per file: the same bytes again come from their blueprint, the frames drawn again", async () => {
    f = await setup();
    drawn.length = 0;
    const { measurer, asked } = fakeMeasurer(MEASURES);
    const deps = reviewDeps(measurer);
    const ref = await upload("calm reference");

    const first = await analyzeReferenceVideo(deps, ctx(), { artifactId: ref.id });
    expect(first).toMatchObject({
      cached: false,
      place: { channelId: f.general.id, threadId: null, taskId: null, reviewId: null },
    });
    expect(first.reference.blueprint.style).toBe("steady");
    expect(first.evidence.map((s) => s.kind)).toEqual(["cuts", "overview"]);
    expect(asked).toEqual([{ file: "calm reference", evidence: true }]);
    const [version] = await f.db
      .select({ sha256: schema.artifactVersions.sha256 })
      .from(schema.artifactVersions)
      .where(eq(schema.artifactVersions.artifactId, ref.id));
    const rows = () =>
      f.db.select().from(schema.videoReferenceBlueprints).where(eq(schema.videoReferenceBlueprints.orgId, f.org.id));
    expect(await rows()).toEqual([
      expect.objectContaining({
        id: first.reference.id,
        artifactId: ref.id,
        artifactVersion: 1,
        sha256: version?.sha256,
        analyzerVersion: VIDEO_ANALYZER_VERSION,
        coverage: "full",
        channelId: f.general.id,
        threadId: null,
      }),
    ]);

    // Again, through the tool: read from the blueprint, not measured; the frames drawn again from its marks.
    const tool = await toolOf(deps, ANALYZE_REFERENCE_VIDEO_TOOL);
    const out = await tool.execute({ artifact_id: ref.id }, ctx() as never);
    expect(out.isError).toBeUndefined();
    expect(asked).toHaveLength(1);
    expect(drawn).toEqual([first.reference.blueprint.marks]);
    expect(out.content).toContain("read from an earlier measure of the same file");
    expect(out.content).toContain(`reference_id ${first.reference.id}`);
    expect(out.content).toContain("Rules for the edit:\n- Camera: hold the framing.");
    expect(out.images).toEqual([
      { mediaType: "image/jpeg", data: Buffer.from(jpeg("cuts").bytes).toString("base64") },
      { mediaType: "image/jpeg", data: Buffer.from(jpeg("overview").bytes).toString("base64") },
    ]);
    expect(out.data).toMatchObject({ referenceId: first.reference.id, cached: true, blueprint: { style: "steady" } });
    // The same place: the same row, brought up to date.
    expect(await rows()).toHaveLength(1);

    // The same bytes uploaded again as another file: never measured again, bound as a row of its own.
    const copy = await upload("calm reference", "copia.mp4");
    const again = await analyzeReferenceVideo(deps, ctx(), { artifactId: copy.id });
    expect(again.cached).toBe(true);
    expect(again.reference.id).not.toBe(first.reference.id);
    expect(asked).toHaveLength(1);

    // What isn't a video, or can't be read as one, isn't kept.
    const broken = await createFileArtifact(
      f.artifactDeps,
      { type: "agent", agentId: f.agent.id, channelId: f.general.id },
      f.org.id,
      {
        title: "quebrado.mp4",
        name: "quebrado.mp4",
        bytes: new TextEncoder().encode("not a video at all"),
        contentType: "video/mp4",
        channelId: f.general.id,
      },
    );
    const refused = await tool.execute({ artifact_id: broken.id }, ctx() as never);
    expect(refused).toMatchObject({ isError: true });
    expect(refused.content).toContain("can't be read as a video");
    expect(await rows()).toHaveLength(2);
  });

  test("check_video_edit: the verdict, every finding with its time and fix, what was measured, and the frames", async () => {
    f = await setup();
    const deps = reviewDeps(fakeMeasurer(MEASURES).measurer);
    const { reference } = await analyzeReferenceVideo(deps, ctx(), { artifactId: (await upload("calm reference")).id });
    const tool = await toolOf(deps, CHECK_VIDEO_EDIT_TOOL);

    const punched = await upload("punched edit");
    const out = await tool.execute({ artifact_id: punched.id }, ctx() as never);
    expect(out.isError).toBeUndefined();
    expect(out.content).toContain("Not ready: 1 thing to fix (unmotivated_punch_in).");
    expect(out.content).toContain(`Held to the reference video measured here (reference_id ${reference.id})`);
    expect(out.content).toContain("Measured: 0:19.5, 1080×1920, 30 fps, 4 cuts");
    expect(out.content).toContain("To fix before sending:\n- 0:07.0–0:07.0 unmotivated_punch_in:");
    expect(out.content).toContain("Fix: Take the scale change out");
    expect(out.images).toHaveLength(2);
    expect(out.data).toMatchObject({ checked: true, passed: false, referenceId: reference.id });

    // A calm edit is ready.
    const clean = await tool.execute({ artifact_id: (await upload("calm edit")).id }, ctx() as never);
    expect(clean.content).toContain("Ready for review: nothing found. Score 100/100.");

    // Named wrong: told so, nothing checked.
    const unknown = await tool.execute({ artifact_id: punched.id, reference_id: crypto.randomUUID() }, ctx() as never);
    expect(unknown).toMatchObject({ isError: true });
    expect(unknown.content).toContain(`measure it with \`${ANALYZE_REFERENCE_VIDEO_TOOL}\``);
    const template = await tool.execute({ artifact_id: punched.id, template_id: "nope" }, ctx() as never);
    expect(template.content).toContain('No video template "nope"');

    // A template named outright is held to instead of a reference only measured in this conversation.
    const kinetic = await tool.execute({ artifact_id: punched.id, template_id: "motion-kinetic-type" }, ctx() as never);
    expect(kinetic.content).toContain("Held to its template's camera, kinetic");
    expect(kinetic.data).toMatchObject({ passed: true, referenceId: null });

    // A server that can't measure has no check to run.
    await expect(checkReviewEdit(reviewDeps(null), ctx(), { artifactId: punched.id })).rejects.toThrow(
      "can't measure videos",
    );
  });
});

describe("send_for_review checks the edit first", () => {
  test("an edit with something to fix is refused before anything is written, every fix with its time", async () => {
    f = await setup();
    const deps = reviewDeps(fakeMeasurer(MEASURES).measurer);
    await analyzeReferenceVideo(deps, ctx(), { artifactId: (await upload("calm reference")).id });
    const punched = await upload("punched edit");

    const refused = await sendForReview(deps, ctx(), { artifactId: punched.id, title: "Short 01" }).catch(
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(ValidationError);
    expect((refused as ValidationError).code).toBe("video_review.qa_failed");
    expect((refused as ValidationError).message).toContain("the edit isn't ready for review");
    expect((refused as ValidationError).message).toContain("- 0:07.0–0:07.0 unmotivated_punch_in:");
    expect((refused as ValidationError).message).toContain("Fix: Take the scale change out");
    // The reference was only measured in this conversation: the way out if it is another piece's.
    expect((refused as ValidationError).message).toContain("name this one's (`reference_id`)");
    expect(await f.db.select().from(schema.videoReviews).where(eq(schema.videoReviews.orgId, f.org.id))).toEqual([]);
    expect(await f.db.select().from(schema.videoReviewVersions)).toEqual([]);

    // Through the tool, the agent reads the same.
    const tool = await toolOf(deps, SEND_FOR_REVIEW_TOOL);
    const out = await tool.execute({ artifact_id: punched.id, title: "Short 01" }, ctx() as never);
    expect(out).toMatchObject({ isError: true });
    expect(out.content).toStartWith("Not sent for review: the edit isn't ready for review.");
  });

  test("a human editor's own cut goes in whatever the check finds: its fixes are shown, never a refusal", async () => {
    f = await setup();
    const deps = reviewDeps(fakeMeasurer(MEASURES).measurer);
    await analyzeReferenceVideo(deps, ctx(), { artifactId: (await upload("calm reference")).id });
    const cut = await upload("punched edit", "editor-cut.mp4", "person");

    const tool = await toolOf(deps, SEND_FOR_REVIEW_TOOL);
    const out = await tool.execute({ artifact_id: cut.id, title: "Open house" }, ctx() as never);
    expect(out.isError).toBeFalsy();
    expect(out.content).toContain("In review");
    expect(out.content).toContain("unmotivated_punch_in");
    expect(out.data).toMatchObject({ qa: { checked: true, passed: false } });

    // One that couldn't be measured goes in too: the team watches it.
    const unmeasured = reviewDeps(async () => unavailableMeasure("timeout"));
    const sent = await sendForReview(unmeasured, ctx(), { artifactId: cut.id, title: "Open house 2" });
    expect(sent.created).toBe(true);
  });

  test("a clean edit goes through: the review keeps its reference, the version its check, the audit says so", async () => {
    f = await setup();
    const deps = reviewDeps(fakeMeasurer(MEASURES).measurer);
    const calmRef = await analyzeReferenceVideo(deps, ctx(), { artifactId: (await upload("calm reference")).id });

    const sent = await sendForReview(deps, ctx(), { artifactId: (await upload("calm edit")).id, title: "Short 01" });
    expect(sent.qa).toMatchObject({ checked: true, passed: true, score: 100 });
    const [review] = await f.db.select().from(schema.videoReviews).where(eq(schema.videoReviews.id, sent.review.id));
    expect(review?.referenceId).toBe(calmRef.reference.id);
    const [v1] = await f.db
      .select({ qa: schema.videoReviewVersions.qa })
      .from(schema.videoReviewVersions)
      .where(eq(schema.videoReviewVersions.reviewId, sent.review.id));
    expect(v1?.qa).toMatchObject({
      checked: true,
      passed: true,
      score: 100,
      findings: [],
      referenceId: calmRef.reference.id,
      analyzerVersion: VIDEO_ANALYZER_VERSION,
      policy: { source: "reference", mode: "steady" },
    });
    const audits = await f.db
      .select()
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.orgId, f.org.id), eq(schema.auditLog.action, "video_review.sent")));
    expect(audits).toHaveLength(1);
    expect(audits[0]?.details).toMatchObject({
      version: 1,
      qa: { checked: true, passed: true, score: 100, referenceId: calmRef.reference.id },
    });

    // A protocolar reference measured for this review: its next version is held to it, not to the conversation's.
    const spaced = await upload("spaced edit");
    await expect(sendForReview(deps, ctx(), { artifactId: spaced.id, reviewId: sent.review.id })).rejects.toThrow(
      "unmotivated_punch_in",
    );
    const doctor = await analyzeReferenceVideo(deps, ctx(), {
      artifactId: (await upload("protocolar reference")).id,
      reviewId: sent.review.id,
    });
    expect(doctor.place.reviewId).toBe(sent.review.id);
    const v2 = await sendForReview(deps, ctx(), { artifactId: spaced.id, reviewId: sent.review.id, note: "V2" });
    expect(v2.qa).toMatchObject({ passed: true, policy: { mode: "protocolar_spaced_punch_in" } });
    const [after] = await f.db.select().from(schema.videoReviews).where(eq(schema.videoReviews.id, sent.review.id));
    expect(after?.referenceId).toBe(doctor.reference.id);

    // A server that can't measure here sends the edit unchecked, and says so on the version.
    const away = reviewDeps(async () => unavailableMeasure("no_ffmpeg"));
    const unchecked = await sendForReview(away, ctx(), { artifactId: (await upload("punched edit")).id, title: "S2" });
    expect(unchecked.qa).toMatchObject({ checked: false, passed: false });
    const [kept] = await f.db
      .select({ qa: schema.videoReviewVersions.qa })
      .from(schema.videoReviewVersions)
      .where(eq(schema.videoReviewVersions.reviewId, unchecked.review.id));
    expect(kept?.qa).toMatchObject({ checked: false });

    // With no measurer at all, nothing is checked and nothing is kept: as before.
    const plain = await sendForReview(reviewDeps(null), ctx(), {
      artifactId: (await upload("punched edit", "plain.mp4")).id,
      title: "S3",
    });
    expect(plain.qa).toBeNull();
  });

  test("enforces severe room-noise SNR, 930 ms freezes, caption line cap, picture gaps, and studio SFX rules", () => {
    const reference = buildReferenceBlueprint(calm());

    // Severe hallway noise (-28 dBFS floor, 9.5 dB SNR) blocks, while mild room noise (-40 / 16) is only a look.
    expect(fixes(calmEdit({ audio: sound(19_500, { noiseFloorDb: -28, snrDb: 9.5 }) }), reference)).toEqual([
      "low_speech_snr",
    ]);
    const mild = checkVideoEdit({
      measure: calmEdit({ audio: sound(19_500, { noiseFloorDb: -40, snrDb: 16 }) }),
      reference,
    });
    expect(mild.passed).toBe(true);
    expect(mild.findings.map((item) => `${item.level}:${item.code}`)).toEqual([
      "look:audio_noise_floor",
      "look:low_speech_snr",
    ]);

    // A 930 ms mid-shot freeze fails as a fix.
    const frozen = calmEdit({ freezes: [{ startMs: 4000, endMs: 4930, durationMs: 930, midShot: true }] });
    expect(fixes(frozen, reference)).toEqual(["mid_shot_freeze"]);

    // 3-line caption text on timeline, an internal 400 ms picture gap, and a synthesized SFX clip all fail.
    const baseMeasure = calmEdit();
    const badTimeline = parseVideoTimeline({
      version: 1,
      fps: 30,
      durationMs: baseMeasure.durationMs,
      tracks: [
        { id: "v1", code: "V1", name: "Picture", kind: "video" },
        { id: "t1", code: "T1", name: "Captions", kind: "text" },
        { id: "a1", code: "A1", name: "SFX", kind: "sfx" },
      ],
      clips: [
        { id: "c1", trackId: "v1", label: "Take 1", kind: "footage", shotRole: "aroll", startMs: 0, endMs: 9000 },
        {
          id: "c2",
          trackId: "v1",
          label: "Take 2",
          kind: "footage",
          shotRole: "aroll",
          startMs: 9400,
          endMs: baseMeasure.durationMs,
        },
        {
          id: "tx1",
          trackId: "t1",
          label: "Three lines",
          kind: "lettering",
          startMs: 500,
          endMs: 2500,
          text: { content: "Linha um\nLinha dois\nLinha tres", contrastRatio: 9, hasScrim: true, safeZoneOk: true },
        },
        {
          id: "sx1",
          trackId: "a1",
          label: "Transition riser",
          kind: "sfx",
          shotRole: "sfx",
          startMs: 8900,
          endMs: 9400,
          audio: { sourceFile: "synth://whoosh" },
        },
      ],
    });
    expect(fixes(baseMeasure, reference, badTimeline)).toEqual([
      "caption_unsafe_zone",
      "timeline_integrity",
      "timeline_integrity",
    ]);
  });

  test("music fades and free-text 'holding' clip labels cannot bypass black_flash or mid_shot_freeze, while explicit picture transitions/speed freezes do", async () => {
    f = await setup();
    const reference = buildReferenceBlueprint(calm());
    const defective = calmEdit({
      flashes: [{ kind: "black", startMs: 3000, endMs: 3600, frames: 18 }],
      freezes: [{ startMs: 6000, endMs: 7800, durationMs: 1800, midShot: true }],
    });
    const deceptiveTimeline = {
      version: 1,
      fps: 30,
      durationMs: defective.durationMs,
      tracks: [
        { id: "v1", code: "V1", name: "Picture", kind: "video" },
        { id: "m1", code: "M1", name: "Music", kind: "music" },
      ],
      clips: [
        {
          id: "v1",
          trackId: "v1",
          label: "Speaker holding a microphone",
          kind: "footage",
          shotRole: "aroll",
          startMs: 0,
          endMs: defective.durationMs,
        },
        {
          id: "m1",
          trackId: "m1",
          label: "Ambient bed",
          kind: "music",
          shotRole: "music",
          startMs: 2800,
          endMs: 9000,
          transitionIn: { type: "fade", durationMs: 500 },
        },
      ],
    };

    expect(fixes(defective, reference, deceptiveTimeline)).toEqual(["black_flash", "mid_shot_freeze"]);

    const deps = reviewDeps(async () => defective);
    const art = await createFileArtifact(
      deps.artifacts,
      { type: "agent", agentId: f.agent.id, channelId: f.general.id },
      f.org.id,
      {
        title: "bypass-attempt.mp4",
        name: "bypass-attempt.mp4",
        bytes: new TextEncoder().encode("video-bytes"),
        contentType: "video/mp4",
        channelId: f.general.id,
      },
    );
    await expect(
      sendForReview(deps, ctx(), { artifactId: art.id, title: "Bypass", timeline: deceptiveTimeline }),
    ).rejects.toThrow("black_flash");

    // Explicit picture dip_to_black + speed freeze_frame at matching windows are still honored.
    const intentionalTimeline = parseVideoTimeline({
      version: 1,
      fps: 30,
      durationMs: defective.durationMs,
      tracks: [{ id: "v1", code: "V1", name: "Picture", kind: "video" }],
      clips: [
        {
          id: "c1",
          trackId: "v1",
          label: "Part 1",
          kind: "footage",
          startMs: 0,
          endMs: 3400,
          transitionOut: { type: "dip_to_black", durationMs: 600 },
        },
        {
          id: "c2",
          trackId: "v1",
          label: "Part 2",
          kind: "footage",
          startMs: 3400,
          endMs: defective.durationMs,
          effects: [{ name: "freeze_frame", category: "speed" }],
        },
      ],
    });
    expect(fixes(defective, reference, intentionalTimeline)).toEqual([]);

    // Oversized edge transitions cannot whitewash black flashes in the middle of a clip.
    const midShotBlackDefective = calmEdit({
      flashes: [{ kind: "black", startMs: 5000, endMs: 5600, frames: 18 }],
    });
    const oversizedTransitionTimeline = {
      version: 1,
      fps: 30,
      durationMs: midShotBlackDefective.durationMs,
      tracks: [{ id: "v1", code: "V1", name: "Picture", kind: "video" as const }],
      clips: [
        {
          id: "c1",
          trackId: "v1",
          label: "Part 1",
          kind: "footage" as const,
          startMs: 0,
          endMs: midShotBlackDefective.durationMs,
          transitionIn: { type: "dip_to_black", durationMs: 30_000 },
        },
      ],
    };
    expect(fixes(midShotBlackDefective, reference, oversizedTransitionTimeline)).toContain("black_flash");

    // Measurement timeout cannot silently skip QA on sendForReview (neither unavailable nor partial/unmeasured).
    const timedOutDeps = reviewDeps(async () => unavailableMeasure("timeout"));
    await expect(sendForReview(timedOutDeps, ctx(), { artifactId: art.id, title: "Timeout" })).rejects.toThrow(
      "couldn't be verified before sending",
    );
    const partialTimedOutDeps = reviewDeps(async () => ({
      ...unavailableMeasure("timeout"),
      coverage: "partial",
      gaps: ["timeout", "picture_unmeasured"],
      picture: null,
    }));
    await expect(
      sendForReview(partialTimedOutDeps, ctx(), { artifactId: art.id, title: "Partial timeout" }),
    ).rejects.toThrow("couldn't be verified before sending");
  });

  test("rejects hidden/muted tracks, 33ms micro-clips, wrong-color flash transitions, negated freeze names, partial timeout checks, while supporting truncated 606s timelines", async () => {
    f = await setup();
    const reference = buildReferenceBlueprint(calm());
    const defective = calmEdit({
      flashes: [{ kind: "black", startMs: 3000, endMs: 3600, frames: 18 }],
      freezes: [{ startMs: 6000, endMs: 7800, durationMs: 1800, midShot: true }],
    });

    const uploadDefective = (name: string) =>
      createFileArtifact(f.artifactDeps, { type: "agent", agentId: f.agent.id, channelId: f.general.id }, f.org.id, {
        title: name,
        name,
        bytes: new TextEncoder().encode(`bytes-${name}`),
        contentType: "video/mp4",
        channelId: f.general.id,
      });

    // 1. Hidden or muted tracks carrying transitions/speed freezes cannot excuse faults on active picture.
    for (const hiddenOrMuted of [{ hidden: true }, { muted: true }] as const) {
      const hiddenBypassTimeline = {
        version: 1,
        fps: 30,
        durationMs: defective.durationMs,
        tracks: [
          { id: "v1", code: "V1", name: "Main", kind: "video" as const },
          { id: "v2", code: "V2", name: "Stealth", kind: "video" as const, ...hiddenOrMuted },
        ],
        clips: [
          { id: "c1", trackId: "v1", label: "Main", kind: "footage" as const, startMs: 0, endMs: defective.durationMs },
          {
            id: "c2",
            trackId: "v2",
            label: "Hidden overlay",
            kind: "footage" as const,
            startMs: 3000,
            endMs: 9000,
            transitionIn: { type: "dip_to_black", durationMs: 600 },
            effects: [{ name: "freeze_frame", category: "speed" as const }],
          },
        ],
      };
      expect(fixes(defective, reference, hiddenBypassTimeline)).toEqual(["black_flash", "mid_shot_freeze"]);

      const deps = reviewDeps(async () => defective);
      const art = await uploadDefective(`hidden-${"hidden" in hiddenOrMuted ? "h" : "m"}.mp4`);
      await expect(
        sendForReview(deps, ctx(), { artifactId: art.id, title: "Hidden Bypass", timeline: hiddenBypassTimeline }),
      ).rejects.toThrow("black_flash");
    }

    // 2. 33 ms one-frame dummy overlay clips cannot bypass black_flash or mid_shot_freeze.
    const microOverlayTimeline = {
      version: 1,
      fps: 30,
      durationMs: defective.durationMs,
      tracks: [
        { id: "v1", code: "V1", name: "Main", kind: "video" as const },
        { id: "v2", code: "V2", name: "Micro", kind: "video" as const },
      ],
      clips: [
        { id: "c1", trackId: "v1", label: "Main", kind: "footage" as const, startMs: 0, endMs: defective.durationMs },
        {
          id: "c-flash",
          trackId: "v2",
          label: "Tiny flash",
          kind: "motion" as const,
          startMs: 3200,
          endMs: 3233,
          transitionIn: { type: "dip_to_black", durationMs: 600 },
          effects: [{ name: "dip_to_black", category: "transition" as const }],
        },
        {
          id: "c-freeze",
          trackId: "v2",
          label: "Tiny freeze",
          kind: "motion" as const,
          startMs: 6800,
          endMs: 6833,
          effects: [{ name: "freeze_frame", category: "speed" as const }],
        },
      ],
    };
    expect(fixes(defective, reference, microOverlayTimeline)).toEqual(["black_flash", "mid_shot_freeze"]);

    // 3. Wrong-color transitions cannot excuse a black_flash, while matching dip_to_white still excuses white_flash.
    const wrongColorTimeline = {
      version: 1,
      fps: 30,
      durationMs: defective.durationMs,
      tracks: [{ id: "v1", code: "V1", name: "Main", kind: "video" as const }],
      clips: [
        {
          id: "c1",
          trackId: "v1",
          label: "Part 1",
          kind: "footage" as const,
          startMs: 0,
          endMs: 3400,
          transitionOut: { type: "dip_to_white", durationMs: 600 },
        },
        {
          id: "c2",
          trackId: "v1",
          label: "Part 2",
          kind: "footage" as const,
          startMs: 3400,
          endMs: defective.durationMs,
          effects: [{ name: "No freeze here", category: "speed" as const }],
        },
      ],
    };
    expect(fixes(defective, reference, wrongColorTimeline)).toEqual(["black_flash", "mid_shot_freeze"]);

    const whiteFlashClean = calmEdit({
      flashes: [{ kind: "white", startMs: 3000, endMs: 3600, frames: 18 }],
    });
    const whiteMatchTimeline = {
      version: 1,
      fps: 30,
      durationMs: whiteFlashClean.durationMs,
      tracks: [{ id: "v1", code: "V1", name: "Main", kind: "video" as const }],
      clips: [
        {
          id: "c1",
          trackId: "v1",
          label: "Part 1",
          kind: "footage" as const,
          startMs: 0,
          endMs: 3400,
          transitionOut: { type: "dip_to_white", durationMs: 600 },
        },
        {
          id: "c2",
          trackId: "v1",
          label: "Part 2",
          kind: "footage" as const,
          startMs: 3400,
          endMs: whiteFlashClean.durationMs,
        },
      ],
    };
    expect(fixes(whiteFlashClean, reference, whiteMatchTimeline)).toEqual([]);

    // Non-picture shotRole or kind on a video track cannot excuse faults either.
    const nonPictureRoleTimeline = {
      version: 1,
      fps: 30,
      durationMs: defective.durationMs,
      tracks: [{ id: "v1", code: "V1", name: "Main", kind: "video" as const }],
      clips: [
        {
          id: "c1",
          trackId: "v1",
          label: "Real clip",
          kind: "footage" as const,
          shotRole: "aroll" as const,
          startMs: 0,
          endMs: defective.durationMs,
        },
        {
          id: "c-bad-kind",
          trackId: "v1",
          label: "Adjustment flash",
          kind: "adjustment" as const,
          startMs: 2800,
          endMs: 4200,
          transitionIn: { type: "dip_to_black", durationMs: 600 },
        },
        {
          id: "c-bad-role",
          trackId: "v1",
          label: "Music on V1",
          kind: "footage" as const,
          shotRole: "music" as const,
          startMs: 5500,
          endMs: 8500,
          effects: [{ name: "freeze_frame", category: "speed" as const }],
        },
      ],
    };
    expect(fixes(defective, reference, nonPictureRoleTimeline)).toEqual(["black_flash", "mid_shot_freeze"]);

    // 4. checkVideoEdit itself returns checked: false, passed: false, score: 0 on incomplete partial gaps.
    for (const gap of ["timeout", "picture_unmeasured", "audio_unmeasured"] as const) {
      const partialRes = checkVideoEdit({
        measure: {
          ...calmEdit(),
          coverage: "partial",
          gaps: [gap],
        },
        reference,
      });
      expect(partialRes.checked).toBe(false);
      expect(partialRes.passed).toBe(false);
      expect(partialRes.score).toBe(0);
    }

    // 5. Truncated 606s render (measured 600s) accepts matching 606s timeline, still rejects short 120s mismatch.
    const truncated600s = {
      ...calmEdit(),
      coverage: "partial" as const,
      gaps: ["truncated" as const],
      durationMs: 600_000,
    };
    const valid606Timeline = {
      version: 1,
      fps: 30,
      durationMs: 606_000,
      tracks: [{ id: "v1", code: "V1", name: "Main", kind: "video" as const }],
      clips: [{ id: "c1", trackId: "v1", label: "Full talk", kind: "footage" as const, startMs: 0, endMs: 606_000 }],
    };
    expect(fixes(truncated600s, reference, valid606Timeline)).not.toContain("timeline_integrity");

    const mismatchedShortTimeline = {
      ...valid606Timeline,
      durationMs: 120_000,
      clips: [{ id: "c1", trackId: "v1", label: "Short", kind: "footage" as const, startMs: 0, endMs: 120_000 }],
    };
    expect(fixes(truncated600s, reference, mismatchedShortTimeline)).toContain("timeline_integrity");

    // 6. Prior non-overlapping clip ending before flash window and single 1ms speed-ramp dither cannot bypass QA.
    const priorAndDitherTimeline = {
      version: 1,
      fps: 30,
      durationMs: defective.durationMs,
      tracks: [
        { id: "v1", code: "V1", name: "Main", kind: "video" as const },
        { id: "v2", code: "V2", name: "Overlay", kind: "video" as const },
      ],
      clips: [
        {
          id: "main",
          trackId: "v1",
          label: "Main",
          kind: "footage" as const,
          startMs: 0,
          endMs: defective.durationMs,
          speedRamp: {
            points: [
              { offsetMs: 5999, speed: 1 },
              { offsetMs: 6000, speed: 0.05 },
              { offsetMs: 6001, speed: 1 },
            ],
          },
        },
        {
          id: "prior",
          trackId: "v2",
          label: "Prior overlay",
          kind: "footage" as const,
          startMs: 2600,
          endMs: 2850,
          transitionIn: { type: "dip_to_black", durationMs: 1000 },
        },
      ],
    };
    expect(fixes(defective, reference, priorAndDitherTimeline)).toEqual(["black_flash", "mid_shot_freeze"]);

    const ditherDeps = reviewDeps(async () => defective);
    const ditherArt = await uploadDefective("prior-dither.mp4");
    await expect(
      sendForReview(ditherDeps, ctx(), { artifactId: ditherArt.id, title: "Dither", timeline: priorAndDitherTimeline }),
    ).rejects.toThrow("black_flash");

    // Genuine sustained 0.05x speed ramp covering the measured freeze window is honored cleanly.
    const sustainedFreezeOnly = calmEdit({
      freezes: [{ startMs: 6000, endMs: 7800, durationMs: 1800, midShot: true }],
    });
    const sustainedRampTimeline = {
      version: 1,
      fps: 30,
      durationMs: sustainedFreezeOnly.durationMs,
      tracks: [{ id: "v1", code: "V1", name: "Main", kind: "video" as const }],
      clips: [
        {
          id: "main",
          trackId: "v1",
          label: "Sustained ramp",
          kind: "footage" as const,
          startMs: 0,
          endMs: sustainedFreezeOnly.durationMs,
          speedRamp: {
            points: [
              { offsetMs: 0, speed: 1 },
              { offsetMs: 6000, speed: 0.05 },
              { offsetMs: 7800, speed: 0.05 },
              { offsetMs: 7801, speed: 1 },
            ],
          },
        },
      ],
    };
    expect(fixes(sustainedFreezeOnly, reference, sustainedRampTimeline)).toEqual([]);

    // 7. Round 4 adversarial hardening: partial dip inside flash, disabled effects, zero-duration kinetic/B-roll on
    // hidden tracks, 1200s vs 606s truncated render, and timed-out zero-frame reference protection.
    const partialOverlayTimeline = {
      version: 1,
      fps: 30,
      durationMs: defective.durationMs,
      tracks: [
        { id: "v1", code: "V1", name: "Main", kind: "video" as const },
        { id: "v2", code: "V2", name: "Dip", kind: "video" as const },
      ],
      clips: [
        {
          id: "main",
          trackId: "v1",
          label: "Main",
          kind: "footage" as const,
          startMs: 0,
          endMs: defective.durationMs,
          effects: [{ name: "freeze_frame", category: "speed" as const }],
        },
        {
          id: "dip250",
          trackId: "v2",
          label: "Tiny dip",
          kind: "broll" as const,
          startMs: 3200,
          endMs: 3450,
          kineticBeat: true,
          transitionIn: { type: "dip_to_black", durationMs: 100 },
        },
      ],
    };
    expect(fixes(defective, reference, partialOverlayTimeline)).toContain("black_flash");

    const disabledEffectsTimeline = {
      version: 1,
      fps: 30,
      durationMs: defective.durationMs,
      tracks: [{ id: "v1", code: "V1", name: "Main", kind: "video" as const }],
      clips: [
        {
          id: "p1",
          trackId: "v1",
          label: "Part 1",
          kind: "footage" as const,
          startMs: 0,
          endMs: 3300,
          transitionOut: { type: "dip_to_black", durationMs: 500 },
        },
        {
          id: "p2",
          trackId: "v1",
          label: "Part 2",
          kind: "footage" as const,
          startMs: 3300,
          endMs: defective.durationMs,
          effects: [{ name: "freeze_frame", category: "speed" as const, params: { enabled: false, durationMs: 0 } }],
        },
      ],
    };
    expect(fixes(defective, reference, disabledEffectsTimeline)).toContain("mid_shot_freeze");

    const disabledFlashTimeline = {
      version: 1,
      fps: 30,
      durationMs: defective.durationMs,
      tracks: [{ id: "v1", code: "V1", name: "Main", kind: "video" as const }],
      clips: [
        {
          id: "p1",
          trackId: "v1",
          label: "Part 1",
          kind: "footage" as const,
          startMs: 0,
          endMs: 3600,
          effects: [
            { name: "dip_to_black", category: "transition" as const, params: { enabled: false, durationMs: 0 } },
          ],
        },
        {
          id: "p2",
          trackId: "v1",
          label: "Part 2",
          kind: "footage" as const,
          startMs: 3600,
          endMs: defective.durationMs,
        },
      ],
    };
    expect(fixes(defective, reference, disabledFlashTimeline)).toContain("black_flash");

    // Zero-duration kinetic clips on micro-flash shots cannot mask real micro-flash cuts.
    const microFlash = calmEdit({
      shots: [
        ...calmEdit().shots.slice(0, 1),
        {
          startMs: 4400,
          endMs: 4800,
          durationMs: 400,
          signature: calmEdit().shots[1]?.signature ?? "",
          group: 2,
          aRoll: false,
          flat: false,
          meanLuma: 90,
        },
        ...calmEdit().shots.slice(1),
      ],
    });
    const zeroKineticTimeline = {
      version: 1,
      fps: 30,
      durationMs: microFlash.durationMs,
      tracks: [{ id: "v1", code: "V1", name: "Main", kind: "video" as const }],
      clips: [
        {
          id: "main",
          trackId: "v1",
          label: "Main",
          kind: "footage" as const,
          startMs: 0,
          endMs: microFlash.durationMs,
        },
        {
          id: "zero-beat",
          trackId: "v1",
          label: "Zero beat",
          kind: "motion" as const,
          startMs: 4600,
          endMs: 4600,
          kineticBeat: true,
        },
      ],
    };
    expect(fixes(microFlash, reference, zeroKineticTimeline)).toContain("micro_flash_cut");

    // Hidden/muted 100 ms B-roll clips on a clean edit do not trigger false micro-flash rejection.
    const hiddenBrollTimeline = {
      version: 1 as const,
      fps: 30,
      durationMs: calmEdit().durationMs,
      tracks: [
        { id: "v1", code: "V1", name: "Main", kind: "video" as const },
        { id: "v2", code: "V2", name: "Disabled", kind: "video" as const, hidden: true },
        { id: "v3", code: "V3", name: "Muted", kind: "video" as const, muted: true },
      ],
      clips: [
        {
          id: "main",
          trackId: "v1",
          label: "Main",
          kind: "footage" as const,
          startMs: 0,
          endMs: calmEdit().durationMs,
        },
        { id: "hid", trackId: "v2", label: "Hidden insert", kind: "broll" as const, startMs: 2000, endMs: 2100 },
        { id: "mut", trackId: "v3", label: "Muted insert", kind: "broll" as const, startMs: 4000, endMs: 4100 },
      ],
    };
    const hiddenCheck = checkVideoEdit({ measure: calmEdit(), reference, timeline: hiddenBrollTimeline });
    expect(hiddenCheck.passed).toBe(true);
    expect(hiddenCheck.score).toBe(100);

    // Truncated 606s MP4 (container duration 606_000 ms, measured 600_000 ms) accepts 606s timeline, rejects 1200s!
    const truncated606s = {
      ...calmEdit(),
      coverage: "partial" as const,
      gaps: ["truncated" as const],
      durationMs: 600_000,
      container: { format: "mp4", sizeBytes: 1000, bitRate: 1000, durationMs: 606_000 },
    };
    expect(fixes(truncated606s, reference, valid606Timeline)).not.toContain("timeline_integrity");
    const overlong1200Timeline = {
      ...valid606Timeline,
      durationMs: 1_200_000,
      clips: [{ id: "c1", trackId: "v1", label: "1200s", kind: "footage" as const, startMs: 0, endMs: 1_200_000 }],
    };
    expect(fixes(truncated606s, reference, overlong1200Timeline)).toContain("timeline_integrity");

    // Timed-out reference with zero decoded frames is rejected and never cached in the database.
    const timedOutDeps = reviewDeps(async () => ({
      ...calm(),
      coverage: "partial",
      gaps: ["timeout", "picture_unmeasured"],
      durationMs: 7000,
      picture: {
        codec: "h264",
        width: 1080,
        height: 1920,
        fps: 30,
        variableFrameRate: false,
        pixelFormat: "yuv420p",
        durationMs: 7000,
        frames: 0,
        grid: { width: 108, height: 192 },
      },
    }));
    const badRefArt = await uploadDefective("timed-out-ref.mp4");
    await expect(analyzeReferenceVideo(timedOutDeps, ctx(), { artifactId: badRefArt.id })).rejects.toThrow(
      "couldn't be measured completely",
    );
    const cachedRows = await f.db
      .select()
      .from(schema.videoReferenceBlueprints)
      .where(eq(schema.videoReferenceBlueprints.artifactId, badRefArt.id));
    expect(cachedRows).toHaveLength(0);
  });

  test("Round 5 regressions: string effect params, full-length kineticBeat wrapper, and A-B-A repeated source intervals", async () => {
    f = await setup();
    const reference = buildReferenceBlueprint(calm());
    const defective = calmEdit({
      flashes: [{ kind: "black", startMs: 3000, endMs: 3600, frames: 18 }],
      freezes: [{ startMs: 6000, endMs: 7800, durationMs: 1800, midShot: true }],
    });
    const deps = reviewDeps(async () => defective);
    const art = await createFileArtifact(
      f.artifactDeps,
      { type: "agent", agentId: f.agent.id, channelId: f.general.id },
      f.org.id,
      {
        title: "r5-string-params.mp4",
        name: "r5-string-params.mp4",
        bytes: new TextEncoder().encode("video-bytes"),
        contentType: "video/mp4",
        channelId: f.general.id,
      },
    );

    // 1. String parameter encodings ("0", "false", "off", "0ms", "30000", bypass: "on", speed: "1") cannot bypass flash/freeze checks.
    for (const badParams of [
      { durationMs: "0" },
      { durationMs: "0ms" },
      { durationMs: "30000" },
      { enabled: "false" },
      { enabled: "off" },
      { active: "0" },
      { disabled: "true" },
      { bypass: "on" },
      { opacity: "0" },
    ]) {
      const tl = {
        version: 1 as const,
        fps: 30,
        durationMs: defective.durationMs,
        tracks: [{ id: "v1", code: "V1", name: "Main", kind: "video" as const }],
        clips: [
          {
            id: "c1",
            trackId: "v1",
            label: "Dip clip",
            kind: "footage" as const,
            startMs: 0,
            endMs: 3600,
            effects: [{ name: "dip_to_black", category: "transition" as const, params: badParams }],
          },
          {
            id: "c2",
            trackId: "v1",
            label: "Freeze clip",
            kind: "footage" as const,
            startMs: 3600,
            endMs: defective.durationMs,
            effects: [{ name: "freeze_frame", category: "speed" as const, params: badParams }],
          },
        ],
      };
      expect(fixes(defective, reference, tl)).toEqual(["black_flash", "mid_shot_freeze"]);
      await expect(
        sendForReview(deps, ctx(), { artifactId: art.id, title: "R5 string params", timeline: tl }),
      ).rejects.toThrow("black_flash");
    }

    const freezeSpeedStringTl = {
      version: 1 as const,
      fps: 30,
      durationMs: defective.durationMs,
      tracks: [{ id: "v1", code: "V1", name: "Main", kind: "video" as const }],
      clips: [
        {
          id: "c1",
          trackId: "v1",
          label: "Dip clip",
          kind: "footage" as const,
          startMs: 0,
          endMs: 3600,
          transitionOut: { type: "dip_to_black", durationMs: 600 },
        },
        {
          id: "c2",
          trackId: "v1",
          label: "Normal speed freeze lie",
          kind: "footage" as const,
          startMs: 3600,
          endMs: defective.durationMs,
          effects: [{ name: "freeze_frame", category: "speed" as const, params: { speed: "1" } }],
        },
      ],
    };
    expect(fixes(defective, reference, freezeSpeedStringTl)).toEqual(["mid_shot_freeze"]);

    // 2. A full-length wrapper clip with kineticBeat: true cannot conceal measured micro-flash cuts.
    const microFlash = calmEdit({
      shots: [
        ...calmEdit().shots.slice(0, 1),
        {
          startMs: 4400,
          endMs: 4800,
          durationMs: 400,
          signature: calmEdit().shots[1]?.signature ?? "",
          group: 2,
          aRoll: false,
          flat: false,
          meanLuma: 90,
        },
        ...calmEdit().shots.slice(1),
      ],
    });
    const fullWrapperKineticTl = {
      version: 1 as const,
      fps: 30,
      durationMs: microFlash.durationMs,
      tracks: [{ id: "v1", code: "V1", name: "Main", kind: "video" as const }],
      clips: [
        {
          id: "wrapper",
          trackId: "v1",
          label: "Whole edit kinetic lie",
          kind: "footage" as const,
          startMs: 0,
          endMs: microFlash.durationMs,
          kineticBeat: true,
        },
      ],
    };
    expect(fixes(microFlash, reference, fullWrapperKineticTl)).toContain("micro_flash_cut");

    // 3. Non-adjacent A-B-A repeated source intervals fail duplicate_broll_reuse, while disjoint intervals pass.
    const clean = calmEdit();
    const abaSourceTl = {
      version: 1 as const,
      fps: 30,
      durationMs: clean.durationMs,
      tracks: [{ id: "v1", code: "V1", name: "Main", kind: "video" as const }],
      clips: [
        {
          id: "b1",
          trackId: "v1",
          label: "Insert A1",
          kind: "broll" as const,
          shotRole: "broll" as const,
          sourceAssetId: "shared-broll",
          sourceInMs: 0,
          sourceOutMs: 2000,
          startMs: 1000,
          endMs: 3000,
        },
        {
          id: "b2",
          trackId: "v1",
          label: "Insert B",
          kind: "broll" as const,
          shotRole: "broll" as const,
          sourceAssetId: "shared-broll",
          sourceInMs: 4000,
          sourceOutMs: 6000,
          startMs: 4000,
          endMs: 6000,
        },
        {
          id: "b3",
          trackId: "v1",
          label: "Insert A2",
          kind: "broll" as const,
          shotRole: "broll" as const,
          sourceAssetId: "shared-broll",
          sourceInMs: 0,
          sourceOutMs: 2000,
          startMs: 7000,
          endMs: 9000,
        },
      ],
    };
    expect(fixes(clean, reference, abaSourceTl)).toContain("duplicate_broll_reuse");

    const disjointSourceTl = {
      ...abaSourceTl,
      clips: abaSourceTl.clips.slice(0, 2),
    };
    expect(fixes(clean, reference, disjointSourceTl)).not.toContain("duplicate_broll_reuse");
  });

  test("Round 6 regressions: negative freeze speeds, non-finite bools, percentage durations, durationSeconds:0, and whitespace sourceAssetId", async () => {
    f = await setup();
    const reference = buildReferenceBlueprint(calm());
    const defective = calmEdit({
      flashes: [{ kind: "black", startMs: 3000, endMs: 3600, frames: 18 }],
      freezes: [{ startMs: 6000, endMs: 7800, durationMs: 1800, midShot: true }],
    });
    const deps = reviewDeps(async () => defective);
    const art = await createFileArtifact(
      f.artifactDeps,
      { type: "agent", agentId: f.agent.id, channelId: f.general.id },
      f.org.id,
      {
        title: "r6-regressions.mp4",
        name: "r6-regressions.mp4",
        bytes: new TextEncoder().encode("video-bytes"),
        contentType: "video/mp4",
        channelId: f.general.id,
      },
    );

    for (const freezeParams of [
      { speed: "-1" },
      { rate: "-100%" },
      { playbackRate: "-0.5" },
      { speed: "100%" },
      { durationSeconds: 0 },
      { duration_seconds: "0" },
      { enabled: "1e999" },
      { durationMs: "600%" },
      { duration: "1800%" },
      { frames: 0 },
    ]) {
      const tl = {
        version: 1 as const,
        fps: 30,
        durationMs: defective.durationMs,
        tracks: [{ id: "v1", code: "V1", name: "Main", kind: "video" as const }],
        clips: [
          {
            id: "c1",
            trackId: "v1",
            label: "Dip clip",
            kind: "footage" as const,
            startMs: 0,
            endMs: 3600,
            transitionOut: { type: "dip_to_black", durationMs: 600 },
          },
          {
            id: "c2",
            trackId: "v1",
            label: "Adversarial freeze",
            kind: "footage" as const,
            startMs: 3600,
            endMs: defective.durationMs,
            effects: [{ name: "freeze_frame", category: "speed" as const, params: freezeParams }],
          },
        ],
      };
      expect(fixes(defective, reference, tl)).toEqual(["mid_shot_freeze"]);
      await expect(
        sendForReview(deps, ctx(), { artifactId: art.id, title: "R6 freeze", timeline: tl }),
      ).rejects.toThrow("mid_shot_freeze");
    }

    for (const flashParams of [{ durationSeconds: 0 }, { enabled: "1e999" }, { durationMs: "600%" }, { frames: 0 }]) {
      const tl = {
        version: 1 as const,
        fps: 30,
        durationMs: defective.durationMs,
        tracks: [{ id: "v1", code: "V1", name: "Main", kind: "video" as const }],
        clips: [
          {
            id: "c1",
            trackId: "v1",
            label: "Adversarial flash",
            kind: "footage" as const,
            startMs: 0,
            endMs: 3600,
            effects: [{ name: "dip_to_black", category: "transition" as const, params: flashParams }],
          },
          {
            id: "c2",
            trackId: "v1",
            label: "Hold clip",
            kind: "footage" as const,
            startMs: 3600,
            endMs: defective.durationMs,
            effects: [{ name: "freeze_frame", category: "speed" as const }],
          },
        ],
      };
      expect(fixes(defective, reference, tl)).toEqual(["black_flash"]);
    }

    // Whitespace sourceAssetId must fall back to clip.label and still reject A-B-A reuse.
    const clean = calmEdit();
    const whitespaceSourceTl = {
      version: 1 as const,
      fps: 30,
      durationMs: clean.durationMs,
      tracks: [{ id: "v1", code: "V1", name: "Main", kind: "video" as const }],
      clips: [
        {
          id: "b1",
          trackId: "v1",
          label: "Same Insert Clip",
          kind: "broll" as const,
          shotRole: "broll" as const,
          sourceAssetId: " ",
          sourceInMs: 0,
          sourceOutMs: 2000,
          startMs: 1000,
          endMs: 3000,
        },
        {
          id: "b2",
          trackId: "v1",
          label: "Same Insert Clip",
          kind: "broll" as const,
          shotRole: "broll" as const,
          sourceAssetId: " ",
          sourceInMs: 4000,
          sourceOutMs: 6000,
          startMs: 4000,
          endMs: 6000,
        },
        {
          id: "b3",
          trackId: "v1",
          label: "Same Insert Clip",
          kind: "broll" as const,
          shotRole: "broll" as const,
          sourceAssetId: " ",
          sourceInMs: 0,
          sourceOutMs: 2000,
          startMs: 7000,
          endMs: 9000,
        },
      ],
    };
    expect(fixes(clean, reference, whitespaceSourceTl)).toContain("duplicate_broll_reuse");
  });

  test("buildReferenceBlueprint preserves frameByFrame, lettering, and motionBlur metrics and emits rules", () => {
    const refMeasure = calmEdit({
      frameByFrame: {
        totalFrames: 935,
        pairsAnalyzed: 934,
        nativeFpsRational: "24000/1001",
        captionSampleEvery: 1,
        deep: true,
      },
      letteringEvents: [
        {
          id: "lettering_01",
          startFrame: 12,
          settledFrame: 17,
          exitFrame: 42,
          endFrame: 46,
          startMs: 500,
          endMs: 1918,
          entryFrames: 5,
          holdFrames: 26,
          exitFrames: 3,
          region: "middle",
          peakTextFrac: 0.42,
          minContrast: 6.2,
        },
      ],
      motionBlurEvents: [
        {
          startFrame: 140,
          endFrame: 148,
          startMs: 5839,
          endMs: 6172,
          peakFrame: 144,
          peakMs: 6006,
          direction: "horizontal",
          sharpnessDrop: 0.31,
          peakMad: 18.5,
          estimatedBlurPx: 9.2,
          estimatedShutter: 0.45,
          confidence: 0.74,
          nearCut: true,
        },
      ],
    });
    const bp = buildReferenceBlueprint(refMeasure);
    expect(bp.frameByFrame).toMatchObject({ totalFrames: 935, pairsAnalyzed: 934, nativeFpsRational: "24000/1001" });
    expect(bp.lettering).toMatchObject({
      events: 1,
      primaryRegion: "middle",
      medianEntryFrames: 5,
      medianHoldFrames: 26,
    });
    expect(bp.motionBlur).toMatchObject({
      events: 1,
      nearCutEvents: 1,
      dominantDirection: "horizontal",
      medianEstimatedShutter: 0.45,
    });
    expect(bp.rules.some((r) => r.includes("935 frames decoded") && r.includes("24000/1001"))).toBe(true);
    expect(bp.rules.some((r) => r.includes("Lettering: 1 measured event"))).toBe(true);
    expect(bp.rules.some((r) => r.includes("Motion blur: 1 measured burst"))).toBe(true);
  });

  test("same-shot ABA oscillation and tight spacing still fail on one setup while distinct B-roll setups across cuts do not", () => {
    const refMeasure = render(
      [
        [3000, 0],
        [2000, 1],
        [3000, 0],
        [2000, 2],
        [10_000, 0],
      ],
      {
        camera: [punch(1000, 1.18), punch(2500, 1.18), punch(11_000, 1.18)],
      },
    );
    const dynamicRef = buildReferenceBlueprint(refMeasure);
    expect(dynamicRef.style).toBe("dynamic");
    expect(dynamicRef.camera.allowAlternatingZoom).toBe(false);

    // Distinct setups (group 0 -> group 1 -> group 2 -> group 3) separated by hard cuts do not false-fail ABA/spacing.
    const distinctSetupsEdit = render(
      [
        [4000, 0],
        [1000, 1],
        [2000, 2],
        [2000, 3],
        [6000, 0],
      ],
      {
        camera: [punch(2500, 1.15), reset(4200, 1.15), punch(5100, 1.15)],
      },
    );
    expect(fixes(distinctSetupsEdit, dynamicRef)).toEqual([]);

    // Same setup (group 0 across a jump-cut insert) bouncing in-out-in STILL fails aba_zoom_oscillation;
    // tight spacing on the same setup STILL fails unmotivated_punch_in.
    const sameSetupBounce = render(
      [
        [4000, 0],
        [1500, 1],
        [4000, 0],
        [5000, 0],
      ],
      {
        camera: [punch(2000, 1.15), reset(6000, 1.15), punch(7500, 1.15)],
      },
    );
    expect(fixes(sameSetupBounce, dynamicRef)).toContain("aba_zoom_oscillation");

    const sameSetupTight = render([[12_000, 0]], {
      camera: [punch(2000, 1.12), punch(2800, 1.12)],
    });
    expect(fixes(sameSetupTight, dynamicRef)).toContain("unmotivated_punch_in");

    // Global steady limit (maxPunchesPerMin === 0) and rate cap still apply across all setups.
    const steadyRef = buildReferenceBlueprint(calm());
    expect(fixes(distinctSetupsEdit, steadyRef)).toContain("unmotivated_punch_in");
  });

  test("Round 7 regressions: invalidates old blueprint/analyzer versions, catches interleaved B-roll ABA, isolated oversized resets, and explicit low contrast with hasScrim", async () => {
    f = await setup();
    const { measurer, asked } = fakeMeasurer(MEASURES);
    const deps = reviewDeps(measurer);
    const refArt = await upload("calm reference", "ref-v3.mp4");
    const [ver] = await f.db
      .select({ sha256: schema.artifactVersions.sha256 })
      .from(schema.artifactVersions)
      .where(eq(schema.artifactVersions.artifactId, refArt.id));

    // 1. Pre-seed stale video-analysis/2 / blueprint v2 rows with an arbitrary stale `kinetic` policy: neither is reused.
    const staleKinetic = buildReferenceBlueprint(
      render([[2000, 0]], {
        cutsMs: [],
      }),
    );
    const mixedColStaleId = crypto.randomUUID();
    const mixedJsonStaleId = crypto.randomUUID();
    const stringVerStaleId = crypto.randomUUID();
    await f.db.insert(schema.videoReferenceBlueprints).values([
      {
        orgId: f.org.id,
        artifactId: refArt.id,
        artifactVersion: 1,
        sha256: ver?.sha256 as string,
        analyzerVersion: "video-analysis/2",
        coverage: "full",
        channelId: f.general.id,
        blueprint: { ...staleKinetic, version: 2, analyzerVersion: "video-analysis/2", style: "kinetic" } as never,
      },
      {
        orgId: f.org.id,
        artifactId: refArt.id,
        artifactVersion: 1,
        sha256: ver?.sha256 as string,
        analyzerVersion: VIDEO_ANALYZER_VERSION,
        coverage: "full",
        threadId: crypto.randomUUID(),
        blueprint: { ...staleKinetic, version: 2, style: "kinetic" } as never,
      },
      {
        id: mixedColStaleId,
        orgId: f.org.id,
        artifactId: refArt.id,
        artifactVersion: 1,
        sha256: ver?.sha256 as string,
        analyzerVersion: "video-analysis/2",
        coverage: "full",
        threadId: crypto.randomUUID(),
        blueprint: {
          ...staleKinetic,
          version: REFERENCE_BLUEPRINT_VERSION,
          analyzerVersion: "video-analysis/2",
          style: "kinetic",
        } as never,
      },
      {
        id: mixedJsonStaleId,
        orgId: f.org.id,
        artifactId: refArt.id,
        artifactVersion: 1,
        sha256: ver?.sha256 as string,
        analyzerVersion: VIDEO_ANALYZER_VERSION,
        coverage: "full",
        threadId: crypto.randomUUID(),
        blueprint: {
          ...staleKinetic,
          version: REFERENCE_BLUEPRINT_VERSION,
          analyzerVersion: "video-analysis/2",
          style: "kinetic",
        } as never,
      },
      {
        id: stringVerStaleId,
        orgId: f.org.id,
        artifactId: refArt.id,
        artifactVersion: 1,
        sha256: ver?.sha256 as string,
        analyzerVersion: VIDEO_ANALYZER_VERSION,
        coverage: "full",
        threadId: crypto.randomUUID(),
        blueprint: {
          ...staleKinetic,
          version: String(REFERENCE_BLUEPRINT_VERSION),
          analyzerVersion: VIDEO_ANALYZER_VERSION,
          style: "kinetic",
        } as never,
      },
    ]);

    await expect(resolveVideoReference(f.db, ctx(), { referenceId: mixedColStaleId })).rejects.toThrow(/measure it/i);
    await expect(resolveVideoReference(f.db, ctx(), { referenceId: mixedJsonStaleId })).rejects.toThrow(/measure it/i);
    await expect(resolveVideoReference(f.db, ctx(), { referenceId: stringVerStaleId })).rejects.toThrow(/measure it/i);
    expect(await resolveVideoReference(f.db, ctx(), {})).toBeNull();

    const analyzed = await analyzeReferenceVideo(deps, ctx(), { artifactId: refArt.id });
    expect(analyzed.cached).toBe(false);
    expect(asked).toHaveLength(1);
    expect(analyzed.reference.blueprint.version).toBe(REFERENCE_BLUEPRINT_VERSION);
    expect(analyzed.reference.blueprint.analyzerVersion).toBe(VIDEO_ANALYZER_VERSION);
    expect(analyzed.reference.blueprint.style).toBe("steady");

    // 2. Interleaved B-roll zoom on distinct setups cannot reset group 0's ABA oscillation run.
    const refDynamic = buildReferenceBlueprint(
      render(
        [
          [3000, 0],
          [2000, 1],
          [3000, 0],
          [2000, 2],
          [10_000, 0],
        ],
        { camera: [punch(1000, 1.18), punch(2500, 1.18), punch(11_000, 1.18)] },
      ),
    );
    expect(refDynamic.camera.allowAlternatingZoom).toBe(false);
    const interleavedAba = render(
      [
        [3000, 0],
        [2000, 1],
        [3000, 0],
        [2000, 2],
        [5000, 0],
      ],
      {
        camera: [
          punch(2000, 1.15),
          punch(3500, 1.15), // interleaved group 1 move
          reset(5500, 1.15), // back on group 0
          punch(10_500, 1.15), // punch again on group 0 -> ABA!
        ],
      },
    );
    expect(fixes(interleavedAba, refDynamic)).toContain("aba_zoom_oscillation");

    // 3. Isolated 1.65x reset exceeds maxScale ceiling, while paired reset after flagged punch isn't double-counted.
    const isolatedReset = render([[8000, 0]], { camera: [reset(2000, 1.65)] });
    expect(fixes(isolatedReset, refDynamic)).toEqual(["unmotivated_punch_in"]);

    // 4. Explicitly declared contrastRatio < 4.5 fails even when hasScrim is true.
    const lowContrastWithScrimTl = {
      version: 1 as const,
      fps: 30,
      durationMs: calmEdit().durationMs,
      tracks: [
        { id: "v1", code: "V1", name: "Main", kind: "video" as const },
        { id: "t1", code: "T1", name: "Text", kind: "text" as const },
      ],
      clips: [
        { id: "c1", trackId: "v1", label: "Main", kind: "footage" as const, startMs: 0, endMs: calmEdit().durationMs },
        {
          id: "cap1",
          trackId: "t1",
          label: "Low contrast",
          kind: "lettering" as const,
          startMs: 1000,
          endMs: 3000,
          text: { content: "Red on skin", contrastRatio: 1.5, hasScrim: true, safeZoneOk: true },
        },
      ],
    };
    expect(fixes(calmEdit(), refDynamic, lowContrastWithScrimTl)).toContain("low_caption_contrast");

    // 5. Slash-separated 3-line packing ("a / b / c") fails caption_unsafe_zone, while inline ratios (24/7, 16/9) stay 2 lines.
    const slashThreeLinesTl = {
      ...lowContrastWithScrimTl,
      clips: [
        { id: "c1", trackId: "v1", label: "Main", kind: "footage" as const, startMs: 0, endMs: calmEdit().durationMs },
        {
          id: "cap3",
          trackId: "t1",
          label: "Three lines",
          kind: "lettering" as const,
          startMs: 1000,
          endMs: 3000,
          text: {
            content: "seja assertiva, / seja estratégica / e com influência.",
            contrastRatio: 6,
            safeZoneOk: true,
          },
        },
      ],
    };
    expect(fixes(calmEdit(), refDynamic, slashThreeLinesTl)).toContain("caption_unsafe_zone");
    const inlineRatioTwoLinesTl = {
      ...slashThreeLinesTl,
      clips: [
        { id: "c1", trackId: "v1", label: "Main", kind: "footage" as const, startMs: 0, endMs: calmEdit().durationMs },
        {
          id: "cap2",
          trackId: "t1",
          label: "Two lines",
          kind: "lettering" as const,
          startMs: 1000,
          endMs: 3000,
          text: { content: "Suporte 24/7 em 16/9\ncom legenda limpa", contrastRatio: 6, safeZoneOk: true },
        },
      ],
    };
    expect(fixes(calmEdit(), refDynamic, inlineRatioTwoLinesTl)).not.toContain("caption_unsafe_zone");

    // 6. Cross-group oversized B-roll punch (group 1 @ 3500ms) never suppresses an unrelated talking-head reset (group 0 @ 5000ms).
    const crossGroupReset = render(
      [
        [3000, 0],
        [1500, 1],
        [4000, 0],
      ],
      { camera: [punch(3500, 1.5), reset(5000, 1.5)] },
    );
    const crossGroupRes = checkVideoEdit({ measure: crossGroupReset, reference: refDynamic });
    const crossPunchFixes = crossGroupRes.findings.filter(
      (x) => x.level === "fix" && x.code === "unmotivated_punch_in",
    );
    expect(crossPunchFixes).toHaveLength(2);
    expect(crossPunchFixes.map((x) => x.atMs)).toEqual([3500, 5000]);
  });

  test("caption_grid_jitter rejects horizontal pixel-chasing, passes locked centered grid, and flags static_lettering look", () => {
    const measure = calmEdit();
    const mkTl = (anchors: number[], animated?: boolean) =>
      parseVideoTimeline({
        version: 1,
        fps: 30,
        durationMs: measure.durationMs,
        renderEngine: "compositor",
        tracks: [
          { id: "v1", code: "V1", name: "Main", kind: "video" },
          { id: "t1", code: "T1", name: "Text", kind: "text" },
        ],
        clips: [
          { id: "c1", trackId: "v1", label: "Main", kind: "footage", startMs: 0, endMs: measure.durationMs },
          ...anchors.map((anchorX, i) => ({
            id: `cap-${i}`,
            trackId: "t1",
            label: `Cap ${i}`,
            kind: "lettering" as const,
            startMs: 500 + i * 2500,
            endMs: 2500 + i * 2500,
            text: {
              content: `Frase ${i + 1}`,
              alignX: anchorX === 0.5 ? ("center" as const) : ("left" as const),
              anchorX,
              animated,
              contrastRatio: 6,
              safeZoneOk: true,
            },
          })),
        ],
      });

    const jitter = checkVideoEdit({ measure, timeline: mkTl([0.45, 0.08, 0.48, 0.15, 0.52], true) });
    expect(jitter.passed).toBe(false);
    expect(jitter.findings.filter((x) => x.level === "fix").map((x) => x.code)).toContain("caption_grid_jitter");

    const locked = checkVideoEdit({ measure, timeline: mkTl([0.5, 0.5, 0.5, 0.5], true) });
    expect(locked.passed).toBe(true);
    expect(locked.findings).toEqual([]);

    const staticLooks = checkVideoEdit({ measure, timeline: mkTl([0.5, 0.5, 0.5, 0.5], false) });
    expect(staticLooks.passed).toBe(true);
    expect(staticLooks.findings.filter((x) => x.level === "look").map((x) => x.code)).toContain("static_lettering");
  });

  test("resolves skillSlug templates, waives declared kinetic whip transitions across cuts while keeping steady/ABA strict, and flags monotonous_lettering", () => {
    const kineticMeasure = render(
      [
        [2000, 0],
        [1133, 1],
        [6267, 0],
        [1867, 2],
        [2733, 3],
      ],
      {
        cutsMs: [2000, 3133, 9400, 11267],
        camera: [punch(2000, 1.24), reset(3133, 1.24), punch(9400, 1.24), punch(11267, 1.24)],
      },
    );
    const whipTimeline = parseVideoTimeline({
      version: 1,
      fps: 30,
      durationMs: kineticMeasure.durationMs,
      templateId: "motion-premium-kinetic-type",
      renderEngine: "compositor",
      tracks: [
        { id: "v1", code: "V1", name: "Picture", kind: "video" },
        { id: "t1", code: "T1", name: "Lettering", kind: "text" },
      ],
      clips: [
        {
          id: "a1",
          trackId: "v1",
          label: "A-roll 1",
          kind: "footage",
          shotRole: "aroll",
          startMs: 0,
          endMs: 2000,
          transitionOut: { type: "whip", durationMs: 200 },
        },
        {
          id: "k1",
          trackId: "v1",
          label: "Machado kinetic stage",
          kind: "motion",
          shotRole: "title",
          startMs: 2000,
          endMs: 3133,
          transitionIn: { type: "whip", durationMs: 200 },
          transitionOut: { type: "whip", durationMs: 200 },
        },
        {
          id: "a2",
          trackId: "v1",
          label: "A-roll 2",
          kind: "footage",
          shotRole: "aroll",
          startMs: 3133,
          endMs: 9400,
          transitionIn: { type: "whip", durationMs: 200 },
          transitionOut: { type: "whip", durationMs: 200 },
        },
        {
          id: "k2",
          trackId: "v1",
          label: "Trabalhava stage",
          kind: "motion",
          shotRole: "title",
          startMs: 9400,
          endMs: 11267,
          transitionIn: { type: "whip", durationMs: 200 },
          transitionOut: { type: "whip", durationMs: 200 },
        },
        {
          id: "k3",
          trackId: "v1",
          label: "Produzia stage",
          kind: "motion",
          shotRole: "title",
          startMs: 11267,
          endMs: 14000,
          transitionIn: { type: "whip", durationMs: 200 },
        },
        ...[0, 1, 2, 3, 4, 5].map((i) => ({
          id: `txt-${i}`,
          trackId: "t1",
          label: `Word ${i}`,
          kind: "lettering" as const,
          startMs: 200 + i * 1800,
          endMs: 1800 + i * 1800,
          text: {
            content: `Linha ${i + 1}`,
            alignX: "center" as const,
            anchorX: 0.5,
            animated: true,
            entryMotion: ["pop_bottom", "slide_left", "slide_right", "zoom_z_dof"][i % 4],
            contrastRatio: 6,
            safeZoneOk: true,
          },
        })),
      ],
    });

    const passKinetic = checkVideoEdit({ measure: kineticMeasure, timeline: whipTimeline });
    expect(passKinetic.policy.source).toBe("template");
    expect(passKinetic.policy.maxPunchesPerMin).toBe(6);
    expect(passKinetic.passed).toBe(true);
    expect(passKinetic.findings.filter((x) => x.code === "monotonous_lettering")).toEqual([]);

    const steadyRef = buildReferenceBlueprint(calm());
    const rejectSteady = checkVideoEdit({ measure: kineticMeasure, reference: steadyRef, timeline: whipTimeline });
    expect(rejectSteady.passed).toBe(false);
    expect(rejectSteady.findings.filter((x) => x.level === "fix").map((x) => x.code)).toContain("unmotivated_punch_in");

    const abaSingleShot = render([[12000, 0]], {
      camera: [punch(2000, 1.15), reset(4000, 1.15), punch(6000, 1.15)],
    });
    const abaRes = checkVideoEdit({ measure: abaSingleShot, templateId: "motion-premium-kinetic-type" });
    expect(abaRes.passed).toBe(false);
    expect(abaRes.findings.filter((x) => x.level === "fix").map((x) => x.code)).toContain("aba_zoom_oscillation");

    const monotonousTl = parseVideoTimeline({
      ...whipTimeline,
      clips: whipTimeline.clips.map((c) =>
        c.kind === "lettering" && c.text ? { ...c, text: { ...c.text, entryMotion: "pop_bottom" } } : c,
      ),
    });
    const monoRes = checkVideoEdit({ measure: kineticMeasure, timeline: monotonousTl });
    expect(monoRes.passed).toBe(true);
    expect(monoRes.findings.filter((x) => x.level === "look").map((x) => x.code)).toContain("monotonous_lettering");
  });

  test("brollQuality enforces upscale, 1.0x speed, audio hygiene, framing, visual proof, and color grade integration", () => {
    const baseMeasure = render([
      [3000, 0],
      [2400, 1],
      [3000, 0],
      [2400, 2],
      [3000, 0],
      [2400, 3],
    ]);
    const mkBrollClip = (id: string, startMs: number, endMs: number, over: Record<string, unknown> = {}) => ({
      id,
      trackId: "v1",
      label: `B-roll ${id}`,
      kind: "broll" as const,
      shotRole: "broll" as const,
      startMs,
      endMs,
      ...over,
    });
    const baseTracks = [
      { id: "v1", code: "V1", name: "Picture", kind: "video" as const },
      { id: "a1", code: "A1", name: "Voice", kind: "audio" as const },
    ];
    const cleanVoice = {
      id: "vox",
      trackId: "a1",
      label: "Speaker voice",
      kind: "voice" as const,
      shotRole: "voice" as const,
      startMs: 0,
      endMs: baseMeasure.durationMs,
    };

    // 1. Clean graded B-roll with curated fonts passes cleanly with 100/100 and zero findings.
    const cleanBrollTl = parseVideoTimeline({
      version: 1,
      fps: 30,
      durationMs: baseMeasure.durationMs,
      renderEngine: "compositor",
      tracks: baseTracks,
      clips: [
        { id: "ar1", trackId: "v1", label: "A-roll 1", kind: "footage", shotRole: "aroll", startMs: 0, endMs: 3000 },
        mkBrollClip("b1", 3000, 5400, {
          sourceAssetId: "stock-1",
          sourceInMs: 0,
          sourceOutMs: 2400,
          broll: {
            proves: "speaker chopping firewood at dawn",
            sourceKind: "stock",
            colorMatched: true,
            framingChecked: true,
            upscaleFactor: 1.15,
            integration: "3d_dof_drift",
            audioCleaned: true,
          },
          audio: { gainDb: -26 },
        }),
        { id: "ar2", trackId: "v1", label: "A-roll 2", kind: "footage", shotRole: "aroll", startMs: 5400, endMs: 8400 },
        mkBrollClip("b2", 8400, 10800, {
          sourceAssetId: "stock-2",
          sourceInMs: 500,
          sourceOutMs: 2900,
          broll: {
            proves: "closeup blade sharpening",
            sourceKind: "stock",
            colorMatched: true,
            framingChecked: true,
            upscaleFactor: 1.0,
            integration: "j_cut",
            audioCleaned: true,
          },
        }),
        {
          id: "ar3",
          trackId: "v1",
          label: "A-roll 3",
          kind: "footage",
          shotRole: "aroll",
          startMs: 10800,
          endMs: 13800,
        },
        mkBrollClip("b3", 13800, 16200, {
          sourceAssetId: "client-1",
          sourceInMs: 0,
          sourceOutMs: 2400,
          broll: {
            proves: "finished stacked oak logs",
            sourceKind: "client",
            colorMatched: true,
            framingChecked: true,
            upscaleFactor: 1.25,
            integration: "slow_push",
            audioCleaned: true,
          },
        }),
        cleanVoice,
      ],
    });
    expect(checkVideoEdit({ measure: baseMeasure, timeline: cleanBrollTl })).toMatchObject({
      passed: true,
      score: 100,
      findings: [],
    });

    // 2. Over-upscaled, framing unchecked, blank proves, slow-mo stretched (speedRamp + sourceOut), ungraded & audio clash all fail as fix.
    const badBrollTl = parseVideoTimeline({
      version: 1,
      fps: 30,
      durationMs: baseMeasure.durationMs,
      renderEngine: "compositor",
      tracks: baseTracks,
      clips: [
        { id: "ar1", trackId: "v1", label: "A-roll 1", kind: "footage", shotRole: "aroll", startMs: 0, endMs: 3000 },
        mkBrollClip("b1", 3000, 5400, {
          sourceAssetId: "stock-1",
          sourceInMs: 0,
          sourceOutMs: 1000,
          speedRamp: { points: [{ offsetMs: 0, speed: 0.42, easing: "smooth" }] },
          broll: {
            proves: "  ",
            sourceKind: "stock",
            colorMatched: false,
            framingChecked: false,
            upscaleFactor: 1.85,
            audioCleaned: false,
          },
          audio: { gainDb: -8 },
        }),
        {
          id: "ar2",
          trackId: "v1",
          label: "A-roll 2",
          kind: "footage",
          shotRole: "aroll",
          startMs: 5400,
          endMs: 16200,
        },
        cleanVoice,
      ],
    });
    const badFixes = fixes(baseMeasure, null, badBrollTl);
    expect(badFixes).toContain("broll_over_upscaled");
    expect(badFixes).toContain("broll_speed_stretch");
    expect(badFixes).toContain("broll_grade_mismatch");
    expect(badFixes).toContain("broll_craft");
    expect(badFixes).toContain("broll_audio_clash");

    // 3. Ungraded raw B-roll with severe pixel luma jump (>= 95 vs A-roll) emits broll_grade_mismatch look, cleared once graded.
    const lumaJumpMeasure = render([
      [3000, 0],
      [2400, 1],
      [3000, 0],
    ]);
    if (lumaJumpMeasure.shots[1]) lumaJumpMeasure.shots[1].meanLuma = 215;
    const ungradedTl = parseVideoTimeline({
      version: 1,
      fps: 30,
      durationMs: lumaJumpMeasure.durationMs,
      tracks: baseTracks,
      clips: [
        { id: "ar1", trackId: "v1", label: "A-roll 1", kind: "footage", shotRole: "aroll", startMs: 0, endMs: 3000 },
        mkBrollClip("b1", 3000, 5400, { sourceAssetId: "bright-stock", sourceInMs: 0, sourceOutMs: 2400 }),
        { id: "ar2", trackId: "v1", label: "A-roll 2", kind: "footage", shotRole: "aroll", startMs: 5400, endMs: 8400 },
      ],
    });
    const lumaJumpRes = checkVideoEdit({ measure: lumaJumpMeasure, timeline: ungradedTl });
    expect(lumaJumpRes.passed).toBe(true);
    expect(lumaJumpRes.findings.filter((x) => x.level === "look").map((x) => x.code)).toContain("broll_grade_mismatch");

    const gradedTl = parseVideoTimeline({
      ...ungradedTl,
      clips: ungradedTl.clips.map((c) => (c.id === "b1" ? { ...c, broll: { colorMatched: true } } : c)),
    });
    expect(checkVideoEdit({ measure: lumaJumpMeasure, timeline: gradedTl }).findings).toEqual([]);

    // 4. Three raw unintegrated B-roll clips with renderEngine emit flat B-roll look.
    const flatBatchTl = parseVideoTimeline({
      version: 1,
      fps: 30,
      durationMs: baseMeasure.durationMs,
      renderEngine: "compositor",
      tracks: baseTracks,
      clips: [
        { id: "ar1", trackId: "v1", label: "A-roll 1", kind: "footage", shotRole: "aroll", startMs: 0, endMs: 3000 },
        mkBrollClip("b1", 3000, 5400, { sourceAssetId: "s1", sourceInMs: 0, sourceOutMs: 2400 }),
        { id: "ar2", trackId: "v1", label: "A-roll 2", kind: "footage", shotRole: "aroll", startMs: 5400, endMs: 8400 },
        mkBrollClip("b2", 8400, 10800, { sourceAssetId: "s2", sourceInMs: 0, sourceOutMs: 2400 }),
        {
          id: "ar3",
          trackId: "v1",
          label: "A-roll 3",
          kind: "footage",
          shotRole: "aroll",
          startMs: 10800,
          endMs: 13800,
        },
        mkBrollClip("b3", 13800, 16200, { sourceAssetId: "s3", sourceInMs: 0, sourceOutMs: 2400 }),
      ],
    });
    expect(
      checkVideoEdit({ measure: baseMeasure, timeline: flatBatchTl })
        .findings.filter((x) => x.level === "look")
        .map((x) => x.code),
    ).toContain("broll_craft");
  });

  test("antiHtmlAesthetic blocks cliché fonts, HTML/pill/SaaS cards, and linear easing on any job while allowing genuine screen recordings and curated studio typography", () => {
    const measure = calmEdit();
    const tracks = [
      { id: "v1", code: "V1", name: "Picture", kind: "video" as const },
      { id: "t1", code: "T1", name: "Text", kind: "text" as const },
    ];
    const baseClip = {
      id: "a1",
      trackId: "v1",
      label: "A-roll",
      kind: "footage" as const,
      startMs: 0,
      endMs: measure.durationMs,
    };

    // Cliché/OS fonts fail html_aesthetic.
    for (const clichéFont of ["Roboto", "Arial", "Liberation Sans", "system-ui"]) {
      const tl = parseVideoTimeline({
        version: 1,
        fps: 30,
        durationMs: measure.durationMs,
        tracks,
        clips: [
          baseClip,
          {
            id: "t1",
            trackId: "t1",
            label: "Line",
            kind: "lettering",
            startMs: 500,
            endMs: 2500,
            text: { content: "Corte limpo", font: clichéFont, contrastRatio: 6, safeZoneOk: true },
          },
        ],
      });
      expect(fixes(measure, null, tl)).toContain("html_aesthetic");
    }

    // HTML/SaaS/pill styles or labels and linear easing fail html_aesthetic.
    const htmlCardTl = parseVideoTimeline({
      version: 1,
      fps: 30,
      durationMs: measure.durationMs,
      styleName: "SaaS card HTML template",
      tracks,
      clips: [
        { ...baseClip, transitionIn: { type: "slide", durationMs: 300, easing: "linear" } },
        {
          id: "t1",
          trackId: "t1",
          label: "UI card",
          kind: "lettering",
          startMs: 500,
          endMs: 2500,
          text: {
            content: "Destaque",
            font: "Space Grotesk",
            style: "rounded_pill",
            contrastRatio: 6,
            safeZoneOk: true,
          },
        },
      ],
    });
    const htmlFixes = fixes(measure, null, htmlCardTl);
    expect(htmlFixes.filter((c) => c === "html_aesthetic").length).toBeGreaterThanOrEqual(3);

    // Genuine screen capture B-roll with curated typography and smooth easing passes cleanly.
    const screenMeasure = render([
      [3000, 0],
      [2500, 1],
      [4000, 0],
    ]);
    const validScreenTl = parseVideoTimeline({
      version: 1,
      fps: 30,
      durationMs: screenMeasure.durationMs,
      tracks,
      clips: [
        { id: "a1", trackId: "v1", label: "A-roll", kind: "footage", shotRole: "aroll", startMs: 0, endMs: 3000 },
        {
          id: "scr",
          trackId: "v1",
          label: "Web dashboard capture showing DOM metrics",
          kind: "broll",
          shotRole: "broll",
          startMs: 3000,
          endMs: 5500,
          sourceAssetId: "screen-rec-1",
          sourceInMs: 0,
          sourceOutMs: 2500,
          transitionIn: { type: "slide", durationMs: 250, easing: "smooth" },
          broll: {
            proves: "dashboard metrics updating live",
            sourceKind: "screen",
            colorMatched: true,
            framingChecked: true,
            upscaleFactor: 1.0,
            audioCleaned: true,
          },
        },
        { id: "a2", trackId: "v1", label: "A-roll 2", kind: "footage", shotRole: "aroll", startMs: 5500, endMs: 9500 },
        {
          id: "t1",
          trackId: "t1",
          label: "Hero",
          kind: "lettering",
          startMs: 500,
          endMs: 2500,
          text: {
            content: "Corte com precisao",
            font: "Instrument Serif",
            style: "editorial_serif_italic",
            contrastRatio: 7,
            safeZoneOk: true,
            animated: true,
          },
        },
      ],
    });
    expect(checkVideoEdit({ measure: screenMeasure, timeline: validScreenTl })).toMatchObject({
      passed: true,
      score: 100,
      findings: [],
    });

    // Canva/PowerPoint/ghost-watermark and bare Gradient-Ramp-only fullscreen stages fail html_aesthetic;
    // real motion-premium-kinetic-type finished stages (lit/ink/glow/grain/DOF) pass cleanly.
    const canvaStageTl = parseVideoTimeline({
      version: 1,
      fps: 30,
      durationMs: screenMeasure.durationMs,
      tracks,
      clips: [
        { id: "a1", trackId: "v1", label: "A-roll", kind: "footage", shotRole: "aroll", startMs: 0, endMs: 3000 },
        {
          id: "k-bad",
          trackId: "v1",
          label: "Palco laranja",
          kind: "3d",
          shotRole: "title",
          startMs: 3000,
          endMs: 5500,
          effects: [{ name: "Gradient Ramp", category: "color" }],
        },
        { id: "a2", trackId: "v1", label: "A-roll 2", kind: "footage", shotRole: "aroll", startMs: 5500, endMs: 9500 },
        {
          id: "t1",
          trackId: "t1",
          label: "Ghost watermark header",
          kind: "lettering",
          startMs: 3100,
          endMs: 4100,
          text: {
            content: "MACHADO",
            font: "Inter Display",
            style: "editorial",
            contrastRatio: 6,
            safeZoneOk: true,
            animated: true,
          },
        },
        {
          id: "t2",
          trackId: "t1",
          label: "Canva slide header",
          kind: "lettering",
          startMs: 4100,
          endMs: 5200,
          text: {
            content: "afiar o seu machado",
            font: "Inter Display",
            style: "flat_text",
            contrastRatio: 6,
            safeZoneOk: true,
            animated: true,
          },
        },
      ],
    });
    const canvaRes = checkVideoEdit({ measure: screenMeasure, timeline: canvaStageTl });
    expect(
      canvaRes.findings.filter((f) => f.level === "fix" && f.code === "html_aesthetic").length,
    ).toBeGreaterThanOrEqual(3);
    expect(canvaRes.findings.some((f) => f.code === "html_aesthetic" && f.message.includes("Fullscreen stage"))).toBe(
      true,
    );

    const finishedStageTl = parseVideoTimeline({
      version: 1,
      fps: 30,
      durationMs: screenMeasure.durationMs,
      tracks,
      clips: [
        { id: "a1", trackId: "v1", label: "A-roll", kind: "footage", shotRole: "aroll", startMs: 0, endMs: 3000 },
        {
          id: "k-good",
          trackId: "v1",
          label: "Palco kinetic preto e dourado",
          kind: "3d",
          shotRole: "title",
          startMs: 3000,
          endMs: 5500,
          effects: [
            { name: "Gradient Ramp", category: "color" },
            { name: "lit metallic glyph gradient", category: "3d" },
            { name: "Add Grain + Glow", category: "color" },
            { name: "Camera 3D DOF", category: "3d" },
          ],
        },
        { id: "a2", trackId: "v1", label: "A-roll 2", kind: "footage", shotRole: "aroll", startMs: 5500, endMs: 9500 },
        {
          id: "t1",
          trackId: "t1",
          label: "Titulo editorial",
          kind: "lettering",
          startMs: 3100,
          endMs: 5200,
          text: {
            content: "afiar o seu machado",
            font: "Inter + Playfair Display Italic",
            style: "kinetic_lit_editorial",
            contrastRatio: 8,
            safeZoneOk: true,
            animated: true,
          },
        },
      ],
    });
    expect(checkVideoEdit({ measure: screenMeasure, timeline: finishedStageTl })).toMatchObject({
      passed: true,
      score: 100,
      findings: [],
    });

    // Refined R37: heavy/stacked dropShadow + dark Multiply outerGlow fail html_aesthetic; micro dropShadow or light optical glow pass cleanly.
    const heavyShadowCases: {
      label: string;
      effects: { name: string; category: "color" | "3d"; params?: Record<string, string | number | boolean> }[];
    }[] = [
      {
        label: "Heavy numeric opacity dropShadow",
        effects: [{ name: "dropShadow", category: "color", params: { opacity: 35, size: 10, spread: 0 } }],
      },
      {
        label: "Heavy percent opacity + size + spread dropShadow",
        effects: [{ name: "dropShadow", category: "color", params: { opacity: "35%", size: 30, spread: 12 } }],
      },
      {
        label: "Dark Multiply outerGlow cloud",
        effects: [
          { name: "outerGlow", category: "3d", params: { color: "#0B0A09", blendMode: 3, size: 46, spread: 24 } },
        ],
      },
      {
        label: "Stacked subtle dropShadow + dark outerGlow",
        effects: [
          { name: "dropShadow", category: "color", params: { opacity: 16, size: 10, spread: 0 } },
          {
            name: "outerGlow",
            category: "3d",
            params: { color: "#0B0A09", opacity: 30, size: 32, blendMode: "multiply" },
          },
        ],
      },
    ];
    for (const cCase of heavyShadowCases) {
      const badShadowTl = parseVideoTimeline({
        version: 1,
        fps: 30,
        durationMs: screenMeasure.durationMs,
        tracks,
        clips: [
          { id: "a1", trackId: "v1", label: "A-roll", kind: "footage", shotRole: "aroll", startMs: 0, endMs: 9500 },
          {
            id: "t1",
            trackId: "t1",
            label: cCase.label,
            kind: "lettering",
            startMs: 500,
            endMs: 2500,
            text: {
              content: "se essa pessoa",
              font: "Inter Variable",
              style: "creme_editorial",
              contrastRatio: 6,
              safeZoneOk: true,
              animated: true,
            },
            effects: cCase.effects,
          },
        ],
      });
      expect(fixes(screenMeasure, null, badShadowTl)).toContain("html_aesthetic");
    }

    const cleanSubtleShadowTl = parseVideoTimeline({
      version: 1,
      fps: 30,
      durationMs: screenMeasure.durationMs,
      tracks,
      clips: [
        { id: "a1", trackId: "v1", label: "A-roll", kind: "footage", shotRole: "aroll", startMs: 0, endMs: 9500 },
        {
          id: "t1",
          trackId: "t1",
          label: "Micro dropShadow",
          kind: "lettering",
          startMs: 500,
          endMs: 2500,
          text: {
            content: "se essa pessoa",
            font: "Inter Variable",
            style: "creme_editorial",
            contrastRatio: 6,
            safeZoneOk: true,
            animated: true,
          },
          effects: [
            { name: "dropShadow", category: "color", params: { opacity: 16, distance: 2, size: 10, spread: 0 } },
          ],
        },
        {
          id: "t2",
          trackId: "t1",
          label: "Same-color light glow",
          kind: "lettering",
          startMs: 2600,
          endMs: 4600,
          text: {
            content: "não cuidasse",
            font: "Playfair Display Italic",
            style: "creme_editorial",
            contrastRatio: 6,
            safeZoneOk: true,
            animated: true,
          },
          effects: [{ name: "outerGlow", category: "3d", params: { color: "#F6F0E4", opacity: 18, spread: 0 } }],
        },
      ],
    });
    expect(checkVideoEdit({ measure: screenMeasure, timeline: cleanSubtleShadowTl })).toMatchObject({
      passed: true,
      score: 100,
      findings: [],
    });
  });

  test("authenticLiveFootage blocks fake background blur and fake flares/specks over live video while allowing real motion blur and graphic 3D stages", () => {
    const measure = render([
      [3000, 0],
      [2500, 1],
      [4000, 0],
    ]);
    const tracks = [
      { id: "v1", code: "V1", name: "Picture", kind: "video" as const },
      { id: "fx1", code: "FX1", name: "Adjustments", kind: "fx" as const },
      { id: "t1", code: "T1", name: "Text", kind: "text" as const },
    ];

    // 1. Fake background blur on live A-roll and adjustment blur overlapping A-roll fail fake_live_fx.
    const fakeBlurTl = parseVideoTimeline({
      version: 1,
      fps: 30,
      durationMs: measure.durationMs,
      tracks,
      clips: [
        {
          id: "a1",
          trackId: "v1",
          label: "A-roll",
          kind: "footage",
          shotRole: "aroll",
          startMs: 0,
          endMs: 3000,
          effects: [{ name: "Gaussian Blur", category: "blur", params: { blurriness: 7 } }],
        },
        {
          id: "k1",
          trackId: "v1",
          label: "Title stage",
          kind: "motion",
          shotRole: "title",
          startMs: 3000,
          endMs: 5500,
        },
        { id: "a2", trackId: "v1", label: "A-roll 2", kind: "footage", shotRole: "aroll", startMs: 5500, endMs: 9500 },
        {
          id: "adj",
          trackId: "fx1",
          label: "Portrait blur pass",
          kind: "adjustment",
          startMs: 6000,
          endMs: 8000,
          effects: [{ name: "background_blur", category: "blur" }],
        },
      ],
    });
    expect(fixes(measure, null, fakeBlurTl).filter((c) => c === "fake_live_fx")).toHaveLength(2);

    // 2. Fake flares / floating specks / bokeh orbs over live video fail fake_live_fx.
    const fakeFlareTl = parseVideoTimeline({
      version: 1,
      fps: 30,
      durationMs: measure.durationMs,
      tracks,
      clips: [
        {
          id: "a1",
          trackId: "v1",
          label: "A-roll",
          kind: "footage",
          shotRole: "aroll",
          startMs: 0,
          endMs: 3000,
          effects: [{ name: "lens_flare", category: "3d" }],
        },
        {
          id: "k1",
          trackId: "v1",
          label: "Title stage",
          kind: "motion",
          shotRole: "title",
          startMs: 3000,
          endMs: 5500,
        },
        { id: "a2", trackId: "v1", label: "A-roll 2", kind: "footage", shotRole: "aroll", startMs: 5500, endMs: 9500 },
        {
          id: "orbs",
          trackId: "fx1",
          label: "Floating specks overlay",
          kind: "adjustment",
          startMs: 5600,
          endMs: 7500,
        },
      ],
    });
    expect(fixes(measure, null, fakeFlareTl).filter((c) => c === "fake_live_fx")).toHaveLength(2);

    // 3. Real motion blur on live footage + clean behind-head rotoscopy + atmospheric 3D graphic stage passes cleanly.
    const cleanAuthenticTl = parseVideoTimeline({
      version: 1,
      fps: 30,
      durationMs: measure.durationMs,
      tracks,
      clips: [
        {
          id: "a1",
          trackId: "v1",
          label: "A-roll clean selective behind-head roto",
          kind: "footage",
          shotRole: "aroll",
          startMs: 0,
          endMs: 3000,
          effects: [{ name: "motion_blur", category: "blur" }],
        },
        {
          id: "k1",
          trackId: "v1",
          label: "Kinetic dark stage",
          kind: "motion",
          shotRole: "title",
          startMs: 3000,
          endMs: 5500,
          effects: [
            { name: "Camera Lens Blur", category: "3d" },
            { name: "bokeh_orbs", category: "3d" },
          ],
        },
        {
          id: "a2",
          trackId: "v1",
          label: "A-roll 2 clean original focus",
          kind: "footage",
          shotRole: "aroll",
          startMs: 5500,
          endMs: 9500,
        },
        {
          id: "t1",
          trackId: "t1",
          label: "Hero",
          kind: "lettering",
          startMs: 500,
          endMs: 2500,
          text: {
            content: "sem filtro fake",
            font: "Instrument Serif",
            style: "behind_head_clean",
            contrastRatio: 6,
            safeZoneOk: true,
            animated: true,
          },
        },
      ],
    });
    expect(checkVideoEdit({ measure, timeline: cleanAuthenticTl })).toMatchObject({
      passed: true,
      score: 100,
      findings: [],
    });

    // 4. Negated prose in clip notes/labels does not false-positive cleanly, while unnegated or structured fields still fail.
    const negatedProseCleanTl = parseVideoTimeline({
      version: 1,
      fps: 30,
      durationMs: measure.durationMs,
      tracks,
      clips: [
        {
          id: "a1",
          trackId: "v1",
          label: "A-roll autentico sem lens flare ou bokeh orbs",
          kind: "footage",
          shotRole: "aroll",
          startMs: 0,
          endMs: 9500,
          notes: "Sem blur de fundo, sem lens flare, bokeh orbs ou light leak.",
        },
        {
          id: "t1",
          trackId: "t1",
          label: "Lock-up editorial limpo",
          kind: "lettering",
          startMs: 500,
          endMs: 2500,
          text: {
            content: "Você confiaria",
            font: "Instrument Serif",
            style: "lock-up editorial",
            contrastRatio: 6,
            safeZoneOk: true,
            animated: true,
          },
          notes: "Sem tarja, sem caixa, sem pílula. Acabamento óptico no glifo.",
        },
      ],
    });
    expect(checkVideoEdit({ measure, timeline: negatedProseCleanTl })).toMatchObject({
      passed: true,
      score: 100,
      findings: [],
    });

    for (const notes of ["No sound, pill badge", "Sem pílula, mas usa web card no rodapé", "Uses HTML card, no pill"]) {
      const mixedAdvTl = parseVideoTimeline({
        version: 1,
        fps: 30,
        durationMs: measure.durationMs,
        tracks,
        clips: [
          { id: "a1", trackId: "v1", label: "A-roll", kind: "footage", shotRole: "aroll", startMs: 0, endMs: 9500 },
          {
            id: "t1",
            trackId: "t1",
            label: "Title",
            kind: "lettering",
            startMs: 500,
            endMs: 2500,
            text: {
              content: "Teste",
              font: "Geist",
              style: "editorial",
              contrastRatio: 6,
              safeZoneOk: true,
              animated: true,
            },
            notes,
          },
        ],
      });
      expect(fixes(measure, null, mixedAdvTl)).toContain("html_aesthetic");
    }

    const negatedStructuredEffectTl = parseVideoTimeline({
      version: 1,
      fps: 30,
      durationMs: measure.durationMs,
      tracks,
      clips: [
        {
          id: "a1",
          trackId: "v1",
          label: "A-roll",
          kind: "footage",
          shotRole: "aroll",
          startMs: 0,
          endMs: 9500,
          effects: [{ name: "No lens flare", category: "color" }],
        },
      ],
    });
    expect(fixes(measure, null, negatedStructuredEffectTl)).toContain("fake_live_fx");

    const negatedStructuredStyleTl = parseVideoTimeline({
      version: 1,
      fps: 30,
      durationMs: measure.durationMs,
      styleName: "Sem HTML card",
      tracks,
      clips: [
        {
          id: "a1",
          trackId: "v1",
          label: "A-roll",
          kind: "footage",
          shotRole: "aroll",
          startMs: 0,
          endMs: 9500,
        },
        {
          id: "t1",
          trackId: "t1",
          label: "Title",
          kind: "lettering",
          startMs: 500,
          endMs: 2500,
          text: {
            content: "Teste",
            font: "Geist",
            style: "no pill badge",
            contrastRatio: 6,
            safeZoneOk: true,
            animated: true,
          },
        },
      ],
    });
    expect(
      fixes(measure, null, negatedStructuredStyleTl).filter((c) => c === "html_aesthetic").length,
    ).toBeGreaterThanOrEqual(2);
  });

  test("indexed interval/window checks preserve exact findings for full-length background clips, out-of-order captions, mixed source ranges, and tied camera timestamps", () => {
    const measure = render(
      [
        [2000, 0],
        [1200, 1],
        [2000, 0],
        [1200, 2],
        [9600, 0],
      ],
      {
        flashes: [{ startMs: 1960, endMs: 2040, kind: "black", frames: 2 }],
        blacks: [{ startMs: 7000, endMs: 7900, durationMs: 900 }],
        freezes: [
          // Covered by `blacks` above -> must be ignored as dark, not reported as mid_shot_freeze.
          { startMs: 7050, endMs: 7850, durationMs: 800, midShot: true },
          // Real mid-shot freeze on A-roll -> must be reported as fix.
          { startMs: 10000, endMs: 11200, durationMs: 1200, midShot: true },
        ],
        camera: [
          // Two events with the same atMs + rapid burst exceeding rate limit
          punch(1000, 1.12),
          punch(1000, 1.12),
          reset(3600, 1.12),
          punch(4200, 1.12),
        ],
        captionBand: {
          band: { ...band, textFrac: 0.5, medianLuma: 30 },
          top: band,
          bottom: band,
          lowContrast: [{ startMs: 8000, endMs: 9000, backgroundLuma: 180, contrastRatio: 2.5 }],
          unsafeText: [],
        },
      },
    );
    const timeline: VideoTimelineProject = {
      version: 1,
      durationMs: 16000,
      fps: 30,
      resolution: { width: 1080, height: 1920 },
      tracks: [
        { id: "v0", code: "V0", name: "BG", kind: "video" },
        { id: "v1", code: "V1", name: "Main", kind: "video" },
        { id: "t1", code: "T1", name: "Captions", kind: "text" },
      ],
      clips: [
        // Full-length background clip spanning [0, 16000] tests segment tree pruning past spanning clips.
        { id: "bg", trackId: "v0", kind: "footage", label: "Full BG", shotRole: "aroll", startMs: 0, endMs: 16000 },
        // Mixed known + unknown source ranges for the same B-roll asset:
        // clip 1: [0, 1000), clip 2: [2000, 3000) (distinct!), clip 3: [500, 1500) (overlaps clip 1 -> must cite clip 1 at 0:02.0!),
        // clip 4: unknown source range -> matches clip 1 at 0:02.0!
        {
          id: "b1",
          trackId: "v1",
          kind: "broll",
          label: "City",
          shotRole: "broll",
          sourceAssetId: "city.mp4",
          sourceInMs: 0,
          sourceOutMs: 1000,
          startMs: 2000,
          endMs: 3200,
        },
        {
          id: "b2",
          trackId: "v1",
          kind: "broll",
          label: "City",
          shotRole: "broll",
          sourceAssetId: "city.mp4",
          sourceInMs: 2000,
          sourceOutMs: 3000,
          startMs: 5200,
          endMs: 6400,
        },
        {
          id: "b3",
          trackId: "v1",
          kind: "broll",
          label: "City",
          shotRole: "broll",
          sourceAssetId: "city.mp4",
          sourceInMs: 500,
          sourceOutMs: 1500,
          startMs: 12000,
          endMs: 13200,
        },
        {
          id: "b4",
          trackId: "v1",
          kind: "broll",
          label: "City",
          shotRole: "broll",
          sourceAssetId: "city.mp4",
          startMs: 14000,
          endMs: 15200,
        },
        // Out-of-order low-contrast caption clips to exercise LSM out-of-order insertion + `Findings.covers`.
        {
          id: "c-late",
          trackId: "t1",
          kind: "lettering",
          label: "Late",
          startMs: 8200,
          endMs: 8800,
          text: { content: "Already covered by captionBand", contrastRatio: 2.1, animated: true },
        },
        {
          id: "c-early",
          trackId: "t1",
          kind: "lettering",
          label: "Early",
          startMs: 1000,
          endMs: 1800,
          text: { content: "Uncovered early low contrast", contrastRatio: 2.1, animated: true },
        },
      ],
    };

    const res = checkVideoEdit({ measure, timeline });
    const dupes = res.findings.filter((x) => x.code === "duplicate_broll_reuse");
    expect(dupes).toHaveLength(2);
    expect(dupes[0]?.atMs).toBe(12000);
    expect(dupes[0]?.message).toContain("0:02.0");
    expect(dupes[1]?.atMs).toBe(14000);
    expect(dupes[1]?.message).toContain("0:02.0");

    // Only the real 10000ms freeze is reported; the 7050ms dark-covered freeze is ignored.
    const freezeFindings = res.findings.filter((x) => x.code === "mid_shot_freeze");
    expect(freezeFindings).toHaveLength(1);
    expect(freezeFindings[0]?.atMs).toBe(10000);

    // `c-late` at 8200-8800 was covered by captionBand (8000-9000); `c-early` at 1000-1800 was added out of order.
    const lowContrast = res.findings.filter((x) => x.code === "low_caption_contrast");
    expect(lowContrast.map((x) => x.atMs)).toEqual([1000, 8000]);
  });
});
