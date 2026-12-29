import type { VoiceOut } from "@dougbot/adapters";
import { and, eq, schema } from "@dougbot/db";
import type { StudioBoard, StudioPrice } from "@dougbot/ui/app-api";
import { timedScenes } from "@dougbot/ui/studio-frames";
import { ConflictError, ValidationError } from "./errors";
import type { ModelGateway } from "./gateway";
import type { MediaDeps } from "./media-generation";
import { requireChangePermission } from "./organizations";
import { allowedText, inspectSources, productionTitle, renderCut } from "./studio-cut";
import { directStudio } from "./studio-director";
import { produceStudioShot, quoteStudioShots, type StudioShot } from "./studio-media";
import {
  checkLocks,
  editBoard,
  mapConcurrent,
  masterOf,
  type StudioRow,
  type StudioWork,
  studioBoard,
  studioHistory,
} from "./studio-project";
import { submitStudioReview } from "./studio-review";
import { scenesOf } from "./video-review-scenes";
import type { VideoReviewDeps } from "./video-reviews";
import { requireVideoReview } from "./video-reviews";

export interface StudioDeps {
  reviews: VideoReviewDeps;
  media: MediaDeps;
  gateway: ModelGateway;
  voice: VoiceOut | null;
}

// A fresh edit references one reviewed file. No prior decisions, notes or generation approvals carry over.
async function recut(deps: StudioDeps, row: StudioRow, w: StudioWork): Promise<StudioBoard> {
  const source = w.input.fromReview;
  const file = w.sources[0];
  if (!source || !file) throw new ValidationError("Choose a reviewed file.");
  const { db } = deps.reviews;
  const review = await requireVideoReview(db, row.userId, row.orgId, source.id);
  const v = schema.videoReviewVersions;
  const [version] = await db
    .select()
    .from(v)
    .where(and(eq(v.orgId, row.orgId), eq(v.reviewId, source.id), eq(v.version, source.version)));
  if (
    review.status === "archived" ||
    review.medium !== "video" ||
    review.version !== source.version ||
    !version ||
    version.artifactId !== w.input.sources[0]
  )
    throw new ConflictError("Check the latest review version.");
  const saved = scenesOf(version);
  const chapters = saved.length ? saved : timedScenes(file.durationMs);
  const pt = w.input.language === "pt";
  return {
    title: w.title,
    bible: "",
    summary: pt ? "Cópia para edição por cenas." : "Copy for scene editing.",
    scenes: chapters.map(({ label, startMs, endMs }, i) => {
      const end = i === chapters.length - 1 ? file.durationMs : endMs;
      return {
        sourceIndex: 0,
        startMs,
        endMs: end,
        seconds: (end - startMs) / 1000,
        label: label.trim() || `${pt ? "Cena" : "Scene"} ${i + 1}`,
        prompt: "",
        camera: "",
        narration: "",
      };
    }),
  };
}

function assemble(w: StudioWork): StudioBoard {
  return {
    title: w.title,
    bible: w.input.bible,
    summary:
      w.input.language === "pt"
        ? "Montei os arquivos na ordem de envio e cortei as pausas longas."
        : "Assembled in upload order and trimmed long pauses.",
    scenes: w.sources.map((s, sourceIndex) => ({
      sourceIndex,
      startMs: 0,
      endMs: s.durationMs,
      seconds: s.durationMs / 1000,
      trimSilence: true,
      label: s.name.slice(0, 120),
      prompt: "",
      camera: "",
      narration: "",
    })),
  };
}

async function shot(deps: StudioDeps, row: StudioRow, w: StudioWork, i: number): Promise<StudioShot> {
  const s = w.board?.scenes[i];
  if (!s || s.sourceIndex !== undefined) throw new ValidationError("Missing scene prompt.");
  const { preference, aspect } = w.input;
  const referenceId = (!w.framesOnly && !w.skipPreviews ? w.frames?.[i] : null) ?? w.input.referenceId;
  const prompt = [
    s.prompt,
    s.camera,
    w.framesOnly
      ? "Storyboard keyframe, a single finished image, no lettering."
      : "Keep this shot free of captions and background music.",
    w.board?.bible.slice(0, 1900),
  ]
    .filter(Boolean)
    .join("\n");
  return {
    still: !!w.framesOnly,
    prompt: await allowedText(deps, row, prompt),
    seconds: s.seconds,
    aspect,
    preference,
    ...(referenceId ? { referenceId } : {}),
  };
}

async function ensureVoice(deps: StudioDeps, orgId: string, w: StudioWork) {
  const preset = w.input.voice;
  if (deps.voice && !w.resolvedVoice && (preset === "studio-female" || preset === "studio-male"))
    w.resolvedVoice = await deps.voice.defaultVoice(preset === "studio-female" ? "female" : "male");
  if (
    w.input.voice &&
    w.board?.scenes.some((s) => s.narration.trim()) &&
    (!deps.voice || (deps.voice.availableFor && !(await deps.voice.availableFor(orgId))))
  )
    throw new ValidationError("Set up a narration provider before producing.");
}

