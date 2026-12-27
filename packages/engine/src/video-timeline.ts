import { z } from "zod";
import { ValidationError } from "./errors";

/**
 * A reviewed video's edit as a multi-track timeline (docs/adr/doug-0007-video-review.md): the project an editing agent
 * built the version from, laid out the way a non-linear editor shows it — tracks of video, motion, text, effects and
 * sound, clips on them with their speed ramps, camera moves, effects and transitions, and markers for cuts, hooks and
 * beats. Kept beside a version (`video_review_versions.timeline`) so reviewers read how the cut was made and the agent
 * picks the edit up again for the next version. Plain data, checked here once, never run.
 */

/** The largest timeline kept, as JSON. */
export const TIMELINE_MAX_BYTES = 512_000;
export const TIMELINE_MAX_TRACKS = 16;
export const TIMELINE_MAX_CLIPS = 400;
export const TIMELINE_MAX_MARKERS = 200;
/** The most points a clip's waveform carries (a drawing of its loudness, 0..1). */
export const TIMELINE_MAX_WAVEFORM = 256;

/** The agent's tool that keeps a version's timeline. */
export const SET_REVIEW_TIMELINE_TOOL = "set_review_timeline";

export const TIMELINE_TRACK_KINDS = ["video", "motion", "text", "fx", "audio", "sfx", "music"] as const;
export const TIMELINE_CLIP_KINDS = [
  "footage",
  "broll",
  "lettering",
  "motion",
  "3d",
  "adjustment",
  "voice",
  "sfx",
  "music",
] as const;
export const TIMELINE_EFFECT_CATEGORIES = [
  "color",
  "blur",
  "transform",
  "transition",
  "audio",
  "3d",
  "text",
  "speed",
] as const;
export const TIMELINE_MARKER_KINDS = ["cut", "hook", "beat", "sfx", "fx", "note", "chapter"] as const;
export const TIMELINE_EASINGS = ["linear", "ease", "smooth", "whip"] as const;
/** What a clip is to the edit: the main take, a cutaway, a title or card, or one of the sound's layers. */
export const TIMELINE_SHOT_ROLES = ["aroll", "broll", "insert", "title", "card", "sfx", "music", "voice"] as const;
/**
 * How the camera may move in an edit, as a reference video sets it (`video-check.ts`): never (`steady`), a punch-in
 * now and then with room between (`protocolar_spaced_punch_in`), often (`dynamic`), on every beat (`kinetic`).
 */
export const CAMERA_POLICY_MODES = ["steady", "protocolar_spaced_punch_in", "dynamic", "kinetic"] as const;
export type CameraPolicyMode = (typeof CAMERA_POLICY_MODES)[number];
export const TIMELINE_RENDER_ENGINES = ["modal", "compositor", "filmcraft", "ffmpeg", "blender", "local"] as const;

/** Six hours, in milliseconds: no edit runs longer. */
export const TIMELINE_MAX_MS = 6 * 60 * 60_000;
const ms = () => z.number().int().min(0).max(TIMELINE_MAX_MS);
const id = () => z.string().min(1).max(64);
const label = (max = 200) => z.string().max(max);

const Track = z.object({
  id: id(),
  /** The short code an editor reads on the track's head (`V1`, `A2`). */
  code: z.string().min(1).max(8),
  name: label(80),
  kind: z.enum(TIMELINE_TRACK_KINDS),
  muted: z.boolean().optional(),
  locked: z.boolean().optional(),
  hidden: z.boolean().optional(),
});

const SpeedPoint = z.object({
  /** Where in the clip, from its start. */
  offsetMs: ms(),
  speed: z.number().min(0.05).max(20),
  easing: z.enum(TIMELINE_EASINGS).optional(),
});

const Effect = z.object({
  id: id().optional(),
  name: label(80),
  category: z.enum(TIMELINE_EFFECT_CATEGORIES),
  params: z.record(z.string().max(64), z.union([z.string().max(500), z.number(), z.boolean()])).optional(),
});

const Transition = z.object({
  type: label(60),
  durationMs: z.number().int().min(0).max(60_000),
  easing: label(40).optional(),
});

