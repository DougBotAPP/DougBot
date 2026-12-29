/**
 * End-to-end SONY QA evaluation script across three complementary verification modes:
 *   --deterministic : 560 synthetic edits (435 defective across 10 families + 125 valid across 5 styles)
 *                     evaluated directly through the engine's real `checkVideoEdit` QA engine.
 *   --media         : 10 real H.264/AAC FFmpeg fixtures (+ optional local MP4/reference pair) measured via
 *                     `createFfmpegVideoMeasurer` and gated by `buildReferenceBlueprint` + `checkVideoEdit`.
 *   --models        : Multi-LLM edit-plan convergence across installed host model families (`claude`, `agy`, `codex`),
 *                     proving bad drafts are rejected and structured QA findings drive convergence to PASS.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import {
  createFfmpegVideoMeasurer,
  VIDEO_ANALYZER_VERSION,
  type VideoCameraEvent,
  type VideoMeasure,
  type VideoShot,
} from "@dougbot/adapters";
import {
  buildReferenceBlueprint,
  checkVideoEdit,
  incompleteMeasureGaps,
  REFERENCE_BLUEPRINT_VERSION,
  type ReferenceBlueprint,
} from "../src/video-check";
import { type CameraPolicyMode, parseVideoTimeline, type VideoTimelineProject } from "../src/video-timeline";
import {
  generateSonyQaSyntheticCases,
  type SonyQaMediaProbeDraft,
  type SonyQaReferenceDraft,
  type SonyQaReferenceMood,
  type SonyQaSyntheticCase,
  type SonyQaTimelineClipDraft,
  type SonyQaTimelineDraft,
} from "./sony-qa-cases";
import { generateSonyQaMediaFixtures, renderPlanToMp4, type SonyQaFixtureSpec } from "./sony-qa-fixtures";
import {
  type AvailableAssetSummary,
  buildEditPlanPrompt,
  type HeadlessModelTarget,
  isCliAvailable,
  parseTimelineDraftFromModel,
  runHeadlessModelJson,
} from "./sony-qa-models";
import {
  type DeterministicEvalSummary,
  formatSonyQaMarkdown,
  type MediaFixtureEvalRow,
  type ModelConvergenceRow,
  type SonyQaCaseVerdict,
  summarizeDeterministicEval,
} from "./sony-qa-report";

function mapMoodToPolicyStyle(mood: SonyQaReferenceMood): CameraPolicyMode {
  switch (mood) {
    case "calm_steady":
    case "editorial_mixed":
      return "steady";
    case "protocolar_spaced_punch_in":
      return "protocolar_spaced_punch_in";
    case "energetic_kinetic":
      return "dynamic";
    case "kinetic_typography":
      return "kinetic";
  }
}

export function buildBlueprintFromReferenceDraft(ref: SonyQaReferenceDraft): ReferenceBlueprint {
  const style = mapMoodToPolicyStyle(ref.mood);
  const maxPunchesPerMin = ref.allowPunchInZoom ? (ref.maxPunchInsPerMin ?? (style === "kinetic" ? 30 : 10)) : 0;
  const minPunchSpacingMs =
    ref.minPunchInGapMs ?? (style === "protocolar_spaced_punch_in" ? 4500 : style === "kinetic" ? 500 : 2500);
  const medianShotMs = Math.round(ref.medianShotSeconds * 1000);
  const cutsPerMin = Math.round((60_000 / Math.max(300, medianShotMs)) * 10) / 10;

  return {
    version: REFERENCE_BLUEPRINT_VERSION,
    analyzerVersion: VIDEO_ANALYZER_VERSION,
    coverage: "full",
    durationMs: 20_000,
    orientation: "portrait",
    style,
    camera: {
      maxPunchesPerMin,
      minPunchSpacingMs,
      maxScale: ref.punchInMaxRatio,
      allowAlternatingZoom: style === "kinetic",
      zoomByDefault: style === "kinetic",
    },
    cadence: {
      cuts: 6,
      cutsPerMin,
      medianShotMs,
      shortShotShare: style === "kinetic" ? 0.8 : 0,
      setups: 4,
      pureFace: false,
      longestHoldMs: Math.round(medianShotMs * 1.5),
      reusesBroll: false,
      flashes: 0,
    },
    moves: {
      scaleChanges: maxPunchesPerMin > 0 ? 4 : 0,
      perMin: maxPunchesPerMin,
      mostInAMinute: maxPunchesPerMin,
      minSpacingMs: maxPunchesPerMin > 0 ? minPunchSpacingMs : null,
      maxScale: ref.punchInMaxRatio,
      alternates: style === "kinetic",
      drifts: 0,
    },
    captions: {
      seen: true,
      onDarkBox: ref.captionStyle !== "subtle_lower",
    },
    sound: {
      integratedLufs: ref.targetLufs,
      truePeakDbtp: ref.maxTruePeakDbtp,
      silent: false,
    },
    marks: null,
    rules: [],
    summary: `Draft reference (${style})`,
  };
}

function stableGroupId(clip: SonyQaTimelineClipDraft, insertGroups: Map<string, number>): number {
  if (clip.assetKind === "talking_head") return 0;
  const existing = insertGroups.get(clip.assetId);
  if (existing !== undefined) return existing;
  const next = insertGroups.size + 1;
  insertGroups.set(clip.assetId, next);
  return next;
}

/**
 * Converts a standalone synthetic or LLM-generated edit draft into the exact
 * `VideoMeasure` + `ReferenceBlueprint` + `VideoTimelineProject` inputs expected by `checkVideoEdit`.
 */
