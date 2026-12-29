import type { StudioBoard, StudioProject, StudioScene, StudioSummary } from "@dougbot/ui/app-api";

export const running = ({ stage }: StudioSummary) =>
  stage === "planning" || stage === "quoting" || stage === "generating" || stage === "rendering";

export function stageLabel({ stage }: StudioSummary, pt: boolean) {
  return {
    planning: pt ? "Planejando as cenas" : "Planning scenes",
    draft: pt ? "Rascunho" : "Draft",
    quoting: pt ? "Calculando créditos" : "Calculating credits",
    quoted: pt ? "Orçamento pronto" : "Quote ready",
    generating: pt ? "Gerando cenas" : "Generating scenes",
    rendering: pt ? "Montando o vídeo" : "Rendering video",
    ready: pt ? "Vídeo pronto" : "Video ready",
    failed: pt ? "Falha na produção" : "Production failed",
    stopped: pt ? "Produção interrompida" : "Production stopped",
  }[stage];
}

const CREDITS_FMT_PT = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 20 });
const CREDITS_FMT_EN = new Intl.NumberFormat("en", { maximumFractionDigits: 20 });

export const creditsLabel = (amount: number, pt: boolean) =>
  `${(pt ? CREDITS_FMT_PT : CREDITS_FMT_EN).format(amount)} ${pt ? (amount === 1 ? "crédito" : "créditos") : amount === 1 ? "credit" : "credits"}`;

export function masterOf(project: StudioProject) {
  return project.outputs.findLast((output) => output.kind === "master");
}

export function locked(project: StudioProject, index?: number) {
  const review = project.review;
  return (
    !!review &&
    (["approved", "locked", "archived"].includes(review.status) ||
      (index !== undefined && !!review.scenes[index]?.approved))
  );
}

// A quote belongs to exactly one saved revision. A free assembly can have no prices.
export function quotedCredits(project: StudioProject, edited: boolean) {
  if (edited || project.stage !== "quoted") return null;
  return project.prices?.reduce((sum, price) => sum + (price?.credits ?? 0), 0) ?? 0;
}

export function duration(scene: StudioScene) {
  return scene.endMs !== undefined ? (scene.endMs - (scene.startMs ?? 0)) / 1000 : scene.seconds;
}

export function invalidShot(project: StudioProject, board: StudioBoard) {
  return board.scenes.findIndex((scene) => {
    if (!scene.label.trim()) return true;
    if (!project.input.sources.length)
      return !scene.prompt.trim() || !Number.isInteger(scene.seconds) || scene.seconds < 3 || scene.seconds > 10;
    const source = project.sources[scene.sourceIndex ?? -1];
    return !source || (scene.startMs ?? 0) < 0 || !(duration(scene) > 0) || (scene.endMs ?? 0) > source.durationMs;
  });
}

export function sameScene(scene: StudioScene, other?: StudioScene) {
  return (
    !!other && (Object.keys({ ...scene, ...other }) as (keyof StudioScene)[]).every((key) => scene[key] === other[key])
  );
}

// Approvals can change in Review without changing the project's revision.
export function draftConflict(project: StudioProject, revision: number, board: StudioBoard) {
  const before = project.board;
  return (
    revision !== project.revision ||
    !before ||
    before.scenes.length !== board.scenes.length ||
    board.scenes.some(
      (scene, index) =>
        locked(project, index) && (before.bible !== board.bible || !sameScene(scene, before.scenes[index])),
    )
  );
}
