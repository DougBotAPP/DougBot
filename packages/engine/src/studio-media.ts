import type { MediaModel, MediaQuote, MediaRef, MediaRequest, ZimMedia } from "@dougbot/adapters";
import { and, type Database, eq, schema, sql } from "@dougbot/db";
import { storedFileOfArtifact } from "./artifacts";
import { UUID } from "./authority";
import { sha256 } from "./crypto";
import { ConflictError, ValidationError } from "./errors";
import { pgSafeText } from "./format";
import {
  estimateCredits,
  MEDIA_REF_LIMITS,
  type MediaDeps,
  type MediaRow,
  mediaCatalog,
  mediaRefType,
  modelAspects,
  modelInputs,
  modelModes,
  refreshPersonGeneration,
  requireMediaWallet,
  settleGeneration,
  startGeneration,
  uploadMediaRef,
} from "./media-generation";
import { requireChangePermission } from "./organizations";
import { mapConcurrent } from "./studio-project";

export interface StudioShot {
  prompt: string;
  seconds: number;
  aspect: "16:9" | "9:16" | "1:1";
  preference: "economy" | "balanced" | "quality";
  referenceId?: string;
  still?: boolean;
}

export interface StudioQuote {
  model: string;
  quality: string;
  credits: number;
  seconds: number;
  /** Keep this with the approval. It binds the shot, input mode and Drive version without keeping an upload token. */
  configuration?: string;
}

type Input = "refs" | "firstFrame" | "text";

/** A v2 mode describes one whole request. Counts pooled across modes can include an edit requiring a video. */
function inputFor(model: MediaModel, quality: string, reference: boolean): Input | null {
  if (model.modes) {
    const modes = (model.modes[quality] ?? []).filter((entry) => !entry.video && !entry.lastFrame);
    if (!reference)
      return modes.some((entry) => entry.service === "text_to_video" && !entry.firstFrame) ? "text" : null;
    if (modes.some((entry) => entry.service === "multi_reference" && !entry.firstFrame && entry.images > 0))
      return "refs";
    return modes.some((entry) => entry.service === "first_n_last_frames" && entry.firstFrame) ? "firstFrame" : null;
  }
  const modes = modelModes(model, quality);
  if (!reference) return !modes || modes.includes("text_to_video") ? "text" : null;
  const inputs = modelInputs(model, quality);
  return inputs.images > 0 ? "refs" : inputs.firstFrame ? "firstFrame" : null;
}

const serviceMode = { text: "text_to_video", refs: "multi_reference", firstFrame: "first_n_last_frames" };

function resolution(quality: string) {
  const match = /^(\d+)(p|k)$/i.exec(quality);
  return match ? Number(match[1]) * (match[2]?.toLowerCase() === "k" ? 540 : 1) : 0;
}

interface Choice {
  request: MediaRequest & { quality: string };
  input: Input;
  estimate: number | null;
  cost: number;
  height: number;
}

const priced = (credits: number | null): credits is number =>
  credits !== null && Number.isSafeInteger(credits) && credits > 0;

/** Keep the edit's exact timing. Balanced buys the cheapest HD option, quality the highest resolution. */
function choose(models: MediaModel[], shot: StudioShot): Choice {
  const choices: Choice[] = [];
  const { prompt, aspect, seconds, preference } = shot;
  for (const model of models) {
    if (shot.still) {
      if (model.kind !== "image") continue;
      for (const quality of model.qualities) {
        if (
          !modelAspects(model, quality).includes(aspect) ||
          !model.prices?.[quality] ||
          (shot.referenceId && !modelInputs(model, quality).images)
        )
          continue;
        const request = { model: model.id, prompt, aspect, quality };
        const cost = estimateCredits([model], request);
        if (priced(cost))
          choices.push({
            request,
            input: shot.referenceId ? "refs" : "text",
            estimate: null,
            cost,
            height: resolution(quality),
          });
      }
      continue;
    }
    const d = model.durations;
    if (model.kind !== "video" || !d || seconds < d.min || seconds > d.max) continue;
    if (d.fixed?.length && !d.fixed.includes(seconds)) continue;
    for (const quality of model.qualities) {
      if (!modelAspects(model, quality).includes(aspect)) continue;
      const input = inputFor(model, quality, !!shot.referenceId);
      if (!input || !model.prices?.[quality]) continue;
      const request = {
        model: model.id,
        prompt,
        aspect,
        quality,
        seconds,
        audio: model.audio === "always",
        ...(modelModes(model, quality) ? { mode: serviceMode[input] } : {}),
      };
      // An older catalog lacks picture surcharges. Its base price is only for ranking, never for approval.
      const estimate = estimateCredits(
        [model],
        input === "refs" && shot.referenceId ? { ...request, refs: [shot.referenceId] } : request,
      );
      const cost = estimate ?? estimateCredits([model], request);
      if (priced(cost)) choices.push({ request, input, estimate, cost, height: resolution(quality) });
    }
  }
  const target = preference === "economy" ? 0 : preference === "balanced" ? 720 : Infinity;
  choices.sort(
    (a, b) => Math.min(target, b.height) - Math.min(target, a.height) || a.cost - b.cost || b.height - a.height,
  );
  const choice = choices[0];
  if (!choice)
    throw new ValidationError(
      shot.still ? "No priced image model supports this storyboard." : "No priced video model supports this shot",
      "studio.no_model",
    );
  return choice;
}