export function draftToVideoCheckInput(
  ref: SonyQaReferenceDraft,
  timelineDraft: SonyQaTimelineDraft,
  media: SonyQaMediaProbeDraft,
): { measure: VideoMeasure; reference: ReferenceBlueprint; timeline: VideoTimelineProject } {
  const reference = buildBlueprintFromReferenceDraft(ref);

  const normalizedClips = timelineDraft.clips.map((c, idx) => ({
    ...c,
    uniqueId: `${c.id || "clip"}_${idx}`,
  }));

  const timeline = parseVideoTimeline({
    version: 1,
    fps: media.fps,
    durationMs: timelineDraft.totalDurationMs,
    resolution: { width: media.width, height: media.height },
    referenceId: `draft-ref-${ref.mood}`,
    cameraPolicyMode: reference.style,
    tracks: [
      { id: "v1", code: "V1", name: "Video", kind: "video" },
      { id: "t1", code: "T1", name: "Captions", kind: "text" },
      { id: "a1", code: "A1", name: "SFX", kind: "sfx" },
    ],
    clips: [
      ...normalizedClips.map((c) => {
        const isAroll = c.assetKind === "talking_head";
        const isKineticGraphic = c.assetKind === "kinetic_type";
        const shotRole = isAroll ? "aroll" : isKineticGraphic ? "title" : "broll";
        const kind = isAroll ? "footage" : isKineticGraphic ? "motion" : "broll";
        return {
          id: c.uniqueId,
          trackId: "v1",
          label: `${c.assetKind}:${c.assetId}`,
          kind,
          startMs: c.startMs,
          endMs: c.endMs,
          sourceInMs: Math.max(0, c.sourceInMs),
          sourceOutMs: Math.max(Math.max(0, c.sourceInMs), c.sourceOutMs),
          sourceAssetId: c.assetId,
          shotRole,
          ...(c.isKineticBeat ? { kineticBeat: true } : {}),
          ...(c.scale > 1.01
            ? {
                camera: {
                  move: "punch_in",
                  fromScale: 1,
                  toScale: c.scale,
                  ...(timelineDraft.authorizedZoomReason ? { reason: timelineDraft.authorizedZoomReason } : {}),
                },
              }
            : {}),
        };
      }),
      ...timelineDraft.captions.map((cap, idx) => {
        const lines = Array.from({ length: Math.max(1, cap.lineCount) }, (_, lineIdx) =>
          lineIdx === 0 ? cap.text.split(/\r?\n/)[0] || "Legenda" : `linha ${lineIdx + 1}`,
        ).join("\n");
        return {
          id: `${cap.id || "cap"}_${idx}`,
          trackId: "t1",
          label: `Cap ${idx + 1}`,
          kind: "lettering" as const,
          shotRole: "title" as const,
          startMs: cap.startMs,
          endMs: Math.max(cap.startMs + 1, cap.endMs),
          text: {
            content: lines,
            contrastRatio: cap.wcagContrast,
            hasScrim: cap.hasDarkScrim,
            safeZoneOk: !(cap.overlapsFace || cap.overlapsPlatformUi),
          },
        };
      }),
      ...(media.usedSynthesizedSfx
        ? [
            {
              id: "sfx_synth_violation",
              trackId: "a1",
              label: "Transition SFX",
              kind: "sfx" as const,
              shotRole: "sfx" as const,
              startMs: 500,
              endMs: 900,
              audio: { sourceFile: "synth://generated_whoosh" },
            },
          ]
        : []),
    ],
  });

  if (!media.allAssetsVerified) {
    return {
      measure: {
        analyzerVersion: VIDEO_ANALYZER_VERSION,
        coverage: "unavailable",
        gaps: ["unreadable"],
        durationMs: media.durationMs,
        container: null,
        picture: null,
        audio: null,
        avDeltaMs: null,
        timing: null,
        cutsMs: [],
        shots: [],
        microFlashShots: [],
        duplicateShots: [],
        camera: [],
        flashes: [],
        blacks: [],
        freezes: [],
        crop: null,
        captionBand: null,
      },
      reference,
      timeline,
    };
  }

  const insertGroups = new Map<string, number>();
  const shots: VideoShot[] = normalizedClips.map((c) => ({
    startMs: c.startMs,
    endMs: c.endMs,
    durationMs: Math.max(0, c.endMs - c.startMs),
    signature: `${c.assetKind}:${c.assetId}`,
    group: stableGroupId(c, insertGroups),
    aRoll: c.assetKind === "talking_head",
    flat: false,
    meanLuma: 105,
  }));

  const camera: VideoCameraEvent[] = [];
  let prevArollScale = 1.0;
  let lastClipWasAroll = false;
  let seenFirstAroll = false;
  for (const c of normalizedClips) {
    if (c.assetKind !== "talking_head") {
      lastClipWasAroll = false;
      continue;
    }
    const via: VideoCameraEvent["via"] = lastClipWasAroll ? "adjacent" : "across_cut";
    if (!seenFirstAroll) {
      seenFirstAroll = true;
      if (c.scale > 1.02) {
        camera.push({
          kind: "punch_in",
          atMs: c.startMs,
          endMs: c.startMs + 33,
          scaleRatio: c.scale,
          correlation: 0.98,
          gainOverTranslation: 0.16,
          via: "adjacent",
        });
      }
      prevArollScale = c.scale;
      lastClipWasAroll = true;
      continue;
    }
    const ratio = c.scale / Math.max(0.01, prevArollScale);
    if (ratio > 1.02) {
      camera.push({
        kind: "punch_in",
        atMs: c.startMs,
        endMs: c.startMs + 33,
        scaleRatio: ratio,
        correlation: 0.98,
        gainOverTranslation: 0.16,
        via,
      });
    } else if (ratio < 0.98) {
      camera.push({
        kind: "reset",
        atMs: c.startMs,
        endMs: c.startMs + 33,
        scaleRatio: ratio,
        correlation: 0.98,
        gainOverTranslation: 0.16,
        via,
      });
    }
    prevArollScale = c.scale;
    lastClipWasAroll = true;
  }

  // Detect duplicate B-roll stretches mapped from clip sources.
  const brollByAsset = new Map<string, SonyQaTimelineClipDraft[]>();
  for (const c of normalizedClips) {
    if (c.assetKind !== "broll_video") continue;
    const list = brollByAsset.get(c.assetId) ?? [];
    list.push(c);
    brollByAsset.set(c.assetId, list);
  }
  const duplicateShots: VideoMeasure["duplicateShots"] = [];
  for (const [assetId, list] of brollByAsset.entries()) {
    if (list.length < 2) continue;
    const first = list[0];
    if (!first) continue;
    const reused = list.filter(
      (c, i) =>
        i === 0 ||
        list
          .slice(0, i)
          .some((prev) => Math.min(prev.sourceOutMs, c.sourceOutMs) > Math.max(prev.sourceInMs, c.sourceInMs)),
    );
    if (reused.length >= 2) {
      duplicateShots.push({
        group: insertGroups.get(assetId) ?? 1,
        similarity: 0.97,
        uses: reused.map((u) => ({ startMs: u.startMs, endMs: u.endMs })),
      });
    }
  }

  const flashes: VideoMeasure["flashes"] = [];
  if (media.blackFrames > 0) {
    const durMs = Math.max(33, Math.round((media.blackFrames / Math.max(1, media.fps)) * 1000));
    flashes.push({ kind: "black", startMs: 1000, endMs: 1000 + durMs, frames: media.blackFrames });
  }
  if (media.whiteFrames > 0) {
    const durMs = Math.max(33, Math.round((media.whiteFrames / Math.max(1, media.fps)) * 1000));
    flashes.push({ kind: "white", startMs: 1600, endMs: 1600 + durMs, frames: media.whiteFrames });
  }

  const freezes: VideoMeasure["freezes"] =
    media.maxFreezeMs >= 500
      ? [{ startMs: 1200, endMs: 1200 + media.maxFreezeMs, durationMs: media.maxFreezeMs, midShot: true }]
      : [];

  const bandStats = { medianLuma: 92, p90Luma: 155, brightBgFrac: 0.1, textFrac: 0.6 };
  const lowContrast = timelineDraft.captions
    .filter((cap) => cap.wcagContrast < 4.5)
    .map((cap) => ({
      startMs: cap.startMs,
      endMs: cap.endMs,
      backgroundLuma: 210,
      contrastRatio: cap.wcagContrast,
    }));
  const unsafeText = timelineDraft.captions
    .filter((cap) => cap.overlapsFace || cap.overlapsPlatformUi)
    .map((cap) => ({
      startMs: cap.startMs,
      endMs: cap.endMs,
      band: (cap.overlapsFace ? "top" : "bottom") as "top" | "bottom",
    }));

  const measure: VideoMeasure = {
    analyzerVersion: VIDEO_ANALYZER_VERSION,
    coverage: "full",
    gaps: [],
    durationMs: media.durationMs,
    container: { format: "mov,mp4,m4a,3gp,3g2,mj2", sizeBytes: 4_500_000, bitRate: 6_000_000 },
    picture: {
      codec: "h264",
      width: media.width,
      height: media.height,
      fps: media.fps,
      variableFrameRate: false,
      pixelFormat: "yuv420p",
      durationMs: media.durationMs,
      frames: Math.round((media.durationMs * media.fps) / 1000),
      grid: { width: 108, height: 192 },
    },
    audio: {
      codec: "aac",
      channels: 2,
      sampleRate: 48_000,
      durationMs: media.durationMs,
      integratedLufs: media.integratedLufs,
      loudnessRangeLu: 5,
      truePeakDbtp: media.truePeakDbtp,
      silentTrack: false,
      silences: [],
      noiseFloorDb: media.pauseNoiseFloorDbfs,
      speechLevelDb: media.pauseNoiseFloorDbfs + media.estimatedSnrDb,
      snrDb: media.estimatedSnrDb,
    },
    avDeltaMs: media.wavAacCorrelationSamplesErr > 2 ? media.wavAacCorrelationSamplesErr * 25 : 0,
    timing: { monotonic: true, nonMonotonicAtMs: [], droppedFrames: 0, dropsAtMs: [] },
    cutsMs: shots.slice(1).map((s) => s.startMs),
    shots,
    microFlashShots: [],
    duplicateShots,
    camera,
    flashes,
    blacks: [],
    freezes,
    crop: null,
    captionBand: { band: bandStats, top: bandStats, bottom: bandStats, lowContrast, unsafeText },
  };

  return { measure, reference, timeline };
}

