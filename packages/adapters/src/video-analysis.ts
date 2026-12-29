import { findFfmpeg, findFfprobe } from "./ffmpeg";

/*
 * A video measured as an editor looks at it, in numbers (docs/adr/doug-0007-video-review.md, addendum 2026-12-15).
 * ffprobe reads what the file says it holds. One ffmpeg pass decodes the picture once onto a small gray grid (the long
 * side at 192) while ffmpeg's own detectors (scene cuts, black, freezes, crop, signal stats) print what they see per
 * frame; this module then reads every grid frame for what ffmpeg has no filter for: the camera's punch-ins and resets
 * (a zoom told from a move by normalized correlation over scale and offset), shots and their look-alikes, flash frames
 * and the band captions sit in. A second pass hears the sound: EBU R128 loudness and true peak, silences, and the floor
 * under the speech. Nothing keeps a whole video in memory: grid frames pass through a ring as long as the longest
 * comparison, and what stays per frame is a few numbers and a 16x16 thumbnail.
 *
 * Every number is a measurement, never a judgment: what is a fault is decided by the engine's checks, which read this.
 */

/** Bumped whenever a measurement changes, so a stored measure (a reference's) is made again. */
export const VIDEO_ANALYZER_VERSION = "video-analysis/6";

/** The long side of the grid every frame is measured on. */
export const VIDEO_GRID_LONG_SIDE = 192;
/** A shot shorter than this between two cuts reads as a flash, not a shot. */
export const MICRO_FLASH_MS = 800;
/** Under this, a flash nobody can read. */
export const HARD_FLASH_MS = 550;
/** The shortest shot a reused picture is counted from. */
export const DUPLICATE_MIN_MS = 700;
/** Two shots this alike (correlation of their 16x16 thumbnails) show the same picture. */
export const DUPLICATE_SIMILARITY = 0.92;
/** Two shots this alike are the same setup: one camera on one scene, between takes. */
export const SETUP_SIMILARITY = 0.8;

/** Whole measure's deadline, by default: a long reference on a busy server. */
const DEFAULT_TIMEOUT_MS = 240_000;
/** Drawing a measure's evidence again, at most. */
const EVIDENCE_TIMEOUT_MS = 60_000;
/** The most of a video measured, by default: ten minutes, past any short a team posts. */
const DEFAULT_MAX_SECONDS = 600;
/** The cuts shown around in the evidence, at most. */
const EVIDENCE_CUTS = 12;
/** Evenly spread frames on the overview sheet. */
const OVERVIEW_FRAMES = 12;
/** Priority events drawn as native-FPS consecutive strips when `deep: true`. */
const STRIP_EVENTS_MAX = 6;
/** Consecutive native frames per event strip (`k-2 .. k+5`). */
const STRIP_FRAMES = 8;
/** What is kept of a tool's output that isn't measurement (its errors), at most. */
const ERROR_TAIL = 4096;

/**
 * The containers read here: the videos an editor renders or a phone records. Never a playlist or a list of other
 * files (`hls`, `concat`, …), and only the file given (`-protocol_whitelist file`).
 */
const DEMUXERS = "mov,matroska,avi,mpegts,mpeg,flv,ogg,asf,mxf,gif,ivf,m4v,h264,hevc,yuv4mpegpipe,wav,mp3,aac,flac";

/** How whole a measure is: `unavailable` knows nothing (no ffmpeg here, or a file it can't open). */
export type VideoCoverage = "full" | "partial" | "unavailable";

/** Why a measure isn't whole. */
export type VideoMeasureGap =
  | "no_ffmpeg"
  | "no_ffprobe"
  | "unreadable"
  | "picture_unmeasured"
  | "audio_unmeasured"
  | "timeout"
  | "aborted"
  | "truncated";

export interface VideoMeasureOptions {
  /** Contact sheets of the frames around cuts and an overview, as JPEG bytes (`VideoMeasure.evidence`). */
  evidence?: boolean;
  /** True frame-by-frame analysis (`bandEvery = 1`, lettering events, motion blur bursts, native-FPS event strips). */
  deep?: boolean;
  signal?: AbortSignal;
  /** The whole measure's deadline; past it, what was measured comes back as partial. */
  timeoutMs?: number;
  /** The most seconds measured; a longer file comes back as partial (`truncated`). */
  maxSeconds?: number;
}

export interface VideoFrameByFrameInfo {
  totalFrames: number;
  pairsAnalyzed: number;
  nativeFpsRational: string | null;
  captionSampleEvery: number;
  deep: boolean;
}

export interface VideoLetteringEvent {
  id: string;
  startFrame: number;
  settledFrame: number;
  exitFrame: number;
  endFrame: number;
  startMs: number;
  endMs: number;
  entryFrames: number;
  holdFrames: number;
  exitFrames: number;
  region: "upper" | "middle" | "lower";
  peakTextFrac: number;
  minContrast: number | null;
}

export interface VideoMotionBlurEvent {
  startFrame: number;
  endFrame: number;
  startMs: number;
  endMs: number;
  peakFrame: number;
  peakMs: number;
  direction: "horizontal" | "vertical" | "radial_or_general";
  sharpnessDrop: number;
  peakMad: number;
  estimatedBlurPx: number;
  estimatedShutter: number | null;
  confidence: number;
  nearCut: boolean;
}

export interface VideoPictureInfo {
  codec: string;
  /** As shown, its rotation applied. */
  width: number;
  height: number;
  /** Frames per second, on average over what was decoded. */
  fps: number;
  /** Frames that don't come at one steady rate (a phone's recording). */
  variableFrameRate: boolean;
  pixelFormat: string | null;
  durationMs: number;
  /** Frames decoded and measured. */
  frames: number;
  /** The grid each frame was measured on. */
  grid: { width: number; height: number };
}

export interface VideoTiming {
  /** Every frame's timestamp after the one before it. */
  monotonic: boolean;
  /** Where a timestamp went back or repeated. */
  nonMonotonicAtMs: number[];
  /** Frames missing between two that came more than 1.5 frame intervals apart. */
  droppedFrames: number;
  dropsAtMs: number[];
}

export interface VideoShot {
  startMs: number;
  endMs: number;
  durationMs: number;
  /** 16x16 luma thumbnail of the shot, normalized (zero mean, unit variance), as base64 of 256 signed bytes ×32. */
  signature: string;
  /** Shots of the same picture or the same camera setup share it. */
  group: number;
  /** The main recurring setup (the one on screen longest, as a talking head is). */
  aRoll: boolean;
  /** A flat frame (black, white, one color): no picture to compare. */
  flat: boolean;
  meanLuma: number;
}

export interface VideoMicroFlash {
  startMs: number;
  endMs: number;
  durationMs: number;
  /** Under `HARD_FLASH_MS`. */
  hard: boolean;
}

export interface VideoDuplicate {
  group: number;
  /** The lowest correlation between two of its uses. */
  similarity: number;
  uses: Array<{ startMs: number; endMs: number }>;
}

export type VideoCameraKind = "punch_in" | "reset" | "push" | "pull";

export interface VideoCameraEvent {
  /** `punch_in`/`reset`: closer/wider within 0.6 s or between two frames; `push`/`pull`: slower. */
  kind: VideoCameraKind;
  atMs: number;
  endMs: number;
  /** The scale from before to after: > 1 closer. */
  scaleRatio: number;
  /** Normalized correlation of the two frames at that scale. */
  correlation: number;
  /** How much better that scale explains them than a move without zoom. */
  gainOverTranslation: number;
  /**
   * `adjacent`: between two frames; `ramp`: over a few frames; `window`: a slower push or pull; `across_cut`: the
   * same setup again after another shot, closer or wider than it was.
   */
  via: "adjacent" | "ramp" | "window" | "across_cut";
}

export interface VideoFlash {
  kind: "black" | "white";
  startMs: number;
  endMs: number;
  frames: number;
}

export interface VideoFreeze {
  startMs: number;
  endMs: number;
  durationMs: number;
  /** Started inside a shot that was moving: a stall, not a held still. */
  midShot: boolean;
}

export interface VideoBandStats {
  medianLuma: number;
  p90Luma: number;
  /** Share of the band's pixels at luma 170 or more. */
  brightBgFrac: number;
  /** Share of sampled frames with a line of caption-white strokes in the band. */
  textFrac: number;
}

interface CaptionSignal {
  startMs: number;
  endMs: number;
  /** A localized line of varying letter-like strokes persisted across color samples in this interval. */
  glyphs?: boolean;
}

export interface VideoCaptionBand {
  /** Shapes consistent with letters in the middle band, including readable text. This is not OCR. */
  hasGlyphs?: boolean;
  /** Where captions usually sit: 60–80% of the height. */
  band: VideoBandStats;
  /** The top 14%, under an app's header. */
  top: VideoBandStats;
  /** The bottom 22%, under an app's caption and buttons. */
  bottom: VideoBandStats;
  /** Possible low-contrast text. Strokes alone can also come from the scene. */
  lowContrast: Array<CaptionSignal & { backgroundLuma: number; contrastRatio: number }>;
  /** Possible text inside an unsafe band. */
  unsafeText: Array<CaptionSignal & { band: "top" | "bottom" }>;
}

export interface VideoAudioMeasure {
  codec: string | null;
  channels: number | null;
  sampleRate: number | null;
  /** From the samples decoded, not what the file says. */
  durationMs: number;
  integratedLufs: number | null;
  loudnessRangeLu: number | null;
  /** 20·log10 of the true peak. */
  truePeakDbtp: number | null;
  /** Integrated loudness at -65 LUFS or below: a track with nothing on it. */
  silentTrack: boolean;
  silences: Array<{ startMs: number; endMs: number }>;
  /** The quiet tenth of 50 ms windows (dBFS): what is under the pauses. */
  noiseFloorDb: number | null;
  /** The loud tenth (dBFS): the speech. */
  speechLevelDb: number | null;
  snrDb: number | null;
}

export interface VideoEvidenceSheet {
  kind: "cuts" | "overview" | "strip";
  /** What each tile shows, in order (`cuts`: the frame before, at and after each cut, row by row). */
  atMs: number[];
  mimeType: "image/jpeg";
  bytes: Uint8Array;
}

export interface VideoMeasure {
  analyzerVersion: string;
  coverage: VideoCoverage;
  gaps: VideoMeasureGap[];
  /** The longer of picture and sound. */
  durationMs: number;
  container: { format: string; sizeBytes: number | null; bitRate: number | null; durationMs?: number | null } | null;
  /** null: the file has no picture (or, with `unavailable`, nothing is known). */
  picture: VideoPictureInfo | null;
  /** null: the file has no sound (or, with `unavailable`, nothing is known). */
  audio: VideoAudioMeasure | null;
  /** Picture's length minus sound's; null without both. */
  avDeltaMs: number | null;
  timing: VideoTiming | null;
  frameByFrame?: VideoFrameByFrameInfo;
  cutsMs: number[];
  shots: VideoShot[];
  microFlashShots: VideoMicroFlash[];
  duplicateShots: VideoDuplicate[];
  camera: VideoCameraEvent[];
  flashes: VideoFlash[];
  /** Black stretches of 40 ms or more (ffmpeg's blackdetect). */
  blacks: Array<{ startMs: number; endMs: number; durationMs: number }>;
  freezes: VideoFreeze[];
  /** The picture inside black bars, as shares of the frame; null: no bars. */
  crop: { x: number; y: number; width: number; height: number } | null;
  captionBand: VideoCaptionBand | null;
  letteringEvents?: VideoLetteringEvent[];
  motionBlurEvents?: VideoMotionBlurEvent[];
  /** Only with `evidence: true`; never stored. */
  evidence?: VideoEvidenceSheet[];
}

export type VideoMeasurer = (file: string, options?: VideoMeasureOptions) => Promise<VideoMeasure>;

/** The measure of a file nothing could be learned of. */
export function unavailableMeasure(gap: VideoMeasureGap): VideoMeasure {
  return {
    analyzerVersion: VIDEO_ANALYZER_VERSION,
    coverage: "unavailable",
    gaps: [gap],
    durationMs: 0,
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
  };
}

/** The grid a frame of this size is measured on: the long side at 192, the short one in proportion and even. */
export function measureGrid(width: number, height: number): { width: number; height: number } {
  const even = (n: number) => Math.max(8, Math.round(n / 2) * 2);
  if (!(width > 0 && height > 0)) return { width: VIDEO_GRID_LONG_SIDE, height: VIDEO_GRID_LONG_SIDE };
  return width >= height
    ? { width: VIDEO_GRID_LONG_SIDE, height: even((VIDEO_GRID_LONG_SIDE * height) / width) }
    : { width: even((VIDEO_GRID_LONG_SIDE * width) / height), height: VIDEO_GRID_LONG_SIDE };
}

const round = (n: number, places = 0) => {
  const k = 10 ** places;
  return Math.round(n * k) / k;
};

// ---------------------------------------------------------------------------------------------------------------
// Running the tools

/** A spawned tool that dies with the measure: on its deadline, on the caller's abort. */
function launch(argv: string[], stop: AbortSignal) {
  const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const kill = () => {
    try {
      proc.kill("SIGKILL");
    } catch {
      // Already gone.
    }
  };
  if (stop.aborted) kill();
  else stop.addEventListener("abort", kill, { once: true });
  void proc.exited.finally(() => stop.removeEventListener("abort", kill));
  return proc;
}

/** Each line of a stream as it comes; a line that never ends is cut, so a stream can't grow a string forever. */
async function eachLine(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void): Promise<void> {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of stream) {
    const text = rest + decoder.decode(chunk, { stream: true });
    let start = 0;
    for (let end = text.indexOf("\n", start); end !== -1; end = text.indexOf("\n", start)) {
      onLine(text.slice(start, end));
      start = end + 1;
    }
    rest = text.slice(start);
    if (rest.length > 65_536) rest = rest.slice(-65_536);
  }
  rest += decoder.decode();
  if (rest) onLine(rest);
}

/** A stream's bytes up to `limit`; past it the rest is read and dropped. */
async function readCapped(stream: ReadableStream<Uint8Array>, limit: number): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    if (size >= limit) continue;
    const take = chunk.subarray(0, Math.min(chunk.byteLength, limit - size));
    parts.push(take);
    size += take.byteLength;
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

/** The last bytes of a tool's error output, kept for a log. */
function tailOf(lines: string[], line: string) {
  lines.push(line);
  let size = lines.reduce((sum, l) => sum + l.length, 0);
  while (size > ERROR_TAIL && lines.length > 1) size -= (lines.shift() as string).length;
}

/** The last item of a list still waiting for its end. */
function lastOpen<T>(list: T[], open: (item: T) => boolean): T | undefined {
  for (let i = list.length - 1; i >= 0; i--) if (open(list[i] as T)) return list[i];
  return undefined;
}

const inputArgs = (file: string) => ["-protocol_whitelist", "file", "-format_whitelist", DEMUXERS, "-i", file];

// ---------------------------------------------------------------------------------------------------------------
// ffprobe

export interface ProbedPicture {
  index: number;
  codec: string;
  width: number;
  height: number;
  fps: number | null;
  fpsRational?: string | null;
  variable: boolean;
  durationMs: number | null;
  frames: number | null;
  pixelFormat: string | null;
}

export interface ProbedAudio {
  index: number;
  codec: string;
  channels: number | null;
  sampleRate: number | null;
  durationMs: number | null;
}

export interface ProbedFile {
  format: string;
  durationMs: number | null;
  sizeBytes: number | null;
  bitRate: number | null;
  picture: ProbedPicture | null;
  audio: ProbedAudio | null;
}

const numberOf = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : Number.NaN;
  return Number.isFinite(n) ? n : null;
};
const msOf = (seconds: unknown) => {
  const n = numberOf(seconds);
  return n !== null && n > 0 ? Math.round(n * 1000) : null;
};
const rateOf = (v: unknown): number | null => {
  if (typeof v !== "string") return null;
  const [a, b] = v.split("/");
  const n = Number(a);
  const d = Number(b ?? 1);
  return Number.isFinite(n) && Number.isFinite(d) && n > 0 && d > 0 ? n / d : null;
};

function rotationOf(stream: Record<string, unknown>): number {
  const side = Array.isArray(stream.side_data_list) ? (stream.side_data_list as Record<string, unknown>[]) : [];
  for (const entry of side) {
    const r = numberOf(entry.rotation);
    if (r !== null) return r;
  }
  const tags = (stream.tags ?? {}) as Record<string, unknown>;
  return numberOf(tags.rotate) ?? 0;
}

/** What ffprobe's JSON says the file holds: its first picture that isn't cover art, and its first sound. */
export function parseProbe(json: unknown): ProbedFile | null {
  if (!json || typeof json !== "object") return null;
  const o = json as { streams?: unknown; format?: unknown };
  const streams = Array.isArray(o.streams) ? (o.streams as Record<string, unknown>[]) : [];
  const format = (o.format && typeof o.format === "object" ? o.format : {}) as Record<string, unknown>;
  if (streams.length === 0 && !format.format_name) return null;
  let picture: ProbedPicture | null = null;
  let audio: ProbedAudio | null = null;
  for (const s of streams) {
    const index = numberOf(s.index);
    if (index === null) continue;
    const disposition = (s.disposition ?? {}) as Record<string, unknown>;
    if (s.codec_type === "video" && !picture && disposition.attached_pic !== 1) {
      let width = numberOf(s.width) ?? 0;
      let height = numberOf(s.height) ?? 0;
      if (Math.abs(rotationOf(s)) % 180 === 90) [width, height] = [height, width];
      const average = rateOf(s.avg_frame_rate);
      const real = rateOf(s.r_frame_rate);
      const fpsRational =
        typeof s.avg_frame_rate === "string" && average
          ? s.avg_frame_rate
          : typeof s.r_frame_rate === "string" && real
            ? s.r_frame_rate
            : null;
      picture = {
        index,
        codec: typeof s.codec_name === "string" ? s.codec_name : "unknown",
        width,
        height,
        fps: average ?? real,
        fpsRational,
        variable: average !== null && real !== null && Math.abs(real - average) / average > 0.02,
        durationMs: msOf(s.duration),
        frames: numberOf(s.nb_frames),
        pixelFormat: typeof s.pix_fmt === "string" ? s.pix_fmt : null,
      };
    } else if (s.codec_type === "audio" && !audio) {
      audio = {
        index,
        codec: typeof s.codec_name === "string" ? s.codec_name : "unknown",
        channels: numberOf(s.channels),
        sampleRate: numberOf(s.sample_rate),
        durationMs: msOf(s.duration),
      };
    }
  }
  return {
    format: typeof format.format_name === "string" ? format.format_name : "unknown",
    durationMs: msOf(format.duration),
    sizeBytes: numberOf(format.size),
    bitRate: numberOf(format.bit_rate),
    picture,
    audio,
  };
}

async function probeFile(ffprobe: string, file: string, stop: AbortSignal): Promise<ProbedFile | null> {
  const proc = launch(
    [
      ffprobe,
      "-v",
      "error",
      "-hide_banner",
      "-print_format",
      "json",
      "-show_format",
      "-show_streams",
      ...inputArgs(file),
    ],
    stop,
  );
  const [out, , code] = await Promise.all([
    readCapped(proc.stdout, 4 * 1024 * 1024),
    readCapped(proc.stderr, ERROR_TAIL),
    proc.exited,
  ]);
  if (code !== 0) return null;
  let parsed: ProbedFile | null;
  try {
    parsed = parseProbe(JSON.parse(new TextDecoder().decode(out)));
  } catch {
    return null;
  }
  if (!parsed) return null;
  // A file written as it goes (a fragmented MP4, a browser's WebM) may say neither its length nor its rate: its
  // packets do, read without decoding.
  const picture = parsed.picture;
  if (picture && (picture.fps === null || (picture.durationMs === null && parsed.durationMs === null))) {
    const packets = await packetTiming(ffprobe, file, picture.index, stop);
    if (packets) {
      picture.durationMs ??= packets.durationMs;
      if (picture.fps === null && packets.durationMs > 0) picture.fps = (packets.packets * 1000) / packets.durationMs;
    }
  }
  return parsed;
}

async function packetTiming(ffprobe: string, file: string, index: number, stop: AbortSignal) {
  const proc = launch(
    [
      ffprobe,
      "-v",
      "error",
      "-hide_banner",
      "-select_streams",
      String(index),
      "-show_entries",
      "packet=pts_time,duration_time",
      "-of",
      "csv=p=0",
      ...inputArgs(file),
    ],
    stop,
  );
  let first = Number.POSITIVE_INFINITY;
  let last = 0;
  let packets = 0;
  await Promise.all([
    eachLine(proc.stdout, (line) => {
      const [pts, duration] = line.split(",");
      const at = Number(pts);
      if (!Number.isFinite(at)) return;
      packets++;
      first = Math.min(first, at);
      last = Math.max(last, at + (Number(duration) || 0));
    }),
    readCapped(proc.stderr, ERROR_TAIL),
    proc.exited,
  ]);
  if (packets === 0 || !(last > first)) return null;
  return { packets, durationMs: Math.round((last - first) * 1000) };
}

// ---------------------------------------------------------------------------------------------------------------
// Scale fit: is the later frame the earlier one closer, wider, or only moved?

/** A frame at half and at a quarter of the grid, as floats: what a scale fit compares. */
export interface Pyramid {
  /** Half the grid. */
  fine: Float32Array;
  /** A quarter of the grid. */
  coarse: Float32Array;
}

/** Where a fit samples a frame, by offset from its center. */
interface Sampler {
  w: number;
  h: number;
  cx: number;
  cy: number;
  n: number;
  dx: Float32Array;
  dy: Float32Array;
  at: Int32Array;
  /** The outer part of the region: a zoom moves it as much as the middle. */
  ring: Uint8Array;
}

/** The parts of a frame a fit reads: a region and the background bands around it. */
type SampleRegion = "central" | "border" | "upper" | "upperBorder";

