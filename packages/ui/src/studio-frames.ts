import type { StudioBoard, StudioProject, StudioScene } from "./studio-api";

/** A still follows its shot through moves and copy edits. Consume duplicate prompts in order. */
export function storyboardFrames(
  project: Pick<StudioProject, "board" | "frames">,
  next: StudioBoard,
): (string | null)[] | undefined {
  const { frames, board } = project;
  if (!frames || !board) return;
  if (next === board) return frames;
  if (board.bible !== next.bible) return next.scenes.map(() => null);
  // Length-prefix the prompt so any separator in either field is unambiguous.
  const key = ({ prompt, camera }: StudioScene) => `${prompt.length}:${prompt}${camera}`;
  const stacks = new Map<string, (string | null)[]>();
  for (let i = board.scenes.length - 1; i >= 0; i--) {
    const id = key(board.scenes[i] as StudioScene);
    const stack = stacks.get(id);
    const frame = frames[i] ?? null;
    if (stack) stack.push(frame);
    else stacks.set(id, [frame]);
  }
  return next.scenes.map((shot) => stacks.get(key(shot))?.pop() ?? null);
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