function preFixBaselineVerdict(c: SonyQaSyntheticCase): SonyQaCaseVerdict {
  // Verified against historical HEAD `sendForReview`: it only checked the artifact's MIME type and had no
  // FFmpeg probe/decode or blueprint/craft/audio/caption QA gate, accepting 435/435 defective MP4 uploads.
  return {
    caseId: c.id,
    passed: true,
    codes: [],
  };
}

function runDeterministicEval(): DeterministicEvalSummary {
  const cases = generateSonyQaSyntheticCases();
  const baselineVerdicts: SonyQaCaseVerdict[] = cases.map(preFixBaselineVerdict);
  const verdicts: SonyQaCaseVerdict[] = cases.map((c) => {
    const input = draftToVideoCheckInput(c.reference, c.timeline, c.media);
    const result = checkVideoEdit(input);
    const fixCodes = [...new Set(result.findings.filter((f) => f.level === "fix").map((f) => f.code))];
    return {
      caseId: c.id,
      passed: result.passed,
      codes: fixCodes,
    };
  });
  return summarizeDeterministicEval(cases, verdicts, baselineVerdicts);
}

const ALL_FIXTURE_NAMES = [
  "clean_reference.mp4",
  "clean_edit.mp4",
  "clean_protocolar_ref.mp4",
  "defect_punch_in_spam.mp4",
  "defect_micro_flash.mp4",
  "defect_duplicate_broll.mp4",
  "defect_static_stretch.mp4",
  "defect_low_contrast_caption.mp4",
  "defect_bad_audio.mp4",
  "defect_black_freeze.mp4",
] as const;