/**
 * The regions' boxes, as fractions of the frame, with the middle and half-size their outer ring is measured from.
 * `central` is the middle 60%: what a zoom of up to 1.45× keeps on both sides. `upper` is the same width from 16% to
 * 58% down: in a portrait frame the face is there and a lower-third caption is not.
 */
const REGION_BOXES = {
  central: { x0: 0.2, x1: 0.8, y0: 0.2, y1: 0.8, midX: 0.5, midY: 0.5, halfX: 0.3, halfY: 0.3 },
  upper: { x0: 0.2, x1: 0.8, y0: 0.16, y1: 0.58, midX: 0.5, midY: 0.37, halfX: 0.3, halfY: 0.21 },
} as const;

/**
 * The samples of a region, as offsets from the frame's center (every scale is about it): `central` or `upper`, every
 * pixel of the box or every other one (`sparse`); `border` or `upperBorder`, the top and side bands outside that box
 * and above its bottom edge, where a talking head's background is.
 */
function samplerFor(w: number, h: number, region: SampleRegion, sparse = false): Sampler {
  const box = region === "central" || region === "border" ? REGION_BOXES.central : REGION_BOXES.upper;
  const bands = region === "border" || region === "upperBorder";
  const x0 = Math.round(w * box.x0);
  const x1 = Math.max(x0 + 1, Math.round(w * box.x1));
  const y0 = Math.round(h * box.y0);
  const y1 = Math.max(y0 + 1, Math.round(h * box.y1));
  const cx = (w - 1) / 2;
  const cy = (h - 1) / 2;
  const points: Array<[number, number]> = [];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const inside = x >= x0 && x < x1 && y >= y0 && y < y1;
      if (!bands ? !inside || (sparse && (x + y) % 2 === 1) : inside || y >= y1) continue;
      if (bands && (x === 0 || x === w - 1 || y === 0)) continue;
      points.push([x, y]);
    }
  }
  const midX = w * box.midX - 0.5;
  const midY = h * box.midY - 0.5;
  const n = points.length;
  const s: Sampler = {
    w,
    h,
    cx,
    cy,
    n,
    dx: new Float32Array(n),
    dy: new Float32Array(n),
    at: new Int32Array(n),
    ring: new Uint8Array(n),
  };
  points.forEach(([x, y], i) => {
    const dx = x - cx;
    const dy = y - cy;
    s.dx[i] = dx;
    s.dy[i] = dy;
    s.at[i] = y * w + x;
    s.ring[i] = Math.max(Math.abs(x - midX) / (box.halfX * w), Math.abs(y - midY) / (box.halfY * h)) >= 0.6 ? 1 : 0;
  });
  return s;
}

/** A frame's samples, zero mean and unit length; null for a flat picture (nothing to fit). */
function normalized(b: Float32Array, s: Sampler, only?: Uint8Array): Float32Array | null {
  const out = new Float32Array(s.n);
  let sum = 0;
  let count = 0;
  for (let i = 0; i < s.n; i++) {
    if (only && only[i] === 0) continue;
    sum += b[s.at[i] as number] as number;
    count++;
  }
  if (count < 16) return null;
  const mean = sum / count;
  let squares = 0;
  for (let i = 0; i < s.n; i++) {
    if (only && only[i] === 0) continue;
    const d = (b[s.at[i] as number] as number) - mean;
    out[i] = d;
    squares += d * d;
  }
  // Under two gray levels of spread: a flat picture, where any scale fits as well as any other.
  if (squares / count < 4) return null;
  const k = 1 / Math.sqrt(squares);
  for (let i = 0; i < s.n; i++) out[i] = (out[i] as number) * k;
  return out;
}

/** Normalized correlation of frame `a`, scaled by `1/inv` about the center and moved by (tx, ty), with `bHat`. */
function correlate(
  a: Float32Array,
  s: Sampler,
  bHat: Float32Array,
  inv: number,
  tx: number,
  ty: number,
  only?: Uint8Array,
): number {
  const { w, cx, cy, n, dx, dy } = s;
  const maxX = w - 1;
  const maxY = s.h - 1;
  let sa = 0;
  let saa = 0;
  let sab = 0;
  let count = 0;
  for (let i = 0; i < n; i++) {
    if (only && only[i] === 0) continue;
    let x = cx + (dx[i] as number) * inv + tx;
    let y = cy + (dy[i] as number) * inv + ty;
    if (x < 0) x = 0;
    else if (x > maxX) x = maxX;
    if (y < 0) y = 0;
    else if (y > maxY) y = maxY;
    const x0 = x | 0;
    const y0 = y | 0;
    const fx = x - x0;
    const fy = y - y0;
    const x1 = x0 < maxX ? x0 + 1 : x0;
    const r0 = y0 * w;
    const r1 = (y0 < maxY ? y0 + 1 : y0) * w;
    const p00 = a[r0 + x0] as number;
    const p01 = a[r0 + x1] as number;
    const p10 = a[r1 + x0] as number;
    const p11 = a[r1 + x1] as number;
    const top = p00 + (p01 - p00) * fx;
    const v = top + (p10 + (p11 - p10) * fx - top) * fy;
    sa += v;
    saa += v * v;
    sab += v * (bHat[i] as number);
    count++;
  }
  if (count === 0) return 0;
  const variance = saa - (sa * sa) / count;
  return variance > 1e-6 ? sab / Math.sqrt(variance) : 0;
}

export interface ScaleFit {
  /** ln of the scale from the earlier frame to the later: > 0 closer. */
  lnScale: number;
  /** Normalized correlation at the best scale and offset. */
  correlation: number;
  /** The best correlation with no change of scale (offset only). */
  translationCorrelation: number;
  /** correlation − translationCorrelation. */
  gain: number;
  /** The same gain on the outer ring of the compared region alone; NaN where that ring is flat. */
  ringGain: number;
  /**
   * How much of that scale the background bands (top and sides) share, 0 to 1.2: a zoom scales them as much as the
   * middle, a phone brought closer or a person leaning in scales the near face far more than the far wall. NaN: those
   * bands are too flat to say; null: not asked (no scale to check).
   */
  borderShare: number | null;
  /** The offsets of the two fits on the half grid: scaled, and moved only. */
  offset: [number, number];
  moveOffset: [number, number];
  /**
   * The part of the frame read: `central`, its middle; `upper`, the part of a portrait frame above its lower third,
   * where a caption that stays on screen through a zoom no longer weighs against it.
   */
  region: "central" | "upper";
}

/** Coarse scales tried: ln steps of 0.04 out to 1.45× either way. */
const COARSE_LN = Array.from({ length: 19 }, (_, i) => round((i - 9) * 0.04, 2));
/** Offsets tried at the coarse level, either way (a quarter of the grid: ±8 grid pixels). */
const COARSE_SHIFT = 2;
const FINE_LN = [-0.02, -0.01, 0, 0.01, 0.02];
/** Shares of a fit's scale tried on the background bands. */
const BORDER_SHARES = [0, 0.2, 0.4, 0.6, 0.8, 1, 1.2];

export interface ScaleFitter {
  fit(earlier: Pyramid, later: Pyramid): ScaleFit | null;
  /** Fills in `borderShare` of a fit with a scale. */
  checkBorder(earlier: Pyramid, later: Pyramid, fit: ScaleFit): ScaleFit;
  /** The pyramid of a grid frame, into `into` when given. */
  pyramid(grid: Uint8Array, into?: Pyramid): Pyramid;
}

/** A region's samples on either level of the pyramid, and the background bands around it. */
interface RegionSamplers {
  region: ScaleFit["region"];
  fine: Sampler;
  coarse: Sampler;
  border: Sampler;
}

/**
 * When a portrait frame's upper part is read too, and when its fit is taken instead of the middle's. A caption box that
 * stays on screen crosses the middle at its lower third, where a zoom moves everything else: it drags the middle's
 * fit, so a punch-in under it fits barely better than a move, and the picture's own slow drift can fit a scale it
 * doesn't have. Read only where the middle found little (`tryBelow`), and taken where it clearly says more (a scale
 * that fits well and beats both a move and the middle's reading by `over`) or where it fits clearly better than the
 * middle (by `cleaner`): what the middle holds below it doesn't follow the picture.
 */
const UPPER_FIT = { tryBelow: 0.08, gain: 0.08, correlation: 0.85, over: 0.04, cleaner: 0.04 };

/** Scale fits for frames on a `gridWidth`×`gridHeight` grid. */
export function scaleFitter(gridWidth: number, gridHeight: number): ScaleFitter {
  const fw = Math.max(4, gridWidth >> 1);
  const fh = Math.max(4, gridHeight >> 1);
  const cw = Math.max(2, fw >> 1);
  const ch = Math.max(2, fh >> 1);
  const central: RegionSamplers = {
    region: "central",
    fine: samplerFor(fw, fh, "central"),
    coarse: samplerFor(cw, ch, "central", true),
    border: samplerFor(fw, fh, "border"),
  };
  // Only a portrait frame has room above its lower third for a face and its background.
  const upper: RegionSamplers | null =
    gridHeight > gridWidth
      ? {
          region: "upper",
          fine: samplerFor(fw, fh, "upper"),
          coarse: samplerFor(cw, ch, "upper", true),
          border: samplerFor(fw, fh, "upperBorder"),
        }
      : null;

  const half = (src: ArrayLike<number>, sw: number, sh: number, dst: Float32Array, dw: number, dh: number) => {
    for (let y = 0; y < dh; y++) {
      const y0 = Math.min(sh - 1, y * 2);
      const y1 = Math.min(sh - 1, y * 2 + 1);
      for (let x = 0; x < dw; x++) {
        const x0 = Math.min(sw - 1, x * 2);
        const x1 = Math.min(sw - 1, x * 2 + 1);
        dst[y * dw + x] =
          ((src[y0 * sw + x0] as number) +
            (src[y0 * sw + x1] as number) +
            (src[y1 * sw + x0] as number) +
            (src[y1 * sw + x1] as number)) *
          0.25;
      }
    }
  };

  const fitIn = (set: RegionSamplers, earlier: Pyramid, later: Pyramid): ScaleFit | null => {
    const { fine, coarse } = set;
    const b0 = normalized(later.coarse, coarse);
    const b1 = normalized(later.fine, fine);
    if (!b0 || !b1) return null;
    let best = { ln: 0, tx: 0, ty: 0, c: -2 };
    let still = { tx: 0, ty: 0, c: -2 };
    for (const ln of COARSE_LN) {
      const inv = Math.exp(-ln);
      for (let ty = -COARSE_SHIFT; ty <= COARSE_SHIFT; ty++) {
        for (let tx = -COARSE_SHIFT; tx <= COARSE_SHIFT; tx++) {
          const c = correlate(earlier.coarse, coarse, b0, inv, tx, ty);
          if (c > best.c) best = { ln, tx, ty, c };
          if (ln === 0 && c > still.c) still = { tx, ty, c };
        }
      }
    }
    // Finer, on the half grid, around each: offsets double. A scale no better than a move isn't refined.
    let moved = { ln: 0, tx: 0, ty: 0, c: -2 };
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const tx = still.tx * 2 + dx;
        const ty = still.ty * 2 + dy;
        const c = correlate(earlier.fine, fine, b1, 1, tx, ty);
        if (c > moved.c) moved = { ln: 0, tx, ty, c };
      }
    }
    let scaled = moved;
    if (best.ln !== 0 && best.c - still.c > 0.005) {
      for (const step of FINE_LN) {
        const ln = best.ln + step;
        const inv = Math.exp(-ln);
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const tx = best.tx * 2 + dx;
            const ty = best.ty * 2 + dy;
            const c = correlate(earlier.fine, fine, b1, inv, tx, ty);
            if (c > scaled.c) scaled = { ln, tx, ty, c };
          }
        }
      }
    }
    let ringGain = 0;
    if (scaled.ln !== 0) {
      const ring = normalized(later.fine, fine, fine.ring);
      ringGain = ring
        ? correlate(earlier.fine, fine, ring, Math.exp(-scaled.ln), scaled.tx, scaled.ty, fine.ring) -
          correlate(earlier.fine, fine, ring, 1, moved.tx, moved.ty, fine.ring)
        : Number.NaN;
    }
    return {
      lnScale: scaled.ln,
      correlation: scaled.c,
      translationCorrelation: moved.c,
      gain: scaled.c - moved.c,
      ringGain,
      borderShare: null,
      offset: [scaled.tx, scaled.ty],
      moveOffset: [moved.tx, moved.ty],
      region: set.region,
    };
  };

  return {
    pyramid(grid, into) {
      const p = into ?? { fine: new Float32Array(fw * fh), coarse: new Float32Array(cw * ch) };
      half(grid, gridWidth, gridHeight, p.fine, fw, fh);
      half(p.fine, fw, fh, p.coarse, cw, ch);
      return p;
    },
    fit(earlier, later) {
      const middle = fitIn(central, earlier, later);
      if (!upper || !middle || middle.gain >= UPPER_FIT.tryBelow) return middle;
      const above = fitIn(upper, earlier, later);
      if (!above) return middle;
      const saysMore =
        above.gain >= UPPER_FIT.gain &&
        above.correlation >= UPPER_FIT.correlation &&
        above.gain > middle.gain + UPPER_FIT.over;
      return saysMore || above.correlation >= middle.correlation + UPPER_FIT.cleaner ? above : middle;
    },
    checkBorder(earlier, later, fit) {
      if (fit.lnScale === 0) return fit;
      // Looked at from the closer frame: its background bands sit inside the wider one.
      let closer = later.fine;
      let wider = earlier.fine;
      let ln = fit.lnScale;
      let [tx, ty] = fit.offset;
      let [mx, my] = fit.moveOffset;
      if (ln < 0) {
        const s = Math.exp(ln);
        closer = earlier.fine;
        wider = later.fine;
        tx = -tx * s;
        ty = -ty * s;
        mx = -mx;
        my = -my;
        ln = -ln;
      }
      // The bands around the region the fit read: beside and above the upper part, not the caption below it.
      const border = (fit.region === "upper" && upper ? upper : central).border;
      const zHat = normalized(closer, border);
      if (!zHat) return { ...fit, borderShare: Number.NaN };
      let best = { share: 0, c: -2 };
      for (const share of BORDER_SHARES) {
        const inv = Math.exp(-ln * share);
        const ox = mx + (tx - mx) * Math.min(1, share);
        const oy = my + (ty - my) * Math.min(1, share);
        for (let dy = -2; dy <= 2; dy++) {
          for (let dx = -2; dx <= 2; dx++) {
            const c = correlate(wider, border, zHat, inv, ox + dx, oy + dy);
            if (c > best.c) best = { share, c };
          }
        }
      }
      // Bands that match nothing well (a moving crowd, a blurred wall) can't say.
      return { ...fit, borderShare: best.c < 0.5 ? Number.NaN : best.share };
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The picture pass

/** Thresholds of the camera reading; their reasons are in `cameraEvents`. */
const CAMERA = {
  minLn: Math.log(1.04),
  adjacent: { correlation: 0.72, gain: 0.08 },
  ramp: { correlation: 0.85, gain: 0.04 },
  window: { minLn: Math.log(1.05), correlation: 0.85, gain: 0.05 },
  across: { minLn: Math.log(1.08), correlation: 0.8, gain: 0.08 },
  sameFraming: 0.85,
  /** The background bands share at least this much of the scale. */
  borderShare: 0.8,
  /** Where the background can't say: a zoom of 10% or more, fitting far better than any move. */
  clear: { minLn: Math.log(1.1), correlation: 0.9, gain: 0.1 },
  /** A ramp whose scale changes within this reads as a punch; slower, as a push or pull. */
  rampMs: 700,
};

/**
 * scdet's score (0–100) under its own mark (10) that a spike needs to be read as a cut: the frames of one shot score
 * under 2, a cut between two dark shots framed alike 7 to 10.
 */
const CUT_SCORE = 5;

/** A fit worth checking against the background: some scale, fitting better than a move. */
const isCandidate = (fit: ScaleFit) =>
  Math.abs(fit.lnScale) >= CAMERA.minLn && fit.correlation >= CAMERA.adjacent.correlation && fit.gain >= 0.03;

interface Observation {
  kind: "adjacent" | "short" | "long";
  from: number;
  to: number;
  fit: ScaleFit | null;
}

/** A frame is a candidate cut when it differs from the one before far more than its neighbors did. */
function isSpike(mad: number, recent: number[]): boolean {
  if (mad < 2.5) return false;
  const sorted = [...recent].sort((a, b) => a - b);
  const median = sorted.length ? (sorted[sorted.length >> 1] as number) : 0;
  return mad >= 3 * median || mad - median >= 15;
}

interface FramePass {
  frames: number;
  gridWidth: number;
  gridHeight: number;
  deep: boolean;
  bandEvery: number;
  /** Per frame. */
  ptsMs: Float64Array;
  ptsKnown: Uint8Array;
  mean: Float32Array;
  p02: Uint8Array;
  p98: Uint8Array;
  mad: Float32Array;
  gx: Float32Array;
  gy: Float32Array;
  sharp: Float32Array;
  upperStroke: Float32Array;
  cut: Uint8Array;
  /** scdet's scene score (0–100) of each frame against the one before. */
  score: Float32Array;
  pooled: Uint8Array;
  observations: Observation[];
  /** Pyramids of the frames on either side of a likely cut, by frame. */
  anchors: Map<number, Pyramid>;
  bands: BandSample[];
  blacks: Array<{ startMs: number; endMs: number | null }>;
  freezes: Array<{ startMs: number; endMs: number | null }>;
  crop: { x: number; y: number; w: number; h: number } | null;
  /** scdet ran (its marks are the cuts); false: an ffmpeg without it, cuts read here. */
  scdet: boolean;
  stopped: "timeout" | "aborted" | null;
  failed: boolean;
  errors: string[];
}

export interface BandMeasure {
  median: number;
  p90: number;
  /** Share of the band's pixels at luma 170 or more. */
  bright: number;
  /** The most caption-white strokes in one text line's height of rows, per pixel of width: a line of text, not glints. */
  line: number;
  /** The same for the strokes that stand well above what is behind them: words that read. */
  strongLine: number;
  /** The same for white strokes on a light background that barely stand above it: words that don't read. */
  faintLine: number;
  /** The light under the faint strokes (median luma); 0 without any. */
  faintBackground: number;
  /** Very faint white strokes on near-white (`Y >= 210, bg >= 185, 3 <= Y-bg < 60`) in positive-skew text clusters. */
  ultraFaintLine: number;
  /** The near-white background under those ultra-faint strokes (median luma); 0 without any. */
  ultraFaintBackground: number;
}

interface BandSample {
  frame: number;
  band: BandMeasure;
  top: BandMeasure;
  bottom: BandMeasure;
}

function grown<T extends Float64Array | Float32Array | Uint8Array>(a: T, need: number, make: (n: number) => T): T {
  if (need <= a.length) return a;
  let n = Math.max(16, a.length * 2);
  while (n < need) n *= 2;
  const b = make(n);
  b.set(a);
  return b;
}

const histogramPercentile = (hist: Uint32Array, total: number, q: number) => {
  const target = q * total;
  let seen = 0;
  for (let v = 0; v < 256; v++) {
    seen += hist[v] as number;
    if (seen > target) return v;
  }
  return 255;
};

/** Specialized horizontal 1D min pass with radius 3 (window 7), 1 load/px sliding window and exact clamped borders. */
function hMin3(from: Uint8Array, to: Uint8Array, w: number, h: number) {
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let v0 = from[row] as number;
    let v1 = from[row + 1] as number;
    let v2 = from[row + 2] as number;
    let v3 = from[row + 3] as number;
    let v4 = from[row + 4] as number;
    let v5 = from[row + 5] as number;
    const p01 = v0 < v1 ? v0 : v1;
    const p23 = v2 < v3 ? v2 : v3;
    const m0 = p01 < p23 ? p01 : p23;
    to[row] = m0;
    const m1 = v4 < m0 ? v4 : m0;
    to[row + 1] = m1;
    to[row + 2] = v5 < m1 ? v5 : m1;

    const innerEnd = row + w - 3;
    for (let i = row + 3; i < innerEnd; i++) {
      const v6 = from[i + 3] as number;
      const a0 = v0 < v1 ? v0 : v1;
      const a1 = v2 < v3 ? v2 : v3;
      const a2 = v4 < v5 ? v4 : v5;
      let m = a0 < a1 ? a0 : a1;
      if (a2 < m) m = a2;
      if (v6 < m) m = v6;
      to[i] = m;
      v0 = v1;
      v1 = v2;
      v2 = v3;
      v3 = v4;
      v4 = v5;
      v5 = v6;
    }

    const end = row + w;
    const r45 = v4 < v5 ? v4 : v5;
    const r23 = v2 < v3 ? v2 : v3;
    const mr0 = r23 < r45 ? r23 : r45;
    to[end - 1] = mr0;
    const mr1 = v1 < mr0 ? v1 : mr0;
    to[end - 2] = mr1;
    to[end - 3] = v0 < mr1 ? v0 : mr1;
  }
}

/** Specialized horizontal 1D max pass with radius 3 (window 7), 1 load/px sliding window and exact clamped borders. */
function hMax3(from: Uint8Array, to: Uint8Array, w: number, h: number) {
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let v0 = from[row] as number;
    let v1 = from[row + 1] as number;
    let v2 = from[row + 2] as number;
    let v3 = from[row + 3] as number;
    let v4 = from[row + 4] as number;
    let v5 = from[row + 5] as number;
    const p01 = v0 > v1 ? v0 : v1;
    const p23 = v2 > v3 ? v2 : v3;
    const m0 = p01 > p23 ? p01 : p23;
    to[row] = m0;
    const m1 = v4 > m0 ? v4 : m0;
    to[row + 1] = m1;
    to[row + 2] = v5 > m1 ? v5 : m1;

    const innerEnd = row + w - 3;
    for (let i = row + 3; i < innerEnd; i++) {
      const v6 = from[i + 3] as number;
      const a0 = v0 > v1 ? v0 : v1;
      const a1 = v2 > v3 ? v2 : v3;
      const a2 = v4 > v5 ? v4 : v5;
      let m = a0 > a1 ? a0 : a1;
      if (a2 > m) m = a2;
      if (v6 > m) m = v6;
      to[i] = m;
      v0 = v1;
      v1 = v2;
      v2 = v3;
      v3 = v4;
      v4 = v5;
      v5 = v6;
    }

    const end = row + w;
    const r45 = v4 > v5 ? v4 : v5;
    const r23 = v2 > v3 ? v2 : v3;
    const mr0 = r23 > r45 ? r23 : r45;
    to[end - 1] = mr0;
    const mr1 = v1 > mr0 ? v1 : mr0;
    to[end - 2] = mr1;
    to[end - 3] = v0 > mr1 ? v0 : mr1;
  }
}