const changed = () => new ConflictError("The shot or its price changed. Review the new quote.", "studio.quote_changed");

function matches(request: MediaRequest, answer: MediaQuote) {
  return (
    answer.kind === (request.seconds === undefined ? "image" : "video") &&
    answer.model === request.model &&
    answer.quality === request.quality &&
    answer.seconds === (request.seconds ?? 0) &&
    answer.aspect === request.aspect &&
    answer.audio === (request.audio ?? false)
  );
}

async function referenceImage(deps: MediaDeps, orgId: string, userId: string, id: string) {
  const file = await storedFileOfArtifact(deps.artifacts, { type: "person", userId }, orgId, id);
  if (file.size > MEDIA_REF_LIMITS.image) throw new ValidationError("Image exceeds 12 MB", "media.ref_too_large");
  const store = await deps.artifacts.blobs.forConfig(orgId, file.storageConfigId);
  const object = await store.get(file.blobKey);
  if (!object || mediaRefType(object.body)?.kind !== "image")
    throw new ValidationError("Choose a JPEG, PNG or WebP image from Drive", "media.ref_type");
  return { bytes: object.body, version: file.version };
}

const QUOTE_CONCURRENCY = 8;

interface PrepareContext {
  zim: ZimMedia;
  models: MediaModel[];
  refs: Map<string, Promise<{ bytes: Uint8Array; version: number }>>;
  uploads: Map<string, Promise<MediaRef>>;
  signal?: AbortSignal;
}

function cached<V>(map: Map<string, Promise<V>>, key: string, load: () => Promise<V>): Promise<V> {
  const existing = map.get(key);
  if (existing) return existing;
  const pending = load();
  map.set(key, pending);
  return pending;
}

/** Only the final candidate can need an upload. Quote and start with the very same token on the spending path. */
async function prepare(
  deps: MediaDeps,
  orgId: string,
  userId: string,
  shot: StudioShot,
  approved?: StudioQuote,
  ctx?: PrepareContext,
) {
  if (
    !shot.prompt.trim() ||
    shot.prompt.length > 4000 ||
    pgSafeText(shot.prompt) !== shot.prompt ||
    !Number.isSafeInteger(shot.seconds) ||
    shot.seconds < 1 ||
    shot.seconds > 60 ||
    !["16:9", "9:16", "1:1"].includes(shot.aspect) ||
    !["economy", "balanced", "quality"].includes(shot.preference) ||
    (shot.referenceId !== undefined && !UUID.test(shot.referenceId))
  )
    throw new ValidationError("Invalid video shot", "studio.invalid_shot");
  const zim = ctx?.zim ?? (await requireMediaWallet(deps));
  const models = ctx?.models ?? (await mediaCatalog(zim, deps.db)).models;
  const { request, input, estimate } = choose(models, shot);
  const refId = shot.referenceId;
  const image = refId
    ? await (ctx
        ? cached(ctx.refs, refId, () => referenceImage(deps, orgId, userId, refId))
        : referenceImage(deps, orgId, userId, refId))
    : null;
  const configuration = sha256(
    JSON.stringify([orgId, userId, request, input, shot.preference, shot.referenceId, image?.version]),
  );
  if (
    approved &&
    (approved.configuration !== configuration ||
      approved.model !== request.model ||
      approved.quality !== request.quality ||
      approved.seconds !== (request.seconds ?? 0) ||
      !priced(approved.credits))
  )
    throw changed();

  let credits = estimate;
  // A v2 price needs no reference upload until approval. Always check the live service immediately before spending.
  if (approved || !image || credits === null) {
    if (image) {
      const token = await (ctx && refId
        ? cached(ctx.uploads, refId, () => uploadMediaRef(deps, orgId, image.bytes))
        : uploadMediaRef(deps, orgId, image.bytes));
      if (token.kind !== "image" || !token.ref) throw new ValidationError("Image upload failed", "media.ref_type");
      if (input === "refs") request.refs = [token.ref];
      else request.firstFrame = token.ref;
    }
    ctx?.signal?.throwIfAborted();
    const live = await zim.quote(request);
    if (!matches(request, live)) throw changed();
    credits = live.credits;
  }
  if (!priced(credits)) throw new ValidationError("Unknown video price", "studio.unknown_price");
  if (approved && credits !== approved.credits) throw changed();
  const quote: StudioQuote = {
    model: request.model,
    quality: request.quality,
    seconds: request.seconds ?? 0,
    credits,
    configuration,
  };
  return { request, quote, zim };
}

export async function quoteStudioShot(
  deps: MediaDeps,
  orgId: string,
  userId: string,
  shot: StudioShot,
): Promise<StudioQuote> {
  await requireChangePermission(deps.db, userId, orgId, "upload_files");
  return (await prepare(deps, orgId, userId, shot)).quote;
}