async function deliver(deps: StudioDeps, row: StudioRow, w: StudioWork) {
  const pending = w.submission;
  const board = w.derivative ? w.previous?.board : w.board;
  if (!pending || !board) throw new ValidationError("Missing cut.");
  const master = w.derivative ? undefined : masterOf(w);
  const receipt = await submitStudioReview(deps.reviews, row.orgId, row.userId, {
    production: { id: row.id, revision: row.revision },
    artifactId: pending.artifactId,
    title: productionTitle(w),
    client: w.client,
    brief: w.input.brief,
    note: board.summary,
    scenes: pending.scenes,
    unchanged: pending.unchanged,
    ...(master ? { reviewId: master.reviewId, version: master.version, priorScenes: pending.prior ?? [] } : {}),
  });
  w.outputs.push({
    ...receipt,
    artifactId: pending.artifactId,
    coverId: pending.coverId,
    durationMs: pending.durationMs,
    kind: w.derivative?.format ?? "master",
    aspect: w.derivative?.aspect ?? w.input.aspect,
    createdAt: new Date().toISOString(),
  });
  if (!w.derivative) {
    w.previous = { board, timing: pending.scenes, clips: w.clips };
    delete w.metrics;
  }
  w.stage = "ready";
  delete w.derivativeScenes;
  delete w.derivative;
  delete w.submission;
  delete w.prices;
  delete w.jobKey;
}

// One durable transition at a time. Never hold a PostgreSQL transaction over rendering or a provider.
export async function advanceStudio(
  deps: StudioDeps,
  row: StudioRow,
  w: StudioWork,
  current: () => Promise<boolean>,
  signal: AbortSignal,
) {
  const { orgId, userId } = row;
  const { db } = deps.reviews;
  const { input } = w;
  await requireChangePermission(db, userId, orgId, "upload_files");
  if (w.stage === "planning") {
    w.memory = await studioHistory(db, row);
    const { sources, samples } = input.sources.length
      ? await inspectSources(deps, row, w, signal)
      : { sources: [], samples: [] };
    w.sources = sources;
    const board = input.fromReview
      ? await recut(deps, row, w)
      : input.mode === "local"
        ? assemble(w)
        : await directStudio(
            { db, gateway: deps.gateway },
            {
              ...input,
              orgId,
              userId,
              sources: w.sources,
              memory: w.memory,
              signal,
              samples,
              scheduled: !!w.scheduled,
            },
          );
    editBoard(w, studioBoard.parse(board) as StudioBoard);
    if (input.mode !== "plan") await ensureVoice(deps, orgId, w);
    w.stage = input.mode === "plan" ? "draft" : "rendering";
    return 0;
  }
  if (!w.board) throw new ValidationError("Create a storyboard first.");
  if (w.stage === "quoting") {
    await checkLocks(db, orgId, w, w.board);
    if (!w.framesOnly) await ensureVoice(deps, orgId, w);
    signal.throwIfAborted();
    const pending: number[] = [];
    for (let i = 0; i < w.clips.length; i++) {
      if (!(w.framesOnly ? w.frames?.[i] : w.clips[i])) pending.push(i);
    }
    const prices: (StudioPrice | null)[] = w.clips.map(() => null);
    if (pending.length) {
      const shots = await mapConcurrent(
        pending,
        8,
        async (i) => {
          signal.throwIfAborted();
          return shot(deps, row, w, i);
        },
        signal,
      );
      const quoted = await quoteStudioShots(deps.media, orgId, userId, shots, signal);
      for (const [k, i] of pending.entries()) prices[i] = quoted[k] ?? null;
    }
    w.prices = prices;
    w.stage = "quoted";
    return 0;
  }
  if (w.stage === "generating") {
    await checkLocks(db, orgId, w, w.board);
    const dest = w.framesOnly ? w.frames : w.clips;
    if (!dest) throw new ConflictError("Confirm the budget again.");
    const i = dest.findIndex((c) => !c);
    const q = w.prices?.[i];
    if (!q || !w.jobKey) throw new ConflictError("Confirm the budget again.");
    const request = await shot(deps, row, w, i);
    if (!(await current())) return 0;
    const knownId = w.pending?.at === i ? w.pending.generationId : undefined;
    const result = await produceStudioShot(
      deps.media,
      orgId,
      userId,
      request,
      q,
      `${row.id}/${w.jobKey}/${i}`,
      knownId,
    );
    if (!result.artifactId) {
      w.pending =
        w.pending?.at === i
          ? { ...w.pending, generationId: result.generationId }
          : { at: i, since: Date.now(), generationId: result.generationId };
      if (Date.now() - w.pending.since > 3600000)
        throw new ConflictError("The clip has not arrived yet. Check the generation before retrying.");
      return 10000;
    }
    dest[i] = result.artifactId;
    w.spent += q.credits;
    delete w.pending;
    if (dest.every(Boolean)) {
      if (w.framesOnly) {
        w.stage = "draft";
        delete w.framesOnly;
        delete w.jobKey;
        delete w.prices;
      } else w.stage = "rendering";
    }
    return 0;
  }
  if (w.stage === "rendering") {
    // Keep the artifact ID before opening a review. A dropped response can then be replayed safely.
    if (w.submission) {
      await deliver(deps, row, w);
      return 0;
    }
    const prior = w.derivative ? undefined : await checkLocks(db, orgId, w, w.board);
    if (!w.derivative || w.derivative.format === "translation") await ensureVoice(deps, orgId, w);
    const cut = await renderCut(deps, row, w, signal);
    w.submission = { ...cut, ...(prior ? { prior } : {}) };
    return 0;
  }
  throw new ConflictError("This project is not running.");
}