function fixturesExist(dir: string): SonyQaFixtureSpec[] | null {
  const expected: Array<Omit<SonyQaFixtureSpec, "path"> & { file: string }> = [
    { id: "clean_reference", file: "clean_reference.mp4", expectedPass: true, defectCategory: "reference" },
    { id: "clean_edit", file: "clean_edit.mp4", expectedPass: true, defectCategory: "none" },
    {
      id: "clean_protocolar_ref",
      file: "clean_protocolar_ref.mp4",
      expectedPass: true,
      defectCategory: "protocolar_reference",
    },
    {
      id: "defect_punch_in_spam",
      file: "defect_punch_in_spam.mp4",
      expectedPass: false,
      defectCategory: "punch_in_zoom_oscillation",
    },
    {
      id: "defect_micro_flash",
      file: "defect_micro_flash.mp4",
      expectedPass: false,
      defectCategory: "micro_flash_cuts",
    },
    {
      id: "defect_duplicate_broll",
      file: "defect_duplicate_broll.mp4",
      expectedPass: false,
      defectCategory: "duplicate_broll_reuse",
    },
    {
      id: "defect_static_stretch",
      file: "defect_static_stretch.mp4",
      expectedPass: false,
      defectCategory: "static_talking_stretch",
    },
    {
      id: "defect_low_contrast_caption",
      file: "defect_low_contrast_caption.mp4",
      expectedPass: false,
      defectCategory: "low_subtitle_contrast",
    },
    {
      id: "defect_bad_audio",
      file: "defect_bad_audio.mp4",
      expectedPass: false,
      defectCategory: "audio_noise_clipping",
    },
    {
      id: "defect_black_freeze",
      file: "defect_black_freeze.mp4",
      expectedPass: false,
      defectCategory: "black_and_freeze_frames",
    },
  ];
  if (!ALL_FIXTURE_NAMES.every((name) => existsSync(join(dir, name)))) return null;
  return expected.map(({ id, file, expectedPass, defectCategory }) => ({
    id,
    path: join(dir, file),
    expectedPass,
    defectCategory,
  }));
}