/** Specialized vertical 1D min pass with radius 3 (window 7); row offsets hoisted outside the x loop. */
function vMin3(from: Uint8Array, to: Uint8Array, w: number, h: number) {
  const lastRow = (h - 1) * w;
  for (let y = 0; y < h; y++) {
    const r0 = y >= 3 ? (y - 3) * w : 0;
    const r1 = y >= 2 ? (y - 2) * w : 0;
    const r2 = y >= 1 ? (y - 1) * w : 0;
    const r3 = y * w;
    const r4 = y + 1 < h ? (y + 1) * w : lastRow;
    const r5 = y + 2 < h ? (y + 2) * w : lastRow;
    const r6 = y + 3 < h ? (y + 3) * w : lastRow;
    for (let x = 0; x < w; x++) {
      const v0 = from[r0 + x] as number;
      const v1 = from[r1 + x] as number;
      const v2 = from[r2 + x] as number;
      const v3 = from[r3 + x] as number;
      const v4 = from[r4 + x] as number;
      const v5 = from[r5 + x] as number;
      const v6 = from[r6 + x] as number;
      const a0 = v0 < v1 ? v0 : v1;
      const a1 = v2 < v3 ? v2 : v3;
      const a2 = v4 < v5 ? v4 : v5;
      let m = a0 < a1 ? a0 : a1;
      if (a2 < m) m = a2;
      if (v6 < m) m = v6;
      to[r3 + x] = m;
    }
  }
}

/** Specialized vertical 1D max pass with radius 3 (window 7); row offsets hoisted outside the x loop. */
function vMax3(from: Uint8Array, to: Uint8Array, w: number, h: number) {
  const lastRow = (h - 1) * w;
  for (let y = 0; y < h; y++) {
    const r0 = y >= 3 ? (y - 3) * w : 0;
    const r1 = y >= 2 ? (y - 2) * w : 0;
    const r2 = y >= 1 ? (y - 1) * w : 0;
    const r3 = y * w;
    const r4 = y + 1 < h ? (y + 1) * w : lastRow;
    const r5 = y + 2 < h ? (y + 2) * w : lastRow;
    const r6 = y + 3 < h ? (y + 3) * w : lastRow;
    for (let x = 0; x < w; x++) {
      const v0 = from[r0 + x] as number;
      const v1 = from[r1 + x] as number;
      const v2 = from[r2 + x] as number;
      const v3 = from[r3 + x] as number;
      const v4 = from[r4 + x] as number;
      const v5 = from[r5 + x] as number;
      const v6 = from[r6 + x] as number;
      const a0 = v0 > v1 ? v0 : v1;
      const a1 = v2 > v3 ? v2 : v3;
      const a2 = v4 > v5 ? v4 : v5;
      let m = a0 > a1 ? a0 : a1;
      if (a2 > m) m = a2;
      if (v6 > m) m = v6;
      to[r3 + x] = m;
    }
  }
}

function openingPassGeneral(
  from: Uint8Array,
  to: Uint8Array,
  w: number,
  h: number,
  r: number,
  horizontal: boolean,
  min: boolean,
) {
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let m = min ? 255 : 0;
      for (let d = -r; d <= r; d++) {
        const v = horizontal
          ? (from[y * w + Math.min(w - 1, Math.max(0, x + d))] as number)
          : (from[Math.min(h - 1, Math.max(0, y + d)) * w + x] as number);
        if (min ? v < m : v > m) m = v;
      }
      to[y * w + x] = m;
    }
  }
}

/** Gray opening of `src` (w×h) with a square of side 2r+1: the background with every thinner bright stroke taken out. */
function opening(src: Uint8Array, w: number, h: number, r: number, out?: Uint8Array, tmp?: Uint8Array) {
  const n = w * h;
  const a = tmp ?? new Uint8Array(n);
  const b = out ?? new Uint8Array(n);
  if (w === 0 || h === 0) return b;
  if (r === 3 && w >= 7 && src.length >= n) {
    hMin3(src, a, w, h);
    vMin3(a, b, w, h);
    hMax3(b, a, w, h);
    vMax3(a, b, w, h);
    return b;
  }
  openingPassGeneral(src, a, w, h, r, true, true);
  if (r === 3 && src.length >= n) vMin3(a, b, w, h);
  else openingPassGeneral(a, b, w, h, r, false, true);
  openingPassGeneral(b, a, w, h, r, true, false);
  if (r === 3 && src.length >= n) vMax3(a, b, w, h);
  else openingPassGeneral(a, b, w, h, r, false, false);
  return b;
}

/** Reusable scratch TypedArrays for synchronous `measureBand` calls (never exposed to callers). */
const bandScratch = {
  hist: new Uint32Array(256),
  faintBackgrounds: new Uint32Array(256),
  patchHist: new Uint32Array(256),
  ufBgHist: new Uint32Array(256),
  whCap: 0,
  openA: new Uint8Array(0),
  openB: new Uint8Array(0),
  acrMask: new Uint8Array(0),
  faintMask: new Uint8Array(0),
  ufMask: new Uint8Array(0),
  hCap: 0,
  acrRows: new Uint32Array(0),
  acrRuns: new Uint32Array(0),
  strongRows: new Uint32Array(0),
  strongRuns: new Uint32Array(0),
  faintRows: new Uint32Array(0),
  ufRows: new Uint32Array(0),
  wCap: 0,
  colAcr: new Uint32Array(0),
  colFaint: new Uint32Array(0),
  colActive: new Uint32Array(0),
  coupledA: new Uint8Array(0),
  coupledB: new Uint8Array(0),
};

function ensureBandScratch(w: number, h: number) {
  const wh = w * h;
  if (wh > bandScratch.whCap) {
    bandScratch.whCap = wh;
    bandScratch.openA = new Uint8Array(wh);
    bandScratch.openB = new Uint8Array(wh);
    bandScratch.acrMask = new Uint8Array(wh);
    bandScratch.faintMask = new Uint8Array(wh);
    bandScratch.ufMask = new Uint8Array(wh);
  }
  if (h > bandScratch.hCap) {
    bandScratch.hCap = h;
    bandScratch.acrRows = new Uint32Array(h);
    bandScratch.acrRuns = new Uint32Array(h);
    bandScratch.strongRows = new Uint32Array(h);
    bandScratch.strongRuns = new Uint32Array(h);
    bandScratch.faintRows = new Uint32Array(h);
    bandScratch.ufRows = new Uint32Array(h);
  }
  if (w > bandScratch.wCap) {
    bandScratch.wCap = w;
    bandScratch.colAcr = new Uint32Array(w);
    bandScratch.colFaint = new Uint32Array(w);
    bandScratch.colActive = new Uint32Array(w);
    bandScratch.coupledA = new Uint8Array(w);
    bandScratch.coupledB = new Uint8Array(w);
  }
  return bandScratch;
}

/**
 * Rows `y0`–`y1` of an image `width` wide, as captions read on them: their light, and caption-white strokes (luma 200
 * or more, brighter than the pixels two away along the row or the column, the way a letter's line is at a third of the
 * frame's size). The band's opening (the picture with thin bright strokes taken out) is the background under each; a
 * stroke 60 or more above it reads (an outline or a shadow only darkens that background), one on a light background
 * below that doesn't. Counted along the rows, in a text line's height, so a line of words weighs and scattered glints
 * don't.
 */
export function measureBand(image: Uint8Array, width: number, y0: number, y1: number, lineRows: number): BandMeasure {
  const w = width;
  const h = Math.max(1, y1 - y0);
  const winRows = Math.max(1, Math.min(lineRows, h));
  const minStemRows = Math.min(4, winRows);
  const band = image.subarray(y0 * w, y1 * w);
  const total = band.length;
  const hist = bandScratch.hist;
  hist.fill(0);
  for (let i = 0; i < total; i++) hist[band[i] as number] = (hist[band[i] as number] as number) + 1;
  let bright = 0;
  let captionWhite = 0;
  for (let v = 170; v < CAPTION_WHITE; v++) bright += hist[v] as number;
  for (let v = CAPTION_WHITE; v < 256; v++) {
    const c = hist[v] as number;
    bright += c;
    captionWhite += c;
  }
  const median = histogramPercentile(hist, total, 0.5);
  const p90 = histogramPercentile(hist, total, 0.9);
  const brightShare = total ? bright / total : 0;
  // Without any pixel >= CAPTION_WHITE (or fewer than 5 columns for the 2px horizontal step), no stroke can fire.
  if (w > 0 && (captionWhite === 0 || w <= 4)) {
    return {
      median,
      p90,
      bright: brightShare,
      line: 0,
      strongLine: 0,
      faintLine: 0,
      faintBackground: 0,
      ultraFaintLine: 0,
      ultraFaintBackground: 0,
    };
  }

  const scratch = ensureBandScratch(w, h);
  const wh = w * h;
  const background = opening(band, w, h, 3, scratch.openB, scratch.openA);
  const acrRows = scratch.acrRows;
  const acrRuns = scratch.acrRuns;
  const strongRows = scratch.strongRows;
  const strongRuns = scratch.strongRuns;
  const faintRows = scratch.faintRows;
  const ufRows = scratch.ufRows;
  const acrMask = scratch.acrMask;
  const faintMask = scratch.faintMask;
  const ufMask = scratch.ufMask;
  acrRows.fill(0, 0, h);
  acrRuns.fill(0, 0, h);
  strongRows.fill(0, 0, h);
  strongRuns.fill(0, 0, h);
  faintRows.fill(0, 0, h);
  ufRows.fill(0, 0, h);
  acrMask.fill(0, 0, wh);
  faintMask.fill(0, 0, wh);
  ufMask.fill(0, 0, wh);
  let acrTotal = 0;
  let faintTotal = 0;
  let ufTotal = 0;
  for (let y = 0; y < h; y++) {
    const rowOff = y * w;
    const up = (y >= 2 ? y - 2 : 0) * w;
    const down = (y + 2 < h ? y + 2 : h - 1) * w;
    let prevAcr = false;
    let prevStrong = false;
    let rowAcr = 0;
    let rowAcrRuns = 0;
    let rowStrong = 0;
    let rowStrongRuns = 0;
    let rowFaint = 0;
    let rowUf = 0;
    for (let x = 2; x < w - 2; x++) {
      const i = rowOff + x;
      const v = band[i] as number;
      if (v < CAPTION_WHITE) {
        prevAcr = false;
        prevStrong = false;
        continue;
      }
      const bL = band[i - 2] as number;
      const bR = band[i + 2] as number;
      const across = v - (bL > bR ? bL : bR);
      const bU = band[up + x] as number;
      const bD = band[down + x] as number;
      const along = v - (bU > bD ? bU : bD);
      const under = background[i] as number;
      const diff = v - under;
      const isStrong = diff >= READS_ABOVE;
      const isFaint = !isStrong && under >= LIGHT_BACKGROUND;
      if (across >= 15) {
        acrMask[i] = 1;
        rowAcr++;
        if (!prevAcr) rowAcrRuns++;
        prevAcr = true;
        if (isStrong) {
          rowStrong++;
          if (!prevStrong) rowStrongRuns++;
          prevStrong = true;
        } else {
          prevStrong = false;
        }
      } else {
        prevAcr = false;
        prevStrong = false;
      }
      if ((across >= 15 || along >= 15) && isFaint) {
        faintMask[i] = 1;
        rowFaint++;
      }
      if (v >= ULTRA_FAINT_WHITE && under >= ULTRA_FAINT_BG && across >= 3 && diff >= 3 && diff < READS_ABOVE) {
        ufMask[i] = 1;
        rowUf++;
      }
    }
    if (rowAcr > 0) {
      acrRows[y] = rowAcr;
      acrRuns[y] = rowAcrRuns;
      acrTotal += rowAcr;
    }
    if (rowStrong > 0) {
      strongRows[y] = rowStrong;
      strongRuns[y] = rowStrongRuns;
    }
    if (rowFaint > 0) {
      faintRows[y] = rowFaint;
      faintTotal += rowFaint;
    }
    if (rowUf > 0) {
      ufRows[y] = rowUf;
      ufTotal += rowUf;
    }
  }
  const gatedMost = (counts: Uint32Array, runs: Uint32Array) => {
    let sum = 0;
    let stemRows = 0;
    let best = 0;
    for (let y = 0; y < h; y++) {
      sum += counts[y] as number;
      if ((runs[y] as number) >= STEM_RUNS_PER_ROW) stemRows++;
      if (y >= winRows) {
        const out = y - winRows;
        sum -= counts[out] as number;
        if ((runs[out] as number) >= STEM_RUNS_PER_ROW) stemRows--;
      }
      if (stemRows >= minStemRows && sum > best) best = sum;
    }
    return best / w;
  };
  // Couple faint-stroke detection both vertically (sliding window) and horizontally (±FAINT_COUPLE_RADIUS px around
  // active crisp vertical-stem columns) so captions on dark zones never pair with light panels across the frame.
  let bestFaint = 0;
  let faint = 0;
  const faintBackgrounds = scratch.faintBackgrounds;
  if (faintTotal > 0 && acrTotal > 0) {
    let acrSum = 0;
    let acrStemRows = 0;
    const colAcr = scratch.colAcr;
    const colFaint = scratch.colFaint;
    colAcr.fill(0, 0, w);
    colFaint.fill(0, 0, w);
    let bestFaintEnd = -1;
    let coupled = scratch.coupledA;
    let bestColMask = scratch.coupledB;
    let hasBestMask = false;
    for (let y = 0; y < h; y++) {
      const enterAcr = acrRows[y] as number;
      const enterFaint = faintRows[y] as number;
      acrSum += enterAcr;
      if ((acrRuns[y] as number) >= STEM_RUNS_PER_ROW) acrStemRows++;
      if (enterAcr > 0 || enterFaint > 0) {
        const rowOff = y * w;
        for (let x = 2; x < w - 2; x++) {
          const idx = rowOff + x;
          if (acrMask[idx]) colAcr[x] = (colAcr[x] as number) + 1;
          if (faintMask[idx]) colFaint[x] = (colFaint[x] as number) + 1;
        }
      }
      if (y >= winRows) {
        const out = y - winRows;
        const leaveAcr = acrRows[out] as number;
        const leaveFaint = faintRows[out] as number;
        acrSum -= leaveAcr;
        if ((acrRuns[out] as number) >= STEM_RUNS_PER_ROW) acrStemRows--;
        if (leaveAcr > 0 || leaveFaint > 0) {
          const outOff = out * w;
          for (let x = 2; x < w - 2; x++) {
            const idx = outOff + x;
            if (acrMask[idx]) colAcr[x] = (colAcr[x] as number) - 1;
            if (faintMask[idx]) colFaint[x] = (colFaint[x] as number) - 1;
          }
        }
      }
      if (acrStemRows >= minStemRows && acrSum / w >= TEXT_LINE) {
        coupled.fill(0, 0, w);
        let faintSum = 0;
        for (let x = 2; x < w - 2; x++) {
          if ((colAcr[x] as number) === 0) continue;
          const xMin = x - FAINT_COUPLE_RADIUS > 2 ? x - FAINT_COUPLE_RADIUS : 2;
          const xMax = x + FAINT_COUPLE_RADIUS < w - 3 ? x + FAINT_COUPLE_RADIUS : w - 3;
          for (let xx = xMin; xx <= xMax; xx++) coupled[xx] = 1;
        }
        for (let x = 2; x < w - 2; x++) if (coupled[x]) faintSum += colFaint[x] as number;
        if (faintSum > bestFaint) {
          bestFaint = faintSum;
          bestFaintEnd = y;
          const swap = bestColMask;
          bestColMask = coupled;
          coupled = swap;
          hasBestMask = true;
        }
      }
    }
    if (bestFaint > 0 && bestFaintEnd >= 0 && hasBestMask) {
      faintBackgrounds.fill(0);
      const startY = Math.max(0, bestFaintEnd - winRows + 1);
      for (let y = startY; y <= bestFaintEnd; y++) {
        if ((faintRows[y] as number) === 0) continue;
        const rowOff = y * w;
        for (let x = 2; x < w - 2; x++) {
          if (!bestColMask[x]) continue;
          const i = rowOff + x;
          if (!faintMask[i]) continue;
          const under = background[i] as number;
          faintBackgrounds[under] = (faintBackgrounds[under] as number) + 1;
          faint++;
        }
      }
    }
  }

  // Compact white text on near-white backgrounds (#D2D2D2, #F5F5F5) has weak horizontal contrast and little ink,
  // creating positive luma skew above median without dark strokes (unlike white paper with black handwriting).
  let bestUltra = 0;
  let bestUltraBg = 0;
  const minUltraPx = Math.ceil(w * ULTRA_FAINT_PX_FRAC);
  if (ufTotal >= minUltraPx) {
    const colActive = scratch.colActive;
    colActive.fill(0, 0, w);
    let winUfPx = 0;
    const patchHist = scratch.patchHist;
    const ufBgHist = scratch.ufBgHist;
    for (let y = 0; y < h; y++) {
      const enterUf = ufRows[y] as number;
      winUfPx += enterUf;
      if (enterUf > 0) {
        const rowOff = y * w;
        for (let x = 2; x < w - 2; x++) if (ufMask[rowOff + x]) colActive[x] = (colActive[x] as number) + 1;
      }
      if (y >= winRows) {
        const out = y - winRows;
        const leaveUf = ufRows[out] as number;
        winUfPx -= leaveUf;
        if (leaveUf > 0) {
          const outOff = out * w;
          for (let x = 2; x < w - 2; x++) if (ufMask[outOff + x]) colActive[x] = (colActive[x] as number) - 1;
        }
      }
      if (winUfPx < minUltraPx) continue;
      const startY = Math.max(0, y - winRows + 1);
      let x = 2;
      while (x < w - 2) {
        if ((colActive[x] as number) === 0) {
          x++;
          continue;
        }
        const c0 = x;
        let c1 = x;
        let gap = 0;
        x++;
        while (x < w - 2) {
          if ((colActive[x] as number) > 0) {
            c1 = x;
            gap = 0;
          } else {
            gap++;
            if (gap > CLUSTER_COL_GAP) break;
          }
          x++;
        }
        const xw = c1 - c0 + 1;
        let px = 0;
        let sr = 0;
        let r0 = y;
        let r1 = startY;
        ufBgHist.fill(0);
        for (let yy = startY; yy <= y; yy++) {
          if ((ufRows[yy] as number) === 0) continue;
          let rowHit = false;
          const off = yy * w;
          for (let cx = c0; cx <= c1; cx++) {
            if (ufMask[off + cx]) {
              px++;
              rowHit = true;
              const u = background[off + cx] as number;
              ufBgHist[u] = (ufBgHist[u] as number) + 1;
            }
          }
          if (rowHit) {
            sr++;
            if (yy < r0) r0 = yy;
            if (yy > r1) r1 = yy;
          }
        }
        if (sr < 6 || px < minUltraPx || px / xw < 1.0) continue;
        patchHist.fill(0);
        const py0 = Math.max(0, r0 - 3);
        const py1 = Math.min(h - 1, r1 + 3);
        const px0 = Math.max(0, c0 - 3);
        const px1 = Math.min(w - 1, c1 + 3);
        let patchTotal = 0;
        for (let yy = py0; yy <= py1; yy++) {
          const off = yy * w;
          for (let cx = px0; cx <= px1; cx++) {
            const val = band[off + cx] as number;
            patchHist[val] = (patchHist[val] as number) + 1;
            patchTotal++;
          }
        }
        const p05 = histogramPercentile(patchHist, patchTotal, 0.05);
        const med = histogramPercentile(patchHist, patchTotal, 0.5);
        const p95 = histogramPercentile(patchHist, patchTotal, 0.95);
        if (p05 >= 170 && p95 - med >= 5 && p95 - med > med - p05) {
          const density = px / w;
          if (density > bestUltra) {
            bestUltra = density;
            bestUltraBg = histogramPercentile(ufBgHist, px, 0.5);
          }
        }
      }
    }
  }

  return {
    median,
    p90,
    bright: brightShare,
    line: acrTotal > 0 ? gatedMost(acrRows, acrRuns) : 0,
    strongLine: acrTotal > 0 ? gatedMost(strongRows, strongRuns) : 0,
    faintLine: bestFaint / w,
    faintBackground: faint ? histogramPercentile(faintBackgrounds, faint, 0.5) : 0,
    ultraFaintLine: bestUltra,
    ultraFaintBackground: bestUltraBg,
  };
}

/** Caption white at the bands' scale: thin white letters scaled down keep about this much light. */
const CAPTION_WHITE = 200;
/** Bright white stroke on near-white backgrounds (#D2D2D2, #F5F5F5) whose step contrast can dip below 15. */
const ULTRA_FAINT_WHITE = 210;
const ULTRA_FAINT_BG = 185;
const ULTRA_FAINT_PX_FRAC = 0.1;
const ULTRA_FAINT_LINE = 0.08;
const FAINT_COUPLE_RADIUS = 8;
const CLUSTER_COL_GAP = 8;
/** A stroke this far above its background reads, whatever the background. */
const READS_ABOVE = 60;
/** A background this light (and a stroke less than `READS_ABOVE` over it): under 3:1 for white text. */
const LIGHT_BACKGROUND = 150;
/** Distinct horizontal bright vertical-stroke runs per row needed to qualify as letter stems, not horizontal edges. */
const STEM_RUNS_PER_ROW = 3;