const Clip = z.object({
  id: id(),
  trackId: id(),
  label: label(),
  kind: z.enum(TIMELINE_CLIP_KINDS),
  startMs: ms(),
  endMs: ms(),
  /** The stretch of the source file the clip shows. */
  sourceInMs: ms().optional(),
  sourceOutMs: ms().optional(),
  /** The source file the clip comes from (a Drive file's id, a stock clip's): two clips of one source reuse it. */
  sourceAssetId: id().optional(),
  shotRole: z.enum(TIMELINE_SHOT_ROLES).optional(),
  /** A cut made on purpose to land on the music's beat: a kinetic edit's short shots. */
  kineticBeat: z.boolean().optional(),
  broll: z
    .object({
      /** The spoken idea, noun, verb, or visual beat this B-roll proves. */
      proves: label(200).optional(),
      /** Origin of the B-roll footage. */
      sourceKind: z.enum(["client", "stock", "screen", "motion", "3d", "ai"]).optional(),
      /** Whether exposure/color was graded to match the edit's main footage. */
      colorMatched: z.boolean().optional(),
      /** Whether 9:16 framing was checked so text avoids faces/focal subjects. */
      framingChecked: z.boolean().optional(),
      /** Upscale ratio needed to fill the output frame (1.0 = native; > 1.5 degrades sharpness). */
      upscaleFactor: z.number().min(0.1).max(10).optional(),
      /** Camera/editorial integration used (e.g., "3d_dof_drift", "slow_push", "j_cut", "whip_match", "graded_cut"). */
      integration: label(60).optional(),
      /** Whether raw source audio was muted or cleaned so it cannot bleed under voice. */
      audioCleaned: z.boolean().optional(),
    })
    .optional(),
  waveform: z.array(z.number()).max(TIMELINE_MAX_WAVEFORM).optional(),
  speedRamp: z.object({ points: z.array(SpeedPoint).max(64) }).optional(),
  camera: z
    .object({
      move: label(60),
      fromScale: z.number().min(0.01).max(100).optional(),
      toScale: z.number().min(0.01).max(100).optional(),
      easing: label(40).optional(),
      motionBlur: z.boolean().optional(),
      shutterAngle: z.number().min(0).max(720).optional(),
      /** What the move stresses: the word or beat a punch-in lands on. */
      reason: label(200).optional(),
    })
    .optional(),
  effects: z.array(Effect).max(32).optional(),
  transitionIn: Transition.optional(),
  transitionOut: Transition.optional(),
  text: z
    .object({
      content: z.string().max(2000),
      font: label(80).optional(),
      style: label(80).optional(),
      /** The words stay out of the platform's buttons and captions. */
      safeZoneOk: z.boolean().optional(),
      /** The words' contrast with what is behind them, 1 to 21 (WCAG's ratio). */
      contrastRatio: z.number().min(1).max(21).optional(),
      /** A box or shade under the words, so they read on any picture. */
      hasScrim: z.boolean().optional(),
      /** Horizontal alignment locked on a typographic grid. */
      alignX: z.enum(["left", "center", "right"]).optional(),
      /** Normalized horizontal anchor (0..1) on the frame, checked against grid jitter. */
      anchorX: z.number().min(0).max(1).optional(),
      /** Whether the lettering enters/exits with animated motion rather than static PNG pop-ins. */
      animated: z.boolean().optional(),
      /** How this word/block enters (e.g., pop_bottom, slide_left, slide_right, zoom_z_dof, mask_reveal, typewriter). */
      entryMotion: label(40).optional(),
    })
    .optional(),
  audio: z
    .object({
      gainDb: z.number().min(-96).max(24).optional(),
      /** Where the sound's hit lands, from the clip's start. */
      hitMs: ms().optional(),
      duckingDb: z.number().min(-96).max(0).optional(),
      lufs: z.number().min(-70).max(0).optional(),
      sourceFile: label(300).optional(),
    })
    .optional(),
  /** The cut falls in a silence long enough not to eat a word. */
  cutCheck: z
    .object({ silenceMs: z.number().int().min(0).max(60_000), safe: z.boolean(), note: label(500).optional() })
    .optional(),
  notes: z.string().max(2000).optional(),
});

const Marker = z.object({
  id: id(),
  atMs: ms(),
  endMs: ms().optional(),
  label: label(),
  kind: z.enum(TIMELINE_MARKER_KINDS),
});