const MEDIA_MEASURE_CONCURRENCY = 4;

async function runMediaEval(opts: {
  fixturesDir: string;
  regenFixtures: boolean;
  localReview?: string;
  localRef?: string;
}): Promise<{ rows: MediaFixtureEvalRow[]; calmBlueprint: ReturnType<typeof buildReferenceBlueprint> }> {
  if (opts.localReview !== undefined) {
    const trimmed = opts.localReview.trim();
    if (!trimmed) throw new Error("--local-review requires a non-empty file path");
    if (!existsSync(trimmed)) throw new Error(`--local-review file not found: ${trimmed}`);
  }
  if (opts.localRef !== undefined) {
    const trimmed = opts.localRef.trim();
    if (!trimmed) throw new Error("--local-ref requires a non-empty file path");
    if (!existsSync(trimmed)) throw new Error(`--local-ref file not found: ${trimmed}`);
    if (opts.localReview === undefined) throw new Error("--local-ref requires --local-review");
  }
  const existing = opts.regenFixtures ? null : fixturesExist(opts.fixturesDir);
  const specs = existing ?? generateSonyQaMediaFixtures(opts.fixturesDir);

  const measurer = createFfmpegVideoMeasurer();
  const calmRefSpec = specs.find((s) => s.id === "clean_reference");
  const protoRefSpec = specs.find((s) => s.id === "clean_protocolar_ref");
  if (!calmRefSpec || !protoRefSpec) throw new Error("Missing reference fixture specs");

  type VideoMeasurement = Awaited<ReturnType<typeof measurer>>;
  const [calmRefMeasure, protoRefMeasure] = await Promise.all([
    measurer(calmRefSpec.path, { evidence: false }),
    measurer(protoRefSpec.path, { evidence: false }),
  ]);
  const measuredById = new Map<string, VideoMeasurement>([
    [calmRefSpec.id, calmRefMeasure],
    [protoRefSpec.id, protoRefMeasure],
  ]);
  const calmBlueprint = buildReferenceBlueprint(calmRefMeasure);
  const protoBlueprint = buildReferenceBlueprint(protoRefMeasure);

  const remaining = specs.filter((s) => !measuredById.has(s.id));
  let nextSpec = 0;
  await Promise.all(
    Array.from({ length: Math.min(MEDIA_MEASURE_CONCURRENCY, remaining.length) }, async () => {
      while (nextSpec < remaining.length) {
        const spec = remaining[nextSpec++];
        if (!spec) break;
        measuredById.set(spec.id, await measurer(spec.path, { evidence: false }));
      }
    }),
  );

  const rows: MediaFixtureEvalRow[] = [];
  for (const spec of specs) {
    const measure = measuredById.get(spec.id);
    if (!measure) throw new Error(`Missing measurement for ${spec.id}`);
    const reference = spec.id === "clean_protocolar_ref" ? protoBlueprint : calmBlueprint;
    const verdict = checkVideoEdit({ measure, reference });
    const fixCodes = [...new Set(verdict.findings.filter((f) => f.level === "fix").map((f) => f.code))];
    rows.push({
      id: spec.id,
      expectedPass: spec.expectedPass,
      actualPass: verdict.passed,
      codes: fixCodes,
      notes: `score=${verdict.score} lufs=${verdict.measured.integratedLufs?.toFixed(1) ?? "n/a"}`,
    });

    if (spec.id === "clean_protocolar_ref") {
      const crossVerdict = checkVideoEdit({ measure, reference: calmBlueprint });
      const crossCodes = [...new Set(crossVerdict.findings.filter((f) => f.level === "fix").map((f) => f.code))];
      rows.push({
        id: "clean_protocolar_under_calm_ref",
        expectedPass: false,
        actualPass: crossVerdict.passed,
        codes: crossCodes,
        notes: `score=${crossVerdict.score} (cross-style guard)`,
      });
    }
  }

  if (opts.localReview) {
    if (!existsSync(opts.localReview)) {
      throw new Error(`--local-review file not found: ${opts.localReview}`);
    }
    if (opts.localRef && !existsSync(opts.localRef)) {
      throw new Error(`--local-ref file not found: ${opts.localRef}`);
    }
    const [refMeasure, reviewMeasure] = await Promise.all([
      opts.localRef ? measurer(opts.localRef, { evidence: false }) : Promise.resolve(null),
      measurer(opts.localReview, { evidence: false }),
    ]);
    let localRefBp = calmBlueprint;
    if (refMeasure) {
      const refGaps = incompleteMeasureGaps(refMeasure);
      if (
        refMeasure.coverage === "unavailable" ||
        refGaps.length > 0 ||
        !refMeasure.picture ||
        refMeasure.picture.frames === 0
      ) {
        throw new Error(
          `--local-ref could not be measured cleanly (${[...new Set([...refMeasure.gaps, ...refGaps])].join(", ") || "no_frames"})`,
        );
      }
      localRefBp = buildReferenceBlueprint(refMeasure);
    }
    const reviewGaps = incompleteMeasureGaps(reviewMeasure);
    if (
      reviewMeasure.coverage === "unavailable" ||
      reviewGaps.length > 0 ||
      !reviewMeasure.picture ||
      reviewMeasure.picture.frames === 0
    ) {
      throw new Error(
        `--local-review could not be measured cleanly (${[...new Set([...reviewMeasure.gaps, ...reviewGaps])].join(", ") || "no_frames"})`,
      );
    }
    const verdict = checkVideoEdit({ measure: reviewMeasure, reference: localRefBp });
    const fixCodes = [...new Set(verdict.findings.filter((f) => f.level === "fix").map((f) => f.code))];
    rows.push({
      id: "local_baseline_review",
      expectedPass: false,
      actualPass: verdict.passed,
      codes: fixCodes,
      notes: `score=${verdict.score} lufs=${verdict.measured.integratedLufs?.toFixed(1) ?? "n/a"}`,
    });
  }

  return { rows, calmBlueprint };
}