/** Caption-white strokes this long in one text line (per pixel of width): words are there. A short word is about 0.2. */
const TEXT_LINE = 0.3;
/** Faint strokes this long in one line, beside words: they sit on a light background and don't stand out from it. */
const FAINT_LINE = 0.08;
/** How long a reading must hold to be a caption's: localized low contrast (~0.35s+), text in an unsafe band (~0.5s). */
const LOW_CONTRAST_MS = 350;
const UNSAFE_TEXT_MS = 500;

/** What one output frame of the picture pass holds, row by row: the grid (padded), the top band, the lower part. */
export interface PassLayout {
  grid: { width: number; height: number };
  /** The bands' width: three times the grid's, a third of a 1080-wide frame. */
  bandWidth: number;
  /** The top 14% of the frame. */
  topRows: number;
  /** The lower 44% (from 56% down): the caption band and the bottom unsafe band. */
  lowRows: number;
  frameBytes: number;
  /** A line of text's height at the bands' scale (3% of the frame). */
  lineRows: number;
}

export function passLayout(width: number, height: number): PassLayout {
  const grid = measureGrid(width, height);
  const bandWidth = grid.width * 3;
  const scale = bandWidth / Math.max(1, width);
  const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);
  const topRows = even(height * 0.14 * scale);
  const lowRows = even(height * 0.44 * scale);
  return {
    grid,
    bandWidth,
    topRows,
    lowRows,
    frameBytes: bandWidth * (grid.height + topRows + lowRows),
    lineRows: Math.max(3, Math.round(height * scale * 0.03)),
  };
}

interface PassInput {
  ffmpeg: string;
  file: string;
  picture: ProbedPicture;
  maxSeconds: number;
  deep?: boolean;
  stop: AbortSignal;
}

/**
 * One decode, two pictures per frame, stacked: the grid every detector and comparison reads (padded to the bands'
 * width), then the top 14% and the lower 44% of the frame at three times the grid's scale, where captions are read.
 */
export function pictureGraph(index: number, layout: PassLayout, detectors: boolean): string {
  const { grid, bandWidth, topRows, lowRows } = layout;
  const gridChain = [
    `scale=${grid.width}:${grid.height}:flags=area`,
    // The detectors always on 8-bit 4:2:0: left to negotiation they would read gray or 10-bit planes depending on the
    // build and the threads, and freezedetect pools every plane, so where a freeze starts would move with them.
    "format=yuv420p",
    ...(detectors
      ? [
          "scdet=threshold=10",
          "blackdetect=d=0.04:pix_th=0.10:pic_th=0.98",
          "freezedetect=n=-50dB:d=0.5",
          "cropdetect=limit=24:round=2:reset=0",
          "signalstats",
          "metadata=mode=print:file='pipe\\:2':direct=1",
        ]
      : []),
    "format=gray",
    `pad=${bandWidth}:${grid.height}:0:0:color=black`,
  ];
  return [
    `[0:${index}]split=2[g][b]`,
    `[g]${gridChain.join(",")}[grid]`,
    "[b]format=gray,split=2[bt][bl]",
    `[bt]crop=iw:trunc(ih*0.14/2)*2:0:0,scale=${bandWidth}:${topRows}:flags=area[top]`,
    `[bl]crop=iw:trunc(ih*0.44/2)*2:0:trunc(ih*0.56/2)*2,scale=${bandWidth}:${lowRows}:flags=area[low]`,
    "[grid][top][low]vstack=inputs=3,format=gray[out]",
  ].join(";");
}

function pictureArgs(input: PassInput, layout: PassLayout, detectors: boolean): string[] {
  return [
    input.ffmpeg,
    "-hide_banner",
    "-nostdin",
    "-nostats",
    "-loglevel",
    "error",
    // Two threads: the server that measures also answers people.
    "-threads",
    "2",
    "-filter_threads",
    "2",
    "-filter_complex_threads",
    "2",
    "-t",
    String(input.maxSeconds),
    ...inputArgs(input.file),
    "-filter_complex",
    pictureGraph(input.picture.index, layout, detectors),
    "-map",
    "[out]",
    // Every decoded frame once, none made up or dropped to keep a rate: frame k here is frame k of the metadata.
    "-fps_mode",
    "passthrough",
    "-f",
    "rawvideo",
    "pipe:1",
  ];
}

async function picturePass(input: PassInput): Promise<FramePass> {
  const first = await runPicturePass(input, true);
  // An ffmpeg built without one of the detectors refuses the whole chain: the grid alone, cuts read here.
  if (first.failed && first.frames === 0 && !first.stopped) {
    const second = await runPicturePass(input, false);
    if (!second.failed || second.frames > 0) return second;
  }
  return first;
}

async function runPicturePass(input: PassInput, detectors: boolean): Promise<FramePass> {
  const layout = passLayout(input.picture.width, input.picture.height);
  const gw = layout.grid.width;
  const gh = layout.grid.height;
  const frameBytes = gw * gh;
  const bw = layout.bandWidth;
  const deep = Boolean(input.deep);
  const fps = input.picture.fps && input.picture.fps > 1 ? input.picture.fps : 30;
  const fitter = scaleFitter(gw, gh);
  // Comparisons: in normal mode 0.2 s every 0.1 s + 1.5 s every 0.5 s + bands at 8 Hz; in `deep` mode 100% frame-by-frame.
  const shortSpan = Math.max(1, Math.round(fps * 0.2));
  const shortEvery = deep ? 1 : Math.max(1, Math.round(fps * 0.1));
  const longSpan = Math.max(2, Math.round(fps * 1.5));
  const longEvery = Math.max(1, Math.round(fps * 0.5));
  const bandEvery = deep ? 1 : Math.max(1, Math.round(fps / 8));
  const ringSize = longSpan + 2;
  const ring: Pyramid[] = [];
  const ringFrame: number[] = [];

  const pass: FramePass = {
    frames: 0,
    gridWidth: gw,
    gridHeight: gh,
    deep,
    bandEvery,
    ptsMs: new Float64Array(1024),
    ptsKnown: new Uint8Array(1024),
    mean: new Float32Array(1024),
    p02: new Uint8Array(1024),
    p98: new Uint8Array(1024),
    mad: new Float32Array(1024),
    gx: new Float32Array(1024),
    gy: new Float32Array(1024),
    sharp: new Float32Array(1024),
    upperStroke: new Float32Array(1024),
    cut: new Uint8Array(1024),
    score: new Float32Array(1024),
    pooled: new Uint8Array(1024 * 256),
    observations: [],
    anchors: new Map(),
    bands: [],
    blacks: [],
    freezes: [],
    crop: null,
    scdet: detectors,
    stopped: null,
    failed: false,
    errors: [],
  };
  const maxAnchors = 2000;
  const recentMad: number[] = [];
  const previous = new Uint8Array(frameBytes);
  const hist = new Uint32Array(256);
  const cellX = Array.from({ length: 17 }, (_, i) => Math.round((i * gw) / 16));
  const cellY = Array.from({ length: 17 }, (_, i) => Math.round((i * gh) / 16));
  // Rows of the stacked frame: the top band right under the grid, then the lower part (56% to 100% of the frame),
  // where the caption band is 60–80% and the bottom unsafe band 78–100%.
  const topAt = gh;
  const lowAt = gh + layout.topRows;
  const lowRow = (fraction: number) => lowAt + Math.round(((fraction - 0.56) / 0.44) * layout.lowRows);
  const bandRows = {
    band: [lowRow(0.6), lowRow(0.8)] as const,
    top: [topAt, topAt + layout.topRows] as const,
    bottom: [lowRow(0.78), lowAt + layout.lowRows] as const,
  };

  const ensure = (k: number) => {
    const need = k + 1;
    pass.ptsMs = grown(pass.ptsMs, need, (n) => new Float64Array(n));
    pass.ptsKnown = grown(pass.ptsKnown, need, (n) => new Uint8Array(n));
    pass.mean = grown(pass.mean, need, (n) => new Float32Array(n));
    pass.p02 = grown(pass.p02, need, (n) => new Uint8Array(n));
    pass.p98 = grown(pass.p98, need, (n) => new Uint8Array(n));
    pass.mad = grown(pass.mad, need, (n) => new Float32Array(n));
    pass.gx = grown(pass.gx, need, (n) => new Float32Array(n));
    pass.gy = grown(pass.gy, need, (n) => new Float32Array(n));
    pass.sharp = grown(pass.sharp, need, (n) => new Float32Array(n));
    pass.upperStroke = grown(pass.upperStroke, need, (n) => new Float32Array(n));
    pass.cut = grown(pass.cut, need, (n) => new Uint8Array(n));
    pass.score = grown(pass.score, need, (n) => new Float32Array(n));
    pass.pooled = grown(pass.pooled, need * 256, (n) => new Uint8Array(n));
  };

  const pyramidAt = (k: number): Pyramid | null => {
    const slot = k % ringSize;
    return ringFrame[slot] === k ? (ring[slot] as Pyramid) : null;
  };
  const keepAnchor = (k: number) => {
    if (pass.anchors.has(k) || pass.anchors.size >= maxAnchors) return;
    const p = pyramidAt(k);
    if (p) pass.anchors.set(k, { fine: p.fine.slice(), coarse: p.coarse.slice() });
  };
  const observe = (kind: Observation["kind"], from: number, to: number) => {
    const a = pyramidAt(from);
    const b = pyramidAt(to);
    if (!a || !b) return null;
    let fit = fitter.fit(a, b);
    if (fit && isCandidate(fit)) fit = fitter.checkBorder(a, b, fit);
    const observation: Observation = { kind, from, to, fit };
    pass.observations.push(observation);
    return observation;
  };

  const upperY0 = Math.round(gh * 0.14);
  const upperY1 = Math.max(upperY0 + 2, Math.round(gh * 0.48));
  const upperWin = Math.max(2, Math.round(gh * 0.04));
  const upperRowCounts = new Uint16Array(Math.max(1, upperY1 - upperY0));
  const g = new Uint8Array(frameBytes);
  const onFrame = (stacked: Uint8Array) => {
    for (let y = 0; y < gh; y++) g.set(stacked.subarray(y * bw, y * bw + gw), y * gw);
    const k = pass.frames;
    ensure(k);
    hist.fill(0);
    let sum = 0;
    let madSum = 0;
    for (let i = 0; i < frameBytes; i++) {
      const v = g[i] as number;
      hist[v] = (hist[v] as number) + 1;
      sum += v;
      if (k > 0) madSum += Math.abs(v - (previous[i] as number));
    }
    let gxSum = 0;
    for (let y = 0; y < gh; y++) {
      const row = y * gw;
      for (let x = 0; x < gw - 1; x++) gxSum += Math.abs((g[row + x + 1] as number) - (g[row + x] as number));
    }
    let gySum = 0;
    for (let y = 0; y < gh - 1; y++) {
      const row = y * gw;
      for (let x = 0; x < gw; x++) gySum += Math.abs((g[row + gw + x] as number) - (g[row + x] as number));
    }
    const gxMean = gxSum / Math.max(1, gh * (gw - 1));
    const gyMean = gySum / Math.max(1, (gh - 1) * gw);
    pass.gx[k] = gxMean;
    pass.gy[k] = gyMean;
    pass.sharp[k] = gxMean + gyMean;
    if (deep) {
      upperRowCounts.fill(0);
      for (let y = upperY0; y < upperY1; y++) {
        const up = Math.max(0, y - 2) * gw;
        const down = Math.min(gh - 1, y + 2) * gw;
        const row = y * gw;
        let hits = 0;
        for (let x = 2; x < gw - 2; x++) {
          const v = g[row + x] as number;
          if (v < 195) continue;
          const across = v - Math.max(g[row + x - 2] as number, g[row + x + 2] as number);
          const along = v - Math.max(g[up + x] as number, g[down + x] as number);
          if (across >= 18 || along >= 18) hits++;
        }
        upperRowCounts[y - upperY0] = hits;
      }
      let winSum = 0;
      let winBest = 0;
      for (let i = 0; i < upperRowCounts.length; i++) {
        winSum += upperRowCounts[i] as number;
        if (i >= upperWin) winSum -= upperRowCounts[i - upperWin] as number;
        if (winSum > winBest) winBest = winSum;
      }
      pass.upperStroke[k] = winBest / Math.max(1, gw);
    }
    pass.mean[k] = sum / frameBytes;
    pass.p02[k] = histogramPercentile(hist, frameBytes, 0.02);
    pass.p98[k] = histogramPercentile(hist, frameBytes, 0.98);
    const mad = k > 0 ? madSum / frameBytes : 0;
    pass.mad[k] = mad;
    // The 16x16 thumbnail.
    for (let cy = 0; cy < 16; cy++) {
      const ya = cellY[cy] as number;
      const yb = Math.max(ya + 1, cellY[cy + 1] as number);
      for (let cx = 0; cx < 16; cx++) {
        const xa = cellX[cx] as number;
        const xb = Math.max(xa + 1, cellX[cx + 1] as number);
        let cell = 0;
        for (let y = ya; y < yb; y++)
          for (let x = xa; x < xb; x++) cell += g[Math.min(gh - 1, y) * gw + Math.min(gw - 1, x)] as number;
        pass.pooled[k * 256 + cy * 16 + cx] = Math.round(cell / ((yb - ya) * (xb - xa)));
      }
    }
    // Into the ring, for the comparisons.
    const slot = k % ringSize;
    ring[slot] = fitter.pyramid(g, ring[slot]);
    ringFrame[slot] = k;

    if (k > 0 && (isSpike(mad, recentMad) || (deep && mad >= 6))) {
      const adjacent = observe("adjacent", k - 1, k);
      // Same scene (a jump or a punch-in) or a new one: the frames either side of a new one are kept, to compare the
      // shots on either side with the ones before them.
      const fit = adjacent?.fit;
      if (!fit || Math.max(fit.correlation, fit.translationCorrelation) < CAMERA.sameFraming) {
        keepAnchor(k - 1);
        keepAnchor(k);
      }
    }
    recentMad.push(mad);
    if (recentMad.length > 10) recentMad.shift();
    if (k >= shortSpan && k % shortEvery === 0) observe("short", k - shortSpan, k);
    if (k >= longSpan && k % longEvery === 0) observe("long", k - longSpan, k);
    if (k % bandEvery === 0) {
      pass.bands.push({
        frame: k,
        band: measureBand(stacked, bw, bandRows.band[0], bandRows.band[1], layout.lineRows),
        top: measureBand(stacked, bw, bandRows.top[0], bandRows.top[1], layout.lineRows),
        bottom: measureBand(stacked, bw, bandRows.bottom[0], bandRows.bottom[1], layout.lineRows),
      });
    }
    previous.set(g);
    pass.frames = k + 1;
  };

  // The metadata ffmpeg's detectors print per frame (`frame:N pts:… pts_time:T`, then `lavfi.key=value` lines).
  let metaFrame = -1;
  const cropAt: Record<string, number> = {};
  const onMeta = (raw: string) => {
    const line = raw.trim();
    if (!line) return;
    if (line.startsWith("frame:")) {
      const frame = /^frame:\s*(\d+)/.exec(line);
      const time = /pts_time:\s*(-?[\d.]+(?:e-?\d+)?)/.exec(line);
      if (!frame) return;
      metaFrame = Number(frame[1]);
      ensure(metaFrame);
      if (time) {
        pass.ptsMs[metaFrame] = Number(time[1]) * 1000;
        pass.ptsKnown[metaFrame] = 1;
      }
      return;
    }
    if (!line.startsWith("lavfi.")) {
      tailOf(pass.errors, line);
      return;
    }
    const eq = line.indexOf("=");
    if (eq < 0 || metaFrame < 0) return;
    const key = line.slice(6, eq);
    const value = Number(line.slice(eq + 1));
    if (key === "scd.time") pass.cut[metaFrame] = 1;
    else if (key === "scd.score") pass.score[metaFrame] = value;
    else if (key === "black_start") pass.blacks.push({ startMs: value * 1000, endMs: null });
    else if (key === "black_end") {
      const open = lastOpen(pass.blacks, (b) => b.endMs === null);
      if (open) open.endMs = value * 1000;
    } else if (key === "freezedetect.freeze_start") pass.freezes.push({ startMs: value * 1000, endMs: null });
    else if (key === "freezedetect.freeze_end") {
      const open = lastOpen(pass.freezes, (f) => f.endMs === null);
      if (open) open.endMs = value * 1000;
    } else if (key.startsWith("cropdetect.")) cropAt[key.slice(11)] = value;
  };

  const proc = launch(pictureArgs(input, layout, detectors), input.stop);
  const stackedBytes = layout.frameBytes;
  const frame = new Uint8Array(stackedBytes);
  let filled = 0;
  const readFrames = async () => {
    for await (const chunk of proc.stdout) {
      let offset = 0;
      while (offset < chunk.byteLength) {
        const take = Math.min(stackedBytes - filled, chunk.byteLength - offset);
        frame.set(chunk.subarray(offset, offset + take), filled);
        filled += take;
        offset += take;
        if (filled === stackedBytes) {
          onFrame(frame);
          filled = 0;
        }
      }
    }
  };
  const [, , code] = await Promise.all([readFrames(), eachLine(proc.stderr, onMeta), proc.exited]);
  if (input.stop.aborted) pass.stopped = input.stop.reason === "timeout" ? "timeout" : "aborted";
  pass.failed = code !== 0 && !pass.stopped;
  if (cropAt.w !== undefined && cropAt.h !== undefined && cropAt.x !== undefined && cropAt.y !== undefined) {
    pass.crop = { x: cropAt.x, y: cropAt.y, w: cropAt.w, h: cropAt.h };
  }
  return pass;
}

// ---------------------------------------------------------------------------------------------------------------
// Reading the picture pass

function framesTiming(pass: FramePass, fps: number) {
  const n = pass.frames;
  const step = 1000 / fps;
  const ms = new Float64Array(n);
  let last = Number.NEGATIVE_INFINITY;
  const nonMonotonicAtMs: number[] = [];
  for (let k = 0; k < n; k++) {
    const t = pass.ptsKnown[k] ? (pass.ptsMs[k] as number) : k > 0 ? (ms[k - 1] as number) + step : 0;
    ms[k] = t;
    if (k > 0 && t <= last && nonMonotonicAtMs.length < 50) nonMonotonicAtMs.push(round(t));
    last = Math.max(last, t);
  }
  const gaps: number[] = [];
  for (let k = 1; k < n; k++) gaps.push((ms[k] as number) - (ms[k - 1] as number));
  const sorted = gaps.filter((g) => g > 0).sort((a, b) => a - b);
  const interval = sorted.length ? (sorted[sorted.length >> 1] as number) : step;
  let droppedFrames = 0;
  const dropsAtMs: number[] = [];
  for (let k = 1; k < n; k++) {
    const gap = (ms[k] as number) - (ms[k - 1] as number);
    if (gap > interval * 1.5) {
      droppedFrames += Math.max(1, Math.round(gap / interval) - 1);
      if (dropsAtMs.length < 50) dropsAtMs.push(round(ms[k - 1] as number));
    }
  }
  // A phone's recording moves its frames around a rate: a spread past a tenth of the interval is variable.
  let spread = 0;
  for (const g of sorted) spread += (g - interval) ** 2;
  const variable = sorted.length > 2 && Math.sqrt(spread / sorted.length) > interval * 0.1;
  const end = n > 0 ? (ms[n - 1] as number) + interval : 0;
  return {
    ms,
    interval,
    end,
    variable,
    timing: { monotonic: nonMonotonicAtMs.length === 0, nonMonotonicAtMs, droppedFrames, dropsAtMs },
  };
}

/** The 16x16 thumbnail averaged over a shot's middle, zero mean and unit variance; null for a flat shot. */
function shotSignature(pass: FramePass, start: number, end: number): { vector: Float32Array; flat: boolean } {
  const length = end - start;
  const margin = Math.floor(length * 0.15);
  const a = start + margin;
  const b = Math.max(a + 1, end - margin);
  const picks = Math.min(8, b - a);
  const sum = new Float32Array(256);
  for (let i = 0; i < picks; i++) {
    const k = a + Math.floor(((i + 0.5) * (b - a)) / picks);
    for (let j = 0; j < 256; j++) sum[j] = (sum[j] as number) + (pass.pooled[k * 256 + j] as number);
  }
  let mean = 0;
  for (let j = 0; j < 256; j++) mean += (sum[j] as number) / picks;
  mean /= 256;
  let variance = 0;
  for (let j = 0; j < 256; j++) {
    const d = (sum[j] as number) / picks - mean;
    sum[j] = d;
    variance += d * d;
  }
  variance /= 256;
  if (variance < 4) return { vector: new Float32Array(256), flat: true };
  const k = 1 / Math.sqrt(variance);
  for (let j = 0; j < 256; j++) sum[j] = (sum[j] as number) * k;
  return { vector: sum, flat: false };
}

const similarity = (a: Float32Array, b: Float32Array) => {
  let dot = 0;
  for (let j = 0; j < 256; j++) dot += (a[j] as number) * (b[j] as number);
  return dot / 256;
};

function encodeSignature(v: Float32Array): string {
  const bytes = new Uint8Array(256);
  for (let j = 0; j < 256; j++) bytes[j] = Math.max(-127, Math.min(127, Math.round((v[j] as number) * 32))) & 0xff;
  return Buffer.from(bytes).toString("base64");
}

/** A shot's thumbnail back from `VideoShot.signature`. */
export function decodeSignature(signature: string): Float32Array {
  const bytes = Buffer.from(signature, "base64");
  const v = new Float32Array(256);
  for (let j = 0; j < 256 && j < bytes.length; j++) v[j] = (((bytes[j] as number) << 24) >> 24) / 32;
  return v;
}

/** How alike two shots' thumbnails are, from their stored signatures: their correlation, −1 to 1. */
export function signatureSimilarity(a: string, b: string): number {
  const standard = (v: Float32Array) => {
    let mean = 0;
    for (let j = 0; j < 256; j++) mean += (v[j] as number) / 256;
    let squares = 0;
    for (let j = 0; j < 256; j++) squares += ((v[j] as number) - mean) ** 2;
    const sd = Math.sqrt(squares / 256) || 1;
    return v.map((x) => (x - mean) / sd);
  };
  return similarity(standard(decodeSignature(a)), standard(decodeSignature(b)));
}

