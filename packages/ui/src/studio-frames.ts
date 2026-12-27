import type { StudioBoard, StudioProject } from "./studio-api";

/** A still follows its shot through moves and copy edits. Consume duplicate prompts in order. */
export function storyboardFrames(
  project: Pick<StudioProject, "board" | "frames">,
  next: StudioBoard,
): (string | null)[] | undefined {
  const { frames, board } = project;
  if (!frames || !board) return;
  if (next === board) return frames;
  if (board.bible !== next.bible) return next.scenes.map(() => null);
  const src = board.scenes;
  // Key directly by prompt (zero string concat); upgrade to a per-camera FIFO stack only on prompt collisions.
  const byPrompt = new Map<string, number | Map<string, number[]>>();
  for (let i = src.length - 1; i >= 0; i--) {
    const shot = src[i];
    if (!shot) continue;
    const prev = byPrompt.get(shot.prompt);
    if (prev === undefined) {
      byPrompt.set(shot.prompt, i);
    } else if (typeof prev === "number") {
      const prevCam = src[prev]?.camera ?? "";
      const byCam = new Map<string, number[]>();
      if (prevCam === shot.camera) {
        byCam.set(prevCam, [prev, i]);
      } else {
        byCam.set(prevCam, [prev]);
        byCam.set(shot.camera, [i]);
      }
      byPrompt.set(shot.prompt, byCam);
    } else {
      const bucket = prev.get(shot.camera);
      if (bucket) bucket.push(i);
      else prev.set(shot.camera, [i]);
    }
  }
  const out = new Array<string | null>(next.scenes.length);
  for (let k = 0; k < next.scenes.length; k++) {
    const s = next.scenes[k];
    if (!s) {
      out[k] = null;
      continue;
    }
    const entry = byPrompt.get(s.prompt);
    if (entry === undefined) {
      out[k] = null;
    } else if (typeof entry === "number") {
      if (src[entry]?.camera === s.camera) {
        byPrompt.delete(s.prompt);
        out[k] = frames[entry] ?? null;
      } else {
        out[k] = null;
      }
    } else {
      const i = entry.get(s.camera)?.pop();
      out[k] = i === undefined ? null : (frames[i] ?? null);
    }
  }
  return out;
}

/** A duration-only fallback for older uploads. Keep the last frame and avoid a tiny last chapter. */
export function timedScenes(durationMs: number) {
  const end = Math.round(durationMs);
  if (!Number.isFinite(end) || end <= 0) return [];
  const count = end < 90_000 ? 1 : Math.min(200, Math.round(end / 60_000));
  return Array.from({ length: count }, (_, index) => ({
    startMs: Math.round((index * end) / count),
    endMs: Math.round(((index + 1) * end) / count),
    label: "",
    approved: false,
  }));
}
