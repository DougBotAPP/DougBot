import type { StudioAspect, StudioStart } from "@dougbot/ui/app-api";
import type { ReviewScene, VideoReview, VideoReviewNote, VideoReviewSummary } from "../video-reviews/types";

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
  const len = scenes.length;
  if (len === 0) return -1;
  if (Number.isNaN(atMs)) return len - 1;
  let lo = 0;
  let hi = len;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (atMs < (scenes[mid] as ReviewScene).endMs) hi = mid;
    else lo = mid + 1;
  }
  return lo >= len ? len - 1 : lo;
}

/** A range crossing a cut belongs to both sides. A point on a cut belongs to the incoming shot. */
export function inScene(note: VideoReviewNote, scene: ReviewScene, last: boolean) {
  if (note.atMs === null) return false;
  return (
    (note.atMs < scene.endMs || (last && note.atMs === scene.endMs)) &&
    (note.endMs !== null ? note.endMs > scene.startMs : note.atMs >= scene.startMs)
  );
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
          (a.taskPart ?? 1) - (b.taskPart ?? 1) ||
          (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      )
      .map((review, i) => ({ part: i + 1, review }));
  }
  const slots = new Map<number | undefined, VideoReviewSummary>();
  let maxPart = 0;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i] as VideoReviewSummary;
    slots.set(p.film?.part, p);
    const part = p.film?.part ?? 0;
    const total = p.film?.total ?? 0;
    if (part > maxPart) maxPart = part;
    if (total > maxPart) maxPart = total;
  }
  const count = Math.min(200, maxPart);
  return Array.from({ length: count }, (_, i) => ({ part: i + 1, review: slots.get(i + 1) }));
}