class Groups {
  private parent: number[];
  constructor(n: number) {
    this.parent = Array.from({ length: n }, (_, i) => i);
  }
  find(i: number): number {
    let root = i;
    while (this.parent[root] !== root) root = this.parent[root] as number;
    let at = i;
    while (this.parent[at] !== root) {
      const next = this.parent[at] as number;
      this.parent[at] = root;
      at = next;
    }
    return root;
  }
  join(a: number, b: number) {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent[Math.max(ra, rb)] = Math.min(ra, rb);
  }
}

/**
 * The whole picture changed scale, not a person or a phone moving: the outer ring of the middle prefers the scale too,
 * and the background bands share most of it. Where those bands are too flat to say, only a clear zoom counts.
 */
function wholePicture(fit: ScaleFit): boolean {
  if (!Number.isNaN(fit.ringGain) && fit.ringGain < -0.02) return false;
  if (fit.borderShare === null) return false;
  if (Number.isNaN(fit.borderShare))
    return (
      Math.abs(fit.lnScale) >= CAMERA.clear.minLn &&
      fit.correlation >= CAMERA.clear.correlation &&
      fit.gain >= CAMERA.clear.gain
    );
  return fit.borderShare >= CAMERA.borderShare;
}

const isPunch = (fit: ScaleFit | null, t: { correlation: number; gain: number }, minLn = CAMERA.minLn) =>
  !!fit &&
  Math.abs(fit.lnScale) >= minLn &&
  fit.correlation >= t.correlation &&
  fit.gain >= t.gain &&
  wholePicture(fit);

const quantile = (values: number[], q: number) => {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(q * sorted.length)))] as number;
};

function detectMotionBlur(
  pass: FramePass,
  shotsRaw: Array<{ start: number; end: number; flat: boolean }>,
  cutFrames: number[],
  camera: VideoCameraEvent[],
  at: (k: number) => number,
  height: number,
): VideoMotionBlurEvent[] {
  const events: VideoMotionBlurEvent[] = [];
  const pxPerGrid = Math.max(1, height / Math.max(1, pass.gridHeight));
  const nearEvent = (startMs: number, endMs: number) =>
    cutFrames.some((cf) => Math.abs(at(cf) - startMs) <= 250 || Math.abs(at(cf) - endMs) <= 250) ||
    camera.some((ev) => ev.atMs <= endMs + 250 && ev.endMs >= startMs - 250);

  for (const shot of shotsRaw) {
    if (shot.flat || shot.end - shot.start < 4) continue;
    const sharps: number[] = [];
    const gxs: number[] = [];
    const gys: number[] = [];
    const mads: number[] = [];
    for (let k = shot.start; k < shot.end; k++) {
      sharps.push(pass.sharp[k] as number);
      gxs.push(pass.gx[k] as number);
      gys.push(pass.gy[k] as number);
      if (k > shot.start) mads.push(pass.mad[k] as number);
    }
    const baseSharp = quantile(sharps, 0.75);
    if (baseSharp < 2.5) continue;
    const baseGx = Math.max(0.1, quantile(gxs, 0.75));
    const baseGy = Math.max(0.1, quantile(gys, 0.75));
    const madFloor = Math.max(4.5, quantile(mads, 0.5) * 1.5);

    const active: number[] = [];
    for (let k = shot.start + 1; k < shot.end; k++) {
      if ((pass.mad[k] as number) >= madFloor && (pass.sharp[k] as number) <= baseSharp * 0.84) {
        active.push(k);
      }
    }
    let idx = 0;
    while (idx < active.length) {
      const a = active[idx] as number;
      let b = a;
      while (idx + 1 < active.length && (active[idx + 1] as number) - b <= 2) {
        idx++;
        b = active[idx] as number;
      }
      idx++;
      let peakFrame = a;
      let bestImpact = -1;
      for (let k = a; k <= b; k++) {
        const drop = Math.max(0, 1 - (pass.sharp[k] as number) / baseSharp);
        const impact = (pass.mad[k] as number) * drop;
        if (impact > bestImpact) {
          bestImpact = impact;
          peakFrame = k;
        }
      }
      const peakSharp = pass.sharp[peakFrame] as number;
      const sharpnessDrop = round(Math.max(0, 1 - peakSharp / baseSharp), 3);
      if (sharpnessDrop < 0.16) continue;
      const gxRatio = (pass.gx[peakFrame] as number) / baseGx;
      const gyRatio = (pass.gy[peakFrame] as number) / baseGy;
      const direction: VideoMotionBlurEvent["direction"] =
        gxRatio < gyRatio - 0.08 ? "horizontal" : gyRatio < gxRatio - 0.08 ? "vertical" : "radial_or_general";
      const blurScale = Math.max(0.15, (baseSharp - peakSharp) / Math.max(0.5, peakSharp));
      const estimatedBlurPx = round(Math.min(48, Math.sqrt(12) * blurScale * pxPerGrid), 1);
      const peakMad = round(pass.mad[peakFrame] as number, 2);
      const motionPx = Math.max(2, (pass.mad[peakFrame] as number) * 0.45 * pxPerGrid);
      const estimatedShutter = round(Math.min(1, Math.max(0.05, estimatedBlurPx / motionPx)), 2);
      const startMs = round(at(a));
      const endMs = round(at(b + 1));
      events.push({
        startFrame: a,
        endFrame: b + 1,
        startMs,
        endMs,
        peakFrame,
        peakMs: round(at(peakFrame)),
        direction,
        sharpnessDrop,
        peakMad,
        estimatedBlurPx,
        estimatedShutter,
        confidence: round(Math.min(0.88, Math.max(0.35, 0.35 + sharpnessDrop * 0.8 + (peakMad >= 12 ? 0.15 : 0))), 2),
        nearCut: nearEvent(startMs, endMs),
      });
    }
  }
  return events
    .sort((a, b) => b.sharpnessDrop * b.peakMad - a.sharpnessDrop * a.peakMad)
    .slice(0, 30)
    .sort((a, b) => a.startFrame - b.startFrame);
}

function detectLetteringEvents(pass: FramePass, at: (k: number) => number): VideoLetteringEvent[] {
  if (!pass.deep || pass.bands.length === 0) return [];
  const samples = pass.bands;
  const out: Array<Omit<VideoLetteringEvent, "id">> = [];

  const scanTrack = (
    pick: (s: BandSample) => { activity: number; region: VideoLetteringEvent["region"]; contrast: number | null },
    threshold: number,
  ) => {
    let run: Array<{
      frame: number;
      activity: number;
      region: VideoLetteringEvent["region"];
      contrast: number | null;
    }> = [];
    const flush = () => {
      const first = run[0];
      const last = run[run.length - 1];
      if (run.length < 2 || !first || !last) {
        run = [];
        return;
      }
      const startFrame = first.frame;
      const lastFrame = last.frame;
      const peak = run.reduce((m, r) => Math.max(m, r.activity), 0);
      const settleTarget = peak * 0.85;
      let settledFrame = startFrame;
      for (const r of run) {
        if (r.activity >= settleTarget) {
          settledFrame = r.frame;
          break;
        }
      }
      let exitFrame = settledFrame;
      for (let i = run.length - 1; i >= 0; i--) {
        if ((run[i] as (typeof run)[number]).activity >= settleTarget) {
          exitFrame = (run[i] as (typeof run)[number]).frame;
          break;
        }
      }
      const contrasts = run.map((r) => r.contrast).filter((c): c is number => c !== null);
      const regionCounts = { upper: 0, middle: 0, lower: 0 };
      for (const r of run) regionCounts[r.region]++;
      const region: VideoLetteringEvent["region"] =
        regionCounts.upper >= regionCounts.middle && regionCounts.upper >= regionCounts.lower
          ? "upper"
          : regionCounts.lower > regionCounts.middle
            ? "lower"
            : "middle";
      out.push({
        startFrame,
        settledFrame,
        exitFrame,
        endFrame: lastFrame + 1,
        startMs: round(at(startFrame)),
        endMs: round(at(lastFrame + 1)),
        entryFrames: Math.max(0, settledFrame - startFrame),
        holdFrames: Math.max(1, exitFrame - settledFrame + 1),
        exitFrames: Math.max(0, lastFrame - exitFrame),
        region,
        peakTextFrac: round(peak, 3),
        minContrast: contrasts.length > 0 ? round(Math.min(...contrasts), 2) : null,
      });
      run = [];
    };

    for (const s of samples) {
      const info = pick(s);
      if (info.activity >= threshold) {
        const prev = run[run.length - 1];
        if (prev && s.frame - prev.frame > 3) flush();
        run.push({ frame: s.frame, ...info });
      } else {
        const tail = run[run.length - 1];
        if (tail && s.frame - tail.frame > 2) flush();
      }
    }
    flush();
  };

  scanTrack((s) => {
    const activity = Math.max(s.band.line, s.bottom.line);
    const region: VideoLetteringEvent["region"] = s.bottom.line > s.band.line + 0.05 ? "lower" : "middle";
    const contrast = s.band.faintLine >= FAINT_LINE ? whiteOn(s.band.faintBackground) : null;
    return { activity, region, contrast };
  }, 0.22);

  scanTrack((s) => {
    const upper = pass.upperStroke[s.frame] ?? 0;
    const activity = Math.max(s.top.line, upper);
    return { activity, region: "upper", contrast: null };
  }, 0.14);

  return out
    .sort((a, b) => a.startFrame - b.startFrame)
    .slice(0, 40)
    .map((ev, i) => ({
      id: `lettering_${String(i + 1).padStart(2, "0")}`,
      ...ev,
    }));
}