function buildSeedBadDraft(): { timeline: SonyQaTimelineDraft; media: SonyQaMediaProbeDraft } {
  return {
    timeline: {
      style: "calm_steady",
      totalDurationMs: 14_000,
      clips: [
        {
          id: "b0",
          track: "aroll",
          assetId: "aroll-main",
          assetKind: "talking_head",
          startMs: 0,
          endMs: 2200,
          sourceInMs: 0,
          sourceOutMs: 2200,
          scale: 1.0,
        },
        {
          id: "b1",
          track: "aroll",
          assetId: "aroll-main",
          assetKind: "talking_head",
          startMs: 2200,
          endMs: 4400,
          sourceInMs: 2200,
          sourceOutMs: 4400,
          scale: 1.26,
        },
        {
          id: "b2",
          track: "broll",
          assetId: "broll-1",
          assetKind: "broll_video",
          startMs: 4400,
          endMs: 4850,
          sourceInMs: 0,
          sourceOutMs: 450,
          scale: 1.0,
        },
        {
          id: "b3",
          track: "aroll",
          assetId: "aroll-main",
          assetKind: "talking_head",
          startMs: 4850,
          endMs: 7000,
          sourceInMs: 4850,
          sourceOutMs: 7000,
          scale: 1.0,
        },
        {
          id: "b4",
          track: "broll",
          assetId: "broll-1",
          assetKind: "broll_video",
          startMs: 7000,
          endMs: 9200,
          sourceInMs: 0,
          sourceOutMs: 2200,
          scale: 1.0,
        },
        {
          id: "b5",
          track: "broll",
          assetId: "broll-1",
          assetKind: "broll_video",
          startMs: 9200,
          endMs: 11_400,
          sourceInMs: 0,
          sourceOutMs: 2200,
          scale: 1.0,
        },
        {
          id: "b6",
          track: "aroll",
          assetId: "aroll-main",
          assetKind: "talking_head",
          startMs: 11_400,
          endMs: 14_000,
          sourceInMs: 11_400,
          sourceOutMs: 14_000,
          scale: 1.0,
        },
      ],
      captions: [
        {
          id: "cap-bad",
          startMs: 0,
          endMs: 14_000,
          text: "Texto sem contraste",
          lineCount: 1,
          wcagContrast: 1.6,
          overlapsFace: false,
          overlapsPlatformUi: false,
          hasDarkScrim: false,
        },
      ],
    },
    media: {
      durationMs: 14_000,
      fps: 30,
      width: 540,
      height: 960,
      integratedLufs: -9.1,
      truePeakDbtp: -0.2,
      pauseNoiseFloorDbfs: -28,
      estimatedSnrDb: 9.5,
      wavAacCorrelationSamplesErr: 1,
      blackFrames: 0,
      whiteFrames: 0,
      maxFreezeMs: 120,
      usedSynthesizedSfx: false,
      allAssetsVerified: true,
      availableBrollAssets: 4,
    },
  };
}

