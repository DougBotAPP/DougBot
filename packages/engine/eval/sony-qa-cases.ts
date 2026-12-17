/**
 * Standalone 540-case deterministic dataset (420 defective edits across 10 failure
 * families + 120 valid edits across 4 editing styles) for `sony-qa.ts --deterministic`.
 * Kept free of imports from `src/` and free of any non-public data.
 */

export type SonyQaDefectFamily =
  | "none"
  | "unmotivated_punch_in"
  | "aba_zoom_oscillation"
  | "micro_broll_cut"
  | "short_face_return"
  | "duplicate_broll_reuse"
  | "static_talking_stretch"
  | "low_caption_contrast"
  | "audio_mix_violation"
  | "reference_mismatch"
  | "stream_or_timeline_integrity";

export type SonyQaReferenceMood =
  | "calm_steady"
  | "editorial_mixed"
  | "energetic_kinetic"
  | "kinetic_typography"
  | "protocolar_spaced_punch_in";

export interface SonyQaReferenceDraft {
  mood: SonyQaReferenceMood;
  allowPunchInZoom: boolean;
  punchInMaxRatio: number;
  punchInScale?: number;
  minPunchInGapMs?: number;
  maxPunchInsPerMin?: number;
  cutStyle?: "hard_cut" | "mixed";
  medianShotSeconds: number;
  captionStyle: "subtle_lower" | "bold_kinetic" | "scrim_card";
  captionMaxLineCount: number;
  targetLufs: number;
  maxTruePeakDbtp: number;
}

export interface SonyQaTimelineClipDraft {
  id: string;
  track: "aroll" | "broll" | "graphic";
  assetId: string;
  assetKind: "talking_head" | "broll_video" | "photo" | "kinetic_type";
  startMs: number;
  endMs: number;
  sourceInMs: number;
  sourceOutMs: number;
  scale: number;
  isKineticBeat?: boolean;
}

export interface SonyQaCaptionDraft {
  id: string;
  startMs: number;
  endMs: number;
  text: string;
  lineCount: number;
  wcagContrast: number;
  overlapsFace: boolean;
  overlapsPlatformUi: boolean;
  hasDarkScrim: boolean;
}

export interface SonyQaMediaProbeDraft {
  durationMs: number;
  fps: number;
  width: number;
  height: number;
  integratedLufs: number;
  truePeakDbtp: number;
  pauseNoiseFloorDbfs: number;
  estimatedSnrDb: number;
  wavAacCorrelationSamplesErr: number;
  blackFrames: number;
  whiteFrames: number;
  maxFreezeMs: number;
  usedSynthesizedSfx: boolean;
  allAssetsVerified: boolean;
  availableBrollAssets: number;
}

export interface SonyQaTimelineDraft {
  style: SonyQaReferenceMood;
  totalDurationMs: number;
  clips: SonyQaTimelineClipDraft[];
  captions: SonyQaCaptionDraft[];
  authorizedZoomReason?: string;
}

export interface SonyQaSyntheticCase {
  id: string;
  defectFamily: SonyQaDefectFamily;
  expectedPass: boolean;
  reference: SonyQaReferenceDraft;
  timeline: SonyQaTimelineDraft;
  media: SonyQaMediaProbeDraft;
}

function makeReference(mood: SonyQaReferenceMood): SonyQaReferenceDraft {
  if (mood === "energetic_kinetic") {
    return {
      mood,
      allowPunchInZoom: true,
      punchInMaxRatio: 1.18,
      medianShotSeconds: 1.9,
      captionStyle: "bold_kinetic",
      captionMaxLineCount: 2,
      targetLufs: -14.0,
      maxTruePeakDbtp: -1.0,
    };
  }
  if (mood === "kinetic_typography") {
    return {
      mood,
      allowPunchInZoom: true,
      punchInMaxRatio: 1.12,
      medianShotSeconds: 0.65,
      captionStyle: "bold_kinetic",
      captionMaxLineCount: 2,
      targetLufs: -14.0,
      maxTruePeakDbtp: -1.0,
    };
  }
  if (mood === "protocolar_spaced_punch_in") {
    return {
      mood,
      allowPunchInZoom: true,
      punchInMaxRatio: 1.15,
      punchInScale: 1.12,
      minPunchInGapMs: 4500,
      maxPunchInsPerMin: 8,
      cutStyle: "hard_cut",
      medianShotSeconds: 3.1,
      captionStyle: "subtle_lower",
      captionMaxLineCount: 2,
      targetLufs: -14.0,
      maxTruePeakDbtp: -1.0,
    };
  }
  if (mood === "editorial_mixed") {
    return {
      mood,
      allowPunchInZoom: false,
      punchInMaxRatio: 1.0,
      medianShotSeconds: 2.5,
      captionStyle: "scrim_card",
      captionMaxLineCount: 2,
      targetLufs: -14.0,
      maxTruePeakDbtp: -1.0,
    };
  }
  return {
    mood: "calm_steady",
    allowPunchInZoom: false,
    punchInMaxRatio: 1.0,
    medianShotSeconds: 2.8,
    captionStyle: "subtle_lower",
    captionMaxLineCount: 2,
    targetLufs: -14.2,
    maxTruePeakDbtp: -1.0,
  };
}

