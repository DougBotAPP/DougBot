import { isDeepStrictEqual } from "node:util";
import type { schema } from "@dougbot/db";
import { z } from "zod";
import { ConflictError, ValidationError } from "./errors";
import { VIDEO_CHECK_LIMITS, type VideoCheckResult } from "./video-check";
import { TIMELINE_MAX_MS, type VideoTimelineProject } from "./video-timeline";

type Version = Pick<typeof schema.videoReviewVersions.$inferSelect, "scenes" | "timeline" | "qa">;
const MAX_SCENES = 200;
const LABEL_CHARS = 120;
const ms = z.number().int().min(0).max(TIMELINE_MAX_MS);
export const reviewSceneListSchema = z
  .array(
    z.strictObject({
      startMs: ms,
      endMs: ms.positive(),
      label: z
        .string()
        .max(LABEL_CHARS)
        .refine((value) => !value.includes("\0") && !/[\uD800-\uDFFF]/u.test(value)),
      approved: z.boolean(),
    }),
  )
  .max(MAX_SCENES);

export const reviewScenesSchema = z.strictObject({
  durationMs: ms.positive(),
  scenes: reviewSceneListSchema.min(1),
  previous: reviewSceneListSchema,
});
export type ReviewScenesInput = z.infer<typeof reviewScenesSchema>;

// An editor without a multitrack project only needs to supply narrative boundaries. A run cannot grant approvals.
const chapters = z
  .array(z.strictObject({ endMs: ms.positive(), label: z.string().trim().min(1).max(LABEL_CHARS) }))
  .min(1)
  .max(MAX_SCENES);
const { $schema: _schema, ...chapterList } = z.toJSONSchema(chapters, { target: "draft-7" });
export const CHAPTERS_SCHEMA = {
  ...chapterList,
  description:
    "For a single file without timeline chapter markers, name each scene in order and give its absolute end in ms. The first starts at 0 and the last ends at the video duration. Use natural changes in action or speech.",
};
export function chaptersForReview(value: unknown, qa: Version["qa"], timeline: VideoTimelineProject | null) {
  if (value === undefined) return null;
  const parsed = chapters.safeParse(value);
  if (!parsed.success || timeline?.markers?.some((m) => m.kind === "chapter")) {
    throw new ValidationError(
      "Give chapters with a label and endMs, or use chapter markers in the timeline.",
      "video_review.bad_scenes",
    );
  }
  const version = { qa, timeline, scenes: null };
  const known = durationOf(version);
  const items = parsed.data;
  const end = items.at(-1)?.endMs ?? 0;
  if (known && Math.abs(known - end) > VIDEO_CHECK_LIMITS.durationSlackMs)
    throw new ValidationError("The last chapter must end at the video duration.", "video_review.bad_scenes");
  const durationMs = known ?? end;
  const scenes = items.map(({ label, endMs }, i) => ({
    label,
    approved: false,
    startMs: items[i - 1]?.endMs ?? 0,
    endMs: i === items.length - 1 ? durationMs : endMs,
  }));
  return checkedScenes(version, { durationMs, scenes, previous: scenesOf(version) });
}

export function checkedUntil(qa: Version["qa"]) {
  const measured = (qa as Partial<VideoCheckResult> | null)?.measured;
  if (
    measured &&
    Number.isSafeInteger(measured.durationMs) &&
    measured.durationMs > 0 &&
    measured.fullDurationMs &&
    measured.durationMs < measured.fullDurationMs
  )
    return measured.durationMs;
}

export interface CaptionAlert {
  atMs: number;
  endMs?: number;
  code: "low_caption_contrast" | "caption_unsafe_zone";
}

/** Only times and the two public codes leave the QA record. */
export function captionAlertsOf(qa: Version["qa"]): CaptionAlert[] {
  const alerts: CaptionAlert[] = [];
  if (!Array.isArray(qa?.findings)) return alerts;
  for (const finding of qa.findings) {
    if (!finding || (finding.code !== "low_caption_contrast" && finding.code !== "caption_unsafe_zone")) continue;
    const { code, atMs, endMs } = finding;
    if (!Number.isSafeInteger(atMs) || atMs < 0) continue;
    alerts.push({ code, atMs, ...(Number.isSafeInteger(endMs) && endMs > atMs ? { endMs } : {}) });
  }
  return alerts.sort((a, b) => a.atMs - b.atMs);
}

/**
 * Aim for 45 seconds. Pick the closest real cut leaving room for every remaining scene. In a long film the
 * analyzer may only have measured the opening, so space the rest evenly. With no usable cut the player can split it.
 */