function readPicturePass(pass: FramePass, fitter: ScaleFitter, picture: ProbedPicture) {
  const fps = picture.fps && picture.fps > 1 ? picture.fps : 30;
  const { ms, interval, end, variable, timing } = framesTiming(pass, fps);
  const n = pass.frames;
  const at = (k: number) => (k >= n ? end : (ms[k] as number));

  // Cuts: scdet's marks; without scdet, a spike that no scale or move explains.
  const cutFrames: number[] = [];
  const adjacentAt = new Map<number, Observation>();
  for (const o of pass.observations) if (o.kind === "adjacent") adjacentAt.set(o.to, o);
  if (pass.scdet) {
    for (let k = 1; k < n; k++) {
      if (pass.cut[k]) {
        cutFrames.push(k);
        continue;
      }
      // Under scdet's mark, a cut between two dark shots framed alike (the app's bars of a screen recording around
      // them, a person at the same table): scdet's score far over the shot's own, on a frame that differs from the
      // one before far more than its neighbors did, that neither a move nor a zoom of the same framing explains.
      const o = adjacentAt.get(k);
      if (!o || (pass.score[k] as number) < CUT_SCORE) continue;
      const fit = o.fit;
      if (
        !fit ||
        (Math.max(fit.correlation, fit.translationCorrelation) < CAMERA.sameFraming && !isPunch(fit, CAMERA.adjacent))
      )
        cutFrames.push(k);
    }
  } else {
    for (const [k, o] of adjacentAt) {
      const fit = o.fit;
      if (!fit || (Math.max(fit.correlation, fit.translationCorrelation) < 0.6 && (pass.mad[k] as number) >= 12))
        cutFrames.push(k);
    }
    cutFrames.sort((a, b) => a - b);
  }
  const cutSet = new Set(cutFrames);

  // Shots between cuts.
  const bounds = [0, ...cutFrames, n];
  const shotsRaw = [] as Array<{ start: number; end: number; vector: Float32Array; flat: boolean; mean: number }>;
  for (let i = 0; i + 1 < bounds.length; i++) {
    const start = bounds[i] as number;
    const stop = bounds[i + 1] as number;
    if (stop <= start) continue;
    const { vector, flat } = shotSignature(pass, start, stop);
    let mean = 0;
    for (let k = start; k < stop; k++) mean += pass.mean[k] as number;
    shotsRaw.push({ start, end: stop, vector, flat, mean: mean / (stop - start) });
  }
  const groups = new Groups(shotsRaw.length);
  const vectorOf = (i: number) => (shotsRaw[i] as (typeof shotsRaw)[number]).vector;
  const camera: VideoCameraEvent[] = [];
  const shotOf = (frame: number) => shotsRaw.findIndex((s) => s.start <= frame && frame < s.end);

  // Look-alike shots: the same setup (a talking head between takes is alike, not the same).
  for (let i = 0; i < shotsRaw.length; i++) {
    const a = shotsRaw[i] as (typeof shotsRaw)[number];
    if (a.flat) continue;
    for (let j = i + 1; j < shotsRaw.length; j++) {
      const b = shotsRaw[j] as (typeof shotsRaw)[number];
      if (!b.flat && similarity(a.vector, b.vector) >= SETUP_SIMILARITY) groups.join(i, j);
    }
  }

  // Between two frames: a punch-in (or reset) where the next frame is this one closer (or wider); a jump where it is
  // the same framing moved. Either keeps the setup. Rapid scale pieces (`adjacent`, consecutive `adjRun`, and `short`
  // ramps) are collected first and coalesced across short unsplit gaps so one smooth multi-frame zoom never splits
  // into separate punches/resets.
  interface RapidPart {
    from: number;
    to: number;
    lnScale: number;
    correlation: number;
    gain: number;
  }
  interface RapidEvent {
    kind: "punch_in" | "reset";
    startFrame: number;
    endFrame: number;
    singleAdjacent: boolean;
    parts: RapidPart[];
  }
  const rapidEvents: RapidEvent[] = [];
  const punchFrames = new Set<number>();
  const fastSpans: Array<[number, number]> = [];
  const adjEntries = [...adjacentAt.entries()].sort((a, b) => a[0] - b[0]);
  let adjRun: Array<{ k: number; fit: ScaleFit }> = [];
  const closeAdjRun = () => {
    if (adjRun.length === 0) return;
    const first = adjRun[0] as { k: number; fit: ScaleFit };
    const last = adjRun[adjRun.length - 1] as { k: number; fit: ScaleFit };
    let totalLn = 0;
    for (const item of adjRun) totalLn += item.fit.lnScale;
    rapidEvents.push({
      kind: totalLn > 0 ? "punch_in" : "reset",
      startFrame: first.k - 1,
      endFrame: last.k,
      singleAdjacent: adjRun.length === 1,
      parts: adjRun.map((item) => ({
        from: item.k - 1,
        to: item.k,
        lnScale: item.fit.lnScale,
        correlation: item.fit.correlation,
        gain: item.fit.gain,
      })),
    });
    adjRun = [];
  };
  for (const [k, o] of adjEntries) {
    const fit = o.fit;
    if (fit && isPunch(fit, CAMERA.adjacent)) {
      punchFrames.add(k);
      const prev = adjRun[adjRun.length - 1];
      if (prev && k === prev.k + 1 && !cutSet.has(k) && Math.sign(fit.lnScale) === Math.sign(prev.fit.lnScale)) {
        adjRun.push({ k, fit });
      } else {
        closeAdjRun();
        adjRun.push({ k, fit });
      }
    } else {
      closeAdjRun();
    }
    if (cutSet.has(k) && fit && (punchFrames.has(k) || fit.translationCorrelation >= CAMERA.sameFraming)) {
      const before = shotOf(k - 1);
      const after = shotOf(k);
      if (before >= 0 && after >= 0) groups.join(before, after);
    }
  }
  closeAdjRun();

  // Ramps: the short window keeps finding a scale for a stretch; within `rampMs` it's a punch, longer a push.
  const hasCutBetween = (from: number, to: number) => {
    for (let k = from + 1; k <= to; k++) if (cutSet.has(k)) return true;
    return false;
  };
  const spans = (o: Observation) => {
    for (let k = o.from + 1; k <= o.to; k++) if (cutSet.has(k) || punchFrames.has(k)) return true;
    return false;
  };
  const hasCutOrPunchBetween = (from: number, to: number) => {
    for (let k = from + 1; k <= to; k++) if (cutSet.has(k) || punchFrames.has(k)) return true;
    return false;
  };
  const singleFrameStep = (o: Observation) => {
    if (!o.fit || o.fit.lnScale === 0 || isPunch(o.fit, CAMERA.adjacent)) return false;
    const sign = Math.sign(o.fit.lnScale);
    const absLn = Math.abs(o.fit.lnScale);
    for (let k = o.from + 1; k <= o.to; k++) {
      const adj = adjacentAt.get(k)?.fit;
      if (adj && Math.sign(adj.lnScale) === sign && Math.abs(adj.lnScale) >= 0.65 * absLn) return true;
    }
    if (o.kind === "short" && o.to - o.from >= 3) {
      let sum = 0;
      let max = 0;
      for (let k = o.from + 1; k <= o.to; k++) {
        const m = pass.mad[k] as number;
        sum += m;
        if (m > max) max = m;
      }
      if (max >= 2.5 && sum > 0 && max >= 0.55 * sum) return true;
    }
    return false;
  };
  const shorts = pass.observations.filter((o) => o.kind === "short" && !spans(o) && !singleFrameStep(o));
  const longs = pass.observations.filter((o) => o.kind === "long" && !spans(o) && !singleFrameStep(o));
  const weightedLnScale = (items: readonly RapidPart[], expectedSign: number): number => {
    const filtered = items
      .filter((p) => p.to > p.from && Math.sign(p.lnScale) === expectedSign)
      .sort((a, b) => a.to - b.to || a.from - b.from);
    if (filtered.length === 0) return 0;
    const dp: number[] = new Array(filtered.length + 1).fill(0);
    for (let i = 0; i < filtered.length; i++) {
      const cur = filtered[i] as RapidPart;
      let lo = 0;
      let hi = i;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if ((filtered[mid] as RapidPart).to <= cur.from) lo = mid + 1;
        else hi = mid;
      }
      const prevBest = dp[lo] as number;
      const take = prevBest + Math.abs(cur.lnScale);
      const skip = dp[i] as number;
      dp[i + 1] = take > skip ? take : skip;
    }
    return expectedSign * (dp[filtered.length] as number);
  };
  const tilingLnScale = (items: Observation[]): number => {
    if (items.length === 0) return 0;
    const sign = Math.sign((items[0] as Observation).fit?.lnScale ?? 0);
    return weightedLnScale(
      items.map((o) => ({
        from: o.from,
        to: o.to,
        lnScale: o.fit?.lnScale ?? 0,
        correlation: o.fit?.correlation ?? 0,
        gain: o.fit?.gain ?? 0,
      })),
      sign,
    );
  };
  let run: Observation[] = [];
  const closeRun = () => {
    if (run.length === 0) return;
    const sign = Math.sign((run[0] as Observation).fit?.lnScale ?? 0);
    let total = tilingLnScale(run);
    const startFrame = (run[0] as Observation).from;
    const endFrame = (run[run.length - 1] as Observation).to;
    const startMs = at(startFrame);
    const endMs = at(endFrame);
    const windowMs = at((run[0] as Observation).to) - startMs;
    const lasting = Math.max(0, endMs - startMs - windowMs);
    // A long window over the stretch that saw much more: the change goes on past it, a push.
    let slow = lasting > CAMERA.rampMs;
    for (const o of longs) {
      if (at(o.from) <= startMs + windowMs && at(o.to) >= endMs - windowMs && o.fit) {
        const l = o.fit.lnScale;
        if (Math.sign(l) === sign && Math.abs(l) >= 1.5 * Math.abs(total) && isPunch(o.fit, CAMERA.window)) {
          slow = true;
          total = l;
        }
      }
    }
    const best = run.reduce((a, b) => ((b.fit?.correlation ?? 0) > (a.fit?.correlation ?? 0) ? b : a));
    if (Math.abs(total) >= CAMERA.minLn) {
      if (slow) {
        camera.push({
          kind: total > 0 ? "push" : "pull",
          atMs: round(startMs),
          endMs: round(endMs),
          scaleRatio: round(Math.exp(total), 3),
          correlation: round(best.fit?.correlation ?? 0, 3),
          gainOverTranslation: round(best.fit?.gain ?? 0, 3),
          via: "window",
        });
        fastSpans.push([startMs, endMs]);
      } else {
        rapidEvents.push({
          kind: total > 0 ? "punch_in" : "reset",
          startFrame,
          endFrame,
          singleAdjacent: false,
          parts: run
            .filter((o) => o.fit && Math.sign(o.fit.lnScale) === sign)
            .map((o) => ({
              from: o.from,
              to: o.to,
              lnScale: o.fit?.lnScale ?? 0,
              correlation: o.fit?.correlation ?? 0,
              gain: o.fit?.gain ?? 0,
            })),
        });
      }
    }
    run = [];
  };
  const bridgeFrames = Math.max(1, Math.round(fps * 0.1));
  for (const o of shorts) {
    if (!isPunch(o.fit, CAMERA.ramp)) {
      if (
        run.length > 0 &&
        o.fit &&
        Math.abs(o.fit.lnScale) >= CAMERA.minLn &&
        Math.sign(o.fit.lnScale) !== Math.sign((run[0] as Observation).fit?.lnScale ?? 0)
      ) {
        closeRun();
      }
      continue;
    }
    const last = run[run.length - 1];
    const sameSign = last ? Math.sign(o.fit?.lnScale ?? 0) === Math.sign(last.fit?.lnScale ?? 0) : false;
    if (!last || (sameSign && o.from <= last.to + bridgeFrames && !hasCutOrPunchBetween(last.from, o.to))) {
      run.push(o);
      continue;
    }
    closeRun();
    run.push(o);
  }
  closeRun();

  // Coalesce same-sign rapid scale pieces separated only by small frame gaps with no cut between them, using
  // Weighted Interval Scheduling DP across non-overlapping `parts` so overlapping fits never double-count.
  rapidEvents.sort((a, b) => a.startFrame - b.startFrame || a.endFrame - b.endFrame);
  const coalesceBridgeFrames = Math.max(2, Math.round(fps * 0.15));
  const rapidClusters: RapidEvent[][] = [];
  for (const ev of rapidEvents) {
    const prevCluster = rapidClusters[rapidClusters.length - 1];
    const prevLast = prevCluster?.[prevCluster.length - 1];
    const prevEnd = prevCluster ? Math.max(...prevCluster.map((x) => x.endFrame)) : -Infinity;
    if (
      prevCluster &&
      prevLast &&
      ev.kind === prevLast.kind &&
      ev.startFrame <= prevEnd + coalesceBridgeFrames &&
      !hasCutBetween(prevEnd, ev.startFrame)
    ) {
      prevCluster.push(ev);
    } else {
      rapidClusters.push([ev]);
    }
  }
  for (const cluster of rapidClusters) {
    const first = cluster[0] as RapidEvent;
    if (cluster.length === 1 && first.singleAdjacent) {
      const part = first.parts[0] as RapidPart;
      camera.push({
        kind: first.kind,
        atMs: round(at(part.to)),
        endMs: round(at(part.to)),
        scaleRatio: round(Math.exp(part.lnScale), 3),
        correlation: round(part.correlation, 3),
        gainOverTranslation: round(part.gain, 3),
        via: "adjacent",
      });
      continue;
    }
    const sign = first.kind === "punch_in" ? 1 : -1;
    const minStart = Math.min(...cluster.map((x) => x.startFrame));
    const maxEnd = Math.max(...cluster.map((x) => x.endFrame));
    const allParts: RapidPart[] = cluster.flatMap((x) => x.parts);
    // Include intermediate adjacent/short fits strictly bridging a merged multi-piece ramp so marginal bridge
    // frames aren't under-counted while preserving non-overlapping interval weights via DP.
    for (const [k, o] of adjEntries) {
      if (k <= minStart || k > maxEnd) continue;
      const f = o.fit;
      if (f && Math.sign(f.lnScale) === sign && f.correlation >= CAMERA.adjacent.correlation && f.gain >= 0.02) {
        allParts.push({ from: k - 1, to: k, lnScale: f.lnScale, correlation: f.correlation, gain: f.gain });
      }
    }
    for (const o of pass.observations) {
      if (o.kind !== "short" || o.from < minStart || o.to > maxEnd) continue;
      const f = o.fit;
      if (f && isPunch(f, CAMERA.ramp) && Math.sign(f.lnScale) === sign && !hasCutBetween(o.from, o.to)) {
        allParts.push({ from: o.from, to: o.to, lnScale: f.lnScale, correlation: f.correlation, gain: f.gain });
      }
    }
    const totalLn = weightedLnScale(allParts, sign);
    if (Math.abs(totalLn) < CAMERA.minLn) continue;
    const best = allParts.reduce((a, b) => (b.correlation > a.correlation ? b : a));
    const startMs = at(minStart);
    const endMs = at(maxEnd);
    camera.push({
      kind: totalLn > 0 ? "punch_in" : "reset",
      atMs: round(startMs),
      endMs: round(endMs),
      scaleRatio: round(Math.exp(totalLn), 3),
      correlation: round(best.correlation, 3),
      gainOverTranslation: round(best.gain, 3),
      via: "ramp",
    });
    fastSpans.push([startMs, endMs]);
  }

  // Slow pushes and pulls: the long window alone, where no faster change explains it.
  let push: Observation[] = [];
  const closePush = () => {
    if (push.length === 0) return;
    const sign = Math.sign((push[0] as Observation).fit?.lnScale ?? 0);
    const startMs = at((push[0] as Observation).from);
    const endMs = at((push[push.length - 1] as Observation).to);
    const total = tilingLnScale(push);
    const best = push.reduce((a, b) => ((b.fit?.correlation ?? 0) > (a.fit?.correlation ?? 0) ? b : a));
    if (Math.abs(total) >= CAMERA.window.minLn && Math.sign(total) === sign) {
      camera.push({
        kind: total > 0 ? "push" : "pull",
        atMs: round(startMs),
        endMs: round(endMs),
        scaleRatio: round(Math.exp(total), 3),
        correlation: round(best.fit?.correlation ?? 0, 3),
        gainOverTranslation: round(best.fit?.gain ?? 0, 3),
        via: "window",
      });
    }
    push = [];
  };
  let skippedLong = false;
  for (const o of longs) {
    const from = at(o.from);
    const to = at(o.to);
    const explained = fastSpans.some(([a, b]) => from <= b && to >= a);
    const significant = !explained && isPunch(o.fit, CAMERA.window, CAMERA.window.minLn);
    if (!significant) {
      skippedLong = true;
      continue;
    }
    const last = push[push.length - 1];
    const sameSign = last ? Math.sign(o.fit?.lnScale ?? 0) === Math.sign(last.fit?.lnScale ?? 0) : false;
    const overlaps = last ? (skippedLong ? o.from < last.to : o.from <= last.to) : false;
    if (!last || (sameSign && overlaps && !hasCutOrPunchBetween(last.from, o.to))) {
      push.push(o);
      skippedLong = false;
      continue;
    }
    closePush();
    push.push(o);
    skippedLong = false;
  }
  closePush();

  // Across a cut: a shot compared with the shots before it (within 30 s). The same framing joins the setup; the same
  // picture closer or wider is a punch-in or reset made across another shot.
  for (let i = 1; i < shotsRaw.length; i++) {
    const shot = shotsRaw[i] as (typeof shotsRaw)[number];
    if (shot.flat) continue;
    const first = pass.anchors.get(shot.start);
    if (!first) continue;
    for (let j = i - 1; j >= 0; j--) {
      const earlier = shotsRaw[j] as (typeof shotsRaw)[number];
      if (at(shot.start) - at(earlier.end - 1) > 30_000) break;
      if (earlier.flat || groups.find(i) === groups.find(j)) continue;
      const last = pass.anchors.get(earlier.end - 1);
      if (!last) continue;
      let fit = fitter.fit(last, first);
      if (!fit) continue;
      if (isCandidate(fit)) fit = fitter.checkBorder(last, first, fit);
      if (isPunch(fit, CAMERA.across, CAMERA.across.minLn)) {
        groups.join(i, j);
        if (j < i - 1) {
          camera.push({
            kind: fit.lnScale > 0 ? "punch_in" : "reset",
            atMs: round(at(shot.start)),
            endMs: round(at(shot.start)),
            scaleRatio: round(Math.exp(fit.lnScale), 3),
            correlation: round(fit.correlation, 3),
            gainOverTranslation: round(fit.gain, 3),
            via: "across_cut",
          });
        }
        break;
      }
      if (fit.translationCorrelation >= CAMERA.sameFraming && Math.abs(fit.lnScale) < CAMERA.minLn) {
        groups.join(i, j);
        break;
      }
    }
  }
  camera.sort((a, b) => a.atMs - b.atMs);

  // The main setup: the group on screen longest, when it holds a quarter of the video or more.
  const totalMs = Math.max(1, end - at(0));
  const groupMs = new Map<number, number>();
  for (let i = 0; i < shotsRaw.length; i++) {
    const s = shotsRaw[i] as (typeof shotsRaw)[number];
    if (s.flat) continue;
    const g = groups.find(i);
    groupMs.set(g, (groupMs.get(g) ?? 0) + (at(s.end) - at(s.start)));
  }
  let aRollGroup = -1;
  let aRollMs = 0;
  for (const [g, total] of groupMs) {
    if (total > aRollMs) {
      aRollMs = total;
      aRollGroup = g;
    }
  }
  if (aRollMs < totalMs * 0.25) aRollGroup = -1;

  const shots: VideoShot[] = shotsRaw.map((s, i) => ({
    startMs: round(at(s.start)),
    endMs: round(at(s.end)),
    durationMs: round(at(s.end) - at(s.start)),
    signature: encodeSignature(s.vector),
    group: groups.find(i),
    aRoll: !s.flat && groups.find(i) === aRollGroup,
    flat: s.flat,
    meanLuma: round(s.mean, 1),
  }));

  // Flashes: whole frames near black or white.
  const flashes: VideoFlash[] = [];
  for (let k = 0; k < n; k++) {
    const kind = (pass.p98[k] as number) <= 28 ? "black" : (pass.p02[k] as number) >= 227 ? "white" : null;
    if (!kind) continue;
    const last = flashes[flashes.length - 1];
    if (last && last.kind === kind && Math.abs(last.endMs - round(at(k))) < 1) {
      last.endMs = round(at(k + 1));
      last.frames++;
    } else flashes.push({ kind, startMs: round(at(k)), endMs: round(at(k + 1)), frames: 1 });
  }

  // Micro-flashes: a shot (not a flat one) too short to read, between two cuts.
  const microFlashShots: VideoMicroFlash[] = [];
  for (let i = 1; i + 1 < shots.length; i++) {
    const s = shots[i] as VideoShot;
    if (s.flat || s.durationMs >= MICRO_FLASH_MS) continue;
    microFlashShots.push({
      startMs: s.startMs,
      endMs: s.endMs,
      durationMs: s.durationMs,
      hard: s.durationMs < HARD_FLASH_MS,
    });
  }

  // The same picture used again later: outside the main setup, shots of 0.7–6 s whose thumbnails match closely.
  const duplicateShots: VideoDuplicate[] = [];
  const candidates = shots
    .map((s, i) => ({ s, i }))
    .filter(({ s }) => !s.flat && !s.aRoll && s.durationMs >= DUPLICATE_MIN_MS && s.durationMs <= 6000);
  const same = new Groups(shotsRaw.length);
  for (let a = 0; a < candidates.length; a++)
    for (let b = a + 1; b < candidates.length; b++) {
      const x = candidates[a] as (typeof candidates)[number];
      const y = candidates[b] as (typeof candidates)[number];
      if (similarity(vectorOf(x.i), vectorOf(y.i)) >= DUPLICATE_SIMILARITY) same.join(x.i, y.i);
    }
  const byPicture = new Map<number, number[]>();
  for (const { i } of candidates) byPicture.set(same.find(i), [...(byPicture.get(same.find(i)) ?? []), i]);
  for (const members of byPicture.values()) {
    // Apart in time: not one shot cut in two.
    const apart = members.filter(
      (m, idx) =>
        idx === 0 || (shots[m] as VideoShot).startMs - (shots[members[idx - 1] as number] as VideoShot).endMs >= 500,
    );
    if (apart.length < 2) continue;
    let low = 1;
    for (let a = 0; a < members.length; a++)
      for (let b = a + 1; b < members.length; b++)
        low = Math.min(low, similarity(vectorOf(members[a] as number), vectorOf(members[b] as number)));
    duplicateShots.push({
      group: (shots[members[0] as number] as VideoShot).group,
      similarity: round(low, 3),
      uses: members.map((m) => ({ startMs: (shots[m] as VideoShot).startMs, endMs: (shots[m] as VideoShot).endMs })),
    });
  }

  // Freezes: a stall when it starts after the shot had been moving for a while.
  const freezes: VideoFreeze[] = pass.freezes.map((f) => {
    const endMs = f.endMs ?? end;
    const k = Math.max(
      0,
      ms.findIndex((t) => t >= f.startMs - interval / 2),
    );
    const shot = shotOf(k);
    const shotStart = shot >= 0 ? at((shotsRaw[shot] as (typeof shotsRaw)[number]).start) : 0;
    let motion = 0;
    let count = 0;
    // The cut into the shot is no motion of it.
    for (let j = Math.max(1, k - Math.round(fps * 0.5)); j < k; j++) {
      if (at(j) <= shotStart) continue;
      motion += pass.mad[j] as number;
      count++;
    }
    return {
      startMs: round(f.startMs),
      endMs: round(endMs),
      durationMs: round(endMs - f.startMs),
      midShot: f.startMs - shotStart >= 300 && count > 0 && motion / count >= 1,
    };
  });

  const blacks = pass.blacks.map((b) => {
    const endMs = b.endMs ?? end;
    return { startMs: round(b.startMs), endMs: round(endMs), durationMs: round(endMs - b.startMs) };
  });

  // Letterbox or pillarbox: the picture smaller than the frame by more than 4% either way.
  let crop: VideoMeasure["crop"] = null;
  if (pass.crop && pass.crop.w > 0 && pass.crop.h > 0) {
    const { x, y, w, h } = pass.crop;
    if (w < pass.gridWidth * 0.96 || h < pass.gridHeight * 0.96)
      crop = {
        x: round(x / pass.gridWidth, 3),
        y: round(y / pass.gridHeight, 3),
        width: round(w / pass.gridWidth, 3),
        height: round(h / pass.gridHeight, 3),
      };
  }

  const motionBlurEvents = detectMotionBlur(pass, shotsRaw, cutFrames, camera, at, picture.height);
  const letteringEvents = detectLetteringEvents(pass, at);
  const frameByFrame: VideoFrameByFrameInfo = {
    totalFrames: n,
    pairsAnalyzed: Math.max(0, n - 1),
    nativeFpsRational: picture.fpsRational ?? null,
    captionSampleEvery: pass.bandEvery,
    deep: pass.deep,
  };

  return {
    end,
    fps: interval > 0 ? 1000 / interval : fps,
    variable: variable || picture.variable,
    timing,
    frameByFrame,
    cutsMs: cutFrames.map((k) => round(at(k))),
    shots,
    microFlashShots,
    duplicateShots,
    camera,
    flashes,
    blacks,
    freezes,
    crop,
    captionBand: readBands(pass, at),
    letteringEvents,
    motionBlurEvents,
    frameAt: at,
    cutFrames,
    punchFrames,
    deep: pass.deep,
  };
}

const luminance = (y: number) => (y / 255) ** 2.2;
/** WCAG's contrast between white caption text and a background of this luma. */
const whiteOn = (luma: number) => {
  const a = luminance(235);
  const b = luminance(luma);
  return round((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05), 2);
};

const srgbChan = (v: number) => {
  const s = v / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};

const rgbContrast = (r1: number, g1: number, b1: number, r2: number, g2: number, b2: number) => {
  const l1 = 0.2126 * srgbChan(r1) + 0.7152 * srgbChan(g1) + 0.0722 * srgbChan(b1);
  const l2 = 0.2126 * srgbChan(r2) + 0.7152 * srgbChan(g2) + 0.0722 * srgbChan(b2);
  return round((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05), 2);
};

function readBands(pass: FramePass, at: (k: number) => number): VideoCaptionBand | null {
  const samples = pass.bands;
  if (samples.length === 0) return null;
  const median = (values: number[]) => {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted.length ? (sorted[sorted.length >> 1] as number) : 0;
  };
  const stats = (pick: (s: BandSample) => BandMeasure): VideoBandStats => ({
    medianLuma: median(samples.map((s) => pick(s).median)),
    p90Luma: median(samples.map((s) => pick(s).p90)),
    brightBgFrac: round(median(samples.map((s) => pick(s).bright)), 3),
    textFrac: round(samples.filter((s) => pick(s).line >= TEXT_LINE).length / samples.length, 3),
  });
  const step = samples.length > 1 ? at((samples[1] as BandSample).frame) - at((samples[0] as BandSample).frame) : 125;
  const spansOf = (flag: (s: BandSample) => boolean, minMs: number) => {
    const out: Array<{ startMs: number; endMs: number; picked: BandSample[] }> = [];
    for (const s of samples) {
      if (!flag(s)) continue;
      const t = at(s.frame);
      const last = out[out.length - 1];
      if (last && t - last.endMs <= step * 2.5) {
        last.endMs = t + step;
        last.picked.push(s);
      } else out.push({ startMs: t, endMs: t + step, picked: [s] });
    }
    return out.filter((span) => span.endMs - span.startMs >= minMs);
  };
  const lowContrast = spansOf(
    (s) => (s.band.line >= TEXT_LINE && s.band.faintLine >= FAINT_LINE) || s.band.ultraFaintLine >= ULTRA_FAINT_LINE,
    LOW_CONTRAST_MS,
  ).map((span) => {
    const backgrounds = span.picked
      .map((s) =>
        s.band.line >= TEXT_LINE && s.band.faintLine >= FAINT_LINE
          ? s.band.faintBackground
          : s.band.ultraFaintBackground,
      )
      .filter((b) => b > 0);
    const background = median(backgrounds);
    return {
      startMs: round(span.startMs),
      endMs: round(span.endMs),
      backgroundLuma: background,
      contrastRatio: whiteOn(background),
    };
  });
  // Words that stand out (not a texture's glints) in the top 14% or the bottom 22%, where the apps' buttons and names
  // cover them.
  const unsafeText = [
    ...spansOf((s) => s.top.strongLine >= TEXT_LINE, UNSAFE_TEXT_MS).map((span) => ({
      startMs: round(span.startMs),
      endMs: round(span.endMs),
      band: "top" as const,
    })),
    ...spansOf((s) => s.bottom.strongLine >= TEXT_LINE, UNSAFE_TEXT_MS).map((span) => ({
      startMs: round(span.startMs),
      endMs: round(span.endMs),
      band: "bottom" as const,
    })),
  ].sort((a, b) => a.startMs - b.startMs);
  return {
    band: stats((s) => s.band),
    top: stats((s) => s.top),
    bottom: stats((s) => s.bottom),
    lowContrast,
    unsafeText,
  };
}

const COLOR_BAND_FPS = 4;
const COLOR_BAND_WIDTH = 360;
const COLOR_STEP_MS = 1000 / COLOR_BAND_FPS;

interface ColorBandPassResult {
  hasGlyphs: boolean;
  lowContrast: VideoCaptionBand["lowContrast"];
  unsafeText: VideoCaptionBand["unsafeText"];
  faintWhite: CaptionSignal[];
}

interface ColorCluster {
  c0: number;
  c1: number;
  r0: number;
  r1: number;
  px: number;
  pts: number[];
}

function stableClusters(
  mask: Uint8Array,
  prevMask: Uint8Array | null,
  w: number,
  h: number,
  opts: { minSr: number; minPxFrac: number; minDensity: number },
): ColorCluster[] {
  const colHit = new Uint8Array(w);
  for (let y = 0; y < h; y++) {
    const off = y * w;
    for (let x = 2; x < w - 2; x++) if (mask[off + x]) colHit[x] = 1;
  }
  const minPx = Math.ceil(w * opts.minPxFrac);
  const out: ColorCluster[] = [];
  let x = 2;
  while (x < w - 2) {
    if (!colHit[x]) {
      x++;
      continue;
    }
    const c0 = x;
    let c1 = x;
    let cGap = 0;
    x++;
    while (x < w - 2) {
      if (colHit[x]) {
        c1 = x;
        cGap = 0;
      } else {
        cGap++;
        if (cGap > CLUSTER_COL_GAP) break;
      }
      x++;
    }
    // Split vertically separated elements within the same horizontal span so unrelated top/bottom items never merge.
    let y = 0;
    while (y < h) {
      let rowStart = -1;
      for (; y < h; y++) {
        const off = y * w;
        let hit = false;
        for (let cx = c0; cx <= c1; cx++) {
          if (mask[off + cx]) {
            hit = true;
            break;
          }
        }
        if (hit) {
          rowStart = y;
          break;
        }
      }
      if (rowStart < 0) break;
      let r1 = rowStart;
      let rGap = 0;
      y++;
      while (y < h) {
        const off = y * w;
        let hit = false;
        for (let cx = c0; cx <= c1; cx++) {
          if (mask[off + cx]) {
            hit = true;
            break;
          }
        }
        if (hit) {
          r1 = y;
          rGap = 0;
        } else {
          rGap++;
          if (rGap > 4) break;
        }
        y++;
      }
      if (!prevMask) continue;
      let sr = 0;
      let stemRows3 = 0;
      let totalRuns = 0;
      let prevRuns = 0;
      let runChanges = 0;
      const pts: number[] = [];
      let stable = 0;
      for (let ry = rowStart; ry <= r1; ry++) {
        const off = ry * w;
        let rowHas = false;
        let runs = 0;
        let inRun = false;
        for (let cx = c0; cx <= c1; cx++) {
          const idx = off + cx;
          if (!mask[idx]) {
            inRun = false;
            continue;
          }
          pts.push(idx);
          rowHas = true;
          if (!inRun) runs++;
          inRun = true;
          let matched = false;
          for (let dy = -1; dy <= 1 && !matched; dy++) {
            const ny = ry + dy;
            if (ny < 0 || ny >= h) continue;
            const nOff = ny * w;
            for (let dx = -1; dx <= 1; dx++) {
              const nx = cx + dx;
              if (nx >= 0 && nx < w && prevMask[nOff + nx]) {
                matched = true;
                break;
              }
            }
          }
          if (matched) stable++;
        }
        if (rowHas) {
          sr++;
          totalRuns += runs;
          if (prevRuns && runs !== prevRuns) runChanges++;
          prevRuns = runs;
          if (runs >= STEM_RUNS_PER_ROW) stemRows3++;
        }
      }
      const px = pts.length;
      const xw = c1 - c0 + 1;
      const yh = r1 - rowStart + 1;
      const fill = px / Math.max(1, xw * yh);
      if (
        // A word has a horizontal extent, some variation between rows, and room on both sides to
        // distinguish it from a cropped detail at the frame edge. Parallel bars alone also have stems.
        xw >= 1.8 * yh &&
        runChanges >= 2 &&
        c0 >= 4 &&
        c1 < w - 4 &&
        sr >= opts.minSr &&
        px >= minPx &&
        px / xw >= opts.minDensity &&
        stable / px >= 0.65 &&
        stemRows3 >= 4 &&
        stemRows3 / sr >= 0.5 &&
        totalRuns / sr >= 2.8 &&
        fill >= 0.11 &&
        sr / yh >= 0.75
      ) {
        out.push({ c0, c1, r0: rowStart, r1, px, pts });
      }
    }
  }
  return out;
}