function buildValidTimelineAndMedia(
  seed: number,
  mood: SonyQaReferenceMood,
): { timeline: SonyQaTimelineDraft; media: SonyQaMediaProbeDraft } {
  if (mood === "kinetic_typography") {
    const beatDurations = [420, 380, 460, 520, 440, 1200, 390, 410, 480, 900];
    const clips: SonyQaTimelineClipDraft[] = [];
    const captions: SonyQaCaptionDraft[] = [];
    let t = 0;
    beatDurations.forEach((baseDur, idx) => {
      const dur = baseDur + ((seed + idx * 3) % 5) * 10;
      const startMs = t;
      const endMs = t + dur;
      t = endMs;
      clips.push({
        id: `kt-${seed}-${idx}`,
        track: idx === 5 || idx === 9 ? "aroll" : "graphic",
        assetId: idx === 5 || idx === 9 ? "aroll-main" : `kinetic-glyph-${idx}`,
        assetKind: idx === 5 || idx === 9 ? "talking_head" : "kinetic_type",
        startMs,
        endMs,
        sourceInMs: (seed * 13 + idx * 17) % 300,
        sourceOutMs: ((seed * 13 + idx * 17) % 300) + dur,
        scale: 1.0,
        isKineticBeat: idx !== 5 && idx !== 9,
      });
      captions.push({
        id: `cap-k-${seed}-${idx}`,
        startMs,
        endMs,
        text: `Frame ${idx + 1} (${seed}) kinetic beat`,
        lineCount: 1,
        wcagContrast: Number((9.0 + (seed % 11) * 0.2).toFixed(2)),
        overlapsFace: false,
        overlapsPlatformUi: false,
        hasDarkScrim: true,
      });
    });
    return {
      timeline: { style: mood, totalDurationMs: t, clips, captions },
      media: {
        durationMs: t,
        fps: 30,
        width: 1080,
        height: 1920,
        integratedLufs: Number((-14.2 + (seed % 5) * 0.1).toFixed(2)),
        truePeakDbtp: Number((-1.8 + (seed % 4) * 0.1).toFixed(2)),
        pauseNoiseFloorDbfs: -52 - (seed % 4),
        estimatedSnrDb: 27 + (seed % 5),
        wavAacCorrelationSamplesErr: seed % 2,
        blackFrames: 0,
        whiteFrames: 0,
        maxFreezeMs: 110 + (seed % 40),
        usedSynthesizedSfx: false,
        allAssetsVerified: true,
        availableBrollAssets: 4,
      },
    };
  }

  if (mood === "protocolar_spaced_punch_in") {
    const d0 = 3600 + (seed % 11) * 60;
    const d1 = 2700 + ((seed >> 1) % 7) * 50;
    const d2 = 2300 + ((seed >> 2) % 7) * 50;
    const d3 = 3700 + (seed % 9) * 60;
    const d4 = 2800 + (seed % 6) * 50;
    const d5 = 2500 + ((seed >> 3) % 7) * 50;
    const punchScale = Number((1.11 + (seed % 4) * 0.01).toFixed(2));
    const seq: Array<{ kind: "talking_head" | "broll_video"; asset: string; dur: number; scale: number }> = [
      { kind: "talking_head", asset: "aroll-main", dur: d0, scale: 1.0 },
      { kind: "talking_head", asset: "aroll-main", dur: d1, scale: punchScale },
      { kind: "broll_video", asset: `broll-${(seed % 4) + 1}`, dur: d2, scale: 1.0 },
      { kind: "talking_head", asset: "aroll-main", dur: d3, scale: 1.0 },
      { kind: "talking_head", asset: "aroll-main", dur: d4, scale: punchScale },
      { kind: "broll_video", asset: `broll-${((seed + 1) % 4) + 1}`, dur: d5, scale: 1.0 },
    ];
    const clips: SonyQaTimelineClipDraft[] = [];
    const captions: SonyQaCaptionDraft[] = [];
    let t = 0;
    seq.forEach((item, idx) => {
      const startMs = t;
      const endMs = t + item.dur;
      t = endMs;
      const srcOffset = seed * 19;
      clips.push({
        id: `proto-${seed}-${idx}`,
        track: item.kind === "talking_head" ? "aroll" : "broll",
        assetId: item.asset,
        assetKind: item.kind,
        startMs,
        endMs,
        sourceInMs: startMs + srcOffset,
        sourceOutMs: endMs + srcOffset,
        scale: item.scale,
      });
      captions.push({
        id: `cap-p-${seed}-${idx}`,
        startMs,
        endMs,
        text: `Explicação objetiva #${seed}-${idx}`,
        lineCount: 1,
        wcagContrast: Number((8.1 + (seed % 11) * 0.25).toFixed(2)),
        overlapsFace: false,
        overlapsPlatformUi: false,
        hasDarkScrim: true,
      });
    });
    return {
      timeline: {
        style: mood,
        totalDurationMs: t,
        clips,
        captions,
        authorizedZoomReason: "Matches protocolar reference spaced dry-cut punch-in cadence",
      },
      media: {
        durationMs: t,
        fps: 30,
        width: 1080,
        height: 1920,
        integratedLufs: Number((-14.2 + (seed % 5) * 0.1).toFixed(2)),
        truePeakDbtp: Number((-1.8 + (seed % 4) * 0.1).toFixed(2)),
        pauseNoiseFloorDbfs: -50 - (seed % 4),
        estimatedSnrDb: 26 + (seed % 5),
        wavAacCorrelationSamplesErr: seed % 2,
        blackFrames: 0,
        whiteFrames: 0,
        maxFreezeMs: 120 + (seed % 50),
        usedSynthesizedSfx: false,
        allAssetsVerified: true,
        availableBrollAssets: 6,
      },
    };
  }

  // Standard 10-segment talking-head + diverse B-roll reel (~22-27s), uniquely parameterized by `seed`
  const jitter = (idx: number, mod = 7, step = 45) => ((seed * (idx + 3) + idx * 17) % mod) * step;
  const seq: Array<{ kind: "talking_head" | "broll_video" | "photo"; asset: string; dur: number; scale?: number }> = [
    { kind: "talking_head", asset: "aroll-main", dur: 2250 + jitter(0) },
    { kind: "broll_video", asset: `broll-${(seed % 5) + 1}`, dur: 2000 + jitter(1) },
    { kind: "talking_head", asset: "aroll-main", dur: 2100 + jitter(2) },
    { kind: "broll_video", asset: `broll-${((seed + 1) % 5) + 1}`, dur: 2200 + jitter(3) },
    { kind: "photo", asset: `photo-${(seed % 2) + 1}`, dur: 1850 + jitter(4) },
    {
      kind: "talking_head",
      asset: "aroll-main",
      dur: 2050 + jitter(5),
      scale: mood === "energetic_kinetic" ? Number((1.1 + (seed % 5) * 0.01).toFixed(2)) : 1.0,
    },
    { kind: "broll_video", asset: `broll-${((seed + 2) % 5) + 1}`, dur: 2250 + jitter(6) },
    { kind: "broll_video", asset: `broll-${((seed + 3) % 5) + 1}`, dur: 1950 + jitter(7) },
    { kind: "talking_head", asset: "aroll-main", dur: 2450 + jitter(8) },
    { kind: "broll_video", asset: `broll-${((seed + 4) % 5) + 1}`, dur: 2100 + jitter(9) },
  ];

  const clips: SonyQaTimelineClipDraft[] = [];
  const captions: SonyQaCaptionDraft[] = [];
  let cursor = 0;
  seq.forEach((item, idx) => {
    const startMs = cursor;
    const endMs = cursor + item.dur;
    cursor = endMs;
    const srcOffset = idx * 300 + (seed % 47) * 20;
    clips.push({
      id: `clip-${seed}-${idx}`,
      track: item.kind === "talking_head" ? "aroll" : "broll",
      assetId: item.asset,
      assetKind: item.kind,
      startMs,
      endMs,
      sourceInMs: srcOffset,
      sourceOutMs: srcOffset + item.dur,
      scale: item.scale ?? 1.0,
    });
    captions.push({
      id: `cap-${seed}-${idx}`,
      startMs,
      endMs,
      text: `Legenda limpa (${seed}/${idx})\nsempre legível no centro`,
      lineCount: 2,
      wcagContrast: Number((6.2 + ((seed + idx) % 13) * 0.25).toFixed(2)),
      overlapsFace: false,
      overlapsPlatformUi: false,
      hasDarkScrim: true,
    });
  });

  return {
    timeline: {
      style: mood,
      totalDurationMs: cursor,
      clips,
      captions,
      ...(mood === "energetic_kinetic" ? { authorizedZoomReason: "Reference emphasis on closing callout" } : {}),
    },
    media: {
      durationMs: cursor,
      fps: 30,
      width: 1080,
      height: 1920,
      integratedLufs: Number((-14.2 + (seed % 5) * 0.1).toFixed(2)),
      truePeakDbtp: Number((-1.8 + (seed % 4) * 0.1).toFixed(2)),
      pauseNoiseFloorDbfs: -49 - (seed % 5),
      estimatedSnrDb: 25 + (seed % 6),
      wavAacCorrelationSamplesErr: seed % 2,
      blackFrames: 0,
      whiteFrames: 0,
      maxFreezeMs: 140 + (seed % 60),
      usedSynthesizedSfx: false,
      allAssetsVerified: true,
      availableBrollAssets: 8,
    },
  };
}