function isCodexLoggedIn(): boolean {
  if (!isCliAvailable("codex")) return false;
  const res = Bun.spawnSync(["codex", "login", "status"], { stdout: "pipe", stderr: "pipe" });
  const text = `${new TextDecoder().decode(res.stdout)}\n${new TextDecoder().decode(res.stderr)}`;
  return res.exitCode === 0 && !/not logged in/i.test(text);
}

async function runModelsEval(
  fixturesDir: string,
  cachedCalmBlueprint?: ReturnType<typeof buildReferenceBlueprint>,
): Promise<ModelConvergenceRow[]> {
  const calmRef: SonyQaReferenceDraft = {
    mood: "calm_steady",
    allowPunchInZoom: false,
    punchInMaxRatio: 1.0,
    medianShotSeconds: 2.6,
    captionStyle: "subtle_lower",
    captionMaxLineCount: 2,
    targetLufs: -14.0,
    maxTruePeakDbtp: -1.0,
  };
  const assets: AvailableAssetSummary[] = [
    { id: "aroll-main", kind: "talking_head", durationMs: 45_000, label: "Main speaker A-roll" },
    { id: "broll-1", kind: "broll_video", durationMs: 12_000, label: "Speaker entering stage" },
    { id: "broll-2", kind: "broll_video", durationMs: 12_000, label: "Audience taking notes" },
    { id: "broll-3", kind: "broll_video", durationMs: 12_000, label: "Stage close-up" },
    { id: "broll-4", kind: "broll_video", durationMs: 12_000, label: "Workshop interaction" },
  ];

  const renderDir = mkdtempSync(join(tmpdir(), "sony-qa-model-renders-"));
  const measurer = createFfmpegVideoMeasurer();

  try {
    let calmBlueprint = cachedCalmBlueprint;
    if (!calmBlueprint) {
      const existingSpecs = fixturesExist(fixturesDir);
      const refSpecs = existingSpecs ?? generateSonyQaMediaFixtures(join(renderDir, "ref"));
      const cleanRefPath = refSpecs.find((s) => s.id === "clean_reference")?.path;
      if (!cleanRefPath) throw new Error("Missing clean_reference.mp4 for model eval");
      calmBlueprint = buildReferenceBlueprint(await measurer(cleanRefPath, { evidence: false }));
    }

    const badDraft = buildSeedBadDraft();
    const badMp4 = join(renderDir, "seed_bad_draft.mp4");
    renderPlanToMp4({ timeline: badDraft.timeline, mediaTargets: badDraft.media }, badMp4);
    const badMeasure = await measurer(badMp4, { evidence: false });
    const badTimeline = draftToVideoCheckInput(calmRef, badDraft.timeline, badDraft.media).timeline;
    const badVerdict = checkVideoEdit({ measure: badMeasure, reference: calmBlueprint, timeline: badTimeline });
    const seedFindings = badVerdict.findings
      .filter((f) => f.level === "fix")
      .map((f) => `[${f.code}] ${f.message} Fix: ${f.fixHint}`);
    const badDraftCodes = [...new Set(badVerdict.findings.filter((f) => f.level === "fix").map((f) => f.code))];

    const targets: HeadlessModelTarget[] = [
      { id: "claude-sonnet", family: "claude", model: "sonnet" },
      { id: "gemini-4-neon", family: "agy", model: "gemini-4-neon" },
      isCodexLoggedIn()
        ? { id: "gpt-6.3-astra", family: "codex", model: "gpt-6.3-astra", effort: "low" }
        : { id: "gpt-6-luna", family: "opencode", model: "opencode-go/gpt-6-luna" },
    ];

    const resolvedBlueprint = calmBlueprint;
    const rows = await Promise.all(
      targets.map(async (target): Promise<ModelConvergenceRow> => {
        const started = performance.now();
        let previousFailures = [...seedFindings];
        let converged = false;
        let attempts = 0;
        let lastError: string | undefined;

        for (let attempt = 1; attempt <= 4; attempt++) {
          attempts = attempt;
          const prompt = buildEditPlanPrompt(calmRef, assets, previousFailures);
          const res = await runHeadlessModelJson<unknown>(target, prompt, 120_000);
          if (!res.ok || !res.data) {
            lastError = res.error ?? "Empty model response";
            previousFailures = [...previousFailures, `Response parse error: ${lastError}`];
            continue;
          }
          const parsed = parseTimelineDraftFromModel(res.data, "calm_steady", 4, assets);
          if (!parsed) {
            lastError =
              "Rejected invalid plan (missing/unknown asset, caption coverage <60%, gaps >250ms, or incomplete audioPlan)";
            previousFailures = [lastError];
            continue;
          }

          const candidateMp4 = join(renderDir, `${target.id}_attempt_${attempt}.mp4`);
          renderPlanToMp4(parsed, candidateMp4);
          const renderedMeasure = await measurer(candidateMp4, { evidence: false });
          const timeline = draftToVideoCheckInput(calmRef, parsed.timeline, {
            ...parsed.mediaTargets,
            durationMs: parsed.timeline.totalDurationMs,
            fps: 30,
            width: 540,
            height: 960,
            wavAacCorrelationSamplesErr: 0,
            blackFrames: 0,
            whiteFrames: 0,
            maxFreezeMs: 0,
            allAssetsVerified: true,
          }).timeline;
          const verdict = checkVideoEdit({ measure: renderedMeasure, reference: resolvedBlueprint, timeline });
          if (verdict.passed) {
            converged = true;
            lastError = undefined;
            break;
          }
          const fixes = verdict.findings.filter((f) => f.level === "fix");
          previousFailures = fixes.map((f) => `[${f.code}] ${f.message} Fix: ${f.fixHint}`);
          if (fixes.some((f) => f.code === "unmotivated_punch_in") && !calmRef.allowPunchInZoom) {
            previousFailures.push(
              "CRITICAL: The reference is calm/steady (allowPunchInZoom=false). Set scale=1.0 on EVERY clip (never > 1.0) and never duplicate any broll assetId.",
            );
          }
          lastError = fixes.map((f) => f.code).join(", ");
        }

        return {
          targetId: target.id,
          family: target.family,
          model: target.model,
          badDraftRejected: !badVerdict.passed,
          badDraftCodes,
          attemptsToConverge: attempts,
          convergedPass: converged,
          durationMs: Math.round(performance.now() - started),
          ...(lastError && !converged ? { error: lastError } : {}),
        };
      }),
    );

    return rows;
  } finally {
    rmSync(renderDir, { recursive: true, force: true });
  }
}