function detectChromaInSlice(
  rgb: Uint8Array,
  yOffset: number,
  w: number,
  h: number,
  isBand: boolean,
  prevMask: Uint8Array | null,
  scratch: { mask: Uint8Array; stamp: Uint32Array; stampId: number },
): { hasCluster: boolean; lowContrast: { backgroundLuma: number; contrastRatio: number } | null } {
  const { mask, stamp } = scratch;
  const n = w * h;
  mask.fill(0, 0, n);
  const baseByte = yOffset * w * 3;
  const chromaMap = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const p = baseByte + i * 3;
    const r = rgb[p] as number;
    const g = rgb[p + 1] as number;
    const b = rgb[p + 2] as number;
    chromaMap[i] = Math.max(r, g, b) - Math.min(r, g, b);
  }
  const bgC = opening(chromaMap, w, h, 3);
  for (let y = 0; y < h; y++) {
    const rowOff = y * w;
    for (let x = 2; x < w - 2; x++) {
      const i = rowOff + x;
      const chroma = chromaMap[i] as number;
      if (chroma < 55 || chroma - (bgC[i] as number) < 35) continue;
      const p = baseByte + i * 3;
      const r = rgb[p] as number;
      const g = rgb[p + 1] as number;
      const b = rgb[p + 2] as number;
      const pL = p - 6;
      const pR = p + 6;
      const lLeft =
        Math.abs(r - (rgb[pL] as number)) +
        Math.abs(g - (rgb[pL + 1] as number)) +
        Math.abs(b - (rgb[pL + 2] as number));
      const lRight =
        Math.abs(r - (rgb[pR] as number)) +
        Math.abs(g - (rgb[pR + 1] as number)) +
        Math.abs(b - (rgb[pR + 2] as number));
      if (Math.min(lLeft, lRight) >= 45) mask[i] = 1;
    }
  }
  const clusters = stableClusters(
    mask.subarray(0, n),
    prevMask,
    w,
    h,
    isBand ? { minSr: 5, minPxFrac: 0.12, minDensity: 1.3 } : { minSr: 6, minPxFrac: 0.14, minDensity: 1.5 },
  );
  let hasCluster = false;
  let worst: { backgroundLuma: number; contrastRatio: number } | null = null;
  const hc = new Uint32Array(256);
  const hr = new Uint32Array(256);
  const hg = new Uint32Array(256);
  const hb = new Uint32Array(256);
  const bgrH = new Uint32Array(256);
  const bggH = new Uint32Array(256);
  const bgbH = new Uint32Array(256);
  for (const cl of clusters) {
    let bgNeu = 0;
    let bgTot = 0;
    const bx0 = Math.max(0, cl.c0 - 3);
    const bx1 = Math.min(w - 1, cl.c1 + 3);
    const by0 = Math.max(0, cl.r0 - 3);
    const by1 = Math.min(h - 1, cl.r1 + 3);
    for (let ry = by0; ry <= by1; ry++) {
      const rOff = ry * w;
      for (let cx = bx0; cx <= bx1; cx++) {
        bgTot++;
        if ((chromaMap[rOff + cx] as number) < 50) bgNeu++;
      }
    }
    if (bgNeu / Math.max(1, bgTot) < 0.45) continue;
    hc.fill(0);
    for (const idx of cl.pts) {
      const c = chromaMap[idx] as number;
      hc[c] = (hc[c] as number) + 1;
    }
    const medC = histogramPercentile(hc, cl.px, 0.5);
    const corePts = cl.pts.filter((idx) => (chromaMap[idx] as number) >= medC);
    if (corePts.length === 0) continue;
    hr.fill(0);
    hg.fill(0);
    hb.fill(0);
    for (const idx of corePts) {
      const p = baseByte + idx * 3;
      const r = rgb[p] as number;
      const g = rgb[p + 1] as number;
      const b = rgb[p + 2] as number;
      hr[r] = (hr[r] as number) + 1;
      hg[g] = (hg[g] as number) + 1;
      hb[b] = (hb[b] as number) + 1;
    }
    const mr = histogramPercentile(hr, corePts.length, 0.5);
    const mg = histogramPercentile(hg, corePts.length, 0.5);
    const mb = histogramPercentile(hb, corePts.length, 0.5);
    const mMn = Math.min(mr, mg, mb);
    const clChroma = Math.max(mr, mg, mb) - mMn;
    if (clChroma < 55) continue;
    let uniform = 0;
    for (const idx of corePts) {
      const p = baseByte + idx * 3;
      if (
        Math.abs((rgb[p] as number) - mr) +
          Math.abs((rgb[p + 1] as number) - mg) +
          Math.abs((rgb[p + 2] as number) - mb) <=
        75
      )
        uniform++;
    }
    if (uniform / corePts.length < 0.65) continue;
    let hueU = 0;
    const hrN = (mr - mMn) / clChroma;
    const hgN = (mg - mMn) / clChroma;
    const hbN = (mb - mMn) / clChroma;
    for (const idx of cl.pts) {
      const p = baseByte + idx * 3;
      const r = rgb[p] as number;
      const g = rgb[p + 1] as number;
      const b = rgb[p + 2] as number;
      const mn = Math.min(r, g, b);
      const cc = Math.max(1, chromaMap[idx] as number);
      if (Math.abs((r - mn) / cc - hrN) + Math.abs((g - mn) / cc - hgN) + Math.abs((b - mn) / cc - hbN) <= 0.25) hueU++;
    }
    if (hueU / cl.px < 0.85) continue;

    scratch.stampId++;
    const sid = scratch.stampId;
    bgrH.fill(0);
    bggH.fill(0);
    bgbH.fill(0);
    let bgCount = 0;
    for (const idx of cl.pts) {
      const cy = Math.floor(idx / w);
      const cx = idx - cy * w;
      const yMin = Math.max(0, cy - 9);
      const yMax = Math.min(h - 1, cy + 9);
      const xMin = Math.max(0, cx - 9);
      const xMax = Math.min(w - 1, cx + 9);
      for (let ny = yMin; ny <= yMax; ny++) {
        const dy = Math.abs(ny - cy);
        const nRow = ny * w;
        for (let nx = xMin; nx <= xMax; nx++) {
          if (dy < 4 && Math.abs(nx - cx) < 4) continue;
          const ni = nRow + nx;
          if (mask[ni] || stamp[ni] === sid) continue;
          stamp[ni] = sid;
          if ((chromaMap[ni] as number) >= 50) continue;
          const np = baseByte + ni * 3;
          const br = rgb[np] as number;
          const bg = rgb[np + 1] as number;
          const bb = rgb[np + 2] as number;
          bgrH[br] = (bgrH[br] as number) + 1;
          bggH[bg] = (bggH[bg] as number) + 1;
          bgbH[bb] = (bgbH[bb] as number) + 1;
          bgCount++;
        }
      }
    }
    if (bgCount < Math.max(16, Math.floor(cl.px * 0.1))) continue;
    const bgr = histogramPercentile(bgrH, bgCount, 0.5);
    const bgg = histogramPercentile(bggH, bgCount, 0.5);
    const bgb = histogramPercentile(bgbH, bgCount, 0.5);
    const bgChroma = Math.max(bgr, bgg, bgb) - Math.min(bgr, bgg, bgb);
    if (clChroma - bgChroma < 40) continue;
    hasCluster = true;
    const ratio = rgbContrast(mr, mg, mb, bgr, bgg, bgb);
    const limit = cl.r1 - cl.r0 + 1 >= 10 ? 3.0 : 3.5;
    if (ratio < limit && (!worst || ratio < worst.contrastRatio)) {
      worst = { backgroundLuma: round(0.299 * bgr + 0.587 * bgg + 0.114 * bgb), contrastRatio: ratio };
    }
  }
  return { hasCluster, lowContrast: worst };
}

function detectWhiteInSlice(
  rgb: Uint8Array,
  luma: Uint8Array,
  yOffset: number,
  w: number,
  h: number,
  prevMask: Uint8Array | null,
  mask: Uint8Array,
  faint: boolean,
): boolean {
  const n = w * h;
  const subLuma = luma.subarray(yOffset * w, (yOffset + h) * w);
  const bg = opening(subLuma, w, h, 3);
  mask.fill(0, 0, n);
  const baseByte = yOffset * w * 3;
  for (let y = 0; y < h; y++) {
    const rowOff = y * w;
    for (let x = 2; x < w - 2; x++) {
      const i = rowOff + x;
      const v = subLuma[i] as number;
      if (v < CAPTION_WHITE) continue;
      const across = v - Math.max(subLuma[i - 2] as number, subLuma[i + 2] as number);
      const under = bg[i] as number;
      if (faint) {
        if (across < 3 || under < LIGHT_BACKGROUND || v - under >= READS_ABOVE) continue;
      } else if (across < 15 || v - under < READS_ABOVE) continue;
      const p = baseByte + i * 3;
      const r = rgb[p] as number;
      const g = rgb[p + 1] as number;
      const b = rgb[p + 2] as number;
      if (Math.max(r, g, b) - Math.min(r, g, b) <= 55) mask[i] = 1;
    }
  }
  return stableClusters(mask.subarray(0, n), prevMask, w, h, { minSr: 6, minPxFrac: 0.14, minDensity: 1.5 }).length > 0;
}

async function colorBandPass(
  ffmpeg: string,
  file: string,
  picture: ProbedPicture,
  maxSeconds: number,
  stop: AbortSignal,
): Promise<ColorBandPassResult | null> {
  const w = COLOR_BAND_WIDTH;
  const h = Math.max(8, Math.round((w * picture.height) / Math.max(1, picture.width) / 2) * 2);
  const proc = launch(
    [
      ffmpeg,
      "-hide_banner",
      "-nostdin",
      "-nostats",
      "-loglevel",
      "error",
      "-threads",
      "1",
      "-filter_complex_threads",
      "1",
      "-t",
      String(maxSeconds),
      ...inputArgs(file),
      "-map",
      `0:${picture.index}`,
      "-vf",
      `fps=${COLOR_BAND_FPS},scale=${w}:${h}:flags=bicubic`,
      "-pix_fmt",
      "rgb24",
      "-f",
      "rawvideo",
      "pipe:1",
    ],
    stop,
  );
  const frameBytes = w * h * 3;
  const frame = new Uint8Array(frameBytes);
  const luma = new Uint8Array(w * h);
  const topH = Math.max(1, Math.round(h * 0.14));
  const bandY0 = Math.round(h * 0.6);
  const bandH = Math.max(1, Math.round(h * 0.8) - bandY0);
  const botY0 = Math.min(h - 1, Math.round(h * 0.78));
  const botH = h - botY0;
  const maxSlice = Math.max(topH, bandH, botH);
  const scratchChroma = {
    mask: new Uint8Array(w * maxSlice),
    stamp: new Uint32Array(w * maxSlice),
    stampId: 0,
  };
  const whiteMask = new Uint8Array(w * maxSlice);
  let prevTopWhite: Uint8Array | null = null;
  let prevBright: Uint8Array | null = null;
  let prevBandWhite: Uint8Array | null = null;
  let prevBotWhite: Uint8Array | null = null;
  let prevTopChroma: Uint8Array | null = null;
  let prevBandChroma: Uint8Array | null = null;
  let prevBotChroma: Uint8Array | null = null;
  const topWhiteBuf = new Uint8Array(w * topH);
  const brightBuf = new Uint8Array(w * bandH);
  const bandWhiteBuf = new Uint8Array(w * bandH);
  const botWhiteBuf = new Uint8Array(w * botH);
  const topChromaBuf = new Uint8Array(w * topH);
  const bandChromaBuf = new Uint8Array(w * bandH);
  const botChromaBuf = new Uint8Array(w * botH);

  const topHits: number[] = [];
  const botHits: number[] = [];
  const middleHits: number[] = [];
  const faintWhiteHits: number[] = [];
  const bandLowHits: Array<{ frame: number; backgroundLuma: number; contrastRatio: number }> = [];

  let filled = 0;
  let frameIndex = 0;
  const onFrame = () => {
    const k = frameIndex++;
    for (let i = 0, p = 0; i < w * h; i++, p += 3) {
      luma[i] = Math.round(
        0.299 * (frame[p] as number) + 0.587 * (frame[p + 1] as number) + 0.114 * (frame[p + 2] as number),
      );
    }
    const topW = detectWhiteInSlice(frame, luma, 0, w, topH, prevTopWhite, whiteMask, false);
    topWhiteBuf.set(whiteMask.subarray(0, w * topH));
    prevTopWhite = topWhiteBuf;

    const topC = detectChromaInSlice(frame, 0, w, topH, false, prevTopChroma, scratchChroma);
    topChromaBuf.set(scratchChroma.mask.subarray(0, w * topH));
    prevTopChroma = topChromaBuf;
    if (topW || topC.hasCluster) topHits.push(k);

    const botW = detectWhiteInSlice(frame, luma, botY0, w, botH, prevBotWhite, whiteMask, false);
    botWhiteBuf.set(whiteMask.subarray(0, w * botH));
    prevBotWhite = botWhiteBuf;

    const botC = detectChromaInSlice(frame, botY0, w, botH, false, prevBotChroma, scratchChroma);
    botChromaBuf.set(scratchChroma.mask.subarray(0, w * botH));
    prevBotChroma = botChromaBuf;
    if (botW || botC.hasCluster) botHits.push(k);

    const bright = detectWhiteInSlice(frame, luma, bandY0, w, bandH, prevBright, whiteMask, false);
    brightBuf.set(whiteMask.subarray(0, w * bandH));
    prevBright = brightBuf;
    const bandW = detectWhiteInSlice(frame, luma, bandY0, w, bandH, prevBandWhite, whiteMask, true);
    bandWhiteBuf.set(whiteMask.subarray(0, w * bandH));
    prevBandWhite = bandWhiteBuf;
    if (bandW) faintWhiteHits.push(k);

    const bandC = detectChromaInSlice(frame, bandY0, w, bandH, true, prevBandChroma, scratchChroma);
    bandChromaBuf.set(scratchChroma.mask.subarray(0, w * bandH));
    prevBandChroma = bandChromaBuf;
    if (bright || bandW || bandC.hasCluster) middleHits.push(k);
    if (bandC.lowContrast) bandLowHits.push({ frame: k, ...bandC.lowContrast });
  };

  const readFrames = async () => {
    for await (const chunk of proc.stdout) {
      let offset = 0;
      while (offset < chunk.byteLength) {
        const take = Math.min(frameBytes - filled, chunk.byteLength - offset);
        frame.set(chunk.subarray(offset, offset + take), filled);
        filled += take;
        offset += take;
        if (filled === frameBytes) {
          onFrame();
          filled = 0;
        }
      }
    }
  };
  const [, , code] = await Promise.all([readFrames(), readCapped(proc.stderr, ERROR_TAIL), proc.exited]);
  if (code !== 0 || frameIndex === 0 || stop.aborted) return null;

  const toSpans = <T extends { frame: number }>(items: T[]) => {
    const out: Array<{ first: number; last: number; picked: T[] }> = [];
    for (const item of items) {
      const prev = out[out.length - 1];
      if (prev && item.frame - prev.last <= 2) {
        prev.last = item.frame;
        prev.picked.push(item);
      } else {
        out.push({ first: item.frame, last: item.frame, picked: [item] });
      }
    }
    return out.filter((s) => s.picked.length >= 2);
  };

  const median = (vals: number[]) => {
    const s = [...vals].sort((a, b) => a - b);
    return s.length ? (s[s.length >> 1] as number) : 0;
  };

  const spans = (hits: number[]) =>
    toSpans(hits.map((frame) => ({ frame }))).map((s) => ({
      startMs: round(Math.max(0, s.first - 1) * COLOR_STEP_MS),
      endMs: round((s.last + 1) * COLOR_STEP_MS),
    }));
  return {
    hasGlyphs: spans(middleHits).length > 0,
    faintWhite: spans(faintWhiteHits),
    lowContrast: toSpans(bandLowHits).map((s) => ({
      startMs: round(Math.max(0, s.first - 1) * COLOR_STEP_MS),
      endMs: round((s.last + 1) * COLOR_STEP_MS),
      glyphs: true,
      backgroundLuma: median(s.picked.map((p) => p.backgroundLuma)),
      contrastRatio: round(median(s.picked.map((p) => p.contrastRatio)), 2),
    })),
    unsafeText: [
      ...spans(topHits).map((s) => ({ ...s, band: "top" as const, glyphs: true })),
      ...spans(botHits).map((s) => ({ ...s, band: "bottom" as const, glyphs: true })),
    ].sort((a, b) => a.startMs - b.startMs),
  };
}

