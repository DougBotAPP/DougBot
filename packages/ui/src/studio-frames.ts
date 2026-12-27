import type { StudioBoard, StudioProject } from "./studio-api";

/** A still follows its shot through moves and copy edits. Consume duplicate prompts in order. */
export function storyboardFrames(
  project: Pick<StudioProject, "board" | "frames">,
  next: StudioBoard,
): (string | null)[] | undefined {
  const { frames, board } = project;
  if (!frames || !board) return;
  if (next === board) return frames;
  const used = new Set<number>();
  return next.scenes.map((s) => {
    if (board.bible !== next.bible) return null;
    const i = board.scenes.findIndex(
      (shot, index) => !used.has(index) && shot.prompt === s.prompt && shot.camera === s.camera,
    );
    if (i === -1) return null;
    used.add(i);
    return frames[i] ?? null;
  });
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