function makeDefectiveCase(
  family: Exclude<SonyQaDefectFamily, "none">,
  idx: number,
  seed: number,
): SonyQaSyntheticCase {
  const mood: SonyQaReferenceMood =
    family === "aba_zoom_oscillation"
      ? idx % 2 === 0
        ? "protocolar_spaced_punch_in"
        : "calm_steady"
      : idx % 3 === 0
        ? "editorial_mixed"
        : "calm_steady";
  const reference = makeReference(mood);
  const { timeline, media } = buildValidTimelineAndMedia(seed, mood);

  switch (family) {
    case "unmotivated_punch_in": {
      const punch = Number((1.12 + (idx % 4) * 0.04).toFixed(2));
      for (const c of timeline.clips) {
        if (c.assetKind === "talking_head" && c !== timeline.clips[0]) c.scale = punch;
      }
      break;
    }
    case "aba_zoom_oscillation": {
      // Genuine A-B-A-B adjacent talking-head scale oscillation within reference punch ceiling,
      // triggering `aba_zoom_oscillation` specifically under both protocolar and calm references.
      const bounceScale = Number((1.12 + (idx % 3) * 0.015).toFixed(3));
      const d = (k: number) => 1350 + ((idx * 37 + k * 71) % 450);
      const brollClips = timeline.clips.filter((c) => c.assetKind === "broll_video").slice(0, 3);
      const rebuilt: SonyQaTimelineClipDraft[] = [
        {
          id: `aba-${seed}-0`,
          track: "aroll",
          assetId: "aroll-main",
          assetKind: "talking_head",
          startMs: 0,
          endMs: 0,
          sourceInMs: 0,
          sourceOutMs: d(0),
          scale: 1.0,
        },
        {
          id: `aba-${seed}-1`,
          track: "aroll",
          assetId: "aroll-main",
          assetKind: "talking_head",
          startMs: 0,
          endMs: 0,
          sourceInMs: d(0),
          sourceOutMs: d(0) + d(1),
          scale: bounceScale,
        },
        {
          id: `aba-${seed}-2`,
          track: "aroll",
          assetId: "aroll-main",
          assetKind: "talking_head",
          startMs: 0,
          endMs: 0,
          sourceInMs: d(0) + d(1),
          sourceOutMs: d(0) + d(1) + d(2),
          scale: 1.0,
        },
        {
          id: `aba-${seed}-3`,
          track: "aroll",
          assetId: "aroll-main",
          assetKind: "talking_head",
          startMs: 0,
          endMs: 0,
          sourceInMs: d(0) + d(1) + d(2),
          sourceOutMs: d(0) + d(1) + d(2) + d(3),
          scale: bounceScale,
        },
        ...brollClips.map((b, bi) => ({ ...b, id: `aba-br-${seed}-${bi}` })),
      ];
      let cursor = 0;
      for (const c of rebuilt) {
        const dur = c.sourceOutMs - c.sourceInMs > 0 ? c.sourceOutMs - c.sourceInMs : 2200;
        c.startMs = cursor;
        c.endMs = cursor + dur;
        cursor = c.endMs;
      }
      timeline.clips = rebuilt;
      timeline.totalDurationMs = cursor;
      timeline.captions = timeline.captions
        .filter((cap) => cap.startMs < cursor)
        .map((cap) => ({ ...cap, endMs: Math.min(cap.endMs, cursor) }));
      media.durationMs = cursor;
      break;
    }
    case "micro_broll_cut": {
      const brollIdx = timeline.clips.findIndex((c) => c.assetKind === "broll_video");
      const clip = brollIdx >= 0 ? timeline.clips[brollIdx] : undefined;
      if (clip) {
        const shrunk = 250 + (idx % 5) * 100; // 250ms..650ms (<800ms)
        const delta = clip.endMs - clip.startMs - shrunk;
        clip.endMs = clip.startMs + shrunk;
        clip.sourceOutMs = clip.sourceInMs + shrunk;
        for (let j = brollIdx + 1; j < timeline.clips.length; j++) {
          const nextClip = timeline.clips[j];
          if (nextClip) {
            nextClip.startMs -= delta;
            nextClip.endMs -= delta;
          }
        }
        timeline.totalDurationMs -= delta;
        media.durationMs -= delta;
      }
      break;
    }
    case "short_face_return": {
      const talkIdx = timeline.clips.findIndex(
        (c, pos) => pos > 0 && pos < timeline.clips.length - 1 && c.assetKind === "talking_head",
      );
      const clip = talkIdx >= 0 ? timeline.clips[talkIdx] : undefined;
      if (clip) {
        const flashMs = 350 + (idx % 5) * 110; // 350ms..790ms (<1000ms face return)
        const delta = clip.endMs - clip.startMs - flashMs;
        clip.endMs = clip.startMs + flashMs;
        clip.sourceOutMs = clip.sourceInMs + flashMs;
        for (let j = talkIdx + 1; j < timeline.clips.length; j++) {
          const nextClip = timeline.clips[j];
          if (nextClip) {
            nextClip.startMs -= delta;
            nextClip.endMs -= delta;
          }
        }
        timeline.totalDurationMs -= delta;
        media.durationMs -= delta;
      }
      break;
    }
    case "duplicate_broll_reuse": {
      const repeatedAsset = "broll-1";
      for (const c of timeline.clips) {
        if (c.assetKind === "broll_video") {
          c.assetId = repeatedAsset;
          c.sourceInMs = 200;
          c.sourceOutMs = 200 + (c.endMs - c.startMs);
        }
      }
      media.availableBrollAssets = 10;
      break;
    }
    case "static_talking_stretch": {
      // Collapse first segment into an unbroken 9.5–12s static stretch
      const stretchMs = 9500 + (idx % 4) * 800;
      const first = timeline.clips[0];
      if (first) {
        const extra = stretchMs - (first.endMs - first.startMs);
        first.endMs = first.startMs + stretchMs;
        first.sourceOutMs = first.sourceInMs + stretchMs;
        for (let j = 1; j < timeline.clips.length; j++) {
          const nextClip = timeline.clips[j];
          if (nextClip) {
            nextClip.startMs += extra;
            nextClip.endMs += extra;
          }
        }
        timeline.totalDurationMs += extra;
        media.durationMs += extra;
      }
      break;
    }
    case "low_caption_contrast": {
      const variant = idx % 3;
      const cap = timeline.captions[idx % timeline.captions.length];
      if (cap) {
        if (variant === 0) {
          cap.wcagContrast = 1.45 + (idx % 5) * 0.25; // < 4.5
          cap.hasDarkScrim = false;
        } else if (variant === 1) {
          cap.overlapsFace = true;
        } else {
          cap.overlapsPlatformUi = true;
        }
      }
      break;
    }
    case "audio_mix_violation": {
      const mode = idx % 5;
      if (mode === 0)
        media.integratedLufs = -8.4; // too hot (> -12.5)
      else if (mode === 1)
        media.integratedLufs = -23.5; // too quiet (< -16.5)
      else if (mode === 2)
        media.truePeakDbtp = -0.2; // clipping (> -1.0)
      else if (mode === 3) {
        media.pauseNoiseFloorDbfs = -28;
        media.estimatedSnrDb = 9.5; // noisy hallway echo (< 15 dB SNR)
      } else {
        media.usedSynthesizedSfx = true;
      }
      break;
    }
    case "reference_mismatch": {
      const variant = idx % 4;
      if (variant === 0) {
        reference.captionStyle = "subtle_lower";
        reference.captionMaxLineCount = 1;
        if (timeline.captions[0]) timeline.captions[0].lineCount = 3;
      } else if (variant === 1) {
        reference.allowPunchInZoom = false;
        if (timeline.clips[2]) timeline.clips[2].scale = 1.2;
      } else if (variant === 2) {
        // Ultra-choppy edit under a calm reference
        reference.medianShotSeconds = 3.2;
        for (const c of timeline.clips) {
          if (c.assetKind === "broll_video") {
            c.endMs = c.startMs + 650;
          }
        }
      } else {
        // Protocolar cadence drift: reference allows spaced 1.12x (>=4500ms apart), edit spams 1.35x every 1.4s
        const proto = makeReference("protocolar_spaced_punch_in");
        Object.assign(reference, proto);
        const spamClips: SonyQaTimelineClipDraft[] = [];
        let cursor = 0;
        for (let k = 0; k < 8; k++) {
          const dur = 1400;
          spamClips.push({
            id: `drift-${k}`,
            track: "aroll",
            assetId: "aroll-main",
            assetKind: "talking_head",
            startMs: cursor,
            endMs: cursor + dur,
            sourceInMs: cursor,
            sourceOutMs: cursor + dur,
            scale: k % 2 === 1 ? 1.35 : 1.0,
          });
          cursor += dur;
        }
        timeline.style = "protocolar_spaced_punch_in";
        timeline.clips = spamClips;
        timeline.totalDurationMs = cursor;
        media.durationMs = cursor;
      }
      break;
    }
    case "stream_or_timeline_integrity": {
      const mode = idx % 5;
      if (mode === 0) media.blackFrames = 14;
      else if (mode === 1) media.maxFreezeMs = 950;
      else if (mode === 2) media.allAssetsVerified = false;
      else if (mode === 3) {
        // Timeline gap > 250ms
        if (timeline.clips[2]) timeline.clips[2].startMs += 400;
      } else {
        media.wavAacCorrelationSamplesErr = 9; // AV drift > 2 samples
      }
      break;
    }
  }

  return {
    id: `${family}-${idx + 1}`,
    defectFamily: family,
    expectedPass: false,
    reference,
    timeline,
    media,
  };
}

