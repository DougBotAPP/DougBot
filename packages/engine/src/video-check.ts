import {
  type VideoCameraEvent,
  type VideoEvidenceMarks,
  type VideoMeasure,
  type VideoMeasureGap,
  type VideoShot,
  videoEvidenceMarks,
} from "@dougbot/adapters";
import { isClicheSystemFont } from "./sony-fonts";
import { CAMERA_SCALE_CEILING, type CameraPolicy, VIDEO_TEMPLATES } from "./video-templates";
import type { CameraPolicyMode, VideoTimelineClip, VideoTimelineEffect, VideoTimelineProject } from "./video-timeline";

/*
 * Whether an edit is ready for a person to review, decided in code from what was measured of its render
 * (docs/adr/doug-0007-video-review.md, addendum 2026-12-15). A reference video becomes a blueprint once: its camera's
 * style (steady, a punch-in now and then, often, on every beat) with the limits that keep an edit inside it, its
 * cadence and its sound. An edit is then checked against that blueprint, else its house template's camera policy,
 * else a talking head's: every finding has its time in the video and what to do about it. `fix` findings keep the
 * edit from going to review; `look` findings are told and let through.
 */

/** Each limit the check holds an edit to, and why it is that number. */
export const VIDEO_CHECK_LIMITS = {
  /** Picture and sound longer than one another by more than this: they drift. */
  avDesyncMs: 150,
  /** Off the loudness target by more than this (LU): a fix; by more than `loudnessLookLu`, a look. */
  loudnessFixLu: 1.5,
  loudnessLookLu: 0.5,
  /** True peak above this (dBTP) clips on a phone's decoder; above `truePeakLookDbtp`, it has no margin. */
  truePeakFixDbtp: -0.8,
  truePeakLookDbtp: -1,
  /** The pauses' floor above this (dBFS): hiss, a room or a fridge under the voice. */
  noiseFloorLookDb: -45,
  /** The speech under this far above its floor (dB): hard to follow on a phone's speaker. */
  snrLookDb: 18,
  /** Both louder noise than `noiseFloorFixDb` and speech closer than `snrFixDb`: uncleaned hallway noise. */
  noiseFloorFixDb: -32,
  snrFixDb: 12,
  /** A silence this long inside the video: a pause nobody cut. */
  deadSilenceMs: 600,
  /** A timeline and its render whose lengths differ by more than this aren't the same cut. */
  durationSlackMs: 500,
  /** An internal gap longer than this on every picture track leaves an accidental black hole. */
  timelineGapFixMs: 250,
  /** A face on screen this long or more before it is gone again. */
  faceReturnMs: 1000,
  /** The talking head held this long with no cut, insert or camera change. */
  staticStretchMs: 7500,
  /** A reference of one take on the face, its shots this long or longer: long takes are its style. */
  pureFaceShotMs: 8000,
  /** A stall this long in a shot that was moving: a fix; from `freezeLookMs`, a look. */
  freezeFixMs: 900,
  freezeLookMs: 500,
  /** A picture held still this long: a look. */
  stillLookMs: 1500,
  /** WCAG's least contrast for words on a picture, and maximum subtitle lines per block. */
  captionContrast: 4.5,
  maxCaptionLines: 2,
  /** How far past the scale limit a measured scale may read (the fit's own step). */
  scaleSlack: 0.02,
  /** Fewer cuts than this, or a reference shorter than `cadenceMinMs`, says nothing of a cadence. */
  cadenceMinCuts: 3,
  cadenceMinMs: 6000,
  /** The edit's median shot over the reference's: outside these, a fix; outside the look band, a look. */
  cadenceFixRatio: [0.45, 2.2] as const,
  cadenceLookRatio: [0.6, 1.6] as const,
  /** Maximum upscale ratio before B-roll softens noticeably in 1080x1920. */
  maxBrollUpscale: 1.5,
  /** Minimum B-roll playback speed (R17: play B-roll at 1.0x, never slow-mo stretch to pad a slot). */
  minBrollSpeed: 0.85,
  /** Mean luma jump between ungraded B-roll and neighboring A-roll that warrants a grading look. */
  brollLumaJumpLook: 95,
  /** Maximum raw B-roll gain (dB) allowed while overlapping speech/A-roll before clashing with voice. */
  brollVoiceClashDb: -18,
};

const L = VIDEO_CHECK_LIMITS;

export type VideoCheckCode =
  | "unreadable_media"
  | "no_picture"
  | "missing_audio"
  | "silent_audio_track"
  | "av_desync"
  | "non_monotonic_pts"
  | "black_flash"
  | "white_flash"
  | "mid_shot_freeze"
  | "micro_flash_cut"
  | "short_face_return"
  | "duplicate_broll_reuse"
  | "broll_over_upscaled"
  | "broll_speed_stretch"
  | "broll_grade_mismatch"
  | "broll_craft"
  | "broll_audio_clash"
  | "html_aesthetic"
  | "fake_live_fx"
  | "unmotivated_punch_in"
  | "aba_zoom_oscillation"
  | "static_talking_stretch"
  | "low_caption_contrast"
  | "caption_unsafe_zone"
  | "caption_grid_jitter"
  | "static_lettering"
  | "monotonous_lettering"
  | "audio_loudness_out_of_range"
  | "audio_true_peak_clip"
  | "timeline_integrity"
  | "reference_cadence_drift"
  | "variable_frame_rate"
  | "dropped_frames"
  | "picture_cropped"
  | "audio_noise_floor"
  | "low_speech_snr"
  | "dead_silence"
  | "partial_measure";

export interface VideoCheckFinding {
  code: VideoCheckCode;
  /** `fix`: the edit doesn't go to review until it is fixed; `look`: worth a look, let through. */
  level: "fix" | "look";
  atMs?: number;
  endMs?: number;
  message: string;
  fixHint: string;
}

/** The camera an edit keeps to: a template's policy, or one read from a reference. */
export interface VideoCheckPolicy {
  mode: CameraPolicyMode;
  source: "reference" | "template" | "timeline" | "default";
  maxPunchesPerMin: number;
  minPunchSpacingMs: number;
  maxScale: number;
  allowAlternatingZoom: boolean;
  zoomByDefault: boolean;
  minInsertMs: number;
  minFaceReturnMs: number;
  deduplicateBroll: boolean;
  targetLufs: number;
}

export interface VideoCheckResult {
  /** False when the video couldn't be measured here (no ffmpeg, out of time): nothing was decided. */
  checked: boolean;
  /** Checked and no `fix` finding. */
  passed: boolean;
  /** 0 to 100: 100 with nothing found, a fix costs far more than a look. */
  score: number;
  summary: string;
  policy: VideoCheckPolicy;
  findings: VideoCheckFinding[];
  /** What the check read, for the person and the agent. */
  measured: {
    durationMs: number;
    width: number | null;
    height: number | null;
    fps: number | null;
    cuts: number;
    medianShotMs: number | null;
    scaleChanges: number;
    integratedLufs: number | null;
    truePeakDbtp: number | null;
    noiseFloorDb: number | null;
    snrDb: number | null;
  };
}

/** The edit's camera limits, as a reference sets them. */
export interface ReferenceCamera {
  maxPunchesPerMin: number;
  minPunchSpacingMs: number;
  maxScale: number;
  allowAlternatingZoom: boolean;
  zoomByDefault: boolean;
}

/**
 * The blueprint's own version: one kept from an earlier version is measured again, never read as this one. Raise it
 * whenever `buildReferenceBlueprint` reads a measure differently.
 */
export const REFERENCE_BLUEPRINT_VERSION = 5;

/** A reference video, read once: its style, the limits it sets an edit, and what they come from. */
export interface ReferenceBlueprint {
  version: number;
  analyzerVersion: string;
  coverage: VideoMeasure["coverage"];
  durationMs: number;
  orientation: Orientation | null;
  style: CameraPolicyMode;
  camera: ReferenceCamera;
  cadence: {
    cuts: number;
    cutsPerMin: number;
    /** The shots' median length (the inner shots when there are three or more: the first and last may be cut short). */
    medianShotMs: number | null;
    /** Inner shots under 0.8 s, as a share of the inner shots. */
    shortShotShare: number;
    /** Camera setups or pictures: the main one and every other. */
    setups: number;
    /** Every shot is the main setup: no insert, no B-roll. */
    pureFace: boolean;
    /** The longest stretch of the main setup with no cut or camera change. */
    longestHoldMs: number;
    /** The same B-roll is used more than once. */
    reusesBroll: boolean;
    /** Black or white flash frames. */
    flashes: number;
  };
  moves: {
    /** Punch-ins and resets. */
    scaleChanges: number;
    perMin: number;
    mostInAMinute: number;
    minSpacingMs: number | null;
    /** The largest scale reached, a punch-in's or a push's (1: none). */
    maxScale: number;
    /** In, out and in again. */
    alternates: boolean;
    /** Slow pushes and pulls. */
    drifts: number;
  };
  captions: { seen: boolean; onDarkBox: boolean } | null;
  sound: { integratedLufs: number | null; truePeakDbtp: number | null; silent: boolean };
  frameByFrame?: {
    totalFrames: number;
    pairsAnalyzed: number;
    nativeFpsRational: string | null;
    deep: boolean;
  };
  lettering?: {
    events: number;
    primaryRegion: "upper" | "middle" | "lower" | null;
    medianEntryFrames: number | null;
    medianHoldFrames: number | null;
  };
  motionBlur?: {
    events: number;
    nearCutEvents: number;
    dominantDirection: "horizontal" | "vertical" | "radial_or_general" | null;
    medianEstimatedShutter: number | null;
  };
  /** The moments its evidence shows, to show them again without measuring it (`createFfmpegVideoEvidence`). */
  marks: VideoEvidenceMarks | null;
  /** What an edit following it does, in plain words for the editor. */
  rules: string[];
  summary: string;
}

export type Orientation = "portrait" | "landscape" | "square";

/** `m:ss.t`, as an editor reads a time. */
export function videoTimecode(ms: number): string {
  const tenths = Math.max(0, Math.round(ms / 100));
  const minutes = Math.floor(tenths / 600);
  const seconds = Math.floor((tenths % 600) / 10);
  return `${minutes}:${String(seconds).padStart(2, "0")}.${tenths % 10}`;
}

const tc = videoTimecode;
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const times = (n: number) => `${n.toFixed(2)}×`;
const round = (n: number, places = 0) => {
  const k = 10 ** places;
  return Math.round(n * k) / k;
};

function orientationOf(width: number | null | undefined, height: number | null | undefined): Orientation | null {
  if (!width || !height) return null;
  const ratio = width / height;
  return ratio >= 1.15 ? "landscape" : ratio <= 1 / 1.15 ? "portrait" : "square";
}

const median = (values: number[]): number | null => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? (sorted[mid] as number) : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
};

const isScaleChange = (c: VideoCameraEvent) => c.kind === "punch_in" || c.kind === "reset";
/** How far a camera event takes the picture from the frame as shot: a reset's, back the other way. */
const reach = (c: VideoCameraEvent) => (c.scaleRatio >= 1 ? c.scaleRatio : 1 / Math.max(0.01, c.scaleRatio));