const Project = z.object({
  version: z.literal(1),
  fps: z.number().min(12).max(120),
  timebase: z
    .object({ num: z.number().int().min(1).max(1_000_000), den: z.number().int().min(1).max(1_000_000) })
    .optional(),
  durationMs: ms(),
  resolution: z
    .object({ width: z.number().int().min(16).max(16_384), height: z.number().int().min(16).max(16_384) })
    .optional(),
  /** The house template it started from, when one. */
  templateId: id().optional(),
  /** The reference video the edit follows (`analyze_reference_video`'s `reference_id`). */
  referenceId: id().optional(),
  /** How its camera may move; the reference's when one is set. */
  cameraPolicyMode: z.enum(CAMERA_POLICY_MODES).optional(),
  styleName: label(120).optional(),
  renderEngine: z.enum(TIMELINE_RENDER_ENGINES).optional(),
  audioMaster: z
    .object({
      integratedLufs: z.number().min(-70).max(0).optional(),
      truePeakDbtp: z.number().min(-70).max(6).optional(),
      speechLufs: z.number().min(-70).max(0).optional(),
      musicBedDb: z.number().min(-96).max(24).optional(),
    })
    .optional(),
  tracks: z.array(Track).min(1).max(TIMELINE_MAX_TRACKS),
  clips: z.array(Clip).max(TIMELINE_MAX_CLIPS),
  markers: z.array(Marker).max(TIMELINE_MAX_MARKERS).optional(),
});

export type VideoTimelineTrack = z.infer<typeof Track>;
export type VideoTimelineSpeedPoint = z.infer<typeof SpeedPoint>;
export type VideoTimelineEffect = z.infer<typeof Effect>;
export type VideoTimelineClip = z.infer<typeof Clip>;
export type VideoTimelineMarker = z.infer<typeof Marker>;
export type VideoTimelineProject = z.infer<typeof Project>;

const bad = (message: string) => new ValidationError(`Bad timeline: ${message}`, "video_review.bad_timeline");

/**
 * Checks a timeline someone sent (an agent's tool call, the editor's save) and gives it back clean: known keys only,
 * every clip on a track that exists and ending after it starts, waveform points kept within 0..1. Anything else is a
 * `video_review.bad_timeline`.
 */
export function parseVideoTimeline(raw: unknown): VideoTimelineProject {
  let text: string | undefined;
  try {
    text = JSON.stringify(raw);
  } catch {
    throw bad("not JSON");
  }
  if (text === undefined) throw bad("empty");
  if (new TextEncoder().encode(text).byteLength > TIMELINE_MAX_BYTES) {
    throw bad(`larger than ${Math.round(TIMELINE_MAX_BYTES / 1000)} KB`);
  }
  const parsed = Project.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? issue.path.join(".") : "timeline";
    throw bad(`${where}: ${issue?.message ?? "invalid"}`);
  }
  const project = parsed.data;
  const trackIds = new Set<string>();
  for (const track of project.tracks) {
    if (trackIds.has(track.id)) throw bad(`two tracks are ${track.id}`);
    trackIds.add(track.id);
  }
  const clipIds = new Set<string>();
  for (const clip of project.clips) {
    if (clipIds.has(clip.id)) throw bad(`two clips are ${clip.id}`);
    clipIds.add(clip.id);
    if (!trackIds.has(clip.trackId)) throw bad(`clip ${clip.id} is on track ${clip.trackId}, which does not exist`);
    if (clip.endMs < clip.startMs) throw bad(`clip ${clip.id} ends before it starts`);
    if (clip.sourceInMs !== undefined && clip.sourceOutMs !== undefined && clip.sourceOutMs < clip.sourceInMs) {
      throw bad(`clip ${clip.id}'s source ends before it starts`);
    }
    if (clip.waveform) clip.waveform = clip.waveform.map((v) => Math.min(1, Math.max(0, v)));
  }
  for (const marker of project.markers ?? []) {
    if (marker.endMs !== undefined && marker.endMs < marker.atMs)
      throw bad(`marker ${marker.id} ends before it starts`);
  }
  return project;
}

/** A JSON Schema of the timeline, for tool definitions and the API's description; plain keywords only. */
export const TIMELINE_JSON_SCHEMA: Record<string, unknown> = (() => {
  const { $schema: _drop, ...schema } = z.toJSONSchema(Project, {
    target: "draft-7",
    unrepresentable: "any",
  }) as Record<string, unknown>;
  return {
    ...schema,
    description:
      "The edit as a multi-track timeline: tracks (video, motion, text, fx, audio, sfx, music), clips on them in milliseconds with their speed ramps, camera moves, effects, transitions, text and sound, and markers (cuts, hooks, beats).",
  };
})();