function cutStarts(cuts: number[] | undefined, durationMs: number): number[] {
  if (!Array.isArray(cuts) || !cuts.length || durationMs < 60_000) return [];
  const sorted = cuts.filter(Number.isSafeInteger).sort((a, b) => a - b);
  const ideal = Math.max(45_000, Math.ceil(durationMs / MAX_SCENES));
  const min = ideal - 15_000;
  const max = ideal + 15_000;
  const starts = [0];
  let start = 0;
  let index = 0;
  let measured = false;
  while (starts.length < MAX_SCENES && durationMs - start >= 2 * min) {
    const remaining = durationMs - start;
    const room = MAX_SCENES - starts.length;
    const count = Math.min(room + 1, Math.max(2, Math.round(remaining / ideal)));
    const target = start + Math.round(remaining / count);
    const earliest = Math.max(start + min, durationMs - room * max);
    const latest = Math.min(start + max, durationMs - min);
    let closest: number | undefined;
    while (index < sorted.length) {
      const cut = sorted[index] as number;
      if (cut > latest || (closest !== undefined && Math.abs(cut - target) > Math.abs(closest - target))) break;
      index++;
      if (cut < earliest) continue;
      closest = cut;
    }
    if (closest !== undefined) measured = true;
    if (closest === undefined && remaining <= max) break;
    start = closest ?? Math.min(latest, Math.max(earliest, target));
    starts.push(start);
  }
  return measured ? starts : [];
}

function durationOf(version: Version): number | undefined {
  const qa = version.qa as Partial<VideoCheckResult> | null;
  const measured = qa?.measured;
  // Older QA records have only the length of what was analyzed, sometimes the first ten minutes.
  const partial = Array.isArray(qa?.findings) && qa.findings.some((finding) => finding?.code === "partial_measure");
  return (
    version.scenes?.at(-1)?.endMs ||
    measured?.fullDurationMs ||
    (!partial && measured?.durationMs) ||
    (version.timeline as VideoTimelineProject | null)?.durationMs
  );
}

/** Chapter markers name the scene starting there. An unlabeled opening covers time before the first chapter. */
export function scenesOf(version: Version): schema.ReviewScene[] {
  if (version.scenes?.length) return version.scenes;
  const durationMs = durationOf(version);
  if (!durationMs || !Number.isSafeInteger(durationMs) || durationMs > TIMELINE_MAX_MS) return [];
  const timeline = version.timeline as VideoTimelineProject | null;
  const chapters = new Map<number, string>();
  for (const marker of timeline?.markers ?? []) {
    if (marker.kind !== "chapter" || marker.atMs < 0 || marker.atMs >= durationMs) continue;
    chapters.set(marker.atMs, marker.label.slice(0, LABEL_CHARS).replace(/[\uD800-\uDBFF]$/, ""));
  }
  if (chapters.size && !chapters.has(0)) chapters.set(0, "");
  const starts = chapters.size
    ? [...chapters.keys()].sort((a, b) => a - b).slice(0, MAX_SCENES)
    : cutStarts((version.qa as Partial<VideoCheckResult> | null)?.measured?.cutTimesMs, durationMs);
  return starts.map((startMs, i) => ({
    startMs,
    endMs: starts[i + 1] ?? durationMs,
    label: chapters.get(startMs) ?? "",
    approved: false,
  }));
}

/** Run under the version lock. The first edit compares against the very same suggestions as GET. */
export function checkedScenes(version: Version, input: ReviewScenesInput): schema.ReviewScene[] {
  const parsed = reviewScenesSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid scenes", "video_review.bad_scenes");
  const { scenes, previous, durationMs } = parsed.data;
  if (!isDeepStrictEqual(previous, scenesOf(version))) {
    throw new ConflictError("The scenes changed while you edited", "video_review.stale_scenes");
  }
  // With no server split the browser's copy and the render can differ by a few frames. Once split, keep the end fixed.
  const known = durationOf(version);
  if (known && Math.abs(known - durationMs) > (previous.length ? 0 : VIDEO_CHECK_LIMITS.durationSlackMs)) {
    throw new ValidationError("Duration differs from this video", "video_review.bad_scenes");
  }
  let end = 0;
  for (const scene of scenes) {
    if (scene.startMs !== end || scene.endMs <= end) {
      throw new ValidationError("Scenes must be contiguous and have positive length", "video_review.bad_scenes");
    }
    end = scene.endMs;
  }
  if (end !== durationMs) throw new ValidationError("Scenes must cover the whole video", "video_review.bad_scenes");
  return scenes;
}