const DEFECT_COUNTS: ReadonlyArray<{ family: Exclude<SonyQaDefectFamily, "none">; count: number }> = [
  { family: "unmotivated_punch_in", count: 50 },
  { family: "aba_zoom_oscillation", count: 40 },
  { family: "micro_broll_cut", count: 45 },
  { family: "short_face_return", count: 45 },
  { family: "duplicate_broll_reuse", count: 45 },
  { family: "static_talking_stretch", count: 40 },
  { family: "low_caption_contrast", count: 45 },
  { family: "audio_mix_violation", count: 45 },
  { family: "reference_mismatch", count: 50 },
  { family: "stream_or_timeline_integrity", count: 30 },
];

/**
 * Generates 560 deterministic evaluation cases (435 defective edits + 125 valid edits).
 */
export function generateSonyQaSyntheticCases(): SonyQaSyntheticCase[] {
  const cases: SonyQaSyntheticCase[] = [];
  let nextSeed = 1;

  for (const { family, count } of DEFECT_COUNTS) {
    for (let i = 0; i < count; i++) {
      cases.push(makeDefectiveCase(family, i, nextSeed++));
    }
  }

  const validMoods: SonyQaReferenceMood[] = [
    "calm_steady",
    "editorial_mixed",
    "energetic_kinetic",
    "kinetic_typography",
    "protocolar_spaced_punch_in",
  ];
  for (let i = 0; i < 125; i++) {
    const mood = validMoods[i % validMoods.length] ?? "calm_steady";
    const reference = makeReference(mood);
    const { timeline, media } = buildValidTimelineAndMedia(1000 + i, mood);
    cases.push({
      id: `valid-${mood}-${i + 1}`,
      defectFamily: "none",
      expectedPass: true,
      reference,
      timeline,
      media,
    });
  }

  return cases;
}
