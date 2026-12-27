import type {
  StudioAction,
  StudioBoard,
  StudioOutput,
  StudioProject,
  StudioScene,
  StudioStart,
  StudioSummary,
} from "@dougbot/ui/app-api";
import type { PickedFile } from "./team-logic";

export const MAX_SOURCES = 20;
export const MAX_SCENES = 40;
export const MAX_STUDIO_BYTES = 8 * 1024 ** 3;
export const fitsStudio = (files: PickedFile[]) =>
  files.length <= MAX_SOURCES && files.reduce((total, file) => total + (file.size ?? 0), 0) <= MAX_STUDIO_BYTES;
export const validVoice = (value: string) => !value.trim() || /^[a-zA-Z0-9_-]{1,100}$/.test(value.trim());

export const working = (stage: StudioSummary["stage"]) =>
  stage === "planning" || stage === "quoting" || stage === "generating" || stage === "rendering";

export function startInput(input: StudioStart): StudioStart | null {
  const { count, sources } = input;
  const brief = input.brief.trim();
  if (
    !brief ||
    brief.length > 4000 ||
    input.bible.trim().length > 4000 ||
    input.client.trim().length > 120 ||
    !validVoice(input.voice ?? "") ||
    !Number.isInteger(count) ||
    count < 1 ||
    count > MAX_SCENES ||
    sources.length > MAX_SOURCES
  )
    return null;
  return {
    ...input,
    brief,
    client: input.client.trim(),
    bible: input.bible.trim(),
    mode: sources.length ? input.mode : "plan",
  };
}

/** A retry after an interrupted transfer reuses the finished uploads, still in the order of the picker. */
export async function uploadFootage(
  files: PickedFile[],
  saved: Map<PickedFile, string>,
  signal: AbortSignal,
  upload: (file: PickedFile, index: number) => Promise<string>,
): Promise<string[] | null> {
  if (!fitsStudio(files)) return null;
  const ids = [];
  for (const [index, file] of files.entries()) {
    if (signal.aborted) return null;
    const id = saved.get(file) ?? (await upload(file, index));
    saved.set(file, id);
    ids.push(id);
  }
  return signal.aborted ? null : ids;
}

export function latestMaster(outputs: StudioOutput[]) {
  return outputs.reduce<StudioOutput | undefined>(
    (last, item) => (item.kind === "master" && (!last || item.version > last.version) ? item : last),
    undefined,
  );
}

export function sceneLocked(project: StudioProject, index: number) {
  const review = project.review;
  return (
    review?.status === "approved" ||
    review?.status === "archived" ||
    review?.status === "locked" ||
    !!review?.scenes[index]?.approved
  );
}

export function moveShot(project: StudioProject, board: StudioBoard, index: number, by: -1 | 1) {
  return positionShot(project, board, index, index + by);
}

/** Source positions identify shots in the rendered review. They stay fixed even while making another version. */
export function editShot(project: StudioProject, board: StudioBoard, index: number, patch: Partial<StudioScene>) {
  const current = board.scenes[index];
  if (!current || sceneLocked(project, index)) return board;
  const next = { ...current, ...patch };
  if (next.sourceIndex !== current.sourceIndex && latestMaster(project.outputs)) return board;
  if (next.sourceIndex !== undefined && ("startMs" in patch || "endMs" in patch || "sourceIndex" in patch)) {
    const source = project.sources[next.sourceIndex];
    if (!source) return board;
    next.seconds = ((next.endMs ?? source.durationMs) - (next.startMs ?? 0)) / 1000;
  }
  return { ...board, scenes: board.scenes.map((scene, i) => (i === index ? next : scene)) };
}

/** Time fields accept either decimal separator and resolve to whole milliseconds. */
export function milliseconds(value: string) {
  return /^\d+(?:[.,]\d{0,3})?$/.test(value) ? Math.round(Number(value.replace(",", ".")) * 1000) : Number.NaN;
}

export function validScene(scene: StudioScene, sources: StudioProject["sources"]) {
  if (
    !scene.label.trim() ||
    scene.label.length > 120 ||
    scene.prompt.length > 1500 ||
    scene.camera.length > 400 ||
    scene.narration.length > 500 ||
    (scene.caption?.length ?? 0) > 200
  )
    return false;
  if (scene.sourceIndex === undefined)
    return (
      !sources.length &&
      !!scene.prompt.trim() &&
      Number.isInteger(scene.seconds) &&
      scene.seconds >= 3 &&
      scene.seconds <= 10
    );
  const source = sources[scene.sourceIndex];
  const start = scene.startMs ?? 0;
  const end = scene.endMs ?? source?.durationMs;
  return (
    !!source &&
    Number.isInteger(start) &&
    Number.isInteger(end) &&
    start >= 0 &&
    end > start &&
    end <= 21_600_000 &&
    end <= source.durationMs
  );
}

/** A quote only belongs to its saved revision. A null price reuses an existing shot or a source file. */
export function productionAction(
  project: Pick<StudioProject, "stage" | "prices" | "framesOnly">,
  edited: boolean,
): Extract<StudioAction, { kind: "produce" }> | null {
  if (project.stage !== "quoted" || edited) return null;
  const credits = project.prices?.reduce((total, price) => total + (price?.credits ?? 0), 0) ?? 0;
  return { kind: "produce", credits, ...(project.framesOnly ? { framesOnly: true } : {}) };
}

export type StudioDraft = { revision: number; board: StudioBoard };

/** A reviewer can approve a shot without bumping the studio revision while this page is in the background. */
export function draftConflict(project: StudioProject, draft: StudioDraft) {
  const saved = project.board;
  if (!saved || draft.revision !== project.revision || saved.scenes.length !== draft.board.scenes.length) return true;
  return saved.scenes.some((scene, i) => {
    const next = draft.board.scenes[i];
    if (!next || (scene.sourceIndex !== next.sourceIndex && latestMaster(project.outputs))) return true;
    return (
      sceneLocked(project, i) &&
      (draft.board.bible !== saved.bible ||
        (Object.keys({ ...scene, ...next }) as (keyof StudioScene)[]).some((key) => next[key] !== scene[key]))
    );
  });
}

/** Reorder the original objects, including any successful upload kept for a retry. */
export function moveFootage<T>(items: T[], from: number, to: number) {
  if (
    !Number.isInteger(from) ||
    !Number.isInteger(to) ||
    from === to ||
    Math.min(from, to) < 0 ||
    Math.max(from, to) >= items.length
  )
    return items;
  const next = items.slice();
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}

export function positionShot(project: StudioProject, board: StudioBoard, from: number, to: number) {
  if (latestMaster(project.outputs) || !board.scenes[from] || !board.scenes[to]) return board;
  for (let i = Math.min(from, to); i <= Math.max(from, to); i++) if (sceneLocked(project, i)) return board;
  const scenes = moveFootage(board.scenes, from, to);
  return scenes === board.scenes ? board : { ...board, scenes };
}

export function productionMetrics(views: string, retention: string, drop: string, notes: string, durationMs: number) {
  const percent = Number(retention.replace(",", "."));
  const at = drop ? milliseconds(drop) : undefined;
  if (
    !/^\d+$/.test(views) ||
    Number(views) < 1 ||
    Number(views) > 1e12 ||
    !/^\d+(?:[.,]\d+)?$/.test(retention) ||
    !Number.isFinite(percent) ||
    percent > 100 ||
    (at !== undefined && (!Number.isFinite(at) || at > durationMs)) ||
    notes.length > 500
  )
    return null;
  return { views: Number(views), retention: percent, notes, ...(at === undefined ? {} : { dropAtMs: at }) };
}