export async function quoteStudioShots(
  deps: MediaDeps,
  orgId: string,
  userId: string,
  shots: readonly StudioShot[],
  signal?: AbortSignal,
): Promise<StudioQuote[]> {
  signal?.throwIfAborted();
  await requireChangePermission(deps.db, userId, orgId, "upload_files");
  if (!shots.length) return [];
  signal?.throwIfAborted();
  const zim = await requireMediaWallet(deps);
  const { models } = await mediaCatalog(zim, deps.db);
  const ctx: PrepareContext = {
    zim,
    models,
    refs: new Map(),
    uploads: new Map(),
    signal,
  };
  return mapConcurrent(
    shots,
    QUOTE_CONCURRENCY,
    async (shot) => {
      signal?.throwIfAborted();
      return (await prepare(deps, orgId, userId, shot, undefined, ctx)).quote;
    },
    signal,
  );
}

type Result = { artifactId: string | null; generationId: string };

function result(row: Pick<MediaRow, "id" | "status" | "artifactId">): Result {
  if (row.status === "failed" || (row.status === "succeeded" && !row.artifactId))
    throw new ConflictError("Video generation failed", "studio.generation_failed");
  return { generationId: row.id, artifactId: row.artifactId };
}

/** Store only digests in the generation options, atomically with startGeneration's insert. No DB lock spans Zim. */
function tagged(zim: ZimMedia, studioKey: string, approval: string, credits: number): ZimMedia {
  return {
    ...zim,
    async generate(orgId, input) {
      const { generation, balance } = await zim.generate(orgId, input);
      // Zim accepts no conditional price on generate. Keep even a discrepant receipt for reconciliation.
      const { quality, aspect, seconds, audio } = generation.options;
      const correct =
        generation.actor.type === input.actor.type &&
        generation.actor.id === input.actor.id &&
        generation.prompt.trim() === input.request.prompt.trim() &&
        generation.credits === credits &&
        matches(input.request, { ...generation, quality, aspect, seconds, audio });
      const options = { quality, aspect, seconds, audio, studioKey, studioApproval: correct ? approval : null };
      return { generation: { ...generation, options }, balance };
    },
  };
}

type Start = { approval: string; pending: Promise<Result> };
const starting = new WeakMap<Database, Map<string, Start>>();

/** Same-process workers share a start. Across replicas and ambiguous network failures Zim deduplicates the key. */
export async function produceStudioShot(
  deps: MediaDeps,
  orgId: string,
  userId: string,
  shot: StudioShot,
  approved: StudioQuote,
  key: string,
  knownId?: string,
): Promise<Result> {
  if (!key.trim() || !approved) throw changed();
  await requireChangePermission(deps.db, userId, orgId, "upload_files");
  const id = `studio:${sha256(JSON.stringify([orgId, key]))}`;
  const approval = sha256(
    JSON.stringify([
      userId,
      !!shot.still,
      shot.prompt,
      shot.seconds,
      shot.aspect,
      shot.preference,
      shot.referenceId,
      approved.model,
      approved.quality,
      approved.seconds,
      approved.credits,
      approved.configuration,
    ]),
  );
  const calls = starting.get(deps.db) ?? new Map<string, Start>();
  const current = calls.get(id);
  if (current) {
    if (current.approval !== approval) throw changed();
    return current.pending;
  }
  starting.set(deps.db, calls);
  const pending = resumeOrStart().finally(() => calls.delete(id));
  calls.set(id, { approval, pending });
  return pending;

  function verify(row: MediaRow) {
    if (!("studioApproval" in row.options) || !row.options.studioApproval)
      throw new ConflictError(
        "The wallet returned a different generation. Check the receipt.",
        "studio.generation_mismatch",
      );
    if (row.userId !== userId || row.options.studioApproval !== approval) throw changed();
  }

  async function resumeOrStart() {
    const media = schema.mediaGenerations;
    let existing: MediaRow | undefined;
    if (knownId && UUID.test(knownId)) {
      const [byId] = await deps.db
        .select()
        .from(media)
        .where(and(eq(media.id, knownId), eq(media.orgId, orgId)))
        .limit(1);
      if (byId && "studioKey" in byId.options && byId.options.studioKey === id) {
        existing = byId;
      }
    }
    if (!existing) {
      const [byKey] = await deps.db
        .select()
        .from(media)
        .where(and(eq(media.orgId, orgId), sql`${media.options}->>'studioKey' = ${id}`))
        .limit(1);
      existing = byKey;
    }
    if (existing) {
      verify(existing);
      return result(
        existing.status === "running" ? await refreshPersonGeneration(deps, orgId, userId, existing.id) : existing,
      );
    }
    const {
      zim,
      request: { refs, firstFrame, ...request },
    } = await prepare(deps, orgId, userId, shot, approved);
    const { row, generation } = await startGeneration(
      { ...deps, zimMedia: tagged(zim, id, approval, approved.credits) },
      orgId,
      { type: "person", userId },
      { idempotencyKey: id, request, tokens: { refs, firstFrame } },
    );
    verify(row);
    return result(await settleGeneration(deps, row, generation, { post: false }));
  }
}