function mergeColorCaptionBand(
  base: VideoCaptionBand | null,
  color: ColorBandPassResult | null,
): VideoCaptionBand | null {
  if (!base) return null;
  if (!color) return base;
  const lowContrast = base.lowContrast.map((span) =>
    color.faintWhite.some((s) => Math.min(s.endMs, span.endMs) - Math.max(s.startMs, span.startMs) >= COLOR_STEP_MS)
      ? { ...span, glyphs: true }
      : span,
  );
  for (const c of color.lowContrast) {
    const overlap = lowContrast.find((b) => b.startMs < c.endMs && b.endMs > c.startMs);
    if (overlap) {
      overlap.glyphs = true;
      overlap.startMs = Math.min(overlap.startMs, c.startMs);
      overlap.endMs = Math.max(overlap.endMs, c.endMs);
      if (c.contrastRatio < overlap.contrastRatio) {
        overlap.contrastRatio = c.contrastRatio;
        overlap.backgroundLuma = c.backgroundLuma;
      }
    } else {
      lowContrast.push(c);
    }
  }
  const unsafeText = [...base.unsafeText];
  for (const u of color.unsafeText) {
    const overlap = unsafeText.find((b) => b.band === u.band && b.startMs < u.endMs && b.endMs > u.startMs);
    if (overlap) {
      overlap.glyphs = true;
      overlap.startMs = Math.min(overlap.startMs, u.startMs);
      overlap.endMs = Math.max(overlap.endMs, u.endMs);
    } else {
      unsafeText.push(u);
    }
  }
  return {
    ...base,
    hasGlyphs: color.hasGlyphs,
    lowContrast: lowContrast.sort((a, b) => a.startMs - b.startMs),
    unsafeText: unsafeText.sort((a, b) => a.startMs - b.startMs),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The sound pass

/** EBU R128's summary as ffmpeg prints it at the end of `ebur128`. */
export function parseLoudnessSummary(text: string): {
  integratedLufs: number | null;
  loudnessRangeLu: number | null;
  truePeakDbtp: number | null;
} {
  const summary = text.slice(Math.max(0, text.lastIndexOf("Summary:")));
  const value = (re: RegExp) => {
    const m = re.exec(summary);
    if (!m) return null;
    if (/^-inf/i.test(m[1] as string)) return Number.NEGATIVE_INFINITY;
    const n = Number(m[1]);
    return Number.isFinite(n) ? n : null;
  };
  const peak = value(/Peak:\s*(-?inf|-?[\d.]+)\s*dBFS/i);
  return {
    integratedLufs: value(/I:\s*(-?inf|-?[\d.]+)\s*LUFS/i),
    loudnessRangeLu: value(/LRA:\s*(-?inf|-?[\d.]+)\s*LU\b/i),
    truePeakDbtp: peak,
  };
}

/** What the decoder writes for the floor: 8 kHz mono, 16 bits. */
const FLOOR_RATE = 8000;
/** Windows the floor is read in: 50 ms. */
const FLOOR_WINDOW = FLOOR_RATE / 20;

async function soundPass(
  ffmpeg: string,
  file: string,
  audio: ProbedAudio,
  maxSeconds: number,
  stop: AbortSignal,
): Promise<{ measure: VideoAudioMeasure; complete: boolean } | null> {
  const graph = [
    `[0:${audio.index}]asplit=2[m][p]`,
    "[m]ebur128=peak=true:metadata=1,silencedetect=n=-40dB:d=0.08,anullsink",
    `[p]aresample=${FLOOR_RATE},aformat=sample_fmts=s16:channel_layouts=mono[pcm]`,
  ].join(";");
  const proc = launch(
    [
      ffmpeg,
      "-hide_banner",
      "-nostdin",
      "-nostats",
      "-loglevel",
      "info",
      "-threads",
      "1",
      "-filter_complex_threads",
      "1",
      "-t",
      String(maxSeconds),
      ...inputArgs(file),
      "-filter_complex",
      graph,
      "-map",
      "[pcm]",
      "-f",
      "s16le",
      "pipe:1",
    ],
    stop,
  );
  const silences: Array<{ startMs: number; endMs: number }> = [];
  let summary = "";
  let inSummary = false;
  const onLine = (line: string) => {
    if (line.includes("silence_start:")) {
      const m = /silence_start:\s*(-?[\d.]+)/.exec(line);
      if (m && silences.length < 2000) silences.push({ startMs: Math.max(0, Number(m[1]) * 1000), endMs: -1 });
    } else if (line.includes("silence_end:")) {
      const m = /silence_end:\s*(-?[\d.]+)/.exec(line);
      const open = lastOpen(silences, (s) => s.endMs < 0);
      if (m && open) open.endMs = Number(m[1]) * 1000;
    } else if (line.includes("Summary:")) {
      inSummary = true;
      summary = line;
    } else if (inSummary && summary.length < 4096) summary += `\n${line}`;
  };
  const levels: number[] = [];
  let samples = 0;
  let windowSquares = 0;
  let windowCount = 0;
  let carry: number | null = null;
  const readPcm = async () => {
    for await (const chunk of proc.stdout) {
      let offset = 0;
      if (carry !== null && chunk.byteLength > 0) {
        const v = ((((chunk[0] as number) << 8) | carry) << 16) >> 16;
        windowSquares += v * v;
        windowCount++;
        samples++;
        carry = null;
        offset = 1;
      }
      const view = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      for (; offset + 1 < chunk.byteLength; offset += 2) {
        const v = view.getInt16(offset, true);
        windowSquares += v * v;
        windowCount++;
        samples++;
        if (windowCount === FLOOR_WINDOW) {
          levels.push(windowSquares > 0 ? 10 * Math.log10(windowSquares / FLOOR_WINDOW / 32768 ** 2) : -120);
          windowSquares = 0;
          windowCount = 0;
        }
      }
      if (offset < chunk.byteLength) carry = chunk[offset] as number;
    }
  };
  const [, , code] = await Promise.all([readPcm(), eachLine(proc.stderr, onLine), proc.exited]);
  if (samples === 0) return null;
  const loudness = parseLoudnessSummary(summary);
  for (const s of silences) if (s.endMs < 0) s.endMs = (samples / FLOOR_RATE) * 1000;
  // The floor: the quiet tenth of the windows that hold any sound at all (digital silence says nothing of the room).
  const heard = levels.filter((l) => l > -90).sort((a, b) => a - b);
  const pick = (q: number) =>
    heard.length ? (heard[Math.min(heard.length - 1, Math.floor(q * heard.length))] as number) : null;
  const floor = pick(0.1);
  const speech = pick(0.9);
  const finite = (v: number | null) => (v === null || !Number.isFinite(v) ? null : round(v, 1));
  const integrated = finite(loudness.integratedLufs);
  return {
    complete: code === 0 && !stop.aborted,
    measure: {
      codec: audio.codec,
      channels: audio.channels,
      sampleRate: audio.sampleRate,
      durationMs: round((samples / FLOOR_RATE) * 1000),
      integratedLufs: integrated,
      loudnessRangeLu: finite(loudness.loudnessRangeLu),
      truePeakDbtp: finite(loudness.truePeakDbtp),
      silentTrack:
        (integrated !== null && integrated <= -65) ||
        loudness.truePeakDbtp === Number.NEGATIVE_INFINITY ||
        heard.length === 0,
      silences: silences.map((s) => ({ startMs: round(s.startMs), endMs: round(s.endMs) })),
      noiseFloorDb: finite(floor),
      speechLevelDb: finite(speech),
      snrDb: floor !== null && speech !== null ? round(speech - floor, 1) : null,
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Evidence: contact sheets

/** One sheet: for each entry, `frames` frames from `seekMs`, drawn in a grid of `columns`, each with its time. */
async function sheet(
  ffmpeg: string,
  file: string,
  pictureIndex: number,
  entries: Array<{ seekMs: number; frames: number; startFrame?: number }>,
  columns: number,
  thumb: { width: number; height: number },
  stop: AbortSignal,
  labels: boolean,
): Promise<Uint8Array | null> {
  const inputs: string[] = [];
  const chains: string[] = [];
  let tiles = 0;
  entries.forEach((e, i) => {
    const seek = Math.max(0, e.seekMs) / 1000;
    inputs.push("-ss", seek.toFixed(3), "-t", String(Math.max(0.8, e.frames * 0.2)), ...inputArgs(file));
    const frameTag = e.startFrame !== undefined ? `f%{eif\\:${e.startFrame}+n\\:d} ` : "";
    const text = labels
      ? `,drawtext=text='${frameTag}%{pts\\:hms\\:${seek.toFixed(3)}}':x=6:y=6:fontsize=${Math.max(12, Math.round(thumb.width / 11))}:fontcolor=white:box=1:boxcolor=black@0.65:boxborderw=4`
      : "";
    chains.push(`[${i}:${pictureIndex}]trim=end_frame=${e.frames},scale=${thumb.width}:${thumb.height}${text}[v${i}]`);
    tiles += e.frames;
  });
  const rows = Math.ceil(tiles / columns);
  const graph = `${chains.join(";")};${entries.map((_, i) => `[v${i}]`).join("")}concat=n=${entries.length}:v=1:a=0,tile=${columns}x${rows}:margin=4:padding=4:color=black[out]`;
  const proc = launch(
    [
      ffmpeg,
      "-hide_banner",
      "-nostdin",
      "-nostats",
      "-loglevel",
      "error",
      "-threads",
      "2",
      ...inputs,
      "-filter_complex",
      graph,
      "-map",
      "[out]",
      "-frames:v",
      "1",
      "-c:v",
      "mjpeg",
      "-q:v",
      "5",
      "-f",
      "image2pipe",
      "pipe:1",
    ],
    stop,
  );
  const [bytes, , code] = await Promise.all([
    readCapped(proc.stdout, 8 * 1024 * 1024),
    readCapped(proc.stderr, ERROR_TAIL),
    proc.exited,
  ]);
  return code === 0 && bytes.byteLength > 0 ? bytes : null;
}

/** Where a measure's evidence was drawn: enough to draw it again without measuring (`createFfmpegVideoEvidence`). */
export interface VideoEvidenceMarks {
  /** The moments shown with the frame before and after each (cuts, the camera's changes), at most `EVIDENCE_CUTS`. */
  atMs: number[];
  durationMs: number;
  fps: number;
  frames?: number;
  deep?: boolean;
  stripAtMs?: number[];
}

/** Priority timestamps for native-FPS 8-frame strips in `deep` mode. */
function stripMoments(m: Pick<VideoMeasure, "motionBlurEvents" | "letteringEvents" | "camera" | "cutsMs">): number[] {
  const wanted: number[] = [];
  const add = (ms: number) => {
    if (ms >= 0 && wanted.length < STRIP_EVENTS_MAX && wanted.every((w) => Math.abs(w - ms) >= 250)) {
      wanted.push(round(ms));
    }
  };
  for (const b of m.motionBlurEvents ?? []) add(b.peakMs);
  for (const l of m.letteringEvents ?? []) add(l.startMs);
  for (const c of m.camera) add(c.atMs);
  if (m.cutsMs.length > 0 && wanted.length < STRIP_EVENTS_MAX) {
    const room = STRIP_EVENTS_MAX - wanted.length;
    for (let i = 0; i < room; i++) {
      add(m.cutsMs[Math.floor(((i + 0.5) * m.cutsMs.length) / room)] as number);
    }
  }
  return wanted.sort((a, b) => a - b);
}

/**
 * The moments the evidence shows: either side of a flash, the camera's changes, reused shots, then the other cuts,
 * spread over the video.
 */
function evidenceMoments(m: Pick<VideoMeasure, "microFlashShots" | "camera" | "duplicateShots" | "cutsMs">): number[] {
  const wanted: number[] = [];
  const add = (ms: number) => {
    if (ms > 0 && !wanted.includes(ms) && wanted.length < EVIDENCE_CUTS) wanted.push(ms);
  };
  for (const f of m.microFlashShots) {
    add(f.startMs);
    add(f.endMs);
  }
  for (const c of m.camera) if (c.kind === "punch_in" || c.kind === "reset") add(c.atMs);
  for (const d of m.duplicateShots) for (const u of d.uses) add(u.startMs);
  const rest = m.cutsMs.filter((t) => !wanted.includes(t));
  const room = EVIDENCE_CUTS - wanted.length;
  if (rest.length <= room) for (const t of rest) add(t);
  else for (let i = 0; i < room; i++) add(rest[Math.floor(((i + 0.5) * rest.length) / room)] as number);
  return wanted.sort((a, b) => a - b);
}

/** The moments a measure's evidence shows, kept to draw it again later; null without a picture measured. */
export function videoEvidenceMarks(measure: VideoMeasure): VideoEvidenceMarks | null {
  const picture = measure.picture;
  if (!picture || picture.frames === 0 || !(picture.fps > 0)) return null;
  const base: VideoEvidenceMarks = {
    atMs: evidenceMoments(measure),
    durationMs: picture.durationMs,
    fps: round(picture.fps, 3),
    frames: picture.frames,
  };
  if (measure.frameByFrame?.deep) {
    base.deep = true;
    base.stripAtMs = stripMoments(measure);
  }
  return base;
}

/** The sheets: cuts/events (before, at, after), optional native-FPS frame strips in `deep` mode, then overview. */
async function drawEvidence(
  ffmpeg: string,
  file: string,
  picture: Pick<ProbedPicture, "index" | "width" | "height">,
  cuts: Array<{ seekMs: number; atMs: number[] }>,
  overview: Array<{ seekMs: number; atMs: number }>,
  stop: AbortSignal,
  strips: Array<{ seekMs: number; frames: number; startFrame?: number; atMs: number[] }> = [],
): Promise<VideoEvidenceSheet[]> {
  const portrait = picture.height > picture.width;
  const thumbWidth = portrait ? 180 : 320;
  const thumb = {
    width: thumbWidth,
    height: Math.max(8, Math.round((thumbWidth * picture.height) / Math.max(1, picture.width) / 2) * 2),
  };
  const draw = async (
    entries: Array<{ seekMs: number; frames: number; startFrame?: number }>,
    columns: number,
    size = thumb,
  ) =>
    (await sheet(ffmpeg, file, picture.index, entries, columns, size, stop, true)) ??
    (await sheet(ffmpeg, file, picture.index, entries, columns, size, stop, false));
  const out: VideoEvidenceSheet[] = [];
  for (let i = 0; i < cuts.length && !stop.aborted; i += 4) {
    const group = cuts.slice(i, i + 4);
    const bytes = await draw(
      group.map((c) => ({ seekMs: c.seekMs, frames: 3 })),
      3,
    );
    if (bytes) out.push({ kind: "cuts", atMs: group.flatMap((c) => c.atMs), mimeType: "image/jpeg", bytes });
  }
  if (strips.length > 0 && !stop.aborted) {
    const stripWidth = portrait ? 240 : 320;
    const stripThumb = {
      width: stripWidth,
      height: Math.max(8, Math.round((stripWidth * picture.height) / Math.max(1, picture.width) / 2) * 2),
    };
    for (let i = 0; i < strips.length && !stop.aborted; i += 2) {
      const group = strips.slice(i, i + 2);
      const bytes = await draw(
        group.map((s) => ({ seekMs: s.seekMs, frames: s.frames, startFrame: s.startFrame })),
        4,
        stripThumb,
      );
      if (bytes) out.push({ kind: "strip", atMs: group.flatMap((s) => s.atMs), mimeType: "image/jpeg", bytes });
    }
  }
  if (!stop.aborted && overview.length > 0) {
    const bytes = await draw(
      overview.map((o) => ({ seekMs: o.seekMs, frames: 1 })),
      portrait ? 4 : 3,
    );
    if (bytes) out.push({ kind: "overview", atMs: overview.map((o) => o.atMs), mimeType: "image/jpeg", bytes });
  }
  return out;
}

async function evidenceSheets(
  ffmpeg: string,
  file: string,
  picture: ProbedPicture,
  read: ReturnType<typeof readPicturePass>,
  frames: number,
  stop: AbortSignal,
): Promise<VideoEvidenceSheet[]> {
  const at = read.frameAt;
  const frameOfMs = (t: number) => {
    let lo = 0;
    let hi = frames - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (at(mid) < t - 0.5) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  // Half a frame before a frame: the seek that starts on it.
  const half = (k: number) => (at(Math.min(frames - 1, k + 1)) - at(k)) / 2 || 16;
  const shown = [...new Set(evidenceMoments(read).map(frameOfMs))].filter((k) => k > 0).sort((a, b) => a - b);
  const cuts = shown.map((k) => {
    const start = Math.max(0, Math.min(Math.max(0, frames - 3), k - 1));
    const f0 = start;
    const f1 = Math.min(frames - 1, start + 1);
    const f2 = Math.min(frames - 1, start + 2);
    return {
      seekMs: Math.max(0, at(f0) - half(f0)),
      atMs: [f0, f1, f2].map((f) => round(at(f))),
    };
  });
  const strips = read.deep
    ? [...new Set(stripMoments(read).map(frameOfMs))]
        .sort((a, b) => a - b)
        .map((k) => {
          const start = Math.max(0, Math.min(Math.max(0, frames - STRIP_FRAMES), k - 2));
          const count = Math.min(STRIP_FRAMES, Math.max(1, frames - start));
          return {
            seekMs: Math.max(0, at(start) - half(start)),
            frames: count,
            startFrame: start,
            atMs: Array.from({ length: count }, (_, j) => round(at(start + j))),
          };
        })
    : [];
  const count = Math.min(OVERVIEW_FRAMES, frames);
  const span = read.end - at(0);
  const picks = Array.from({ length: count }, (_, i) => frameOfMs(at(0) + ((i + 0.5) * span) / count));
  const overview = picks.map((k) => ({ seekMs: at(k) - half(k), atMs: round(at(k)) }));
  return drawEvidence(ffmpeg, file, picture, cuts, overview, stop, strips);
}

// ---------------------------------------------------------------------------------------------------------------
// The measurer

export interface FfmpegVideoMeasurerOptions {
  /** ffmpeg's path; null: none here. By default `findFfmpeg()`. */
  ffmpeg?: string | null;
  /** ffprobe's path; null: none here. By default `findFfprobe()`. */
  ffprobe?: string | null;
}

/**
 * Measures videos with this server's ffmpeg and ffprobe; with either missing, every measure is `unavailable`.
 */
export function createFfmpegVideoMeasurer(o: FfmpegVideoMeasurerOptions = {}): VideoMeasurer {
  const ffmpeg = o.ffmpeg === undefined ? findFfmpeg() : o.ffmpeg;
  const ffprobe = o.ffprobe === undefined ? findFfprobe() : o.ffprobe;
  return async (file, options = {}) => {
    if (!ffmpeg) return unavailableMeasure("no_ffmpeg");
    if (!ffprobe) return unavailableMeasure("no_ffprobe");
    const maxSeconds = Math.max(1, options.maxSeconds ?? DEFAULT_MAX_SECONDS);
    const control = new AbortController();
    const timer = setTimeout(() => control.abort("timeout"), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const onAbort = () => control.abort("aborted");
    if (options.signal?.aborted) control.abort("aborted");
    else options.signal?.addEventListener("abort", onAbort, { once: true });
    const stop = control.signal;
    try {
      const probe = await probeFile(ffprobe, file, stop);
      if (!probe)
        return unavailableMeasure(stop.aborted ? (stop.reason === "timeout" ? "timeout" : "aborted") : "unreadable");
      if (!probe.picture && !probe.audio) return { ...unavailableMeasure("unreadable"), container: containerOf(probe) };
      const gaps = new Set<VideoMeasureGap>();
      const [pass, sound, colorBand] = await Promise.all([
        probe.picture && probe.picture.width > 0 && probe.picture.height > 0
          ? picturePass({ ffmpeg, file, picture: probe.picture, maxSeconds, deep: Boolean(options.deep), stop })
          : Promise.resolve(null),
        probe.audio ? soundPass(ffmpeg, file, probe.audio, maxSeconds, stop) : Promise.resolve(null),
        probe.picture && probe.picture.width > 0 && probe.picture.height > 0
          ? colorBandPass(ffmpeg, file, probe.picture, maxSeconds, stop).catch(() => null)
          : Promise.resolve(null),
      ]);
      if (stop.aborted) gaps.add(stop.reason === "timeout" ? "timeout" : "aborted");
      const known = probe.durationMs ?? probe.picture?.durationMs ?? probe.audio?.durationMs ?? null;
      if (known !== null && known > maxSeconds * 1000 + 500) gaps.add("truncated");

      let picture: VideoPictureInfo | null = null;
      let read: ReturnType<typeof readPicturePass> | null = null;
      if (probe.picture) {
        if (!pass || pass.frames === 0 || (pass.failed && !stop.aborted)) gaps.add("picture_unmeasured");
        if (pass && pass.frames > 0) {
          const grid = { width: pass.gridWidth, height: pass.gridHeight };
          read = readPicturePass(pass, scaleFitter(grid.width, grid.height), probe.picture);
          picture = {
            codec: probe.picture.codec,
            width: probe.picture.width,
            height: probe.picture.height,
            fps: round(read.fps, 3),
            variableFrameRate: read.variable,
            pixelFormat: probe.picture.pixelFormat,
            durationMs: round(read.end),
            frames: pass.frames,
            grid,
          };
        } else {
          // The stream is there but nothing of it decoded: what the file says, with no frame measured.
          picture = {
            codec: probe.picture.codec,
            width: probe.picture.width,
            height: probe.picture.height,
            fps: round(probe.picture.fps ?? 0, 3),
            variableFrameRate: probe.picture.variable,
            pixelFormat: probe.picture.pixelFormat,
            durationMs: probe.picture.durationMs ?? 0,
            frames: 0,
            grid: measureGrid(probe.picture.width, probe.picture.height),
          };
        }
      }
      let audio: VideoAudioMeasure | null = null;
      if (probe.audio) {
        if (!sound?.complete) gaps.add("audio_unmeasured");
        audio = sound?.measure ?? {
          codec: probe.audio.codec,
          channels: probe.audio.channels,
          sampleRate: probe.audio.sampleRate,
          durationMs: probe.audio.durationMs ?? 0,
          integratedLufs: null,
          loudnessRangeLu: null,
          truePeakDbtp: null,
          silentTrack: false,
          silences: [],
          noiseFloorDb: null,
          speechLevelDb: null,
          snrDb: null,
        };
      }
      const measured = picture?.frames ? picture.durationMs : 0;
      const heard = sound ? (audio?.durationMs ?? 0) : 0;
      const measure: VideoMeasure = {
        analyzerVersion: VIDEO_ANALYZER_VERSION,
        coverage: gaps.size > 0 ? "partial" : "full",
        gaps: [...gaps],
        durationMs: Math.max(measured, heard, picture?.durationMs ?? 0),
        container: containerOf(probe),
        picture,
        audio,
        avDeltaMs: picture?.frames && sound ? round(measured - heard) : null,
        timing: read?.timing ?? null,
        ...(read ? { frameByFrame: read.frameByFrame } : {}),
        cutsMs: read?.cutsMs ?? [],
        shots: read?.shots ?? [],
        microFlashShots: read?.microFlashShots ?? [],
        duplicateShots: read?.duplicateShots ?? [],
        camera: read?.camera ?? [],
        flashes: read?.flashes ?? [],
        blacks: read?.blacks ?? [],
        freezes: read?.freezes ?? [],
        crop: read?.crop ?? null,
        captionBand: mergeColorCaptionBand(read?.captionBand ?? null, colorBand),
        ...(read?.deep ? { letteringEvents: read.letteringEvents } : {}),
        ...(read ? { motionBlurEvents: read.motionBlurEvents } : {}),
      };
      if (options.evidence && probe.picture && read && pass && pass.frames > 0 && !stop.aborted) {
        measure.evidence = await evidenceSheets(ffmpeg, file, probe.picture, read, pass.frames, stop).catch(() => []);
      }
      return measure;
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    }
  };
}

export type VideoEvidenceDrawer = (
  file: string,
  marks: VideoEvidenceMarks,
  options?: Pick<VideoMeasureOptions, "signal" | "timeoutMs">,
) => Promise<VideoEvidenceSheet[]>;

/**
 * Draws the evidence of a file measured before around its marks (`videoEvidenceMarks`), measuring nothing again: a
 * reference kept as a blueprint is shown again in a moment. Nothing here to draw with, or a file it can't open: none.
 */
export function createFfmpegVideoEvidence(o: FfmpegVideoMeasurerOptions = {}): VideoEvidenceDrawer {
  const ffmpeg = o.ffmpeg === undefined ? findFfmpeg() : o.ffmpeg;
  const ffprobe = o.ffprobe === undefined ? findFfprobe() : o.ffprobe;
  return async (file, marks, options = {}) => {
    if (!ffmpeg || !ffprobe) return [];
    const control = new AbortController();
    const timer = setTimeout(() => control.abort("timeout"), options.timeoutMs ?? EVIDENCE_TIMEOUT_MS);
    const onAbort = () => control.abort("aborted");
    if (options.signal?.aborted) control.abort("aborted");
    else options.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const probe = await probeFile(ffprobe, file, control.signal);
      const picture = probe?.picture;
      if (!picture || !(picture.width > 0 && picture.height > 0)) return [];
      const fps = marks.fps > 0 ? marks.fps : picture.fps && picture.fps > 0 ? picture.fps : 30;
      const step = 1000 / fps;
      const end = marks.durationMs > 0 ? marks.durationMs : (picture.durationMs ?? probe.durationMs ?? 0);
      const totalFrames = Math.max(
        1,
        marks.frames && marks.frames > 0 ? marks.frames : end > 0 ? Math.max(1, Math.round(end / step)) : 1,
      );
      const half = step / 2;
      const cuts = marks.atMs
        .filter((t) => t > 0 && t < end)
        .slice(0, EVIDENCE_CUTS)
        .map((t) => {
          const maxCenter = Math.max(step, end - 2 * step);
          const center = Math.min(t, maxCenter);
          return {
            seekMs: Math.max(0, center - 1.5 * step),
            atMs: [center - step, center, center + step].map((x) => round(Math.max(0, x))),
          };
        });
      const strips =
        marks.deep && marks.stripAtMs?.length
          ? marks.stripAtMs
              .filter((t) => t >= 0 && t < end)
              .slice(0, STRIP_EVENTS_MAX)
              .map((t) => {
                const k = Math.min(totalFrames - 1, Math.max(0, Math.round(t / step)));
                const startFrame = Math.max(0, Math.min(Math.max(0, totalFrames - STRIP_FRAMES), k - 2));
                const count = Math.min(STRIP_FRAMES, Math.max(1, totalFrames - startFrame));
                const startMs = startFrame * step;
                return {
                  seekMs: Math.max(0, startMs - half),
                  frames: count,
                  startFrame,
                  atMs: Array.from({ length: count }, (_, j) => round((startFrame + j) * step)),
                };
              })
          : [];
      const count = end > 0 ? Math.min(OVERVIEW_FRAMES, Math.max(1, Math.floor(end / step))) : 0;
      const overview = Array.from({ length: count }, (_, i) => {
        const k = Math.min(totalFrames - 1, Math.max(0, Math.round(((i + 0.5) * end) / count / step)));
        const t = k * step;
        return { seekMs: Math.max(0, t - half), atMs: round(t) };
      });
      return await drawEvidence(ffmpeg, file, picture, cuts, overview, control.signal, strips).catch(() => []);
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    }
  };
}

function containerOf(probe: ProbedFile): VideoMeasure["container"] {
  const durationMs = probe.durationMs ?? probe.picture?.durationMs ?? probe.audio?.durationMs ?? null;
  return { format: probe.format, sizeBytes: probe.sizeBytes, bitRate: probe.bitRate, durationMs };
}