async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      deterministic: { type: "boolean", default: false },
      media: { type: "boolean", default: false },
      models: { type: "boolean", default: false },
      "fixtures-dir": { type: "string", default: "/tmp/sony-qa-fixtures" },
      "regen-fixtures": { type: "boolean", default: false },
      "local-review": { type: "string" },
      "local-ref": { type: "string" },
      out: { type: "string" },
    },
  });

  const localReview = values["local-review"];
  if (localReview !== undefined) {
    const p = localReview.trim();
    if (!p) throw new Error("--local-review requires a non-empty file path");
    if (!existsSync(p)) throw new Error(`--local-review file not found: ${p}`);
    if (!values.media) throw new Error("--local-review requires --media");
  }
  const localRef = values["local-ref"];
  if (localRef !== undefined) {
    const p = localRef.trim();
    if (!p) throw new Error("--local-ref requires a non-empty file path");
    if (!existsSync(p)) throw new Error(`--local-ref file not found: ${p}`);
    if (!values.media) throw new Error("--local-ref requires --media");
    if (localReview === undefined) throw new Error("--local-ref requires --local-review");
  }

  const runDet = Boolean(values.deterministic || (!values.media && !values.models));
  const deterministic = runDet ? runDeterministicEval() : undefined;
  const fixturesDir = values["fixtures-dir"] ?? "/tmp/sony-qa-fixtures";
  const mediaRun = values.media
    ? await runMediaEval({
        fixturesDir,
        regenFixtures: Boolean(values["regen-fixtures"]),
        localReview: localReview?.trim(),
        localRef: localRef?.trim(),
      })
    : undefined;
  const media = mediaRun?.rows;
  const models = values.models ? await runModelsEval(fixturesDir, mediaRun?.calmBlueprint) : undefined;

  const markdown = formatSonyQaMarkdown({ deterministic, media, models });
  console.log(markdown);

  if (values.out) {
    mkdirSync(dirname(values.out), { recursive: true });
    writeFileSync(values.out, markdown, "utf8");
    const jsonPath = values.out.replace(/\.md$/i, ".json");
    writeFileSync(jsonPath, JSON.stringify({ deterministic, media, models }, null, 2), "utf8");
  }

  const detFail = deterministic
    ? !deterministic.meets100xTarget ||
      deterministic.uniqueDefective < deterministic.defectiveTotal ||
      deterministic.byFamily.some((f) => f.targetedMatches < f.total)
    : false;
  const mediaFail = media ? media.some((m) => m.expectedPass !== m.actualPass) : false;
  const modelsFail = models ? models.some((m) => !m.badDraftRejected || !m.convergedPass) : false;
  if (detFail || mediaFail || modelsFail) {
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  await main();
}