/** First index `i` with `arr[i] >= target` (or `arr.length` if none). */
function lowerBoundNum(arr: ArrayLike<number>, target: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((arr[mid] as number) < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** First index `i` with `arr[i] > target` (or `arr.length` if none). */
function upperBoundNum(arr: ArrayLike<number>, target: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((arr[mid] as number) <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function hasPointWithin(sortedPoints: ArrayLike<number>, target: number, radius: number): boolean {
  if (sortedPoints.length === 0) return false;
  const idx = lowerBoundNum(sortedPoints, target - radius);
  return idx < sortedPoints.length && Math.abs((sortedPoints[idx] as number) - target) <= radius;
}

/**
 * Static interval index backed by start-sorted arrays, prefix `maxEnd` (O(log N) existence queries), and a flat
 * max-end segment tree (O(log N + K log N) enumeration even when long background clips span the entire timeline).
 */
class IntervalIndex<T> {
  readonly n: number;
  private readonly items: T[];
  private readonly origIdx: Int32Array;
  private readonly starts: Float64Array;
  private readonly prefixMaxEnd: Float64Array;
  private readonly size: number;
  private readonly segMaxEnd: Float64Array;

  constructor(list: readonly T[], startOf: (item: T) => number, endOf: (item: T) => number) {
    const n = list.length;
    this.n = n;
    if (n === 0) {
      this.items = [];
      this.origIdx = new Int32Array(0);
      this.starts = new Float64Array(0);
      this.prefixMaxEnd = new Float64Array(0);
      this.size = 0;
      this.segMaxEnd = new Float64Array(0);
      return;
    }
    const order = Array.from({ length: n }, (_, i) => i);
    order.sort((a, b) => startOf(list[a] as T) - startOf(list[b] as T) || a - b);
    const items = new Array<T>(n);
    const origIdx = new Int32Array(n);
    const starts = new Float64Array(n);
    const prefixMaxEnd = new Float64Array(n);
    let size = 1;
    while (size < n) size <<= 1;
    const segMaxEnd = new Float64Array(size << 1);
    segMaxEnd.fill(-Infinity);
    let maxEnd = -Infinity;
    for (let i = 0; i < n; i++) {
      const oi = order[i] as number;
      const item = list[oi] as T;
      const e = endOf(item);
      items[i] = item;
      origIdx[i] = oi;
      starts[i] = startOf(item);
      if (e > maxEnd) maxEnd = e;
      prefixMaxEnd[i] = maxEnd;
      segMaxEnd[size + i] = e;
    }
    for (let p = size - 1; p >= 1; p--) {
      const l = segMaxEnd[p << 1] as number;
      const r = segMaxEnd[(p << 1) | 1] as number;
      segMaxEnd[p] = l > r ? l : r;
    }
    this.items = items;
    this.origIdx = origIdx;
    this.starts = starts;
    this.prefixMaxEnd = prefixMaxEnd;
    this.size = size;
    this.segMaxEnd = segMaxEnd;
  }

  /** Whether any indexed interval satisfies `item.start < endMs && item.end > startMs`. */
  hasOverlap(startMs: number, endMs: number): boolean {
    if (this.n === 0) return false;
    const hi = lowerBoundNum(this.starts, endMs) - 1;
    return hi >= 0 && (this.prefixMaxEnd[hi] as number) > startMs;
  }

  /**
   * Visits every indexed interval matching `start (< or <=) startBound && end > minEndExclusive`.
   * Return `true` from `cb` to stop early.
   */
  forEachMatching(
    maxStartInclusive: boolean,
    startBound: number,
    minEndExclusive: number,
    cb: (item: T, origIdx: number) => boolean | undefined,
  ): void {
    if (this.n === 0) return;
    const hi =
      (maxStartInclusive ? upperBoundNum(this.starts, startBound) : lowerBoundNum(this.starts, startBound)) - 1;
    if (hi < 0 || (this.prefixMaxEnd[hi] as number) <= minEndExclusive) return;
    const stackNode: number[] = [1];
    const stackL: number[] = [0];
    const stackR: number[] = [this.size - 1];
    while (stackNode.length > 0) {
      const node = stackNode.pop() as number;
      const l = stackL.pop() as number;
      const r = stackR.pop() as number;
      if (l > hi || (this.segMaxEnd[node] as number) <= minEndExclusive) continue;
      if (l === r) {
        if (l < this.n && cb(this.items[l] as T, this.origIdx[l] as number) === true) return;
        continue;
      }
      const mid = (l + r) >> 1;
      const rightNode = (node << 1) | 1;
      if (mid + 1 <= hi && (this.segMaxEnd[rightNode] as number) > minEndExclusive) {
        stackNode.push(rightNode);
        stackL.push(mid + 1);
        stackR.push(r);
      }
      const leftNode = node << 1;
      if ((this.segMaxEnd[leftNode] as number) > minEndExclusive) {
        stackNode.push(leftNode);
        stackL.push(l);
        stackR.push(mid);
      }
    }
  }

  /** All intervals overlapping `[startMs, endMs)`, in their original input array order. */
  queryOrdered(startMs: number, endMs: number): T[] {
    if (this.n === 0) return [];
    const hits: { item: T; origIdx: number }[] = [];
    this.forEachMatching(false, endMs, startMs, (item, origIdx) => {
      hits.push({ item, origIdx });
      return undefined;
    });
    if (hits.length > 1) hits.sort((a, b) => a.origIdx - b.origIdx);
    return hits.map((h) => h.item);
  }

  /** Whether any interval overlapping `[startMs, endMs)` satisfies `pred`. */
  someOverlapping(startMs: number, endMs: number, pred: (item: T) => boolean): boolean {
    let found = false;
    this.forEachMatching(false, endMs, startMs, (item) => {
      if (pred(item)) {
        found = true;
        return true;
      }
      return undefined;
    });
    return found;
  }

  /** First match in original array order satisfying `start (< or <=) startBound && end > minEndExclusive`. */
  firstOrigMatch(maxStartInclusive: boolean, startBound: number, minEndExclusive: number): T | null {
    let best: T | null = null;
    let bestIdx = Number.POSITIVE_INFINITY;
    this.forEachMatching(maxStartInclusive, startBound, minEndExclusive, (item, origIdx) => {
      if (origIdx < bestIdx) {
        bestIdx = origIdx;
        best = item;
      }
      return undefined;
    });
    return best;
  }
}

/**
 * Coordinate-compressed min-index segment tree over source `[inMs, outMs)` ranges: answers the earliest prior clip
 * index `j < i` overlapping `[L, R)` in O(log N) even when every B-roll clip reuses the same source stretch.
 */
class SourceRangeMinTree {
  private readonly size: number;
  private readonly nodeMin: Int32Array;
  private readonly subMin: Int32Array;
  static readonly INF = 0x7fffffff;

  constructor(elementaryCount: number) {
    let size = 1;
    while (size < elementaryCount) size <<= 1;
    this.size = size;
    this.nodeMin = new Int32Array(size << 1);
    this.subMin = new Int32Array(size << 1);
    this.nodeMin.fill(SourceRangeMinTree.INF);
    this.subMin.fill(SourceRangeMinTree.INF);
  }

  query(ql: number, qr: number): number {
    if (ql >= qr) return SourceRangeMinTree.INF;
    return this.queryNode(1, 0, this.size, ql, qr);
  }

  private queryNode(node: number, nl: number, nr: number, ql: number, qr: number): number {
    if (ql >= nr || qr <= nl) return SourceRangeMinTree.INF;
    const own = this.nodeMin[node] as number;
    if (ql <= nl && nr <= qr) {
      const sub = this.subMin[node] as number;
      return own < sub ? own : sub;
    }
    const mid = (nl + nr) >>> 1;
    let best = own;
    if (ql < mid) {
      const left = this.queryNode(node << 1, nl, mid, ql, qr);
      if (left < best) best = left;
    }
    if (qr > mid) {
      const right = this.queryNode((node << 1) | 1, mid, nr, ql, qr);
      if (right < best) best = right;
    }
    return best;
  }

  /** Records clip index `idx` (called in strictly increasing order `0, 1, 2, ...`) over `[ql, qr)`. */
  update(ql: number, qr: number, idx: number): void {
    if (ql >= qr) return;
    this.updateNode(1, 0, this.size, ql, qr, idx);
  }

  private updateNode(node: number, nl: number, nr: number, ql: number, qr: number, idx: number): void {
    if (ql >= nr || qr <= nl) return;
    if ((this.nodeMin[node] as number) <= idx) return;
    if (ql <= nl && nr <= qr) {
      this.nodeMin[node] = idx;
      if (idx < (this.subMin[node] as number)) this.subMin[node] = idx;
      return;
    }
    if (idx < (this.subMin[node] as number)) this.subMin[node] = idx;
    const mid = (nl + nr) >>> 1;
    if (ql < mid) this.updateNode(node << 1, nl, mid, ql, qr, idx);
    if (qr > mid) this.updateNode((node << 1) | 1, mid, nr, ql, qr, idx);
  }
}

function medianShotMsOf(shots: readonly VideoShot[]): number | null {
  const inner = shots.length >= 3 ? shots.slice(1, -1) : shots;
  return median(inner.map((s) => s.durationMs));
}

/** The cadence of a measured video: cuts, shot lengths, setups and the main setup's longest hold. */
function cadenceOf(measure: VideoMeasure): ReferenceBlueprint["cadence"] {
  const shots = measure.shots;
  const inner = shots.length >= 3 ? shots.slice(1, -1) : shots;
  const minutes = Math.max(measure.durationMs, 1) / 60_000;
  const setups = new Set(shots.filter((s) => !s.flat).map((s) => s.group)).size;
  const pictured = shots.filter((s) => !s.flat);
  let longestHoldMs = 0;
  for (const h of holdsOf(measure)) {
    const len = h.endMs - h.startMs;
    if (len > longestHoldMs) longestHoldMs = len;
  }
  return {
    cuts: measure.cutsMs.length,
    cutsPerMin: round(measure.cutsMs.length / minutes, 1),
    medianShotMs: median(inner.map((s) => s.durationMs)),
    shortShotShare: inner.length ? round(inner.filter((s) => s.durationMs < 800).length / inner.length, 2) : 0,
    setups,
    pureFace: pictured.length > 0 && pictured.every((s) => s.aRoll),
    longestHoldMs,
    reusesBroll: measure.duplicateShots.length > 0,
    flashes: measure.flashes.length,
  };
}

/** Stretches of the main setup with no cut and no camera change. */
function holdsOf(measure: VideoMeasure): Array<{ startMs: number; endMs: number }> {
  const holds: Array<{ startMs: number; endMs: number }> = [];
  const sortedCamera = [...measure.camera].sort((a, b) => a.atMs - b.atMs);
  const camTimes = new Float64Array(sortedCamera.length);
  for (let i = 0; i < sortedCamera.length; i++) camTimes[i] = (sortedCamera[i] as VideoCameraEvent).atMs;
  for (const shot of measure.shots) {
    if (!shot.aRoll || shot.flat) continue;
    let from = shot.startMs;
    for (
      let k = upperBoundNum(camTimes, shot.startMs);
      k < sortedCamera.length && (camTimes[k] as number) < shot.endMs;
      k++
    ) {
      const move = sortedCamera[k] as VideoCameraEvent;
      if (move.atMs > from) holds.push({ startMs: from, endMs: move.atMs });
      from = Math.max(from, move.endMs);
    }
    if (shot.endMs > from) holds.push({ startMs: from, endMs: shot.endMs });
  }
  return holds;
}

/** The camera's scale changes of a measured video, as counts, rates and spacing. */
function movesOf(measure: VideoMeasure): ReferenceBlueprint["moves"] {
  const changes = measure.camera.filter(isScaleChange).sort((a, b) => a.atMs - b.atMs);
  const minutes = Math.max(measure.durationMs, 15_000) / 60_000;
  let minSpacing: number | null = null;
  for (let i = 1; i < changes.length; i++) {
    const gap = (changes[i] as VideoCameraEvent).atMs - (changes[i - 1] as VideoCameraEvent).atMs;
    minSpacing = minSpacing === null ? gap : Math.min(minSpacing, gap);
  }
  let maxScale = 1;
  let drifts = 0;
  for (const c of measure.camera) {
    const r = reach(c);
    if (r > maxScale) maxScale = r;
    if (c.kind === "push" || c.kind === "pull") drifts++;
  }
  const shotIndex = new IntervalIndex(
    measure.shots,
    (s) => s.startMs,
    (s) => s.endMs,
  );
  return {
    scaleChanges: changes.length,
    perMin: round(changes.length / minutes, 1),
    mostInAMinute: mostInAMinute(changes),
    minSpacingMs: minSpacing,
    maxScale: round(maxScale, 3),
    alternates: alternations(changes, 8000, measure.shots, shotIndex).length > 0,
    drifts,
  };
}

function mostInAMinute(changes: VideoCameraEvent[]): number {
  let most = 0;
  let j = 0;
  for (let i = 0; i < changes.length; i++) {
    const startAt = (changes[i] as VideoCameraEvent).atMs;
    if (j < i) j = i;
    while (j < changes.length && (changes[j] as VideoCameraEvent).atMs - startAt < 60_000) j++;
    const n = j - i;
    if (n > most) most = n;
  }
  return most;
}

function shotGroupAt(shots: VideoShot[], atMs: number, shotIndex?: IntervalIndex<VideoShot>): number | null {
  if (shotIndex) {
    const hit = shotIndex.firstOrigMatch(true, atMs, atMs);
    if (hit) return hit.group;
  } else {
    for (const s of shots) {
      if (atMs >= s.startMs && atMs < s.endMs) return s.group;
    }
  }
  const last = shots[shots.length - 1];
  if (last && atMs === last.endMs) return last.group;
  return null;
}

/**
 * The picture's scale going in, out and in again on the same shot setup (a change at a cut after an insert isn't a
 * bounce), evaluated independently per shot group so interleaved B-roll moves cannot mask talking-head oscillation.
 */
function alternations(
  changes: VideoCameraEvent[],
  withinMs = 8000,
  shots: VideoShot[] = [],
  shotIndex?: IntervalIndex<VideoShot>,
): Array<{ startMs: number; endMs: number; steps: number }> {
  const onShot = changes.filter((c) => c.via !== "across_cut").sort((a, b) => a.atMs - b.atMs);
  const byGroup = new Map<number, VideoCameraEvent[]>();
  for (const c of onShot) {
    const g = shots.length > 0 ? (shotGroupAt(shots, c.atMs, shotIndex) ?? -1) : -1;
    const list = byGroup.get(g);
    if (list) list.push(c);
    else byGroup.set(g, [c]);
  }
  const runs: Array<{ startMs: number; endMs: number; steps: number }> = [];
  for (const groupEvents of byGroup.values()) {
    let run: VideoCameraEvent[] = [];
    const close = () => {
      // In, out, in: three changes at least, starting with a punch-in.
      const from = run.findIndex((c) => c.kind === "punch_in");
      const steps = from < 0 ? 0 : run.length - from;
      if (steps >= 3)
        runs.push({
          startMs: (run[from] as VideoCameraEvent).atMs,
          endMs: (run[run.length - 1] as VideoCameraEvent).atMs,
          steps,
        });
      run = [];
    };
    for (const c of groupEvents) {
      const last = run[run.length - 1];
      if (last && (c.kind === last.kind || c.atMs - last.atMs > withinMs)) close();
      run.push(c);
    }
    close();
  }
  return runs.sort((a, b) => a.startMs - b.startMs);
}

/** The style a reference's measures read as: kinetic cutting first, then whether and how its camera changes scale. */
function styleOf(cadence: ReferenceBlueprint["cadence"], moves: ReferenceBlueprint["moves"]): CameraPolicyMode {
  const fastCuts = cadence.medianShotMs !== null && cadence.medianShotMs < 900 && cadence.cutsPerMin >= 40;
  const beats = cadence.cuts >= 4 && cadence.shortShotShare >= 0.4;
  const zooms = moves.perMin >= 15 && moves.minSpacingMs !== null && moves.minSpacingMs < 2000;
  if (fastCuts || beats || zooms) return "kinetic";
  if (moves.scaleChanges === 0) return "steady";
  if (
    (moves.minSpacingMs === null || moves.minSpacingMs >= 2500) &&
    moves.maxScale <= CAMERA_SCALE_CEILING + L.scaleSlack
  )
    return "protocolar_spaced_punch_in";
  return "dynamic";
}

const ceiling = (scale: number) => round(Math.min(CAMERA_SCALE_CEILING, scale), 2);
const hundred = (ms: number) => Math.round(ms / 100) * 100;

/** The limits a style sets an edit, from what its reference does. */
function cameraOf(style: CameraPolicyMode, moves: ReferenceBlueprint["moves"]): ReferenceCamera {
  const measured = Math.min(CAMERA_SCALE_CEILING, moves.maxScale);
  switch (style) {
    case "steady":
      // No punch at all; a drift as slow and small as a calm style's (or the reference's own).
      return {
        maxPunchesPerMin: 0,
        minPunchSpacingMs: 0,
        maxScale: ceiling(Math.max(1.1, measured + 0.03)),
        allowAlternatingZoom: false,
        zoomByDefault: false,
      };
    case "protocolar_spaced_punch_in":
      // What the reference does, no more: its rate, its room between changes, its largest scale.
      return {
        maxPunchesPerMin: Math.max(1, moves.mostInAMinute, Math.ceil(moves.perMin)),
        minPunchSpacingMs: moves.minSpacingMs === null ? 4000 : Math.max(2500, hundred(moves.minSpacingMs)),
        maxScale: ceiling(measured + 0.03),
        allowAlternatingZoom: moves.alternates,
        zoomByDefault: false,
      };
    case "dynamic":
      return {
        maxPunchesPerMin: Math.max(4, Math.ceil(moves.perMin * 1.5)),
        minPunchSpacingMs: moves.minSpacingMs === null ? 1500 : Math.max(800, hundred(moves.minSpacingMs * 0.75)),
        maxScale: ceiling(measured + 0.05),
        allowAlternatingZoom: moves.alternates,
        zoomByDefault: true,
      };
    case "kinetic":
      return {
        maxPunchesPerMin: Math.max(12, Math.ceil(moves.perMin * 1.5)),
        minPunchSpacingMs: moves.minSpacingMs === null ? 500 : Math.max(300, hundred(moves.minSpacingMs * 0.75)),
        maxScale: CAMERA_SCALE_CEILING,
        allowAlternatingZoom: true,
        zoomByDefault: true,
      };
  }
}

/** Each camera style, as the tools say it. */
export const CAMERA_STYLE_WORDS: Record<CameraPolicyMode, string> = {
  steady: "steady (the camera holds its framing)",
  protocolar_spaced_punch_in: "a punch-in now and then, with room between",
  dynamic: "dynamic (frequent punch-ins)",
  kinetic: "kinetic (cuts and zooms on the beat)",
};

function rulesOf(b: Omit<ReferenceBlueprint, "rules" | "summary">): string[] {
  const { camera, cadence, style } = b;
  const rules: string[] = [];
  if (style === "steady") {
    rules.push(`Camera: hold the framing. No punch-ins or resets; at most a slow push to ${times(camera.maxScale)}.`);
  } else if (style === "kinetic") {
    rules.push(
      `Camera and cuts on the beat: short shots and zooms are the style, up to ${camera.maxPunchesPerMin} scale changes a minute, up to ${times(camera.maxScale)}.`,
    );
  } else {
    rules.push(
      `Camera: ${style === "dynamic" ? "frequent punch-ins are the style" : "punch in only to stress a key word"}: at most ${camera.maxPunchesPerMin} scale changes a minute, ${seconds(camera.minPunchSpacingMs)} apart at least, never past ${times(camera.maxScale)}.`,
    );
    rules.push(
      camera.allowAlternatingZoom
        ? "The scale may go in and back out, with that room between."
        : "Never bounce the scale in and out on every pause: a punch-in holds until a cut.",
    );
  }
  if (cadence.medianShotMs !== null && cadence.cuts >= L.cadenceMinCuts) {
    rules.push(
      `Cuts: about ${Math.round(cadence.cutsPerMin)} a minute, shots around ${seconds(cadence.medianShotMs)} (median).`,
    );
  }
  if (cadence.pureFace) rules.push("One take on the face: few cuts, no inserts.");
  else {
    rules.push(
      `The face stays on screen ${seconds(L.faceReturnMs)} at least between inserts; an insert stays ${seconds(800)} at least${style === "kinetic" ? " unless it is a cut on the beat" : ""}.`,
    );
    rules.push(
      `No stretch of the talking head longer than ${seconds(L.staticStretchMs)} without a cut, insert or move.`,
    );
    if (!cadence.reusesBroll) rules.push("Never the same B-roll twice.");
  }
  if (b.captions?.seen)
    rules.push(
      `Captions in the middle band (60–80% down)${b.captions.onDarkBox ? ", on a dark box" : ""}, never at the top or bottom.`,
    );
  else rules.push("Captions in the middle band (60–80% down), at 4.5:1 contrast or more, never at the top or bottom.");
  rules.push(
    b.sound.silent
      ? "The reference has no sound: take its pace from the picture; master the edit at -14 LUFS, true peak under -1 dBTP."
      : "Master at -14 LUFS integrated, true peak under -1 dBTP.",
  );
  if (b.frameByFrame) {
    rules.push(
      `Frame coverage: ${b.frameByFrame.totalFrames} frames decoded (${b.frameByFrame.pairsAnalyzed} consecutive pairs${b.frameByFrame.nativeFpsRational ? ` at ${b.frameByFrame.nativeFpsRational} fps` : ""}). Match cuts and lettering in native frames, never 1 fps.`,
    );
  }
  if (b.lettering && b.lettering.events > 0) {
    rules.push(
      `Lettering: ${b.lettering.events} measured event(s)${b.lettering.primaryRegion ? ` mostly in ${b.lettering.primaryRegion}` : ""}${b.lettering.medianEntryFrames !== null ? `, median entry ~${b.lettering.medianEntryFrames}f, hold ~${b.lettering.medianHoldFrames ?? 1}f` : ""}. Check per-glyph local contrast (>=4.5:1 small, >=3:1 display).`,
    );
  }
  if (b.motionBlur && b.motionBlur.events > 0) {
    rules.push(
      `Motion blur: ${b.motionBlur.events} measured burst(s) (${b.motionBlur.nearCutEvents} near cut/ramp, ${b.motionBlur.dominantDirection ?? "general"}${b.motionBlur.medianEstimatedShutter !== null ? `, est. shutter ~${b.motionBlur.medianEstimatedShutter}` : ""}). Couple blur to velocity with linear-RGB subframes.`,
    );
  }
  return rules;
}

function dominantKey<T extends string>(items: T[]): T | null {
  if (items.length === 0) return null;
  const counts = new Map<T, number>();
  let best = items[0] as T;
  let bestCount = 0;
  for (const item of items) {
    const next = (counts.get(item) ?? 0) + 1;
    counts.set(item, next);
    if (next > bestCount) {
      best = item;
      bestCount = next;
    }
  }
  return best;
}

/** A reference video read as a blueprint: its style, the camera limits an edit following it keeps, and its cadence. */
export function buildReferenceBlueprint(measure: VideoMeasure): ReferenceBlueprint {
  const cadence = cadenceOf(measure);
  const moves = movesOf(measure);
  const style = styleOf(cadence, moves);
  const band = measure.captionBand?.band;
  const letters = measure.letteringEvents ?? [];
  const blurs = measure.motionBlurEvents ?? [];
  const shutters = blurs.map((b) => b.estimatedShutter).filter((s): s is number => s !== null);
  const base: Omit<ReferenceBlueprint, "rules" | "summary"> = {
    version: REFERENCE_BLUEPRINT_VERSION,
    analyzerVersion: measure.analyzerVersion,
    coverage: measure.coverage,
    durationMs: measure.durationMs,
    orientation: orientationOf(measure.picture?.width, measure.picture?.height),
    style,
    camera: cameraOf(style, moves),
    cadence,
    moves,
    captions: band ? { seen: band.textFrac >= 0.3, onDarkBox: band.textFrac >= 0.3 && band.medianLuma < 60 } : null,
    sound: {
      integratedLufs: measure.audio?.integratedLufs ?? null,
      truePeakDbtp: measure.audio?.truePeakDbtp ?? null,
      silent: !measure.audio || measure.audio.silentTrack,
    },
    ...(measure.frameByFrame
      ? {
          frameByFrame: {
            totalFrames: measure.frameByFrame.totalFrames,
            pairsAnalyzed: measure.frameByFrame.pairsAnalyzed,
            nativeFpsRational: measure.frameByFrame.nativeFpsRational,
            deep: measure.frameByFrame.deep,
          },
        }
      : {}),
    ...(measure.letteringEvents
      ? {
          lettering: {
            events: letters.length,
            primaryRegion: dominantKey(letters.map((l) => l.region)),
            medianEntryFrames: median(letters.map((l) => l.entryFrames)),
            medianHoldFrames: median(letters.map((l) => l.holdFrames)),
          },
        }
      : {}),
    ...(measure.motionBlurEvents
      ? {
          motionBlur: {
            events: blurs.length,
            nearCutEvents: blurs.filter((b) => b.nearCut).length,
            dominantDirection: dominantKey(blurs.map((b) => b.direction)),
            medianEstimatedShutter: median(shutters),
          },
        }
      : {}),
    marks: videoEvidenceMarks(measure),
  };
  const shape = [
    `Reference ${tc(measure.durationMs)}`,
    base.orientation ?? "unknown shape",
    CAMERA_STYLE_WORDS[style],
    `${cadence.cuts} cut${cadence.cuts === 1 ? "" : "s"} (${Math.round(cadence.cutsPerMin)}/min)`,
    cadence.medianShotMs !== null ? `shots around ${seconds(cadence.medianShotMs)}` : null,
    moves.scaleChanges
      ? `${moves.scaleChanges} scale change${moves.scaleChanges === 1 ? "" : "s"} up to ${times(moves.maxScale)}`
      : "no punch-ins",
  ].filter(Boolean);
  return { ...base, rules: rulesOf(base), summary: `${shape.join(", ")}.` };
}

// ---------------------------------------------------------------------------------------------------------------
// The check

export interface VideoCheckInput {
  measure: VideoMeasure;
  reference?: ReferenceBlueprint | null;
  /** The house template the edit follows (`VIDEO_TEMPLATES`); else the timeline's. */
  templateId?: string | null;
  timeline?: VideoTimelineProject | null;
}

/** A talking head's camera, the default where nothing else says. */
const DEFAULT_TEMPLATE = "edit-falando-premium";

function templateMode(policy: CameraPolicy): CameraPolicyMode {
  if (policy.maxPunchesPerMin === 0) return "steady";
  return policy.zoomByDefault ? "kinetic" : "protocolar_spaced_punch_in";
}

/**
 * The camera each style keeps when only a timeline names it. Read when asked, never as this module loads:
 * `video-templates` reaches this module again through `artifacts`, so its values may not be there yet.
 */
function modeCamera(mode: CameraPolicyMode): ReferenceCamera {
  switch (mode) {
    case "steady":
      return {
        maxPunchesPerMin: 0,
        minPunchSpacingMs: 0,
        maxScale: 1.1,
        allowAlternatingZoom: false,
        zoomByDefault: false,
      };
    case "protocolar_spaced_punch_in":
      return {
        maxPunchesPerMin: 2,
        minPunchSpacingMs: 4000,
        maxScale: 1.16,
        allowAlternatingZoom: false,
        zoomByDefault: false,
      };
    case "dynamic":
      return {
        maxPunchesPerMin: 6,
        minPunchSpacingMs: 1500,
        maxScale: 1.2,
        allowAlternatingZoom: true,
        zoomByDefault: true,
      };
    case "kinetic":
      return {
        maxPunchesPerMin: 12,
        minPunchSpacingMs: 500,
        maxScale: CAMERA_SCALE_CEILING,
        allowAlternatingZoom: true,
        zoomByDefault: true,
      };
  }
}

/** Reference first, then the house template, then the style the timeline names, then a talking head's. */
export function videoCheckPolicy(
  reference: ReferenceBlueprint | null,
  templateId: string | null,
  timeline: VideoTimelineProject | null,
): VideoCheckPolicy {
  const template = templateId
    ? (VIDEO_TEMPLATES.find((t) => t.id === templateId || t.skillSlug === templateId) ?? null)
    : null;
  const fallback = VIDEO_TEMPLATES.find((t) => t.id === DEFAULT_TEMPLATE) as (typeof VIDEO_TEMPLATES)[number];
  const house = template ?? fallback;
  const common = {
    minInsertMs: house.cameraPolicy.minInsertMs,
    minFaceReturnMs: house.cameraPolicy.minFaceReturnMs,
    targetLufs: house.defaults.targetLufs,
  };
  if (reference) {
    return {
      ...common,
      ...reference.camera,
      mode: reference.style,
      source: "reference",
      deduplicateBroll: !reference.cadence.reusesBroll,
    };
  }
  if (template) {
    const p = template.cameraPolicy;
    return {
      ...common,
      mode: templateMode(p),
      source: "template",
      maxPunchesPerMin: p.maxPunchesPerMin,
      minPunchSpacingMs: p.minPunchSpacingMs,
      maxScale: p.maxScale,
      allowAlternatingZoom: p.allowAlternatingZoom,
      zoomByDefault: p.zoomByDefault,
      deduplicateBroll: p.deduplicateBroll,
    };
  }
  const named = timeline?.cameraPolicyMode;
  if (named) return { ...common, ...modeCamera(named), mode: named, source: "timeline", deduplicateBroll: true };
  const p = fallback.cameraPolicy;
  return {
    ...common,
    mode: templateMode(p),
    source: "default",
    maxPunchesPerMin: p.maxPunchesPerMin,
    minPunchSpacingMs: p.minPunchSpacingMs,
    maxScale: p.maxScale,
    allowAlternatingZoom: p.allowAlternatingZoom,
    zoomByDefault: p.zoomByDefault,
    deduplicateBroll: p.deduplicateBroll,
  };
}

function parseBoolParam(v: unknown): boolean | null {
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v === 1 ? true : v === 0 ? false : null;
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    if (s === "true" || s === "1" || s === "yes" || s === "on") return true;
    if (s === "false" || s === "0" || s === "no" || s === "off" || s === "") return false;
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(s)) {
      const n = Number(s);
      return Number.isFinite(n) ? (n === 1 ? true : n === 0 ? false : null) : null;
    }
  }
  return null;
}

function parsePlainNumber(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string") {
    const s = v.trim();
    if (!s || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(s)) return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function parseRatioOrPercent(v: unknown): number | null {
  if (typeof v === "string") {
    const s = v.trim();
    if (s.endsWith("%")) {
      const n = parsePlainNumber(s.slice(0, -1));
      return n === null ? null : n / 100;
    }
  }
  return parsePlainNumber(v);
}

function parseDurationMsParam(keyNorm: string, v: unknown, fps = 30): number | null {
  if (typeof v === "string") {
    const s = v.trim();
    const msMatch = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*ms$/i.exec(s);
    if (msMatch?.[1]) {
      const n = Number(msMatch[1]);
      return Number.isFinite(n) ? n : null;
    }
    const secMatch = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*(?:s|sec|secs|second|seconds)$/i.exec(s);
    if (secMatch?.[1]) {
      const n = Number(secMatch[1]);
      return Number.isFinite(n) ? n * 1000 : null;
    }
    const frameMatch = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*(?:f|fr|frames?)$/i.exec(s);
    if (frameMatch?.[1]) {
      const n = Number(frameMatch[1]);
      return Number.isFinite(n) ? (n * 1000) / fps : null;
    }
  }
  const n = parsePlainNumber(v);
  if (n === null) return null;
  if (/^(?:duration|length|dur|time|hold|span)?(?:s|sec|secs|second|seconds)$/.test(keyNorm)) return n * 1000;
  if (/^(?:duration|length|dur|time|hold|span)?(?:ms|millis|milliseconds)$/.test(keyNorm)) return n;
  if (/^(?:duration|length|dur|hold)?(?:frames?|framecount)$/.test(keyNorm)) return (n * 1000) / fps;
  return n <= 0 ? n : n <= 10 ? n * 1000 : n;
}

const POSITIVE_EFFECT_FLAG = /^(?:enabled|isenabled|active|isactive|on)$/;
const NEGATIVE_EFFECT_FLAG =
  /^(?:disabled|isdisabled|bypass|bypassed|isbypassed|muted|ismuted|hidden|ishidden|off|skip|skipped|inactive|paused)$/;
const WEIGHT_EFFECT_PARAM = /^(?:opacity|amount|strength|mix|intensity|weight|alpha|blend|visibility)$/;
const DURATION_EFFECT_PARAM =
  /^(?:duration|length|dur|time|hold|span)(?:ms|millis|milliseconds|s|sec|secs|second|seconds|frames?|framecount)?$|^(?:ms|millis|milliseconds|sec|secs|seconds?|frames?|framecount|holdduration|holdlength|holdtime)$/;
const FREEZE_SPEED_PARAM = /^(?:speed|rate|playbackrate|timescale|velocity|multiplier|speedfactor)$/;

/** Whether an effect explicitly declared in the timeline is actually active and substantial. */
function isEffectActive(
  e: VideoTimelineEffect,
  minDurationMs?: number,
  maxDurationMs?: number,
  requireFreezeSpeed = false,
  fps = 30,
): boolean {
  const p = e.params;
  if (!p) return true;
  for (const [rawKey, v] of Object.entries(p)) {
    const k = rawKey
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "");
    if (POSITIVE_EFFECT_FLAG.test(k)) {
      if (parseBoolParam(v) !== true) return false;
    } else if (NEGATIVE_EFFECT_FLAG.test(k)) {
      if (parseBoolParam(v) !== false) return false;
    } else if (WEIGHT_EFFECT_PARAM.test(k)) {
      const n = parseRatioOrPercent(v);
      if (n === null || n <= 0) return false;
    } else if (DURATION_EFFECT_PARAM.test(k)) {
      const ms = parseDurationMsParam(k, v, fps);
      if (ms === null || !Number.isFinite(ms) || ms <= 0) return false;
      if (minDurationMs !== undefined && ms < minDurationMs) return false;
      if (maxDurationMs !== undefined && ms > maxDurationMs) return false;
    } else if (requireFreezeSpeed && FREEZE_SPEED_PARAM.test(k)) {
      const n = parseRatioOrPercent(v);
      if (n === null || n < 0 || n > 0.1) return false;
    }
  }
  return true;
}

/** Measurement gaps that indicate the video itself could not be reliably verified. */
export function incompleteMeasureGaps(measure: Pick<VideoMeasure, "gaps" | "picture">): VideoMeasureGap[] {
  const gaps = measure.gaps.filter(
    (g) => g === "timeout" || g === "aborted" || g === "picture_unmeasured" || g === "audio_unmeasured",
  );
  if (measure.picture && measure.picture.frames === 0 && !gaps.includes("picture_unmeasured")) {
    gaps.push("picture_unmeasured");
  }
  return gaps;
}

/** What a timeline says about a stretch of the video: its active visible clips there, by track. */
class TimelineReader {
  private readonly tracks: Map<string, VideoTimelineProject["tracks"][number]>;
  private readonly pictureIndex: IntervalIndex<VideoTimelineClip>;
  private readonly whipPoints: Float64Array;
  private readonly kineticBorderPoints: Float64Array;

  constructor(private readonly timeline: VideoTimelineProject | null) {
    this.tracks = new Map((timeline?.tracks ?? []).map((t) => [t.id, t]));
    const pictureClips: VideoTimelineClip[] = [];
    const whips: number[] = [];
    const borders: number[] = [];
    for (const c of timeline?.clips ?? []) {
      if (c.endMs <= c.startMs) continue;
      const track = this.tracks.get(c.trackId);
      if (!track || track.hidden || track.muted) continue;
      if (track.kind === "video" || track.kind === "motion") {
        const isPictureClip = c.kind === "footage" || c.kind === "broll" || c.kind === "motion" || c.kind === "3d";
        const isAudioRole = c.shotRole === "sfx" || c.shotRole === "music" || c.shotRole === "voice";
        if (isPictureClip && !isAudioRole) pictureClips.push(c);
      }
      if (c.transitionIn?.type && WHIP_TRANSITION.test(c.transitionIn.type)) whips.push(c.startMs);
      if (c.transitionOut?.type && WHIP_TRANSITION.test(c.transitionOut.type)) whips.push(c.endMs);
      if (isKineticCutClip(c)) {
        borders.push(c.startMs, c.endMs);
      }
    }
    this.pictureIndex = new IntervalIndex(
      pictureClips,
      (c) => c.startMs,
      (c) => c.endMs,
    );
    whips.sort((a, b) => a - b);
    borders.sort((a, b) => a - b);
    this.whipPoints = Float64Array.from(whips);
    this.kineticBorderPoints = Float64Array.from(borders);
  }
  get clips(): VideoTimelineClip[] {
    return this.timeline?.clips ?? [];
  }
  trackOf(clip: VideoTimelineClip) {
    return this.tracks.get(clip.trackId) ?? null;
  }
  kindOf(clip: VideoTimelineClip) {
    return this.tracks.get(clip.trackId)?.kind ?? null;
  }
  isActiveTrack(clip: VideoTimelineClip): boolean {
    const track = this.trackOf(clip);
    return Boolean(track && !track.hidden && !track.muted);
  }
  hasWhipNear(atMs: number, radius: number): boolean {
    return hasPointWithin(this.whipPoints, atMs, radius);
  }
  hasKineticBorderNear(cutMs: number, radius: number): boolean {
    return hasPointWithin(this.kineticBorderPoints, cutMs, radius);
  }
  /** Active visible picture clips (non-hidden, unmuted video/motion tracks and visual clip kinds) over `[startMs, endMs)`. */
  pictureAt(startMs: number, endMs: number): VideoTimelineClip[] {
    return this.pictureIndex.queryOrdered(startMs, endMs);
  }
  kineticAt(startMs: number, endMs: number, maxDurationMs = 1000): boolean {
    const shotLen = Math.max(1, endMs - startMs);
    const slack = Math.min(180, Math.max(80, Math.round(shotLen * 0.35)));
    return this.pictureAt(startMs, endMs).some((c) => {
      if (!c.kineticBeat) return false;
      const clipLen = c.endMs - c.startMs;
      if (clipLen > maxDurationMs || clipLen > shotLen + slack * 2) return false;
      const overlap = Math.min(c.endMs, endMs) - Math.max(c.startMs, startMs);
      return overlap >= shotLen * 0.7 && Math.abs(c.startMs - startMs) <= slack && Math.abs(c.endMs - endMs) <= slack;
    });
  }
  /** A flash or dip of matching color on a visible, substantial picture clip covering `[startMs, endMs)`. */
  declaredFlashAt(startMs: number, endMs: number, kind: "black" | "white"): boolean {
    const transitionRe =
      kind === "black"
        ? /^(dip([_ -]?to[_ -]?black)?|black[_ -]?dip|flash|strobe|blink|fade[_ -]?(to|from)[_ -]?black)$/i
        : /^(dip([_ -]?to[_ -]?white)?|white[_ -]?flash|flash|strobe|blink|fade[_ -]?(to|from)[_ -]?white)$/i;
    const effectRe =
      kind === "black"
        ? /^(dip[_ -]?to[_ -]?black|black[_ -]?dip|strobe|blink|fade[_ -]?(to|from)[_ -]?black)$/i
        : /^(dip[_ -]?to[_ -]?white|white[_ -]?flash|flash|strobe|blink|fade[_ -]?(to|from)[_ -]?white)$/i;
    const within = (winStart: number, winEnd: number) => startMs >= winStart && endMs <= winEnd;
    const flashLen = Math.max(1, endMs - startMs);
    const slack = Math.min(120, Math.max(50, Math.round(flashLen * 0.25)));
    const minTransitionMs = Math.max(40, Math.round(flashLen * 0.6));
    const maxTransitionMs = Math.min(2500, Math.max(flashLen * 3, 1000));
    const minOverlapMs = Math.max(Math.min(flashLen, 150), Math.round(flashLen * 0.6));
    return this.pictureAt(startMs - slack, endMs + slack).some((c) => {
      const clipDuration = c.endMs - c.startMs;
      const overlapMs = Math.min(c.endMs, endMs) - Math.max(c.startMs, startMs);
      if (overlapMs < minOverlapMs) return false;
      if (clipDuration >= Math.max(250, minOverlapMs)) {
        if (
          c.transitionIn &&
          transitionRe.test(c.transitionIn.type.trim()) &&
          c.transitionIn.durationMs >= minTransitionMs &&
          c.transitionIn.durationMs <= maxTransitionMs &&
          within(
            c.startMs - Math.min(Math.round(c.transitionIn.durationMs * 0.5), 300) - slack,
            Math.min(c.endMs, c.startMs + c.transitionIn.durationMs) + slack,
          )
        ) {
          return true;
        }
        if (
          c.transitionOut &&
          transitionRe.test(c.transitionOut.type.trim()) &&
          c.transitionOut.durationMs >= minTransitionMs &&
          c.transitionOut.durationMs <= maxTransitionMs &&
          within(
            Math.max(c.startMs, c.endMs - c.transitionOut.durationMs) - slack,
            c.endMs + Math.min(Math.round(c.transitionOut.durationMs * 0.5), 300) + slack,
          )
        ) {
          return true;
        }
      }
      const fps = this.timeline?.fps && this.timeline.fps > 0 ? this.timeline.fps : 30;
      return (c.effects ?? []).some((e) => {
        if (
          e.category !== "transition" ||
          !effectRe.test(e.name.trim()) ||
          !isEffectActive(e, minTransitionMs, maxTransitionMs, false, fps)
        ) {
          return false;
        }
        if (!within(c.startMs - slack, c.endMs + slack)) return false;
        if (clipDuration < Math.max(250, Math.round(flashLen * 0.8))) return false;
        if (clipDuration <= 2500) return true;
        return within(c.startMs - 300, c.startMs + 300) || within(c.endMs - 300, c.endMs + 300);
      });
    });
  }
  /** A freeze frame or hold explicitly placed on a visible picture clip covering `[startMs, endMs)`. */
  declaredFreezeAt(startMs: number, endMs: number): boolean {
    const explicitFreezeEffect =
      /^(freeze([_ -]?frame)?|frame[_ -]?hold|time[_ -]?freeze|hold[_ -]?frame|congel(ado|ar|amento))$/i;
    const freezeLen = Math.max(1, endMs - startMs);
    const minFreezeEffectMs = Math.max(200, Math.round(freezeLen * 0.6));
    const fps = this.timeline?.fps && this.timeline.fps > 0 ? this.timeline.fps : 30;
    return this.pictureAt(startMs, endMs).some((c) => {
      if (c.startMs > startMs + 200 || c.endMs < endMs - 200) return false;
      const maxFreezeEffectMs = Math.min(
        Math.max(freezeLen * 3, 2500),
        Math.max(c.endMs - c.startMs + 500, freezeLen * 2),
      );
      if (
        (c.effects ?? []).some(
          (e) =>
            e.category === "speed" &&
            explicitFreezeEffect.test(e.name.trim()) &&
            isEffectActive(e, minFreezeEffectMs, maxFreezeEffectMs, true, fps),
        )
      ) {
        return true;
      }
      const points = [...(c.speedRamp?.points ?? [])].sort((a, b) => a.offsetMs - b.offsetMs);
      if (points.length === 0) return false;
      const slowIntervals: Array<{ s: number; e: number }> = [];
      for (let i = 0; i + 1 < points.length; i++) {
        const a = points[i];
        const b = points[i + 1];
        if (a && b && a.speed >= 0 && a.speed <= 0.1 && b.speed >= 0 && b.speed <= 0.1) {
          const s = Math.max(startMs, c.startMs + a.offsetMs);
          const e = Math.min(endMs, c.startMs + b.offsetMs);
          if (e > s) slowIntervals.push({ s, e });
        }
      }
      const last = points[points.length - 1];
      if (last && last.speed >= 0 && last.speed <= 0.1) {
        const s = Math.max(startMs, c.startMs + last.offsetMs);
        const e = Math.min(endMs, c.endMs);
        if (e > s) slowIntervals.push({ s, e });
      }
      slowIntervals.sort((a, b) => a.s - b.s || a.e - b.e);
      let coveredSlowMs = 0;
      let curS = -1;
      let curE = -1;
      for (const iv of slowIntervals) {
        if (curE < 0) {
          curS = iv.s;
          curE = iv.e;
        } else if (iv.s <= curE) {
          curE = Math.max(curE, iv.e);
        } else {
          coveredSlowMs += curE - curS;
          curS = iv.s;
          curE = iv.e;
        }
      }
      if (curE >= 0) coveredSlowMs += curE - curS;
      return coveredSlowMs >= (endMs - startMs) * 0.7;
    });
  }
  /** Why the camera moves there, as the editor noted it. */
  reasonAt(atMs: number): string | null {
    for (const c of this.pictureAt(atMs - 250, atMs + 250)) if (c.camera?.reason?.trim()) return c.camera.reason.trim();
    return null;
  }
}

type Span = { s: number; e: number };

function mergeSpanLists(a: Span[], b: Span[]): Span[] {
  const out: Span[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    const next =
      j >= b.length || (i < a.length && (a[i] as Span).s <= (b[j] as Span).s) ? (a[i++] as Span) : (b[j++] as Span);
    const last = out[out.length - 1];
    if (last && next.s <= last.e) {
      if (next.e > last.e) last.e = next.e;
    } else {
      out.push({ s: next.s, e: next.e });
    }
  }
  return out;
}

/** Whether a sorted disjoint list of closed-right spans covers `[startMs, endMs)` (`s < endMs && e >= startMs`). */
function spanListCovers(spans: readonly Span[], startMs: number, endMs: number): boolean {
  if (spans.length === 0) return false;
  let lo = 0;
  let hi = spans.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((spans[mid] as Span).s < endMs) lo = mid + 1;
    else hi = mid;
  }
  const idx = lo - 1;
  return idx >= 0 && (spans[idx] as Span).e >= startMs;
}

interface CodeSpans {
  /** Monotonic fast-path merged spans (O(1) append for chronological findings). */
  fast: Span[];
  /** Power-of-2 merged buckets for out-of-order inserts (O(log N) amortized insert, O(log^2 N) query). */
  levels: Span[][];
  /** Defensive fallback for inverted intervals (`endMs < atMs`). */
  inverted: Span[];
}

class Findings {
  readonly list: VideoCheckFinding[] = [];
  private readonly byCode = new Map<VideoCheckCode, CodeSpans>();

  add(
    level: VideoCheckFinding["level"],
    code: VideoCheckCode,
    message: string,
    fixHint: string,
    atMs?: number,
    endMs?: number,
  ) {
    const finding: VideoCheckFinding = { code, level, message, fixHint };
    if (atMs !== undefined) finding.atMs = Math.round(atMs);
    if (endMs !== undefined) finding.endMs = Math.round(endMs);
    this.list.push(finding);
    if (finding.atMs !== undefined) {
      const s = finding.atMs;
      const e = finding.endMs ?? s;
      let bucket = this.byCode.get(code);
      if (!bucket) {
        bucket = { fast: [], levels: [], inverted: [] };
        this.byCode.set(code, bucket);
      }
      if (e < s) {
        bucket.inverted.push({ s, e });
      } else {
        const last = bucket.fast[bucket.fast.length - 1];
        if (!last) {
          bucket.fast.push({ s, e });
        } else if (s >= last.s) {
          if (s <= last.e) {
            if (e > last.e) last.e = e;
          } else {
            bucket.fast.push({ s, e });
          }
        } else {
          let carry: Span[] = [{ s, e }];
          for (let k = 0; ; k++) {
            const cur = bucket.levels[k];
            if (!cur || cur.length === 0) {
              bucket.levels[k] = carry;
              break;
            }
            carry = mergeSpanLists(cur, carry);
            bucket.levels[k] = [];
          }
        }
      }
    }
  }
  fix(code: VideoCheckCode, message: string, fixHint: string, atMs?: number, endMs?: number) {
    this.add("fix", code, message, fixHint, atMs, endMs);
  }
  look(code: VideoCheckCode, message: string, fixHint: string, atMs?: number, endMs?: number) {
    this.add("look", code, message, fixHint, atMs, endMs);
  }
  /** A finding of this code already covers part of [startMs, endMs). */
  covers(code: VideoCheckCode, startMs: number, endMs: number): boolean {
    const bucket = this.byCode.get(code);
    if (!bucket) return false;
    if (startMs > endMs) {
      return this.list.some(
        (f) => f.code === code && f.atMs !== undefined && f.atMs < endMs && (f.endMs ?? f.atMs) >= startMs,
      );
    }
    if (spanListCovers(bucket.fast, startMs, endMs)) return true;
    for (const lvl of bucket.levels) {
      if (lvl.length > 0 && spanListCovers(lvl, startMs, endMs)) return true;
    }
    for (const inv of bucket.inverted) {
      if (inv.s < endMs && inv.e >= startMs) return true;
    }
    return false;
  }
}

const overlaps = (a: { startMs: number; endMs: number }, b: { startMs: number; endMs: number }) =>
  Math.min(a.endMs, b.endMs) - Math.max(a.startMs, b.startMs);

/** Checks a rendered edit against its reference (or template), its own measures and its timeline. */
export function checkVideoEdit(input: VideoCheckInput): VideoCheckResult {
  const { measure } = input;
  const reference = input.reference ?? null;
  const timeline = input.timeline ?? null;
  const templateId = input.templateId ?? timeline?.templateId ?? null;
  const policy = videoCheckPolicy(reference, templateId, timeline);
  const found = new Findings();
  const shots = measure.shots;
  const medianShotMs = medianShotMsOf(shots);
  const measured: VideoCheckResult["measured"] = {
    durationMs: measure.durationMs,
    width: measure.picture?.width ?? null,
    height: measure.picture?.height ?? null,
    fps: measure.picture ? round(measure.picture.fps, 2) : null,
    cuts: measure.cutsMs.length,
    medianShotMs,
    scaleChanges: measure.camera.filter(isScaleChange).length,
    integratedLufs: measure.audio?.integratedLufs ?? null,
    truePeakDbtp: measure.audio?.truePeakDbtp ?? null,
    noiseFloorDb: measure.audio?.noiseFloorDb ?? null,
    snrDb: measure.audio?.snrDb ?? null,
  };

  if (measure.coverage === "unavailable") {
    if (!measure.gaps.includes("unreadable")) {
      return {
        checked: false,
        passed: false,
        score: 0,
        summary: `Not checked: the video couldn't be measured here (${measure.gaps.join(", ") || "unknown"}).`,
        policy,
        findings: [],
        measured,
      };
    }
    found.fix(
      "unreadable_media",
      "The file can't be read as a video: it is damaged, empty or in a format ffmpeg doesn't know.",
      "Render the edit again as an MP4 (H.264 picture, AAC sound) and send that file.",
    );
    return finish(found, policy, measured, true);
  }

  const incompleteGaps = incompleteMeasureGaps(measure);
  if (incompleteGaps.length > 0) {
    return {
      checked: false,
      passed: false,
      score: 0,
      summary: `Not checked: the measurement did not finish (${measure.gaps.join(", ")}).`,
      policy,
      findings: [],
      measured,
    };
  }

  streams(measure, found);
  if (timeline) timelineIntegrity(measure, timeline, found);
  const reader = new TimelineReader(timeline);
  if (timeline) {
    antiHtmlAesthetic(timeline, reader, found);
    authenticLiveFootage(reader, found);
  }
  if (measure.picture) {
    const shotIndex = new IntervalIndex(
      shots,
      (s) => s.startMs,
      (s) => s.endMs,
    );
    flashes(measure, policy, reference, reader, found);
    shortShots(shots, measure, policy, reader, found);
    duplicates(measure, policy, reader, found);
    if (timeline) brollQuality(measure, timeline, reader, found);
    camera(measure, policy, reference, reader, found, shotIndex);
    stillness(measure, policy, reference, found);
    freezes(measure, reader, found, shotIndex);
    captions(measure, reader, found);
    if (reference) drift(measure, reference, found, medianShotMs);
  }
  if (measure.audio && !measure.audio.silentTrack) sound(measure, policy, found);
  return finish(found, policy, measured, true);
}

function finish(
  found: Findings,
  policy: VideoCheckPolicy,
  measured: VideoCheckResult["measured"],
  checked: boolean,
): VideoCheckResult {
  const findings = [...found.list].sort(
    (a, b) => (a.level === b.level ? 0 : a.level === "fix" ? -1 : 1) || (a.atMs ?? -1) - (b.atMs ?? -1),
  );
  const fixes = findings.filter((f) => f.level === "fix");
  const looks = findings.filter((f) => f.level === "look");
  // A code's first fix weighs most; more of the same weigh less, so one kind of fault doesn't sink every score.
  const seen = new Map<string, number>();
  let lost = 0;
  for (const f of findings) {
    const key = `${f.level}:${f.code}`;
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    if (f.level === "fix") lost += n === 1 ? 14 : n <= 4 ? 5 : 0;
    else lost += n <= 3 ? 2 : 0;
  }
  const score = Math.max(0, Math.min(100, 100 - lost));
  const codes = (list: VideoCheckFinding[]) => [...new Set(list.map((f) => f.code))].join(", ");
  const summary = fixes.length
    ? `Not ready: ${fixes.length} thing${fixes.length === 1 ? "" : "s"} to fix (${codes(fixes)})${looks.length ? `, ${looks.length} to look at` : ""}.`
    : looks.length
      ? `Ready for review, ${looks.length} thing${looks.length === 1 ? "" : "s"} worth a look (${codes(looks)}).`
      : "Ready for review: nothing found.";
  return { checked, passed: fixes.length === 0, score, summary, policy, findings, measured };
}

function streams(measure: VideoMeasure, found: Findings) {
  const { picture, audio, gaps, timing } = measure;
  if (!picture && !gaps.includes("picture_unmeasured"))
    found.fix("no_picture", "The file has sound but no picture.", "Render the edit with its video track.");
  if (!audio && !gaps.includes("audio_unmeasured")) {
    found.fix(
      "missing_audio",
      "The video has no sound track.",
      "Render with the mixed sound (voice, music, effects) as an AAC track.",
    );
  } else if (audio?.silentTrack) {
    found.fix(
      "silent_audio_track",
      "The sound track is there but silent: the mix didn't make it into the file.",
      "Check the export's audio: render the mixed voice and music into the file and listen to the result.",
    );
  }
  if (measure.avDeltaMs !== null && Math.abs(measure.avDeltaMs) > L.avDesyncMs) {
    const longer = measure.avDeltaMs > 0 ? "picture" : "sound";
    found.fix(
      "av_desync",
      `Picture and sound aren't the same length: the ${longer} runs ${seconds(Math.abs(measure.avDeltaMs))} longer.`,
      "Export again with the timeline's frame rate matching the footage and sound and picture trimmed together.",
    );
  }
  if (timing && !timing.monotonic) {
    const at = timing.nonMonotonicAtMs[0];
    found.fix(
      "non_monotonic_pts",
      `Frame timestamps go back or repeat${at !== undefined ? ` at ${tc(at)}` : ""}: players stutter or freeze there.`,
      "Re-encode at a constant frame rate (ffmpeg's -fps_mode cfr) so every frame comes after the one before.",
      at,
    );
  }
  if (picture?.variableFrameRate)
    found.look(
      "variable_frame_rate",
      `The frames come at a variable rate (about ${round(picture.fps, 1)} fps).`,
      "Render at a constant 30 fps so cuts and sound stay on the frame.",
    );
  if (timing && timing.droppedFrames > 2)
    found.look(
      "dropped_frames",
      `${timing.droppedFrames} frames are missing${timing.dropsAtMs[0] !== undefined ? `, first at ${tc(timing.dropsAtMs[0])}` : ""}.`,
      "Render again at a constant frame rate; check the source of those moments.",
      timing.dropsAtMs[0],
    );
  if (measure.crop)
    found.look(
      "picture_cropped",
      `Black bars around the picture: it fills ${Math.round(measure.crop.width * 100)}% × ${Math.round(measure.crop.height * 100)}% of the frame.`,
      "Scale the footage to fill the frame, or put a designed background behind it.",
    );
  const partial = gaps.filter((g) => g !== "picture_unmeasured" && g !== "audio_unmeasured");
  if (measure.coverage === "partial")
    found.look(
      "partial_measure",
      `Only part of the video was measured (${gaps.join(", ")}): what follows covers ${tc(measure.picture?.durationMs ?? measure.durationMs)}.`,
      partial.includes("truncated") ? "Check the rest by eye, or send a shorter cut." : "Run the check again.",
    );
}

function timelineIntegrity(measure: VideoMeasure, timeline: VideoTimelineProject, found: Findings) {
  const truncated = measure.gaps.includes("truncated");
  const containerDurationMs = measure.container?.durationMs;
  const actualDurationMs =
    truncated && typeof containerDurationMs === "number" && containerDurationMs > 0
      ? containerDurationMs
      : measure.durationMs;
  const delta = actualDurationMs - timeline.durationMs;
  const durationMismatch =
    truncated && !(typeof containerDurationMs === "number" && containerDurationMs > 0)
      ? timeline.durationMs < measure.durationMs - L.durationSlackMs
      : Math.abs(delta) > L.durationSlackMs;
  if (durationMismatch)
    found.fix(
      "timeline_integrity",
      `The render runs ${tc(actualDurationMs)} but its timeline ${tc(timeline.durationMs)}: they aren't the same cut.`,
      "Render the timeline as it is now, or save the timeline of the cut that was rendered.",
    );
  const past = timeline.clips.filter((c) => c.endMs > timeline.durationMs + L.durationSlackMs);
  if (past.length)
    found.fix(
      "timeline_integrity",
      `${past.length} clip${past.length === 1 ? "" : "s"} end past the timeline's ${tc(timeline.durationMs)} (${past
        .slice(0, 3)
        .map((c) => `"${c.label}" to ${tc(c.endMs)}`)
        .join(", ")}).`,
      "Trim those clips to the timeline's end or set the timeline's length to the edit's.",
      past[0]?.startMs,
    );

  const tracksById = new Map(timeline.tracks.map((t) => [t.id, t]));
  const pictureClips = timeline.clips
    .filter((c) => {
      const track = tracksById.get(c.trackId);
      const isPictureClip = c.kind === "footage" || c.kind === "broll" || c.kind === "motion" || c.kind === "3d";
      const isAudioRole = c.shotRole === "sfx" || c.shotRole === "music" || c.shotRole === "voice";
      return (
        track &&
        (track.kind === "video" || track.kind === "motion") &&
        !track.hidden &&
        !track.muted &&
        isPictureClip &&
        !isAudioRole &&
        c.endMs > c.startMs
      );
    })
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const [firstPicture, ...restPicture] = pictureClips;
  if (firstPicture) {
    let coveredEnd = firstPicture.endMs;
    for (const clip of restPicture) {
      if (clip.startMs - coveredEnd > L.timelineGapFixMs) {
        found.fix(
          "timeline_integrity",
          `The picture tracks leave a ${seconds(clip.startMs - coveredEnd)} gap at ${tc(coveredEnd)}–${tc(clip.startMs)}.`,
          "Close the gap on the video/motion track so every frame has picture.",
          coveredEnd,
          clip.startMs,
        );
      }
      if (clip.endMs > coveredEnd) coveredEnd = clip.endMs;
    }
  }

  const synthPattern =
    /^(synth|generated|code|numpy|scipy|sox|ffmpeg):|\b(synthesized[_ -]?sfx|sine[_ -]?wave|generated[_ -]?sfx|synthetic[_ -]?sfx)\b/i;
  for (const clip of timeline.clips) {
    if (clip.endMs <= clip.startMs) continue;
    const track = tracksById.get(clip.trackId);
    if (!track || track.hidden || track.muted) continue;
    const isSfx = clip.kind === "sfx" || clip.shotRole === "sfx" || track.kind === "sfx";
    if (!isSfx) continue;
    const fields = [clip.audio?.sourceFile, clip.notes, clip.label].filter((s): s is string => Boolean(s?.trim()));
    if (fields.some((value) => synthPattern.test(value))) {
      found.fix(
        "timeline_integrity",
        `Synthesized SFX detected on clip "${clip.label}" at ${tc(clip.startMs)}: generated audio is forbidden.`,
        "Replace it with real recorded studio SFX from search_audio_bank or a connected licensed sound service.",
        clip.startMs,
        clip.endMs,
      );
    }
  }
}

function flashes(
  measure: VideoMeasure,
  policy: VideoCheckPolicy,
  reference: ReferenceBlueprint | null,
  reader: TimelineReader,
  found: Findings,
) {
  const end = measure.picture?.durationMs ?? measure.durationMs;
  const styled = policy.mode === "kinetic" || (reference?.cadence.flashes ?? 0) > 0;
  for (const f of measure.flashes) {
    if (styled || reader.declaredFlashAt(f.startMs, f.endMs, f.kind)) continue;
    const length = f.endMs - f.startMs;
    const what = `${f.frames} ${f.kind} frame${f.frames === 1 ? "" : "s"} (${seconds(length)})`;
    // A fade from or to black at the very ends is how a video opens or closes.
    if (f.kind === "black" && f.startMs <= 50 && length <= 500) continue;
    if (end - f.endMs <= 100) {
      found.look(
        f.kind === "black" ? "black_flash" : "white_flash",
        `The video ends on ${what}.`,
        "End on the last picture, or make the fade to black a declared transition.",
        f.startMs,
        f.endMs,
      );
      continue;
    }
    found.fix(
      f.kind === "black" ? "black_flash" : "white_flash",
      `${what[0]?.toUpperCase()}${what.slice(1)} at ${tc(f.startMs)}: a hole between clips flashes on screen.`,
      f.kind === "black"
        ? "Close the gap on the picture tracks there (nothing is on them), or make it a declared dip transition."
        : "Take the white frames out, or make them a declared flash transition on the beat.",
      f.startMs,
      f.endMs,
    );
  }
}

function shortShots(
  shots: VideoShot[],
  measure: VideoMeasure,
  policy: VideoCheckPolicy,
  reader: TimelineReader,
  found: Findings,
) {
  const flashIndex = new IntervalIndex(
    measure.flashes,
    (f) => f.startMs,
    (f) => f.endMs,
  );
  const flashed = (s: VideoShot) =>
    s.endMs <= s.startMs
      ? measure.flashes.some((f) => overlaps(f, s) >= (s.endMs - s.startMs) / 2)
      : flashIndex.someOverlapping(s.startMs, s.endMs, (f) => overlaps(f, s) >= (s.endMs - s.startMs) / 2);
  for (let i = 1; i + 1 < shots.length; i++) {
    const s = shots[i] as VideoShot;
    if (s.flat || flashed(s)) continue;
    if (policy.mode === "kinetic") continue;
    const before = shots[i - 1] as VideoShot;
    const after = shots[i + 1] as VideoShot;
    if (s.aRoll && !before.aRoll && !after.aRoll && s.durationMs < policy.minFaceReturnMs) {
      if (reader.kineticAt(s.startMs, s.endMs, policy.minFaceReturnMs)) continue;
      found.fix(
        "short_face_return",
        `The face comes back for ${seconds(s.durationMs)} only (${tc(s.startMs)}–${tc(s.endMs)}) between two inserts: it reads as a flash.`,
        `Hold the face ${seconds(policy.minFaceReturnMs)} at least there, or run the two inserts together.`,
        s.startMs,
        s.endMs,
      );
    } else if (s.durationMs < policy.minInsertMs) {
      if (reader.kineticAt(s.startMs, s.endMs, policy.minInsertMs)) continue;
      found.fix(
        "micro_flash_cut",
        `A ${seconds(s.durationMs)} shot at ${tc(s.startMs)}–${tc(s.endMs)}: too short to read.`,
        `Keep it ${seconds(policy.minInsertMs)} or longer, or take it out${policy.mode === "dynamic" ? "" : " (mark it a kinetic beat in the timeline only if it is cut on the music's beat)"}.`,
        s.startMs,
        s.endMs,
      );
    }
  }
  // Inserts the timeline itself makes too short (one the picture can't tell from its neighbor).
  if (policy.mode === "kinetic") return;
  for (const c of reader.clips) {
    if (!reader.isActiveTrack(c) || c.endMs <= c.startMs) continue;
    const kind = reader.kindOf(c);
    const insert = c.shotRole === "broll" || c.shotRole === "insert" || (!c.shotRole && c.kind === "broll");
    if (!insert || (kind !== "video" && kind !== "motion") || c.kineticBeat) continue;
    if (c.endMs - c.startMs >= policy.minInsertMs || found.covers("micro_flash_cut", c.startMs, c.endMs)) continue;
    found.fix(
      "micro_flash_cut",
      `The insert "${c.label}" lasts ${seconds(c.endMs - c.startMs)} (${tc(c.startMs)}): too short to read.`,
      `Keep it ${seconds(policy.minInsertMs)} or longer, or take it out.`,
      c.startMs,
      c.endMs,
    );
  }
}

function duplicates(measure: VideoMeasure, policy: VideoCheckPolicy, reader: TimelineReader, found: Findings) {
  if (!policy.deduplicateBroll) return;
  for (const d of measure.duplicateShots) {
    const first = d.uses[0];
    const again = d.uses[1];
    if (!first || !again) continue;
    found.fix(
      "duplicate_broll_reuse",
      `The same B-roll shows ${d.uses.length} times: ${d.uses.map((u) => tc(u.startMs)).join(", ")}.`,
      "Keep one use of it and put a different clip (or another moment of the source) in the others.",
      again.startMs,
      d.uses[d.uses.length - 1]?.endMs,
    );
  }
  // The timeline's own word for it: the same source, the same stretch of it.
  const bySource = new Map<string, VideoTimelineClip[]>();
  for (const c of reader.clips) {
    if (!reader.isActiveTrack(c) || c.endMs <= c.startMs) continue;
    const kind = reader.kindOf(c);
    const insert = c.shotRole === "broll" || c.shotRole === "insert" || (!c.shotRole && c.kind === "broll");
    if (!insert || (kind !== "video" && kind !== "motion")) continue;
    const key = c.sourceAssetId?.trim().toLowerCase() || c.label.trim().toLowerCase();
    if (!key) continue;
    let list = bySource.get(key);
    if (!list) {
      list = [];
      bySource.set(key, list);
    }
    list.push(c);
  }
  const hasKnownSourceRange = (c: VideoTimelineClip) =>
    c.sourceInMs !== undefined && c.sourceOutMs !== undefined && c.sourceOutMs > c.sourceInMs;
  for (const clips of bySource.values()) {
    if (clips.length < 2) continue;
    const sorted = [...clips].sort((a, b) => a.startMs - b.startMs);
    const rawCoords: number[] = [];
    for (const c of sorted) {
      if (hasKnownSourceRange(c)) rawCoords.push(c.sourceInMs as number, c.sourceOutMs as number);
    }
    rawCoords.sort((a, b) => a - b);
    const coords: number[] = [];
    for (const v of rawCoords) {
      if (coords.length === 0 || coords[coords.length - 1] !== v) coords.push(v);
    }
    const elementary = Math.max(0, coords.length - 1);
    const tree = elementary > 0 ? new SourceRangeMinTree(elementary) : null;
    let firstUnknownIdx = SourceRangeMinTree.INF;
    const first = sorted[0] as VideoTimelineClip;
    if (hasKnownSourceRange(first)) {
      tree?.update(
        lowerBoundNum(coords, first.sourceInMs as number),
        lowerBoundNum(coords, first.sourceOutMs as number),
        0,
      );
    } else {
      firstUnknownIdx = 0;
    }
    for (let i = 1; i < sorted.length; i++) {
      const b = sorted[i] as VideoTimelineClip;
      const bKnown = hasKnownSourceRange(b);
      const bL = bKnown && tree ? lowerBoundNum(coords, b.sourceInMs as number) : 0;
      const bR = bKnown && tree ? lowerBoundNum(coords, b.sourceOutMs as number) : 0;
      if (!found.covers("duplicate_broll_reuse", b.startMs, b.endMs)) {
        let matchJ = bKnown ? firstUnknownIdx : 0;
        if (bKnown && tree) {
          const q = tree.query(bL, bR);
          if (q < matchJ) matchJ = q;
        }
        if (matchJ < i) {
          const a = sorted[matchJ] as VideoTimelineClip;
          found.fix(
            "duplicate_broll_reuse",
            `"${b.label}" at ${tc(b.startMs)} shows the same footage as at ${tc(a.startMs)}.`,
            "Use another clip, or another moment of that source, the second time.",
            b.startMs,
            b.endMs,
          );
        }
      }
      if (bKnown) {
        tree?.update(bL, bR, i);
      } else if (i < firstUnknownIdx) {
        firstUnknownIdx = i;
      }
    }
  }
}

const HTML_AESTHETIC =
  /\b(?:html[_ -]?(?:card|page|slide|video|template|layout|overlay|ui|dom|render|per[_ -]?frame)|web[_ -]?(?:card|page|template|ui)|saas[_ -]?card|css[_ -]?(?:card|pill|badge|template)|tailwind|bootstrap|dom[_ -]?capture|playwright[_ -]?video|puppeteer[_ -]?video|pill[_ -]?(?:badge|box|tag|caption)|p[ií]lula|rounded[_ -]?pill|generic[_ -]?card|ui[_ -]?chip|scrim[_ -]?pill|cara\s+de\s+html|ghost[_ -]?watermark|text[_ -]?watermark|marca\s+d['’]?[aá]gua|flat[_ -]?solid|flat[_ -]?fill|flat[_ -]?text|unlit[_ -]?text|solid[_ -]?color[_ -]?card|powerpoint|canva[_ -]?(?:slide|stage|template))\b/iu;

const HEAVY_SHADOW_STYLE =
  /\b(?:dark[_ -]?outer[_ -]?glow|black[_ -]?outer[_ -]?glow|heavy[_ -]?drop[_ -]?shadow|halo\s+(?:preto|escuro)|outer\s*glow\s+(?:preto|escuro)|sombra\s+preta\s+(?:forte|pesada|exagerada)|nuvem\s+(?:preta|escura))\b/iu;

const DROP_SHADOW_EFFECT = /\b(?:drop[_ -]?shadow|sombra(?:\s+projetada|\s+difusa)?)\b/iu;
const OUTER_GLOW_EFFECT = /\b(?:outer[_ -]?glow|brilho\s+externo|halo)\b/iu;

const BARE_STAGE_EFFECT = /\b(?:gradient\s*ramp|fill|solid)\b/i;
const FINISHED_STAGE_EFFECT =
  /\b(?:glow|grain|bevel|gradient\s*overlay|lit|ink|vignette|dof|camera|light|bloom|3d|texture|finish|blur|shadow|bokeh)\b/i;

function isDarkGlowColor(v: unknown): boolean {
  if (typeof v !== "string") return false;
  const s = v.trim().toLowerCase();
  if (/\b(?:black|preto|preta|escuro|escura|dark)\b/i.test(s)) return true;
  const hexMatch = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(s);
  if (hexMatch?.[1]) {
    const h = hexMatch[1];
    const [r, g, b] =
      h.length === 3
        ? [
            parseInt(h.charAt(0) + h.charAt(0), 16),
            parseInt(h.charAt(1) + h.charAt(1), 16),
            parseInt(h.charAt(2) + h.charAt(2), 16),
          ]
        : [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
    return r <= 0x3f && g <= 0x3f && b <= 0x3f;
  }
  const nums = s.match(/-?\d*\.?\d+/g);
  if (nums && nums.length >= 3 && /^[[(rgb\s]/i.test(s)) {
    const rgb = nums.slice(0, 3).map(Number);
    if (rgb.every((n) => Number.isFinite(n))) {
      const normalized = rgb.some((n) => n > 1);
      return rgb.every((n) => (normalized ? n >= 0 && n <= 64 : n >= 0 && n <= 0.25));
    }
  }
  return false;
}

function hasDarkMultiplyGlow(e: VideoTimelineEffect): boolean {
  const p = e.params;
  if (!p) return false;
  let darkColor = false;
  let multiplyMode = false;
  let spreadPositive = false;
  for (const [rawKey, v] of Object.entries(p)) {
    const k = rawKey
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "");
    if (k === "blendmode" || k === "blend" || k === "mode") {
      if (v === 3 || v === "3" || (typeof v === "string" && /\bmultiply\b/i.test(v))) {
        multiplyMode = true;
      }
    } else if (k === "color" || k === "shadowcolor" || k === "glowcolor") {
      if (isDarkGlowColor(v)) darkColor = true;
    } else if (k === "spread" || k === "choke") {
      const n = parsePlainNumber(v);
      if (n !== null && n > 0) spreadPositive = true;
    }
  }
  return multiplyMode || darkColor || (spreadPositive && darkColor);
}

function hasHeavyDropShadow(e: VideoTimelineEffect): boolean {
  const p = e.params;
  if (!p) return false;
  for (const [rawKey, v] of Object.entries(p)) {
    const k = rawKey
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "");
    if (WEIGHT_EFFECT_PARAM.test(k)) {
      const ratioOrPct = parseRatioOrPercent(v);
      if (ratioOrPct !== null) {
        const pct = ratioOrPct > 1 ? ratioOrPct : ratioOrPct * 100;
        if (pct > 20) return true;
      }
    } else if (k === "spread" || k === "choke") {
      const n = parsePlainNumber(v);
      if (n !== null && n > 0) return true;
    } else if (k === "size" || k === "blur" || k === "softness" || k === "radius") {
      const n = parsePlainNumber(v);
      if (n !== null && n > 16) return true;
    }
  }
  return false;
}

const DIRECT_NEGATION_BEFORE =
  /(?:^|[\s([,/–—-])(?:sem|zero|nenhuma?s?|nem|nor|no|without|never|free\s+of|n[aã]o\s+(?:usa|usar|tem|ter|h[aá]|aplica|aplicar|cont[eé]m|inclui|coloca))\s+(?:(?:qualquer|any|a|o|os|as|um|uma|de|do|da|dos|das)\s+)?$/iu;
const NEGATED_LIST_CONTINUATION =
  /^\s*(?:,|\/|\b(?:ou|nem|or|nor)\b)\s*(?:(?:a|o|os|as|um|uma|de|do|da|dos|das)\s+)?$/iu;

/** True if `re` matches at least once in `text` without an explicit local negation immediately preceding it. */
function hasUnnegatedMatch(text: string, re: RegExp): boolean {
  const flags = re.flags.includes("g") ? re.flags : `${re.flags}g`;
  const g = new RegExp(re.source, flags);
  let lastNegatedEnd: number | null = null;
  for (let m = g.exec(text); m !== null; m = g.exec(text)) {
    const rawPrefix = text.slice(Math.max(0, m.index - 48), m.index);
    const cut = Math.max(
      rawPrefix.lastIndexOf("."),
      rawPrefix.lastIndexOf(";"),
      rawPrefix.lastIndexOf(":"),
      rawPrefix.lastIndexOf("!"),
      rawPrefix.lastIndexOf("?"),
      rawPrefix.lastIndexOf("\n"),
    );
    const prefix = cut >= 0 ? rawPrefix.slice(cut + 1) : rawPrefix;
    const isDirectNegation = DIRECT_NEGATION_BEFORE.test(prefix);
    const isListContinuation =
      lastNegatedEnd !== null &&
      lastNegatedEnd <= m.index &&
      NEGATED_LIST_CONTINUATION.test(text.slice(lastNegatedEnd, m.index));
    if (isDirectNegation || isListContinuation) {
      lastNegatedEnd = m.index + m[0].length;
      continue;
    }
    return true;
  }
  return false;
}

function antiHtmlAesthetic(timeline: VideoTimelineProject, reader: TimelineReader, found: Findings) {
  if (timeline.styleName && HTML_AESTHETIC.test(timeline.styleName)) {
    found.fix(
      "html_aesthetic",
      `Style "${timeline.styleName}" uses forbidden HTML/web-template aesthetics (Regra Máxima #1).`,
      "Use cinema-grade editorial typography, 3D/DOF compositing, texture, and organic Easy Ease / Smooth motion.",
    );
  }
  for (const c of reader.clips) {
    if (!reader.isActiveTrack(c) || c.endMs <= c.startMs) continue;
    if (c.text?.font && isClicheSystemFont(c.text.font)) {
      found.fix(
        "html_aesthetic",
        `Clip "${c.label}" at ${tc(c.startMs)} uses cliché/system font "${c.text.font}".`,
        "Use a curated studio font from SONY's installed pack (e.g., Inter Display, Geist, Bricolage Grotesque, Plus Jakarta Sans, Instrument Serif, Playfair Display, EB Garamond, Libre Baskerville).",
        c.startMs,
        c.endMs,
      );
    }
    const structuredHtmlFields = [c.text?.style, ...(c.effects?.map((e) => e.name) ?? [])];
    const proseHtmlFields = c.broll?.sourceKind === "screen" ? [] : [c.label, c.notes];
    if (
      structuredHtmlFields.some((v) => v && HTML_AESTHETIC.test(v)) ||
      proseHtmlFields.some((v) => v && hasUnnegatedMatch(v, HTML_AESTHETIC))
    ) {
      found.fix(
        "html_aesthetic",
        `Clip "${c.label}" at ${tc(c.startMs)} uses HTML/web-card/pill/DOM styling (forbidden under Regra Máxima #1).`,
        "Replace web cards, pills, and UI overlays with cinema-grade editorial typography, real footage/B-roll, 3D/DOF compositing, and subtle R37 optical separation.",
        c.startMs,
        c.endMs,
      );
    }
    const isLetteringClip = c.kind === "lettering" || (Boolean(c.text) && reader.kindOf(c) === "text");
    const hasHeavyShadowStyle =
      structuredHtmlFields.some((v) => v && HEAVY_SHADOW_STYLE.test(v)) ||
      proseHtmlFields.some((v) => v && hasUnnegatedMatch(v, HEAVY_SHADOW_STYLE));
    let hasHeavyLetteringFx = false;
    if (isLetteringClip && c.effects && c.effects.length > 0) {
      const drops = c.effects.filter((e) => DROP_SHADOW_EFFECT.test(e.name));
      const darkGlows = c.effects.filter((e) => OUTER_GLOW_EFFECT.test(e.name) && hasDarkMultiplyGlow(e));
      hasHeavyLetteringFx =
        drops.some(hasHeavyDropShadow) || darkGlows.length > 0 || (drops.length > 0 && darkGlows.length > 0);
    }
    if (hasHeavyShadowStyle || hasHeavyLetteringFx) {
      found.fix(
        "html_aesthetic",
        `Clip "${c.label}" at ${tc(c.startMs)} uses a heavy/stacked dark drop-shadow or dark Multiply outerGlow cloud on text (violates refined R37).`,
        "Remove heavy/stacked dark drop-shadows and dark Multiply outerGlow clouds on text (refined R37). Use at most a single whisper-subtle dropShadow (opacity <= 18%, spread 0, size <= 14 px) or resolve ceiling contrast via a smooth graduated top-frame exposure dip / clean framing.",
        c.startMs,
        c.endMs,
      );
    }
    const isGraphicStage =
      (c.kind === "3d" || c.kind === "motion") && c.shotRole !== "aroll" && c.broll?.sourceKind !== "screen";
    if (
      isGraphicStage &&
      c.effects &&
      c.effects.length > 0 &&
      c.effects.every((e) => BARE_STAGE_EFFECT.test(e.name) && !FINISHED_STAGE_EFFECT.test(e.name))
    ) {
      found.fix(
        "html_aesthetic",
        `Fullscreen stage "${c.label}" at ${tc(c.startMs)} uses only a bare solid/gradient ramp without lighting, glyph gradient, or film grain.`,
        "Build fullscreen kinetic stages from motion-premium-kinetic-type (lit()/ink()/finish(), metallic glyph gradient/bevel, optical glow, radial vignette, and monochrome grain).",
        c.startMs,
        c.endMs,
      );
    }
    const linearCamera =
      c.camera?.easing?.trim().toLowerCase() === "linear" &&
      (c.camera.fromScale !== c.camera.toScale || Boolean(c.camera.move?.trim()));
    const linearTransition =
      c.transitionIn?.easing?.trim().toLowerCase() === "linear" ||
      c.transitionOut?.easing?.trim().toLowerCase() === "linear";
    const linearSpeed = Boolean(c.speedRamp?.points.some((p) => p.easing === "linear" && Math.abs(p.speed - 1) > 0.01));
    if (linearCamera || linearTransition || linearSpeed) {
      found.fix(
        "html_aesthetic",
        `Clip "${c.label}" at ${tc(c.startMs)} uses robotic linear animation easing.`,
        "Use organic motion curves (Smooth, Easy Ease, PCHIP, or whip) with coupled optical motion blur.",
        c.startMs,
        c.endMs,
      );
    }
  }
}

const FAKE_LIVE_BLUR =
  /\b(?:background[_ -]?blur|bg[_ -]?blur|portrait[_ -]?blur|fake[_ -]?dof|fake[_ -]?bokeh|gaussian[_ -]?blur|lens[_ -]?blur|fast[_ -]?blur|box[_ -]?blur|camera[_ -]?lens[_ -]?blur|desfoque[_ -]?de[_ -]?fundo)\b/iu;

const REAL_MOTION_BLUR =
  /\b(?:motion[_ -]?blur|directional[_ -]?blur|pixel[_ -]?motion[_ -]?blur|subframe[_ -]?blur)\b/iu;

const FAKE_LIVE_FLARE =
  /\b(?:lens[_ -]?flare|fake[_ -]?flare|light[_ -]?leak|bokeh[_ -]?orbs?|floating[_ -]?specks?|glow[_ -]?particles?|dust[_ -]?orbs?|dust[_ -]?specks?|sparkle[_ -]?overlay|flare[_ -]?overlay|optical[_ -]?flares?)\b/iu;

function authenticLiveFootage(reader: TimelineReader, found: Findings) {
  const isLiveFootageClip = (c: VideoTimelineClip) => {
    if (!reader.isActiveTrack(c) || c.endMs <= c.startMs) return false;
    const trackKind = reader.kindOf(c);
    if (trackKind !== "video" && trackKind !== "motion") return false;
    const isLive = c.kind === "footage" || c.kind === "broll" || c.shotRole === "aroll" || c.shotRole === "broll";
    const isGraphicStage = c.kind === "motion" || c.kind === "3d" || c.shotRole === "title" || c.shotRole === "card";
    return isLive && !isGraphicStage;
  };

  const liveClips = reader.clips.filter(isLiveFootageClip);
  if (liveClips.length === 0) return;
  const liveIndex = new IntervalIndex(
    liveClips,
    (c) => c.startMs,
    (c) => c.endMs,
  );

  for (const c of reader.clips) {
    if (!reader.isActiveTrack(c) || c.endMs <= c.startMs) continue;
    const isLive = isLiveFootageClip(c);
    const isAdjOrFx = c.kind === "adjustment" || reader.kindOf(c) === "fx";
    const isOverlay = isAdjOrFx || c.kind === "motion";
    const overlapsLive = isLive || (isOverlay && liveIndex.hasOverlap(c.startMs, c.endMs));
    if (!overlapsLive) continue;

    if (isLive || isAdjOrFx) {
      for (const e of c.effects ?? []) {
        if (
          (e.category === "blur" || e.category === "3d") &&
          FAKE_LIVE_BLUR.test(e.name) &&
          !REAL_MOTION_BLUR.test(e.name)
        ) {
          found.fix(
            "fake_live_fx",
            `Clip "${c.label}" at ${tc(c.startMs)} applies fake background/portrait blur ("${e.name}") over live camera footage.`,
            "Keep live A-roll/B-roll in its authentic original camera focus; reserve 3D camera DOF for kinetic/3D graphic scenes and 3D typography layers.",
            c.startMs,
            c.endMs,
          );
          break;
        }
      }
    }

    const flareEffectNames = c.effects?.map((e) => e.name) ?? [];
    const flareProseFields = [c.label, c.notes];
    if (
      flareEffectNames.some((v) => v && FAKE_LIVE_FLARE.test(v)) ||
      flareProseFields.some((v) => v && hasUnnegatedMatch(v, FAKE_LIVE_FLARE))
    ) {
      found.fix(
        "fake_live_fx",
        `Clip "${c.label}" at ${tc(c.startMs)} adds fake flares/bokeh/particles over live camera footage.`,
        "Remove fake lens flares, glowing bokeh orbs, dust specks, and light-leak overlays from live video footage.",
        c.startMs,
        c.endMs,
      );
    }
  }
}

function brollQuality(measure: VideoMeasure, timeline: VideoTimelineProject, reader: TimelineReader, found: Findings) {
  const isRawBrollClip = (c: VideoTimelineClip) => {
    if (!reader.isActiveTrack(c) || c.endMs <= c.startMs) return false;
    const trackKind = reader.kindOf(c);
    if (trackKind !== "video" && trackKind !== "motion") return false;
    const isBroll = c.kind === "broll" || c.shotRole === "broll";
    const isStylized = c.kind === "motion" || c.kind === "3d" || c.shotRole === "title" || c.shotRole === "card";
    return isBroll && !isStylized;
  };

  for (const c of reader.clips) {
    if (!reader.isActiveTrack(c) || c.endMs <= c.startMs || !c.broll) continue;
    if (c.broll.upscaleFactor !== undefined && c.broll.upscaleFactor > L.maxBrollUpscale) {
      found.fix(
        "broll_over_upscaled",
        `B-roll "${c.label}" at ${tc(c.startMs)} upscales ${c.broll.upscaleFactor.toFixed(2)}× (above ${L.maxBrollUpscale}×), leaving it soft.`,
        "Pick native 9:16 portrait or high-resolution 4K footage requiring at most 1.5× upscale.",
        c.startMs,
        c.endMs,
      );
    }
    if (c.broll.framingChecked === false) {
      found.fix(
        "broll_craft",
        `B-roll "${c.label}" at ${tc(c.startMs)} has not been checked for 9:16 framing against faces and captions.`,
        "Inspect a 4-frame 9:16 crop sheet, recrop cleanly on the subject, and keep typography away from faces/eyes/screens.",
        c.startMs,
        c.endMs,
      );
    }
    if (c.broll.proves !== undefined && c.broll.proves.trim().length < 4) {
      found.fix(
        "broll_craft",
        `B-roll "${c.label}" at ${tc(c.startMs)} does not specify what spoken idea or action it proves.`,
        "State the concrete idea/noun/verb it proves, or replace filler B-roll with an editorial kinetic/3D stage.",
        c.startMs,
        c.endMs,
      );
    }
    if (c.broll.colorMatched === false) {
      found.fix(
        "broll_grade_mismatch",
        `B-roll "${c.label}" at ${tc(c.startMs)} is marked as ungraded against the main camera footage.`,
        "Match exposure, contrast, and white balance to the A-roll before cutting.",
        c.startMs,
        c.endMs,
      );
    }
  }

  const rawBrollClips = reader.clips.filter(isRawBrollClip);
  if (rawBrollClips.length === 0) return;

  const voiceOrAroll = reader.clips.filter(
    (c) =>
      reader.isActiveTrack(c) &&
      c.endMs > c.startMs &&
      (c.kind === "voice" || c.shotRole === "voice" || c.shotRole === "aroll" || (c.kind === "footage" && !c.shotRole)),
  );
  const voiceIndex = new IntervalIndex(
    voiceOrAroll,
    (v) => v.startMs,
    (v) => v.endMs,
  );
  const nonArollShots: { shot: VideoShot; idx: number }[] = [];
  for (let i = 0; i < measure.shots.length; i++) {
    const s = measure.shots[i] as VideoShot;
    if (!s.aRoll && !s.flat) nonArollShots.push({ shot: s, idx: i });
  }
  const nonArollShotIndex = new IntervalIndex(
    nonArollShots,
    (entry) => entry.shot.startMs,
    (entry) => entry.shot.endMs,
  );

  for (const c of rawBrollClips) {
    if (!c.kineticBeat && !reader.declaredFreezeAt(c.startMs, c.endMs)) {
      const points = c.speedRamp?.points ?? [];
      const allSlowPoints = points.length > 0 && points.every((p) => p.speed < L.minBrollSpeed);
      const clipLen = c.endMs - c.startMs;
      const srcKnown = c.sourceInMs !== undefined && c.sourceOutMs !== undefined && c.sourceOutMs > c.sourceInMs;
      const srcLen = srcKnown ? (c.sourceOutMs as number) - (c.sourceInMs as number) : 0;
      const stretchedFromSource =
        srcKnown && srcLen < clipLen * L.minBrollSpeed && clipLen - srcLen > 250 && !points.some((p) => p.speed >= 1);
      if (allSlowPoints || stretchedFromSource) {
        found.fix(
          "broll_speed_stretch",
          `B-roll "${c.label}" at ${tc(c.startMs)} slows/stretches footage below ${L.minBrollSpeed}× to fill the cut.`,
          "Play B-roll at 1.0× native speed (R17) with optical-flow fps conversion (minterpolate), or choose a longer source clip.",
          c.startMs,
          c.endMs,
        );
      }
    }

    const loudGain = c.audio?.gainDb !== undefined && c.audio.gainDb > L.brollVoiceClashDb;
    const overlapsSpeech = loudGain && voiceIndex.hasOverlap(c.startMs, c.endMs);
    if (c.broll?.audioCleaned === false || (overlapsSpeech && loudGain)) {
      found.fix(
        "broll_audio_clash",
        `B-roll "${c.label}" at ${tc(c.startMs)} risks bleeding raw location audio under the speaker's voice.`,
        "Mute raw B-roll dialogue/noise or duck clean room tone below -22 dB, accented with real recorded SFX.",
        c.startMs,
        c.endMs,
      );
    }

    const hasColorGrade = c.broll?.colorMatched === true || Boolean(c.effects?.some((e) => e.category === "color"));
    if (!hasColorGrade && !found.covers("broll_grade_mismatch", c.startMs, c.endMs)) {
      let bestIdx = -1;
      let bestOverlap = 0;
      nonArollShotIndex.forEachMatching(false, c.endMs, c.startMs, ({ shot: s, idx }) => {
        const ov = overlaps(s, c);
        if (ov >= 400 && (ov > bestOverlap || (ov === bestOverlap && (bestIdx < 0 || idx < bestIdx)))) {
          bestOverlap = ov;
          bestIdx = idx;
        }
        return undefined;
      });
      if (bestIdx >= 0) {
        const shot = measure.shots[bestIdx] as VideoShot;
        const neighbors = [measure.shots[bestIdx - 1], measure.shots[bestIdx + 1]].filter((adj): adj is VideoShot =>
          Boolean(adj?.aRoll && !adj.flat),
        );
        const maxJump = neighbors.reduce((m, adj) => Math.max(m, Math.abs(shot.meanLuma - adj.meanLuma)), 0);
        if (maxJump >= L.brollLumaJumpLook) {
          found.look(
            "broll_grade_mismatch",
            `B-roll "${c.label}" at ${tc(c.startMs)} jumps ${Math.round(maxJump)} luma levels against the neighboring A-roll with no declared color match.`,
            "Grade exposure, contrast, and white balance so the B-roll sits naturally in the film's palette.",
            c.startMs,
            c.endMs,
          );
        }
      }
    }
  }

  const expectsRichMetadata = rawBrollClips.some((c) => Boolean(c.broll)) || Boolean(timeline.renderEngine);
  if (rawBrollClips.length >= 3 && expectsRichMetadata) {
    const anyIntegrated = rawBrollClips.some(
      (c) =>
        Boolean(c.broll?.integration?.trim()) ||
        c.broll?.colorMatched === true ||
        Boolean(c.effects?.some((e) => e.category === "color" || e.category === "blur" || e.category === "3d")) ||
        Boolean(c.camera) ||
        Boolean(c.transitionIn) ||
        Boolean(c.transitionOut),
    );
    if (!anyIntegrated) {
      found.look(
        "broll_craft",
        `${rawBrollClips.length} B-roll cuts appear unintegrated (no color grade, camera drift, 3D/DOF compositing, or motivated transitions).`,
        "Grade B-roll exposure/color to match the edit and integrate cuts with subtle camera drift, 3D/DOF framing, or J/L-cut bridges.",
        rawBrollClips[0]?.startMs,
        rawBrollClips[rawBrollClips.length - 1]?.endMs,
      );
    }
  }
}

const WHIP_TRANSITION = /whip|zoom[-_ ]?(?:in|out|through)/i;

const isKineticCutClip = (clip: VideoTimelineClip) =>
  clip.kind === "motion" || clip.kind === "3d" || clip.shotRole === "title" || clip.shotRole === "card";

function isKineticWhipAtCut(c: VideoCameraEvent, sortedCuts: Float64Array, reader: TimelineReader): boolean {
  if (sortedCuts.length === 0 || !reader.hasWhipNear(c.atMs, 350)) return false;
  for (let k = lowerBoundNum(sortedCuts, c.atMs - 350); k < sortedCuts.length; k++) {
    const cutMs = sortedCuts[k] as number;
    if (cutMs - c.atMs > 350) break;
    if (reader.hasKineticBorderNear(cutMs, 350)) return true;
  }
  return false;
}

function camera(
  measure: VideoMeasure,
  policy: VideoCheckPolicy,
  reference: ReferenceBlueprint | null,
  reader: TimelineReader,
  found: Findings,
  shotIndex: IntervalIndex<VideoShot>,
) {
  const by = reference ? "the reference" : policy.source === "template" ? "this style" : "a talking head";
  const changes = measure.camera.filter(isScaleChange).sort((a, b) => a.atMs - b.atMs);
  const sortedCuts =
    policy.maxPunchesPerMin > 0 && measure.cutsMs.length > 0
      ? Float64Array.from([...measure.cutsMs].sort((a, b) => a - b))
      : new Float64Array(0);
  const nonWhipChanges =
    policy.maxPunchesPerMin > 0 ? changes.filter((c) => !isKineticWhipAtCut(c, sortedCuts, reader)) : changes;
  const limit = policy.maxScale + L.scaleSlack;

  if (policy.maxPunchesPerMin === 0) {
    const punchedByGroup = new Map<number, boolean>();
    for (const c of changes) {
      const g = measure.shots.length > 0 ? (shotGroupAt(measure.shots, c.atMs, shotIndex) ?? -1) : -1;
      const punched = punchedByGroup.get(g) ?? false;
      // A reset answers the punch-in already found in the same setup; one with none before it is a change of its own.
      if (c.kind === "reset" && punched) {
        punchedByGroup.set(g, false);
        continue;
      }
      punchedByGroup.set(g, c.kind === "punch_in");
      found.fix(
        "unmotivated_punch_in",
        `${c.kind === "punch_in" ? `A punch-in to ${times(c.scaleRatio)}` : `A jump wider (${times(c.scaleRatio)})`} at ${tc(c.atMs)}; ${by} holds its framing.`,
        "Take the scale change out: keep the shot as framed, or cut to another shot to stress the moment.",
        c.atMs,
        c.endMs,
      );
    }
  } else {
    const oversizedByGroup = new Map<number, number>();
    for (const c of changes) {
      const r = reach(c);
      const g = measure.shots.length > 0 ? (shotGroupAt(measure.shots, c.atMs, shotIndex) ?? -1) : -1;
      if (r <= limit) {
        if (c.kind === "reset") oversizedByGroup.delete(g);
        continue;
      }
      const oversizedPunchReach = oversizedByGroup.get(g) ?? null;
      // A reset answering an already-flagged oversized punch-in in the same shot group isn't a second fault; an
      // isolated jump wider past `limit`, or a reset wider than the punch-in before it, is a fault of its own.
      if (c.kind === "reset" && oversizedPunchReach !== null && r <= oversizedPunchReach + L.scaleSlack) {
        oversizedByGroup.delete(g);
        continue;
      }
      if (c.kind === "punch_in") oversizedByGroup.set(g, r);
      else oversizedByGroup.delete(g);
      found.fix(
        "unmotivated_punch_in",
        `${c.kind === "punch_in" ? `A punch-in to ${times(r)}` : `A jump wider by ${times(r)}`} at ${tc(c.atMs)}, past the ${times(policy.maxScale)} ${by} allows.`,
        `Keep scale changes within ${times(policy.maxScale)} at most.`,
        c.atMs,
        c.endMs,
      );
    }
    // Rate: the scale changes in any minute of the video (excluding declared kinetic whip transitions at cuts).
    let right = 0;
    for (let i = 0; i < nonWhipChanges.length; i++) {
      const first = nonWhipChanges[i] as VideoCameraEvent;
      if (i > 0 && (nonWhipChanges[i - 1] as VideoCameraEvent).atMs === first.atMs) continue;
      if (right < i) right = i;
      while (right < nonWhipChanges.length && (nonWhipChanges[right] as VideoCameraEvent).atMs - first.atMs < 60_000) {
        right++;
      }
      const count = right - i;
      if (count <= policy.maxPunchesPerMin) continue;
      const over = nonWhipChanges[i + policy.maxPunchesPerMin] as VideoCameraEvent;
      const last = nonWhipChanges[right - 1] as VideoCameraEvent;
      found.fix(
        "unmotivated_punch_in",
        `${count} scale changes within a minute (${tc(first.atMs)}–${tc(last.atMs)}); ${by} makes ${policy.maxPunchesPerMin} at most.`,
        `Keep the punch-ins that stress the key words, ${policy.maxPunchesPerMin} a minute at most, and hold the framing elsewhere.`,
        over.atMs,
        last.atMs,
      );
      break;
    }
  }

  // In, out and in again on the same shot: the scale bouncing by itself.
  const bounces = policy.allowAlternatingZoom
    ? []
    : alternations(changes, Math.max(2 * policy.minPunchSpacingMs, 6000), measure.shots, shotIndex);
  for (const run of bounces)
    found.fix(
      "aba_zoom_oscillation",
      `The framing bounces in and out (${run.steps} scale changes) between ${tc(run.startMs)} and ${tc(run.endMs)}, instead of stressing anything.`,
      policy.maxPunchesPerMin === 0
        ? "Hold one framing; cut to another shot where a change is needed."
        : "Punch in once on the key word and hold it until the next cut; don't come back out and in again.",
      run.startMs,
      run.endMs,
    );

  // Room between changes on the same shot (excluding declared kinetic whip transitions at cuts).
  if (policy.maxPunchesPerMin > 0) {
    const onShot = nonWhipChanges.filter((c) => c.via !== "across_cut");
    const lastByGroup = new Map<number, VideoCameraEvent>();
    for (const b of onShot) {
      const g = measure.shots.length > 0 ? (shotGroupAt(measure.shots, b.atMs, shotIndex) ?? -1) : -1;
      const a = lastByGroup.get(g);
      lastByGroup.set(g, b);
      if (!a) continue;
      const gap = b.atMs - a.atMs;
      if (gap >= policy.minPunchSpacingMs || found.covers("aba_zoom_oscillation", b.atMs, b.atMs)) continue;
      found.fix(
        "unmotivated_punch_in",
        `A ${b.kind === "punch_in" ? "punch-in" : "jump back wider"} at ${tc(b.atMs)} only ${seconds(gap)} after the last scale change; ${by} keeps ${seconds(policy.minPunchSpacingMs)} between them.`,
        `Hold each framing ${seconds(policy.minPunchSpacingMs)} at least, or drop one of the two changes.`,
        b.atMs,
      );
    }
  }

  // Slow moves past the largest scale, and punch-ins nobody gave a reason for.
  for (const c of measure.camera) {
    if ((c.kind === "push" || c.kind === "pull") && reach(c) > limit)
      found.look(
        "unmotivated_punch_in",
        `A slow ${c.kind} to ${times(reach(c))} at ${tc(c.atMs)}–${tc(c.endMs)}, past ${times(policy.maxScale)}.`,
        `Keep the move within ${times(policy.maxScale)}.`,
        c.atMs,
        c.endMs,
      );
  }
  if (policy.maxPunchesPerMin > 0 && !policy.zoomByDefault && reader.clips.length) {
    for (const c of changes) {
      if (c.kind !== "punch_in" || found.covers("unmotivated_punch_in", c.atMs, c.atMs) || reader.reasonAt(c.atMs))
        continue;
      found.look(
        "unmotivated_punch_in",
        `The punch-in at ${tc(c.atMs)} has no reason in the timeline.`,
        "Note the word or beat it stresses in the clip's camera reason, or take it out.",
        c.atMs,
      );
    }
  }
}

function stillness(
  measure: VideoMeasure,
  policy: VideoCheckPolicy,
  reference: ReferenceBlueprint | null,
  found: Findings,
) {
  // A reference that is one long take on the face sets long holds as its style.
  if (reference?.cadence.pureFace && (reference.cadence.medianShotMs ?? 0) >= L.pureFaceShotMs) return;
  const inserts = reference ? !reference.cadence.pureFace : measure.shots.some((s) => !s.aRoll && !s.flat);
  if (!inserts) return;
  for (const hold of holdsOf(measure)) {
    const length = hold.endMs - hold.startMs;
    if (length < L.staticStretchMs) continue;
    found.fix(
      "static_talking_stretch",
      `The talking head holds ${seconds(length)} (${tc(hold.startMs)}–${tc(hold.endMs)}) with no cut, insert or camera change.`,
      policy.maxPunchesPerMin === 0
        ? "Break it near the middle: an insert (B-roll, a card) or a cut on a pause."
        : "Break it near the middle: an insert (B-roll, a card), a punch-in on a key word, or a cut on a pause.",
      hold.startMs,
      hold.endMs,
    );
  }
}

function freezes(measure: VideoMeasure, reader: TimelineReader, found: Findings, shotIndex: IntervalIndex<VideoShot>) {
  if (measure.freezes.length === 0) return;
  const darks = [...measure.flashes, ...measure.blacks];
  const darkIndex = new IntervalIndex(
    darks,
    (b) => b.startMs,
    (b) => b.endMs,
  );
  for (const f of measure.freezes) {
    const dark =
      f.durationMs <= 0 || f.endMs <= f.startMs
        ? darks.some((b) => overlaps(b, f) >= f.durationMs / 2)
        : darkIndex.someOverlapping(f.startMs, f.endMs, (b) => overlaps(b, f) >= f.durationMs / 2);
    if (dark || reader.declaredFreezeAt(f.startMs, f.endMs)) continue;
    const shot = shotIndex.firstOrigMatch(true, f.startMs + 1, f.startMs);
    if (f.durationMs >= L.freezeFixMs && (f.midShot || shot?.aRoll)) {
      found.fix(
        "mid_shot_freeze",
        `The picture stops for ${seconds(f.durationMs)} at ${tc(f.startMs)} while the sound goes on.`,
        "Check the source clip and the speed ramp there; re-render that stretch so the picture keeps moving.",
        f.startMs,
        f.endMs,
      );
    } else if (f.midShot && f.durationMs >= L.freezeLookMs) {
      found.look(
        "mid_shot_freeze",
        `The picture stalls ${seconds(f.durationMs)} at ${tc(f.startMs)}.`,
        "Look at that moment: a dropped frame run in the source, or a speed ramp that stops.",
        f.startMs,
        f.endMs,
      );
    } else if (f.durationMs >= L.stillLookMs) {
      found.look(
        "mid_shot_freeze",
        `A still picture held ${seconds(f.durationMs)} at ${tc(f.startMs)}.`,
        "Give it a slow push, or hold it shorter.",
        f.startMs,
        f.endMs,
      );
    }
  }
}

function captions(measure: VideoMeasure, reader: TimelineReader, found: Findings) {
  const band = measure.captionBand;
  const portrait = orientationOf(measure.picture?.width, measure.picture?.height) === "portrait";
  for (const low of band?.lowContrast ?? [])
    found.fix(
      "low_caption_contrast",
      `Captions at ${tc(low.startMs)}–${tc(low.endMs)} sit on a light background at about ${low.contrastRatio.toFixed(1)}:1: they don't read.`,
      `Set the words over a cleaner dark area, grade/reframe the shot, or use a 2-layer same-color halo (no dark box or black drop shadow): ${L.captionContrast}:1 at least.`,
      low.startMs,
      low.endMs,
    );
  for (const unsafe of band?.unsafeText ?? []) {
    const where =
      unsafe.band === "top"
        ? "the top 14%, under the app's header"
        : "the bottom 22%, under the app's caption and buttons";
    found.add(
      portrait ? "fix" : "look",
      "caption_unsafe_zone",
      `Words sit in ${where} at ${tc(unsafe.startMs)}–${tc(unsafe.endMs)}.`,
      "Move them into the middle band (60–80% down from the top).",
      unsafe.startMs,
      unsafe.endMs,
    );
  }
  const anchorsByTrack = new Map<string, Array<{ startMs: number; endMs: number; anchorX: number }>>();
  const staticLetterings: Array<{ startMs: number; endMs: number }> = [];
  const entryMotions: Array<{ startMs: number; endMs: number; motion: string }> = [];
  for (const c of reader.clips) {
    if (!reader.isActiveTrack(c) || c.endMs <= c.startMs) continue;
    const text = c.text;
    if (!text) continue;
    if (text.anchorX !== undefined) {
      const list = anchorsByTrack.get(c.trackId) ?? [];
      list.push({ startMs: c.startMs, endMs: c.endMs, anchorX: text.anchorX });
      anchorsByTrack.set(c.trackId, list);
    }
    if (c.kind === "lettering" && text.animated === false) {
      staticLetterings.push({ startMs: c.startMs, endMs: c.endMs });
    }
    if (c.kind === "lettering" && text.entryMotion?.trim()) {
      entryMotions.push({
        startMs: c.startMs,
        endMs: c.endMs,
        motion: text.entryMotion.trim().toLowerCase(),
      });
    }
    if (text.contrastRatio !== undefined && text.contrastRatio < L.captionContrast) {
      if (!found.covers("low_caption_contrast", c.startMs, c.endMs))
        found.fix(
          "low_caption_contrast",
          `The words "${text.content.slice(0, 40)}" at ${tc(c.startMs)} have ${text.contrastRatio.toFixed(1)}:1 contrast (below ${L.captionContrast}:1).`,
          `Raise measured caption contrast to at least ${L.captionContrast}:1 using legible color, placement over clean background, or subtle optical separation without dark blur boxes.`,
          c.startMs,
          c.endMs,
        );
    }
    if (text.safeZoneOk === false && !found.covers("caption_unsafe_zone", c.startMs, c.endMs))
      found.fix(
        "caption_unsafe_zone",
        `The words "${text.content.slice(0, 40)}" at ${tc(c.startMs)} sit where the app's buttons and captions go.`,
        "Move them into the middle band (60–80% down from the top).",
        c.startMs,
        c.endMs,
      );
    const lineCount = text.content.split(/\r?\n|\s+\/\s+|\s*\|\s*/).filter((line) => line.trim().length > 0).length;
    if (lineCount > L.maxCaptionLines && !found.covers("caption_unsafe_zone", c.startMs, c.endMs))
      found.fix(
        "caption_unsafe_zone",
        `Caption "${text.content.slice(0, 40)}" at ${tc(c.startMs)} spans ${lineCount} lines (maximum ${L.maxCaptionLines}).`,
        `Break the caption into at most ${L.maxCaptionLines} clean lines by phrase.`,
        c.startMs,
        c.endMs,
      );
  }
  for (const [, clips] of anchorsByTrack) {
    if (clips.length < 4) continue;
    clips.sort((a, b) => a.startMs - b.startMs);
    const first = clips[0];
    if (!first) continue;
    let hops = 0;
    let firstHop = first;
    let lastHop = first;
    const clusters = new Set<number>([Math.round(first.anchorX * 10)]);
    for (let i = 1; i < clips.length; i++) {
      const prev = clips[i - 1];
      const curr = clips[i];
      if (!prev || !curr) continue;
      clusters.add(Math.round(curr.anchorX * 10));
      if (Math.abs(curr.anchorX - prev.anchorX) > 0.14) {
        if (hops === 0) firstHop = prev;
        lastHop = curr;
        hops += 1;
      }
    }
    if (hops >= 3 && clusters.size >= 3) {
      found.fix(
        "caption_grid_jitter",
        `Captions jump horizontally ${hops} times across ${clusters.size} columns between ${tc(firstHop.startMs)} and ${tc(lastHop.endMs)}.`,
        "Lock captions onto a single horizontal grid (e.g., centered anchorX=0.50 or one fixed column) instead of chasing dark pixels; solve contrast with subtle optical separation, cleaner framing, or dark editorial cutaways.",
        firstHop.startMs,
        lastHop.endMs,
      );
    }
  }
  if (staticLetterings.length >= 3) {
    staticLetterings.sort((a, b) => a.startMs - b.startMs);
    const firstStatic = staticLetterings[0];
    const lastStatic = staticLetterings[staticLetterings.length - 1];
    if (firstStatic && lastStatic) {
      found.look(
        "static_lettering",
        `${staticLetterings.length} lettering clips enter/exit without animated motion.`,
        "Render lettering in a real cinematic motion engine (keyframe motion compositor or Blender) with organic Easy Ease / Smooth curves and real motion blur instead of static PNG pop-ins or HTML-style cards.",
        firstStatic.startMs,
        lastStatic.endMs,
      );
    }
  }
  if (entryMotions.length >= 6) {
    const distinctMotions = new Set(entryMotions.map((m) => m.motion));
    if (distinctMotions.size === 1) {
      entryMotions.sort((a, b) => a.startMs - b.startMs);
      const firstMotion = entryMotions[0];
      const lastMotion = entryMotions[entryMotions.length - 1];
      if (firstMotion && lastMotion) {
        found.look(
          "monotonous_lettering",
          `All ${entryMotions.length} lettering clips enter with the same "${firstMotion.motion}" motion.`,
          "Vary word entrances across phrases (bottom spring pop, alternating left/right directional slides, Z-depth DOF arrival) while landing on the same locked horizontal grid.",
          firstMotion.startMs,
          lastMotion.endMs,
        );
      }
    }
  }
}

function drift(
  measure: VideoMeasure,
  reference: ReferenceBlueprint,
  found: Findings,
  editMedian = medianShotMsOf(measure.shots),
) {
  const theirs = reference.orientation;
  const ours = orientationOf(measure.picture?.width, measure.picture?.height);
  if (theirs && ours && theirs !== ours)
    found.fix(
      "reference_cadence_drift",
      `The reference is ${theirs}; this edit is ${ours}.`,
      `Render in the reference's shape (${theirs === "portrait" ? "1080×1920" : theirs === "landscape" ? "1920×1080" : "1080×1080"}).`,
    );
  const refMedian = reference.cadence.medianShotMs;
  if (
    refMedian === null ||
    editMedian === null ||
    reference.cadence.cuts < L.cadenceMinCuts ||
    reference.durationMs < L.cadenceMinMs ||
    measure.shots.length < 3
  )
    return;
  const ratio = editMedian / refMedian;
  const [fixLow, fixHigh] = L.cadenceFixRatio;
  const [lookLow, lookHigh] = L.cadenceLookRatio;
  if (ratio >= lookLow && ratio <= lookHigh) return;
  const pace = ratio < 1 ? "much faster" : "much slower";
  found.add(
    ratio < fixLow || ratio > fixHigh ? "fix" : "look",
    "reference_cadence_drift",
    `Shots run around ${seconds(editMedian)} (median); the reference's around ${seconds(refMedian)}: the edit cuts ${ratio < 1 ? "faster" : "slower"} than the style${ratio < fixLow || ratio > fixHigh ? ` (${pace})` : ""}.`,
    ratio < 1
      ? `Let the shots breathe: around ${seconds(refMedian)} each, cutting on the speaker's pauses.`
      : `Cut more often: around ${seconds(refMedian)} a shot, with inserts or cuts on the pauses.`,
  );
}

function sound(measure: VideoMeasure, policy: VideoCheckPolicy, found: Findings) {
  const audio = measure.audio;
  if (!audio) return;
  const target = policy.targetLufs;
  if (audio.integratedLufs !== null) {
    const off = audio.integratedLufs - target;
    const message = `Integrated loudness ${audio.integratedLufs.toFixed(1)} LUFS: ${Math.abs(off).toFixed(1)} LU ${off > 0 ? "above" : "below"} the ${target} LUFS target.`;
    const hint = `Normalize the master to ${target} LUFS integrated (a two-pass loudnorm), true peak under -1 dBTP.`;
    if (Math.abs(off) > L.loudnessFixLu) found.fix("audio_loudness_out_of_range", message, hint);
    else if (Math.abs(off) > L.loudnessLookLu) found.look("audio_loudness_out_of_range", message, hint);
  }
  if (audio.truePeakDbtp !== null && Number.isFinite(audio.truePeakDbtp)) {
    const message = `True peak ${audio.truePeakDbtp.toFixed(1)} dBTP: ${audio.truePeakDbtp > L.truePeakFixDbtp ? "it clips when a phone decodes it" : "no margin left"}.`;
    const hint = "Put a true-peak limiter at -1 dBTP on the master and render again.";
    if (audio.truePeakDbtp > L.truePeakFixDbtp) found.fix("audio_true_peak_clip", message, hint);
    else if (audio.truePeakDbtp > L.truePeakLookDbtp) found.look("audio_true_peak_clip", message, hint);
  }
  const { noiseFloorDb, snrDb } = audio;
  if (noiseFloorDb !== null && snrDb !== null && noiseFloorDb > L.noiseFloorFixDb && snrDb < L.snrFixDb) {
    found.fix(
      "low_speech_snr",
      `The voice stands only ${snrDb.toFixed(1)} dB above a ${noiseFloorDb.toFixed(1)} dBFS noise floor: uncleaned hallway/room noise.`,
      "Clean the voice (noise reduction, HPF, gate between phrases) and duck the music under it before the mix.",
    );
  } else {
    if (noiseFloorDb !== null && noiseFloorDb > L.noiseFloorLookDb)
      found.look(
        "audio_noise_floor",
        `Noise under the pauses at ${noiseFloorDb.toFixed(1)} dBFS: hiss or the room is heard.`,
        "Clean the voice (noise reduction, a gate between phrases) before the mix.",
      );
    if (snrDb !== null && snrDb < L.snrLookDb)
      found.look(
        "low_speech_snr",
        `The voice stands only ${snrDb.toFixed(1)} dB above the noise.`,
        "Clean the voice and duck the music under it.",
      );
  }
  for (const s of audio.silences) {
    const length = s.endMs - s.startMs;
    if (length < L.deadSilenceMs || s.startMs <= 100 || s.endMs >= audio.durationMs - 100) continue;
    found.look(
      "dead_silence",
      `${seconds(length)} of silence at ${tc(s.startMs)}.`,
      "Tighten the cut there, or lay music or a sound under it.",
      s.startMs,
      s.endMs,
    );
  }
}
