import type { StudioAspect, StudioStart } from "@dougbot/ui/app-api";
import type { ReviewScene, VideoReview, VideoReviewNote, VideoReviewSummary } from "../video-reviews/types";
import { partitionPoint } from "./row-lookup";

export { timedScenes } from "@dougbot/ui/studio-frames";

export function recutInput(r: VideoReviewSummary, aspect: StudioAspect, pt: boolean): StudioStart {
  if (!r.artifactId) throw new Error("Missing video");
  return {
    fromReview: { id: r.id, version: r.version },
    sources: [r.artifactId],
    mode: "plan",
    aspect,
    brief: `${(pt ? "Remontagem · " : "Recut · ") + r.title} · V${r.version}`,
    language: pt ? "pt" : "en",
    client: r.client,
    preference: "balanced",
    count: 1,
    bible: "",
    remember: false,
  };
}

export function sceneIndex(scenes: ReviewScene[], atMs: number) {
  // The server validates contiguous cuts. Include the final frame in the last shot.
  return Math.min(
    partitionPoint(scenes, (s) => atMs < s.endMs),
    scenes.length - 1,
  );
}

/** A range crossing a cut belongs to both sides. A point on a cut belongs to the incoming shot. */
export function inScene(note: VideoReviewNote, scene: ReviewScene, last: boolean) {
  if (note.atMs === null) return false;
  return (
    (note.atMs < scene.endMs || (last && note.atMs === scene.endMs)) &&
    (note.endMs !== null ? note.endMs > scene.startMs : note.atMs >= scene.startMs)
  );
}

/** Bucket once for both the storyboard badges and the selected shot. Preserve input order
 * and references, including a range in every shot it crosses. Old unsorted cuts use the direct test. */
export function notesByScene(scenes: ReviewScene[], notes: VideoReviewNote[]): VideoReviewNote[][] {
  if (!scenes.length) return [];
  if (scenes.some((scene, i) => !(scene.startMs < scene.endMs) || (i > 0 && scenes[i - 1]?.endMs !== scene.startMs))) {
    return scenes.map((scene, i) => notes.filter((note) => inScene(note, scene, i === scenes.length - 1)));
  }
  const groups = scenes.map(() => [] as VideoReviewNote[]);
  const last = scenes.length - 1;
  for (const note of notes) {
    if (note.atMs === null) continue;
    const first = sceneIndex(scenes, note.atMs);
    for (let i = first; i <= last; i++) {
      if (!inScene(note, scenes[i] as ReviewScene, i === last)) break;
      groups[i]?.push(note);
      if (note.endMs === null) break;
    }
  }
  return groups;
}

export function splitScene(scenes: ReviewScene[], ms: number) {
  const at = Math.round(ms);
  const i = sceneIndex(scenes, at);
  const scene = scenes[i];
  if (!scene || !Number.isFinite(at) || scenes.length >= 200 || at <= scene.startMs || at >= scene.endMs) return scenes;
  return [
    ...scenes.slice(0, i),
    { ...scene, endMs: at, approved: false },
    { ...scene, startMs: at, label: "", approved: false },
    ...scenes.slice(i + 1),
  ];
}

export function joinScene(scenes: ReviewScene[], i: number) {
  const left = scenes[i - 1];
  const right = scenes[i];
  if (!left || !right) return scenes;
  return [...scenes.slice(0, i - 1), { ...left, endMs: right.endMs, approved: false }, ...scenes.slice(i + 1)];
}

export interface FilmSlot {
  part: number;
  review?: VideoReviewSummary;
}

/** Explicit film positions include unsubmitted parts. Unnumbered task videos keep their delivery order. */
export function filmSlots(current: VideoReview, recent: VideoReviewSummary[]): FilmSlot[] {
  const others = (current.filmParts ?? recent).filter(
    (r) =>
      r.medium === "video" &&
      r.id !== current.id &&
      r.status !== "archived" &&
      (current.film
        ? r.film?.title === current.film.title && r.agent?.id === current.agent?.id && r.channelId === current.channelId
        : !!current.taskId && r.taskId === current.taskId && !r.film),
  );
  const parts = [...others, current];
  if (!current.film) {
    return parts
      .sort(
        (a, b) =>
          (a.taskPart ?? 1) - (b.taskPart ?? 1) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
      )
      .map((review, i) => ({ part: i + 1, review }));
  }
  const slots = new Map(parts.map((p) => [p.film?.part, p]));
  const count = Math.min(200, Math.max(...parts.map((p) => Math.max(p.film?.part ?? 0, p.film?.total ?? 0))));
  return Array.from({ length: count }, (_, i) => ({ part: i + 1, review: slots.get(i + 1) }));
}
