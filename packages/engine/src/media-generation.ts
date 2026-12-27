import {
  MEDIA_MODES,
  type MediaActor,
  type MediaGeneration,
  type MediaModeEntry,
  type MediaModel,
  type MediaPack,
  type MediaRef,
  type MediaRefKind,
  type MediaRequest,
  type MediaRequestMode,
  type ZimMedia,
  ZimMediaError,
} from "@dougbot/adapters";
import { and, type Database, type Executor, eq, gte, inArray, isNull, lt, ne, or, schema, sql } from "@dougbot/db";
import type * as AppApi from "@dougbot/ui/app-api";
import { getAgentCached } from "./agents";
import {
  type ArtifactActor,
  type ArtifactDeps,
  createFileArtifact,
  fileArtifacts,
  storedFileOfArtifact,
} from "./artifacts";
import { hasOrgResource, markOrgResource } from "./cache";
import { folderAtPath } from "./drive-folders";
import { ConflictError, NotFoundError, ValidationError } from "./errors";
import { publishMessageCreated } from "./events";
import type { MachineCaller } from "./machine-hub";
import { drawOnPlan, PLAN_IMAGE_NAMES, type PlanImageKind } from "./media-plan";
import { insertMessage, messageView } from "./messages";
import { enqueue, type JobHandler, PermanentJobError } from "./outbox";
import { ACTIVE_RUN_STATUSES } from "./run-inbox";
import type { GenerationLook } from "./run-tools";
import { replyThreadOf } from "./runs";
import {
  PROMPT_LIST_GRACE_MS,
  type ToolContext,
  type ToolDefinition,
  type ToolOutput,
  type ToolSource,
} from "./tools/types";
import { monthStartUtc } from "./usage";

/**
 * Images and videos generated from the workspace's credit wallet (ADR doug-0011).
 *
 * The Zim Mídia service holds the provider keys, the price list and the wallet; this file keeps who asked, saves the
 * finished file in the Drive and gives agents `generate_image` and `generate_video`. A generation is created once
 * per tool call (`run:<run>:<tool call>` is the service's idempotency key), so a retried call never pays twice. An
 * agent spends at most its `media_monthly_credits` a month, and a generation priced above its `media_ask_above`
 * becomes an approval request in the chat before anything is spent.
 */

const { mediaGenerations, agentRuns } = schema;

export const GENERATE_IMAGE_TOOL = "generate_image";
export const GENERATE_VIDEO_TOOL = "generate_video";
export const MEDIA_POLL_JOB = "media.poll";

/** How long `generate_image` waits for the picture inside the call before it hands the rest to `media.poll`. */
const IMAGE_WAIT_MS = 150_000;
// Measured 2026-12-08: Nano Banana 2.1 at 2K finished in the service 34 s after the ask and reached the Drive 3.7 s
// later, most of that this wait between looks. The service asks its provider again on a look past 1 s.
const POLL_EVERY_MS = 1_500;
/** The job's rhythm while the service says a generation is running, and when it stops asking. */
const JOB_EVERY_MS = 10_000;
const JOB_GIVE_UP_MS = 60 * 60_000;

export interface MediaDeps {
  db: Database;
  zimMedia: ZimMedia | null;
  artifacts: ArtifactDeps;
  /**
   * Told the balance a generation's answer (or its refusal for credits) carries, for the wallet's low and empty
   * notices (docs/adr/doug-0135-doug-wallet.md, addendum 2026-12-06): `DougWallet.observe`.
   */
  observeWallet?: ((orgId: string, spendable: number) => void) | null;
  /**
   * The connected computers, for an agent whose `generate_image` draws on a ChatGPT or Gemini plan
   * (docs/adr/doug-0159-images-from-a-plan.md); absent: only the wallet draws.
   */
  machines?: MachineCaller | null;
}

export type MediaRow = typeof mediaGenerations.$inferSelect;

// ---------- the catalog, cached ----------

type Catalog = { models: MediaModel[]; packs: MediaPack[] };
type CatalogEntry = { until: number; value?: Catalog; pending?: Promise<Catalog> };
let catalogs = new WeakMap<ZimMedia, WeakMap<Database | ZimMedia, CatalogEntry>>();

// A request without storage cannot borrow a database's fallback or prevent a later read from saving it.
function catalogEntry(zim: ZimMedia, db?: Database) {
  let stores = catalogs.get(zim);
  if (!stores) {
    stores = new WeakMap();
    catalogs.set(zim, stores);
  }
  let entry = stores.get(db ?? zim);
  if (!entry) {
    entry = { until: 0 };
    stores.set(db ?? zim, entry);
  }
  return entry;
}
const CATALOG_TTL_MS = 10 * 60_000;
/** A kept catalog read because the service didn't answer is asked again after this, not on every call. */
const KEPT_RETRY_MS = 60_000;

/**
 * The media catalog (docs/adr/doug-0168-media-catalog-in-the-cloud.md): the service's, ten minutes in memory, kept in
 * `instance_media_catalog` with `db` so that when the service or DougBot's relay doesn't answer the models, their
 * ways in and their prices stay (generating still needs the service). Without `db`, or with nothing kept yet, the
 * service's refusal stands.
 */
export async function mediaCatalog(zim: ZimMedia, db?: Database): Promise<Catalog> {
  const entry = catalogEntry(zim, db);
  if (entry.value && entry.until > Date.now()) return entry.value;
  entry.pending ??= readCatalog(entry, zim, db).finally(() => {
    delete entry.pending;
  });
  return entry.pending;
}

async function readCatalog(entry: CatalogEntry, zim: ZimMedia, db?: Database): Promise<Catalog> {
  let value: Catalog;
  try {
    value = await zim.catalog();
  } catch (error) {
    const kept = db ? await keptCatalog(db).catch(() => null) : null;
    if (!kept) throw error;
    entry.until = Date.now() + KEPT_RETRY_MS;
    entry.value = kept;
    return kept;
  }
  entry.until = Date.now() + CATALOG_TTL_MS;
  entry.value = value;
  // Kept only when it lists models: an empty answer (a service with no provider up) never replaces a good one.
  if (db && value.models?.length) await keepCatalog(db, value).catch(() => {});
  return value;
}

async function keptCatalog(db: Database): Promise<Catalog | null> {
  const [row] = await db
    .select({ catalog: schema.instanceMediaCatalog.catalog })
    .from(schema.instanceMediaCatalog)
    .where(eq(schema.instanceMediaCatalog.id, 1));
  const catalog = row?.catalog as Catalog | undefined;
  return catalog && Array.isArray(catalog.models) ? catalog : null;
}

async function keepCatalog(db: Database, catalog: Catalog): Promise<void> {
  const values = { catalog, fetchedAt: new Date() };
  await db
    .insert(schema.instanceMediaCatalog)
    .values({ id: 1, ...values })
    .onConflictDoUpdate({ target: schema.instanceMediaCatalog.id, set: values });
}

/** Tests start from an empty cache. */
export function forgetMediaCatalog() {
  catalogs = new WeakMap();
}

/**
 * The price of a request from the cached catalog, the same arithmetic as the service (`debit`: half to even, at
 * least 10). Null when the request doesn't fit the model (the service refuses it anyway, before any charge) and when
 * it carries a reference video, whose own seconds can count too: only the service's quote knows (`quoteCredits`).
 */
export function estimateCredits(models: MediaModel[], request: Partial<MediaRequest>): number | null {
  const model = models.find((m) => m.id === request.model);
  if (!model || request.videoRefs?.length) return null;
  const quality = request.quality ?? model.defaultQuality;
  const price = model.prices[quality];
  if (price === undefined) return null;
  const extra = refsExtra(model, quality, request.refs?.length ?? 0);
  if (extra === null) return null;
  if (typeof price === "number") return extra ? debit((model.refPrices?.[quality]?.base ?? price) + extra) : price;
  const silent = model.audio === "none" || (model.audio === "optional" && request.audio === false);
  const perUnit = silent ? price.silentCredits : price.credits;
  const d = model.durations;
  const asked = Math.round(request.seconds ?? d?.default ?? 5);
  const seconds = d?.fixed?.length ? (d.fixed.find((s) => s >= asked) ?? Math.max(...d.fixed)) : asked;
  return debit((price.perSecond ? perUnit * seconds : perUnit) + extra);
}

/**
 * What `count` reference pictures add at `quality` (a catalog v2's `refPrices`, such as GPT Image's per picture or
 * MiniMax H3's past the fifth): 0 with none or where they cost nothing; null when there are some and the catalog is
 * older than v2, so the price is the service's quote rather than one that leaves them out. The client's `mediaPrice`
 * reads the same.
 */
export function refsExtra(model: MediaModel, quality: string, count: number): number | null {
  if (count <= 0) return 0;
  if (!model.refPrices) return null;
  const rule = model.refPrices[quality];
  return rule ? Math.max(0, count - rule.free) * rule.credits : 0;
}

/**
 * The price of a request ready to send: the catalog's arithmetic, or the service's quote where the catalog can't say
 * it: a reference video (the Studio's rule, such as Seedance 2.5 also charging the input's seconds, lives there) or
 * reference pictures an older catalog says nothing of.
 */
export async function quoteCredits(zim: ZimMedia, models: MediaModel[], request: MediaRequest): Promise<number | null> {
  const local = estimateCredits(models, request);
  if (local !== null || !(request.videoRefs?.length || request.refs?.length)) return local;
  return (await zim.quote(request)).credits;
}

function debit(value: number): number {
  const floor = Math.floor(value);
  const half = Math.abs(value - floor - 0.5) < 1e-8;
  return Math.max(10, half ? (floor % 2 === 0 ? floor : floor + 1) : Math.round(value));
}

// ---------- what a model takes ----------

/** What one model takes at one quality, from `inputs`, the older fields and `modesByQuality`. */
export interface ModelInputs {
  images: number;
  videos: number;
  audios: number;
  firstFrame: boolean;
  lastFrame: boolean;
  /** References or frames, never both. */
  framesOrRefs: boolean;
}

/**
 * Reads the catalog's description of a model's inputs at a quality. An image model takes `maxRefs` pictures. A video
 * model takes what `inputs` says, narrowed by the quality's modes when the catalog lists them: reference images need
 * `multi_reference`, audios `multi_reference` or `video_reference`, videos a reference, edit or extend mode, frames
 * `first_n_last_frames`. A model that takes only a first frame (`firstFrameOnly`) takes no reference image or last
 * frame. The web page reads the same rules (`packages/client/src/media/inputs.ts`).
 */
export function modelInputs(model: MediaModel, quality?: string): ModelInputs {
  const none = { images: 0, videos: 0, audios: 0, firstFrame: false, lastFrame: false, framesOrRefs: false };
  if (model.kind === "image") return { ...none, images: model.maxRefs ?? model.inputs?.images ?? 0 };
  const q = quality ?? model.defaultQuality;
  // A catalog v2 says each way in (docs/adr/doug-0168-media-catalog-in-the-cloud.md): the most any of them takes.
  const entries = model.modes ? (model.modes[q] ?? []) : null;
  if (entries) {
    const most = (pick: (e: MediaModeEntry) => number) => Math.max(0, ...entries.map(pick));
    const out: ModelInputs = {
      images: most((e) => e.images),
      videos: most((e) => e.videos + (e.video ? 1 : 0)),
      audios: most((e) => e.audios),
      firstFrame: entries.some((e) => e.firstFrame),
      lastFrame: entries.some((e) => e.lastFrame),
      framesOrRefs: false,
    };
    out.framesOrRefs = out.firstFrame && out.images + out.videos + out.audios > 0;
    return out;
  }
  const i = model.inputs;
  const firstFrame = i?.firstFrame ?? model.firstFrame ?? false;
  const out: ModelInputs = {
    images: i ? (i.imagesByQuality?.[q] ?? i.images) : 0,
    videos: i?.videos ?? 0,
    audios: i?.audios ?? 0,
    firstFrame,
    lastFrame: firstFrame && (i?.lastFrame ?? false),
    framesOrRefs: i?.framesOrRefs ?? false,
  };
  if (i?.firstFrameOnly) {
    out.images = 0;
    out.lastFrame = false;
  }
  const modes = model.modesByQuality?.[q];
  if (modes) {
    const has = (...names: string[]) => names.some((n) => modes.includes(n));
    if (!has("multi_reference")) out.images = 0;
    if (!has("multi_reference", "video_reference")) out.audios = 0;
    if (!has("multi_reference", "video_reference", "edit", "extend")) out.videos = 0;
    if (!has("first_n_last_frames")) {
      out.firstFrame = false;
      out.lastFrame = false;
    }
  }
  // The service never takes frames and references in one request (the Zim Studio's rule), so a model that takes
  // both makes the person pick one side.
  out.framesOrRefs = out.firstFrame && out.images + out.videos + out.audios > 0;
  return out;
}

/** The aspects a model offers at a quality. */
export function modelAspects(model: MediaModel, quality?: string): string[] {
  return model.aspectsByQuality?.[quality ?? model.defaultQuality] ?? model.aspects;
}

/**
 * The Studio's modes a model lists at a quality, the service's names (a catalog v2's `modes` first, so a mode added
 * in the cloud is one an agent may name); null when the catalog lists none for it.
 */
export function modelModes(model: MediaModel, quality?: string): string[] | null {
  const q = quality ?? model.defaultQuality;
  const entries = model.modes?.[q];
  if (entries?.length) return [...new Set(entries.map((e) => e.service))];
  return model.modesByQuality?.[q] ?? null;
}

/** Every mode an agent may name for the models of a kind: the six the service always had, and any the catalog adds. */
export function catalogModeNames(models: MediaModel[]): string[] {
  const names = new Set<string>(MEDIA_MODES);
  for (const m of models) for (const q of m.qualities) for (const name of modelModes(m, q) ?? []) names.add(name);
  return [...names];
}

/** Why a request's files don't fit the model, in words for an agent; null when they do. */
export function inputsRefusal(
  model: MediaModel,
  quality: string | undefined,
  given: { images: number; videos: number; audios: number; firstFrame: boolean; lastFrame: boolean },
  mode?: MediaRequestMode,
): string | null {
  const can = modelInputs(model, quality);
  const at = `${model.label} at ${quality ?? model.defaultQuality}`;
  if (mode) {
    const modes = modelModes(model, quality);
    if (modes && !modes.includes(mode)) return `${at} has no ${mode} mode (it has ${modes.join(", ")}).`;
    // Edit and extend work on one clip: the one in video_reference_ids.
    if ((mode === "edit" || mode === "extend") && given.videos !== 1)
      return `The ${mode} mode takes exactly one video in video_reference_ids.`;
    if ((mode === "edit" || mode === "extend" || mode === "multi_reference") && (given.firstFrame || given.lastFrame))
      return `The ${mode} mode takes no opening or closing image.`;
    if (mode === "text_to_video" && (given.images + given.videos + given.audios > 0 || given.firstFrame))
      return "The text_to_video mode takes no files.";
  }
  if (given.lastFrame && !given.firstFrame) return "A last frame needs a first frame too.";
  if (given.firstFrame && !can.firstFrame) return `${at} takes no first frame.`;
  if (given.lastFrame && !can.lastFrame) return `${at} takes no last frame.`;
  const counts: [number, number, string][] = [
    [given.images, can.images, "reference image"],
    [given.videos, can.videos, "reference video"],
    [given.audios, can.audios, "reference audio"],
  ];
  for (const [n, max, what] of counts) {
    if (n > max) return max === 0 ? `${at} takes no ${what}.` : `${at} takes at most ${max} ${what}s.`;
  }
  if (given.firstFrame && given.images + given.videos + given.audios > 0)
    return `${model.label} takes references or frames, never both.`;
  return null;
}

// ---------- what an agent may spend ----------

/**
 * How long a reservation (`reserveAllowance`) counts when its run never came back for it: a process that died while
 * the service was asked. Far longer than a call to the service takes.
 */
const RESERVATION_TTL_MS = 10 * 60_000;

/**
 * Credits an agent's generations took this UTC month (failed ones gave theirs back), and what runs asking right now
 * hold of it (`reserveAllowance`).
 */
export async function agentMonthSpent(db: Executor, orgId: string, agentId: string, now = new Date()): Promise<number> {
  const [row] = await db
    .select({ total: sql<number>`coalesce(sum(${mediaGenerations.credits}), 0)::int` })
    .from(mediaGenerations)
    .where(
      and(
        eq(mediaGenerations.orgId, orgId),
        eq(mediaGenerations.agentId, agentId),
        ne(mediaGenerations.status, "failed"),
        or(
          ne(mediaGenerations.status, "reserved"),
          gte(mediaGenerations.createdAt, new Date(now.getTime() - RESERVATION_TTL_MS)),
        ),
        gte(mediaGenerations.createdAt, monthStartUtc(now)),
      ),
    );
  return row?.total ?? 0;
}

/**
 * Holds `credits` of an agent's monthly allowance before the service charges them. Its runs ask at the same time
 * (one per conversation, routine or consultation), and the row that counts a generation is written only once the
 * service took the credits: so, under a lock of the agent's, what the month took and what other runs hold is read
 * and, when this fits, a `reserved` row holds it until `startGeneration` puts the generation's own row in its place
 * or drops it. `credits` unknown (`null`): nothing held, as nothing could be checked.
 */
export async function reserveAllowance(
  db: Database,
  input: {
    orgId: string;
    agentId: string;
    limit: number;
    credits: number | null;
    kind: "image" | "video";
    model: string;
    prompt: string;
    runId?: string;
    channelId?: string;
    threadId?: string | null;
  },
): Promise<{ spent: number; refused: boolean; reservationId: string | null }> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`media-allowance:${input.agentId}`}))`);
    // What a run that died left: it no longer counts (`agentMonthSpent`), nor stays.
    await tx
      .delete(mediaGenerations)
      .where(
        and(
          eq(mediaGenerations.agentId, input.agentId),
          eq(mediaGenerations.status, "reserved"),
          lt(mediaGenerations.createdAt, new Date(Date.now() - RESERVATION_TTL_MS)),
        ),
      );
    const spent = await agentMonthSpent(tx, input.orgId, input.agentId);
    if (input.credits === null) return { spent, refused: false, reservationId: null };
    if (spent + input.credits > input.limit) return { spent, refused: true, reservationId: null };
    const id = crypto.randomUUID();
    await tx.insert(mediaGenerations).values({
      id,
      orgId: input.orgId,
      kind: input.kind,
      model: input.model,
      prompt: input.prompt,
      credits: input.credits,
      status: "reserved",
      agentId: input.agentId,
      runId: input.runId ?? null,
      channelId: input.channelId ?? null,
      threadId: input.threadId ?? null,
    });
    return { spent, refused: false, reservationId: id };
  });
}

const dropReservation = (db: Executor, id: string) =>
  db.delete(mediaGenerations).where(and(eq(mediaGenerations.id, id), eq(mediaGenerations.status, "reserved")));

// ---------- starting, following and saving ----------

export type MediaRequester =
  | { type: "person"; userId: string; name?: string }
  | { type: "agent"; agentId: string; runId: string; channelId: string; threadId: string | null; name?: string };

const MIB = 1024 * 1024;

/** The largest reference file of each kind: what the service takes. */
export const MEDIA_REF_LIMITS: Record<MediaRefKind, number> = { image: 12 * MIB, video: 50 * MIB, audio: 15 * MIB };

const KIND_WORDS: Record<MediaRefKind, string> = {
  image: "a JPEG, PNG or WebP picture",
  video: "an MP4, MOV or WebM video",
  audio: "an MP3, WAV, M4A, AAC or OGG audio",
};

const UPLOAD_REFS_CONCURRENCY = 8;

/** Files from the Drive become references the service can hand its provider (they expire there in a day). */
async function uploadRefs(
  deps: MediaDeps,
  zim: ZimMedia,
  orgId: string,
  actor: ArtifactActor,
  artifactIds: string[],
  kind: MediaRefKind,
): Promise<string[]> {
  if (artifactIds.length === 0) return [];
  if (artifactIds.length === 1) {
    return [(await driveFileRef(deps, zim, orgId, actor, artifactIds[0] as string, kind)).ref];
  }
  const tokens = new Array<string>(artifactIds.length);
  let next = 0;
  const workers = Math.min(UPLOAD_REFS_CONCURRENCY, artifactIds.length);
  await Promise.all(
    Array.from({ length: workers }, async () => {
      for (;;) {
        const i = next++;
        if (i >= artifactIds.length) return;
        tokens[i] = (await driveFileRef(deps, zim, orgId, actor, artifactIds[i] as string, kind)).ref;
      }
    }),
  );
  return tokens;
}

/**
 * One Drive file sent to the service as a reference, read as `actor` (who can't read it gets the Drive's own
 * refusal): its kind from its bytes, `kind` when the caller needs one, and each kind's own size limit.
 */
async function driveFileRef(
  deps: MediaDeps,
  zim: ZimMedia,
  orgId: string,
  actor: ArtifactActor,
  artifactId: string,
  kind?: MediaRefKind,
): Promise<MediaRef & { name: string }> {
  const stored = await storedFileOfArtifact(deps.artifacts, actor, orgId, artifactId);
  const object = await (await deps.artifacts.blobs.forConfig(orgId, stored.storageConfigId)).get(stored.blobKey);
  if (!object) throw new ValidationError(`The stored file of ${artifactId} is missing`);
  // An MP4 is an audio only by its brand, or here by its name when the caller asked for an audio.
  const audioName = /\.(m4a|aac|mp3|wav|ogg)$/i.test(stored.name);
  const type = mediaRefType(object.body, kind === "audio" || audioName ? "audio/" : undefined);
  if (!type || (kind && type.kind !== kind))
    throw new ValidationError(
      `"${stored.name}" isn't ${kind ? KIND_WORDS[kind] : "a picture, a video or an audio the models take"}`,
      "media.ref_type",
    );
  if (object.body.byteLength > MEDIA_REF_LIMITS[type.kind])
    throw new ValidationError(
      `"${stored.name}" is larger than ${MEDIA_REF_LIMITS[type.kind] / MIB} MB`,
      "media.ref_too_large",
    );
  const ref = await zim.uploadRef(orgId, object.body, type.contentType);
  return { ...ref, name: stored.name };
}

/**
 * A Drive file a person picked on the Mídia page (a generation of the workspace, a picture they keep there), sent to
 * the service as a reference without coming down to the browser and up again. The Drive decides whether they may
 * read it.
 */
export async function driveMediaRef(
  deps: MediaDeps,
  orgId: string,
  userId: string,
  artifactId: string,
): Promise<MediaRef & { name: string }> {
  const zim = await requireMediaWallet(deps);
  return driveFileRef(deps, zim, orgId, { type: "person", userId }, artifactId);
}

const ascii = (bytes: Uint8Array, from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));

/**
 * A reference file's kind and type from its first bytes, never from its name. An MP4 container holds a video or an
 * audio: its brand says which, or else `declared` (the browser's type) when it starts with `audio/`.
 */
export function mediaRefType(bytes: Uint8Array, declared?: string): { kind: MediaRefKind; contentType: string } | null {
  const b = bytes;
  if (b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { kind: "image", contentType: "image/jpeg" };
  if (b[0] === 0x89 && ascii(b, 1, 4) === "PNG") return { kind: "image", contentType: "image/png" };
  if (ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 12) === "WEBP") return { kind: "image", contentType: "image/webp" };
  if (ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 12) === "WAVE") return { kind: "audio", contentType: "audio/wav" };
  if (ascii(b, 0, 4) === "OggS") return { kind: "audio", contentType: "audio/ogg" };
  if (ascii(b, 0, 3) === "ID3") return { kind: "audio", contentType: "audio/mpeg" };
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3)
    return { kind: "video", contentType: "video/webm" };
  if (ascii(b, 4, 8) === "ftyp") {
    const brand = ascii(b, 8, 12);
    if (brand === "qt  ") return { kind: "video", contentType: "video/quicktime" };
    if (brand === "M4A " || brand === "M4B " || declared?.startsWith("audio/"))
      return { kind: "audio", contentType: "audio/mp4" };
    return { kind: "video", contentType: "video/mp4" };
  }
  // A bare frame header: ADTS AAC when the layer bits are 00, an MPEG audio frame (MP3) otherwise.
  if (b[0] === 0xff && ((b[1] ?? 0) & 0xe0) === 0xe0) {
    return ((b[1] ?? 0) & 0x06) === 0
      ? { kind: "audio", contentType: "audio/aac" }
      : { kind: "audio", contentType: "audio/mpeg" };
  }
  return null;
}

const artifactActorOf = (who: MediaRequester): ArtifactActor =>
  who.type === "person"
    ? { type: "person", userId: who.userId }
    : { type: "agent", agentId: who.agentId, channelId: who.channelId, threadId: who.threadId, runId: who.runId };

const serviceActorOf = (who: MediaRequester): MediaActor =>
  who.type === "person"
    ? { type: "user", id: who.userId, ...(who.name ? { name: who.name } : {}) }
    : { type: "agent", id: who.agentId, ...(who.name ? { name: who.name } : {}) };

/** A request's files: reference images, first and last frames, reference videos and audios. */
export interface MediaFiles {
  refs?: string[];
  firstFrame?: string;
  lastFrame?: string;
  videoRefs?: string[];
  audioRefs?: string[];
}

export type MediaBaseRequest = Omit<MediaRequest, keyof MediaFiles>;

/**
 * The request ready for the service: `drive` holds Drive file ids the requester may read, sent to the service here,
 * and `tokens` files already sent to it (a person's own, through `uploadMediaRef`).
 */
export async function mediaRequestWithFiles(
  deps: MediaDeps,
  orgId: string,
  who: MediaRequester,
  request: MediaBaseRequest,
  drive: MediaFiles = {},
  tokens: MediaFiles = {},
): Promise<MediaRequest> {
  const zim = deps.zimMedia;
  if (!zim) throw new NotFoundError("Media generation isn't set up on this server");
  const actor = artifactActorOf(who);
  const send = async (ids: string[] | undefined, kind: MediaRefKind) =>
    ids?.length ? uploadRefs(deps, zim, orgId, actor, ids, kind) : [];
  const many = async (ids: string[] | undefined, own: string[] | undefined, kind: MediaRefKind) => [
    ...(await send(ids, kind)),
    ...(own ?? []),
  ];
  const one = async (id: string | undefined, own: string | undefined) => (id ? (await send([id], "image"))[0] : own);
  const [refs, firstFrame, lastFrame, videoRefs, audioRefs] = await Promise.all([
    many(drive.refs, tokens.refs, "image"),
    one(drive.firstFrame, tokens.firstFrame),
    one(drive.lastFrame, tokens.lastFrame),
    many(drive.videoRefs, tokens.videoRefs, "video"),
    many(drive.audioRefs, tokens.audioRefs, "audio"),
  ]);
  return {
    ...request,
    ...(refs.length ? { refs } : {}),
    ...(firstFrame ? { firstFrame } : {}),
    ...(lastFrame ? { lastFrame } : {}),
    ...(videoRefs.length ? { videoRefs } : {}),
    ...(audioRefs.length ? { audioRefs } : {}),
  };
}

/**
 * Asks the service for a generation and keeps the row; `media.poll` follows it to the Drive. `drive` holds Drive
 * file ids the requester may read, `tokens` files already sent to the service.
 */
export async function startGeneration(
  deps: MediaDeps,
  orgId: string,
  who: MediaRequester,
  input: {
    request: MediaBaseRequest;
    drive?: MediaFiles;
    tokens?: MediaFiles;
    idempotencyKey: string;
    /** The allowance this generation holds (`reserveAllowance`): its own row takes the place, or it's given back. */
    reservationId?: string;
  },
): Promise<{ row: MediaRow; generation: MediaGeneration; balance: number }> {
  const zim = deps.zimMedia;
  if (!zim) throw new NotFoundError("Media generation isn't set up on this server");
  const { reservationId } = input;
  const { generation, balance } = await mediaRequestWithFiles(
    deps,
    orgId,
    who,
    input.request,
    input.drive,
    input.tokens,
  )
    .then((request) =>
      zim.generate(orgId, {
        idempotencyKey: input.idempotencyKey,
        actor: serviceActorOf(who),
        request,
      }),
    )
    .catch(async (error: unknown) => {
      if (error instanceof ZimMediaError && error.status === 402 && typeof error.balance === "number")
        deps.observeWallet?.(orgId, error.balance);
      if (reservationId) await dropReservation(deps.db, reservationId).catch(() => {});
      throw error;
    });
  deps.observeWallet?.(orgId, balance);
  const record = (db: Executor) =>
    db
      .insert(mediaGenerations)
      .values({
        id: generation.id,
        orgId,
        kind: generation.kind,
        model: generation.model,
        prompt: generation.prompt,
        options: generation.options,
        credits: generation.credits,
        status: generation.status === "failed" ? "failed" : "running",
        error: generation.error?.message ?? null,
        userId: who.type === "person" ? who.userId : null,
        agentId: who.type === "agent" ? who.agentId : null,
        runId: who.type === "agent" ? who.runId : null,
        channelId: who.type === "agent" ? who.channelId : null,
        threadId: who.type === "agent" ? who.threadId : null,
        finishedAt: generation.status === "failed" ? new Date() : null,
      })
      .onConflictDoNothing()
      .returning();
  // One step, so the month never counts the generation twice nor misses it.
  const [inserted] = reservationId
    ? await deps.db.transaction(async (tx) => {
        await dropReservation(tx, reservationId);
        return record(tx);
      })
    : await record(deps.db);
  markOrgResource(orgId, "media_generations");
  const row = inserted ?? (await rowOf(deps.db, orgId, generation.id));
  if (!row) throw new ConflictError("The generation was started but couldn't be recorded");
  if (row.status === "running") {
    await enqueue(deps.db, {
      orgId,
      kind: MEDIA_POLL_JOB,
      payload: { generationId: row.id },
      dedupeKey: `media.poll:${row.id}`,
      runAt: new Date(Date.now() + 5000),
      maxAttempts: 20,
    });
  }
  return { row, generation, balance };
}

async function rowOf(db: Database, orgId: string, id: string): Promise<MediaRow | null> {
  const [row] = await db
    .select()
    .from(mediaGenerations)
    .where(
      and(eq(mediaGenerations.orgId, orgId), eq(mediaGenerations.id, id), ne(mediaGenerations.status, "reserved")),
    );
  return row ?? null;
}

const EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "video/mp4": "mp4",
};

/** A short file name from the prompt: what the Drive lists. */
export function fileTitle(kind: "image" | "video", prompt: string): string {
  const words = prompt.replace(/\s+/g, " ").trim().split(" ").slice(0, 8).join(" ");
  const base = words.length > 60 ? `${words.slice(0, 60).trimEnd()}…` : words;
  return `${kind === "image" ? "Imagem" : "Vídeo"}: ${base || "sem título"}`;
}

/**
 * Brings a finished generation's file into the Drive once (the row's `artifact_id` is the guard) and, for an
 * agent's, posts it where the agent was talking when the call couldn't wait for it.
 */
export async function settleGeneration(
  deps: MediaDeps,
  row: MediaRow,
  generation: MediaGeneration,
  options: { post: boolean },
): Promise<MediaRow> {
  const zim = deps.zimMedia;
  if (!zim || row.status !== "running") return row;
  if (generation.status === "running") return row;
  if (generation.status === "failed") {
    const [failed] = await deps.db
      .update(mediaGenerations)
      .set({ status: "failed", error: generation.error?.message ?? "A geração falhou.", finishedAt: new Date() })
      .where(and(eq(mediaGenerations.id, row.id), eq(mediaGenerations.status, "running")))
      .returning();
    if (failed && options.post)
      await postFromAgent(
        deps,
        failed,
        `Não consegui gerar ${failed.kind === "image" ? "a imagem" : "o vídeo"}: ${failed.error} Os créditos voltaram para a carteira.`,
      );
    return failed ?? row;
  }
  // Claim it: two workers finishing the same generation save one file. `finished_at` on a running row is the claim,
  // and one older than five minutes is a save that died halfway.
  const [fresh] = await deps.db
    .update(mediaGenerations)
    .set({ finishedAt: new Date() })
    .where(
      and(
        eq(mediaGenerations.id, row.id),
        eq(mediaGenerations.status, "running"),
        or(isNull(mediaGenerations.finishedAt), lt(mediaGenerations.finishedAt, new Date(Date.now() - 5 * 60_000))),
      ),
    )
    .returning();
  if (!fresh) return (await rowOf(deps.db, row.orgId, row.id)) ?? row;
  try {
    return await saveFile(deps, zim, fresh, options);
  } catch (error) {
    await deps.db.update(mediaGenerations).set({ finishedAt: null }).where(eq(mediaGenerations.id, row.id));
    throw error;
  }
}

async function saveFile(deps: MediaDeps, zim: ZimMedia, row: MediaRow, options: { post: boolean }): Promise<MediaRow> {
  const file = await zim.file(row.orgId, row.id);
  const ext = EXT[file.contentType] ?? (row.kind === "video" ? "mp4" : "png");
  const actor: ArtifactActor | null =
    row.agentId && row.channelId
      ? { type: "agent", agentId: row.agentId, channelId: row.channelId, threadId: row.threadId, runId: row.runId }
      : row.userId
        ? { type: "person", userId: row.userId }
        : null;
  // Who asked is gone (a person removed, an agent deleted): nobody to save the file for.
  if (!actor) throw new PermanentJobError("the generation's requester is gone");
  const title = fileTitle(row.kind, row.prompt);
  const artifact = await createFileArtifact(deps.artifacts, actor, row.orgId, {
    title,
    name: `${
      title
        .replace(/[^\p{L}\p{N} _-]+/gu, "")
        .trim()
        .slice(0, 60) || "midia"
    }.${ext}`,
    contentType: file.contentType,
    bytes: file.bytes,
    note: `${row.model} · ${row.credits} créditos · geração ${row.id}`,
  });
  await fileInMediaFolder(deps, actor, row, artifact.id);
  const [done] = await deps.db
    .update(mediaGenerations)
    .set({ status: "succeeded", artifactId: artifact.id, finishedAt: new Date() })
    .where(and(eq(mediaGenerations.id, row.id), eq(mediaGenerations.status, "running")))
    .returning();
  if (done && options.post) {
    await postFromAgent(
      deps,
      done,
      `${done.kind === "image" ? "Imagem pronta" : "Vídeo pronto"}: ${row.prompt.slice(0, 200)}`,
      { artifacts: [{ id: artifact.id, version: artifact.version, title: artifact.title, generation: lookOf(done) }] },
    );
  }
  return done ?? row;
}

/** Where generations land in the Drive: one folder per kind under "Mídia", made the first time. */
export const MEDIA_FOLDERS: Record<"image" | "video", string> = { image: "Mídia/Imagens", video: "Mídia/Vídeos" };

/**
 * Files a new generation in its kind's folder. A folder that can't be made or a file that can't be moved (a person
 * without "upload files", a name taken by something else) leaves the file where it was saved: the generation is never
 * lost over where it sits.
 */
async function fileInMediaFolder(deps: MediaDeps, actor: ArtifactActor, row: MediaRow, artifactId: string) {
  try {
    const folder = await folderAtPath(deps.artifacts, actor, row.orgId, MEDIA_FOLDERS[row.kind], { create: true });
    if (folder?.id) await fileArtifacts(deps.artifacts, actor, row.orgId, [artifactId], folder.id);
  } catch {
    // Kept where it was saved.
  }
}

/** What a Drive file made by a generation says of it: its id, its model and how it was asked. */
export type MediaGenerationFact = AppApi.MediaGenerationFact;

const hasMediaGenerations = (db: Database, orgId: string) =>
  hasOrgResource(orgId, "media_generations", async () => {
    const [row] = await db
      .select({ id: mediaGenerations.id })
      .from(mediaGenerations)
      .where(eq(mediaGenerations.orgId, orgId))
      .limit(1);
    return row !== undefined;
  });

/** The generation a Drive file came from, or null for a file no generation made. */
export async function generationOfArtifact(
  db: Database,
  orgId: string,
  artifactId: string,
): Promise<MediaGenerationFact | null> {
  if (!(await hasMediaGenerations(db, orgId))) return null;
  const [row] = await db
    .select()
    .from(mediaGenerations)
    .where(and(eq(mediaGenerations.orgId, orgId), eq(mediaGenerations.artifactId, artifactId)))
    .limit(1);
  return row ? generationFact(row) : null;
}

/**
 * The generations several files came from, by file id: the cards a conversation opens with
 * (`include=cards`) carry them as `GET …/artifacts/{id}` does, or a generated picture loses its frame there.
 */
export async function generationsOfArtifacts(
  db: Database,
  orgId: string,
  artifactIds: readonly string[],
): Promise<Map<string, MediaGenerationFact>> {
  if (artifactIds.length === 0 || !(await hasMediaGenerations(db, orgId))) return new Map();
  const rows = await db
    .select()
    .from(mediaGenerations)
    .where(and(eq(mediaGenerations.orgId, orgId), inArray(mediaGenerations.artifactId, [...artifactIds])));
  return new Map(rows.flatMap((row) => (row.artifactId ? [[row.artifactId, generationFact(row)] as const] : [])));
}

function generationFact(row: MediaRow): MediaGenerationFact {
  const o = row.options as Partial<MediaRow["options"]>;
  return {
    id: row.id,
    kind: row.kind,
    model: row.model,
    prompt: row.prompt,
    quality: o.quality ?? null,
    aspect: o.aspect ?? null,
    seconds: row.kind === "video" ? (o.seconds ?? null) : null,
    credits: row.credits,
    agentId: row.agentId,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * What the generated file's frame already says under it (model, price, that it was saved): the reply stays a line or
 * two around the picture instead of retelling them.
 */
const FRAME_SAYS =
  "Your reply shows it in its frame with the model, the price and that it was saved, so keep your words light: one or two short sentences on what came out, without naming the model, the credits or the folder, without describing or linking the picture, and at most one next step offered.";

/** How a generation's file was made, carried on its reply's link (`meta.artifacts[].generation`): its frame at once. */
function lookOf(row: MediaRow): GenerationLook {
  const { kind, model, quality, aspect, seconds, credits, createdAt } = generationFact(row);
  return { kind, model, quality, aspect, seconds, credits, createdAt };
}

/** A generation as its reply holds its place (`meta.generations`). */
function pendingOf(row: MediaRow) {
  const aspect = (row.options as Partial<MediaRow["options"]>).aspect;
  return { id: row.id, kind: row.kind, ...(aspect ? { aspect } : {}) };
}

/**
 * A reply already holds this generation's place (`meta.generations`): it shows the file there itself, so no second
 * message brings it.
 */
async function shownInReply(db: Database, row: MediaRow): Promise<boolean> {
  if (!row.channelId) return false;
  const [hit] = await db
    .select({ id: schema.messages.id })
    .from(schema.messages)
    .where(
      and(
        eq(schema.messages.orgId, row.orgId),
        eq(schema.messages.channelId, row.channelId),
        gte(schema.messages.createdAt, row.createdAt),
        sql`${schema.messages.meta} @> ${JSON.stringify({ generations: [{ id: row.id }] })}::jsonb`,
      ),
    )
    .limit(1);
  return Boolean(hit);
}

/** Whether the run that asked has ended: what it made then comes in a message of its own. */
async function runIsOver(db: Database, runId: string): Promise<boolean> {
  const [run] = await db.select({ status: agentRuns.status }).from(agentRuns).where(eq(agentRuns.id, runId));
  return run !== undefined && !(ACTIVE_RUN_STATUSES as readonly string[]).includes(run.status);
}

/** The agent's message with its file (or why there's none), in the conversation it asked from. */
async function postFromAgent(deps: MediaDeps, row: MediaRow, body: string, meta: Record<string, unknown> = {}) {
  if (!row.agentId || !row.channelId) return false;
  if (await shownInReply(deps.db, row)) return true;
  const [run] = row.runId
    ? await deps.db.select({ hop: agentRuns.hop }).from(agentRuns).where(eq(agentRuns.id, row.runId))
    : [];
  const message = await insertMessage(deps.db, {
    orgId: row.orgId,
    channelId: row.channelId,
    threadId: row.threadId,
    author: { type: "agent", agentId: row.agentId, runId: null, hop: run?.hop ?? 1, stretchId: null },
    body,
    meta,
  });
  if (deps.artifacts.pubsub) await publishMessageCreated(deps.artifacts.pubsub, messageView(message));
  return true;
}

/** `media.poll`: asks the service until the generation ends, then saves it (and posts it, for an agent's). */
export function mediaPollHandler(deps: MediaDeps): JobHandler {
  return async (job) => {
    const id = String(job.payload.generationId ?? "");
    const orgId = job.orgId ?? "";
    const row = await rowOf(deps.db, orgId, id);
    if (row?.status !== "running" || !deps.zimMedia) return;
    let generation: MediaGeneration;
    try {
      generation = await deps.zimMedia.generation(orgId, id);
    } catch (error) {
      if (error instanceof ZimMediaError && error.status === 404)
        throw new PermanentJobError("generation unknown to the service");
      throw error;
    }
    if (generation.status === "running") {
      if (Date.now() - row.createdAt.getTime() > JOB_GIVE_UP_MS)
        throw new PermanentJobError("generation still running after an hour");
      await enqueue(deps.db, {
        orgId,
        kind: MEDIA_POLL_JOB,
        payload: { generationId: id },
        dedupeKey: `media.poll:${id}:${Math.floor(Date.now() / JOB_EVERY_MS)}`,
        runAt: new Date(Date.now() + JOB_EVERY_MS),
        maxAttempts: 20,
      });
      return;
    }
    // An agent's: the call already returned, so the file goes to its conversation now.
    await settleGeneration(deps, row, generation, { post: Boolean(row.agentId) });
  };
}

// ---------- what people see ----------

export function mediaRowView(row: MediaRow) {
  return {
    id: row.id,
    kind: row.kind,
    model: row.model,
    prompt: row.prompt,
    options: row.options,
    credits: row.credits,
    // Never listed (`listMediaGenerations`); held for a request the service is answering, as it reads.
    status: row.status === "reserved" ? ("running" as const) : row.status,
    error: row.error,
    userId: row.userId,
    agentId: row.agentId,
    artifactId: row.artifactId,
    createdAt: row.createdAt.toISOString(),
    finishedAt: row.status === "running" ? null : (row.finishedAt?.toISOString() ?? null),
  };
}

export async function listMediaGenerations(
  db: Database,
  orgId: string,
  options: { userId?: string; limit?: number } = {},
) {
  const rows = await db
    .select()
    .from(mediaGenerations)
    .where(
      and(
        eq(mediaGenerations.orgId, orgId),
        ne(mediaGenerations.status, "reserved"),
        options.userId ? eq(mediaGenerations.userId, options.userId) : undefined,
      ),
    )
    .orderBy(sql`${mediaGenerations.createdAt} desc`)
    .limit(Math.min(100, options.limit ?? 60));
  return rows.map(mediaRowView);
}

/** A person's own generation, checked with the service right away (the page asks while it runs). */
export async function refreshPersonGeneration(deps: MediaDeps, orgId: string, userId: string, id: string) {
  const row = await rowOf(deps.db, orgId, id);
  // Any member may follow one: what it became is a Drive file, and the Drive decides who opens it.
  if (!row) throw new NotFoundError("Generation not found");
  void userId;
  if (row.status !== "running" || !deps.zimMedia) return mediaRowView(row);
  const generation = await deps.zimMedia.generation(orgId, id);
  return mediaRowView(await settleGeneration(deps, row, generation, { post: Boolean(row.agentId) }));
}

// ---------- the agents' tools ----------

const str = (v: unknown) => (typeof v === "string" ? v : "");
const ids = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

const failed = (error: unknown): ToolOutput => {
  if (error instanceof ZimMediaError && error.status === 402) {
    return {
      content: `The workspace's media wallet doesn't have enough credits: this costs ${error.needed ?? "?"} and there are ${error.balance ?? 0}. Tell the person; whoever manages billing tops it up on the Doug Wallet page (Carteira).`,
      isError: true,
    };
  }
  return { content: `Failed: ${error instanceof Error ? error.message : String(error)}`, isError: true };
};

function modelLines(models: MediaModel[], kind: "image" | "video"): string {
  return models
    .filter((m) => m.kind === kind)
    .map((m) => {
      const prices = Object.entries(m.prices)
        .map(([q, p]) =>
          typeof p === "number"
            ? `${q} ${p}`
            : `${q} ${p.credits}${p.perSecond ? "/s" : ""}${p.silentCredits !== p.credits ? ` (${p.silentCredits}${p.perSecond ? "/s" : ""} silent)` : ""}`,
        )
        .join(", ");
      const aspects = m.aspectsByQuality
        ? m.qualities.map((q) => `${q}: ${modelAspects(m, q).join(" ")}`).join(", ")
        : m.aspects.join(" ");
      const extra =
        kind === "image"
          ? `up to ${m.maxRefs ?? 0} reference images`
          : `${m.durations?.fixed ? `${m.durations.fixed.join("/")} s` : `${m.durations?.min}-${m.durations?.max} s`}, sound ${m.audio}. Takes: ${videoInputsLine(m)}`;
      return `- ${m.id} (${m.label}): ${m.description} Credits: ${prices}. Aspects ${aspects}; ${extra}.`;
    })
    .join("\n");
}

/** What one way in of a catalog v2 takes, as `modelInputs` says a model's. */
function entryInputs(e: MediaModeEntry): ModelInputs {
  const videos = e.videos + (e.video ? 1 : 0);
  return {
    images: e.images,
    videos,
    audios: e.audios,
    firstFrame: e.firstFrame,
    lastFrame: e.lastFrame,
    framesOrRefs: e.firstFrame && e.images + videos + e.audios > 0,
  };
}

/** What a video model takes, per quality when that changes it, in the agent's words and the tool's field names. */
function videoInputsLine(m: MediaModel): string {
  const say = (i: ModelInputs) => {
    const parts = [
      i.firstFrame ? (i.lastFrame ? "opening_image_id and closing_image_id" : "opening_image_id only") : null,
      i.images ? `up to ${i.images} reference_ids` : null,
      i.videos ? `up to ${i.videos} video_reference_ids` : null,
      i.audios ? `up to ${i.audios} audio_reference_ids` : null,
    ].filter(Boolean);
    if (!parts.length) return "the prompt alone";
    return `${parts.join(", ")}${i.framesOrRefs && i.firstFrame && parts.length > 1 ? " (frames or references, never both)" : ""}`;
  };
  const withModes = (q: string) => {
    // Edit and extend name themselves: the same one video would otherwise read as a reference.
    const clip = (modelModes(m, q) ?? []).filter((mode) => mode === "edit" || mode === "extend");
    // So does a mode the catalog added, in its own words and with what it takes.
    const added = (m.modes?.[q] ?? [])
      .filter((e) => !(MEDIA_MODES as readonly string[]).includes(e.service))
      .map((e) => {
        const words = e.hint?.en ?? e.label?.en;
        return `mode ${e.service}${words ? ` (${words})` : ""} with ${say(entryInputs(e))}`;
      });
    const line = say(modelInputs(m, q));
    return [clip.length ? `${line}; mode ${clip.join(" or ")} with one video_reference_ids` : line, ...added].join(
      "; ",
    );
  };
  const byQuality = m.qualities.map((q) => [q, withModes(q)] as const);
  if (byQuality.every(([, line]) => line === byQuality[0]?.[1])) return byQuality[0]?.[1] ?? "the prompt alone";
  return byQuality.map(([q, line]) => `at ${q} ${line}`).join("; ");
}

// The prompt field travels with the model's schema, including on plans and for agents without skills:read.
// Direct the agent before approval. The approved prompt must reach the generator unchanged.
function generationPrompt(kind: "image" | "video") {
  const direction =
    kind === "image"
      ? "Compose one frame with subject, angle, depth and light on material. In ads, lead with the product and leave room for copy."
      : "Fit action and camera to the duration. In ads, open on a detail, show use and hold on the product. Link shots by motion, shape or sound.";
  return {
    type: "string",
    minLength: 1,
    maxLength: 4000,
    description: `Keep literal prompts and quoted words exact. ${direction} Expand short briefs in English. Respect brand, style, identity and edits.`,
  };
}

function mediaTool(
  deps: MediaDeps,
  kind: "image" | "video",
  models: MediaModel[],
  limits: { askAbove: number | null; monthly: number },
): ToolDefinition {
  const ofKind = models.filter((m) => m.kind === kind);
  const name = kind === "image" ? GENERATE_IMAGE_TOOL : GENERATE_VIDEO_TOOL;
  const most = (key: "images" | "videos" | "audios") =>
    Math.max(1, ...ofKind.flatMap((m) => m.qualities.map((q) => modelInputs(m, q)[key])));
  const estimate = (input: Record<string, unknown>) =>
    estimateCredits(models, {
      model: str(input.model),
      quality: str(input.quality) || undefined,
      seconds: typeof input.seconds === "number" ? input.seconds : undefined,
      audio: typeof input.audio === "boolean" ? input.audio : undefined,
      refs: ids(input.reference_ids),
      videoRefs: ids(input.video_reference_ids),
    });
  return {
    name,
    description:
      kind === "image"
        ? `Generate an image with AI and save it to the Drive. It comes attached to your reply. Paid in credits from the workspace's media wallet, within your monthly allowance of ${limits.monthly}. To edit or keep a person or product the same, pass Drive pictures in \`reference_ids\` and name each one's role. Models:\n${modelLines(models, "image")}`
        : `Generate a video with AI and save it to the Drive. It takes one to five minutes: the call returns at once and the video is posted in this conversation when it's ready (tell the person it's on its way). Paid in credits per second from the workspace's media wallet, within your monthly allowance of ${limits.monthly}${limits.askAbove !== null ? `; above ${limits.askAbove} credits a person approves it first, and always when a reference video is in it (its price comes from the service)` : ""}. Set aspect, seconds and audio to match the brief and model. Files are Drive or attachment ids: \`opening_image_id\` starts the video from a picture (describe motion from it) and \`closing_image_id\` ends it on another (only with an opening one), \`reference_ids\` keep people or products consistent, \`video_reference_ids\` give motion, camera or a clip to edit, \`audio_reference_ids\` a voice, music or sound to follow. Pick a model that takes the files you have. Models:\n${modelLines(models, "video")}`,
    scope: "",
    // A generation above the agent's threshold waits for a person's yes; under it, nobody is asked.
    sensitive: limits.askAbove !== null,
    asksNobody: (input) => {
      const credits = estimate(input);
      return limits.askAbove === null || (credits !== null && credits <= limits.askAbove);
    },
    inputSchema: {
      type: "object",
      properties: {
        model: { type: "string", enum: ofKind.map((m) => m.id) },
        prompt: generationPrompt(kind),
        quality: { type: "string", description: "One of the model's qualities; its default when left out." },
        aspect: {
          type: "string",
          description:
            kind === "image"
              ? "Aspect ratio such as 1:1, 16:9 or 9:16; 1:1 when left out."
              : "Aspect ratio such as 16:9, 9:16 or 1:1; 16:9 when left out.",
        },
        reference_ids: {
          type: "array",
          items: { type: "string" },
          maxItems: kind === "image" ? 14 : most("images"),
          description:
            kind === "image"
              ? "Drive pictures (JPEG, PNG, WebP) to edit or keep consistent."
              : "Drive pictures (JPEG, PNG, WebP) of people, products or places to keep in the video.",
        },
        ...(kind === "video"
          ? {
              seconds: { type: "integer", minimum: 1, maximum: 60 },
              audio: { type: "boolean", description: "With sound (default) or silent, where the model offers both." },
              opening_image_id: { type: "string", description: "A Drive picture the video starts from." },
              closing_image_id: {
                type: "string",
                description: "A Drive picture the video ends on, only with opening_image_id.",
              },
              video_reference_ids: {
                type: "array",
                items: { type: "string" },
                maxItems: most("videos"),
                description: "Drive videos (MP4, MOV, WebM, up to 50 MB) to follow or edit.",
              },
              audio_reference_ids: {
                type: "array",
                items: { type: "string" },
                maxItems: most("audios"),
                description: "Drive audios (MP3, WAV, M4A, AAC, OGG, up to 15 MB) to follow.",
              },
              mode: {
                type: "string",
                enum: catalogModeNames(ofKind),
                description:
                  "Leave it out unless you edit or continue a clip: the files say what to do. `edit` changes the one video in video_reference_ids as the prompt says (the output follows its length), `extend` continues it from its end. Only where the model lists the mode.",
              },
            }
          : {}),
        why: {
          type: "string",
          maxLength: 300,
          description:
            "When it needs approval, explain the purpose in one line. Quote costs only in credits, without currency conversions.",
        },
      },
      required: ["model", "prompt"],
      additionalProperties: false,
    },
    describe: (input) => {
      const model = models.find((m) => m.id === str(input.model));
      const credits = estimate(input);
      const bits = [
        model?.label ?? str(input.model),
        str(input.quality) || model?.defaultQuality,
        kind === "video"
          ? `${typeof input.seconds === "number" ? input.seconds : (model?.durations?.default ?? 5)} s`
          : null,
        credits !== null
          ? `${credits.toLocaleString("pt-BR")} créditos`
          : ids(input.video_reference_ids).length
            ? "com vídeo de referência"
            : null,
      ].filter(Boolean);
      return {
        title: `${kind === "image" ? "Gerar imagem" : "Gerar vídeo"} · ${bits.join(" · ")}`,
        detail: str(input.prompt).slice(0, 400),
      };
    },
    async execute(input, ctx: ToolContext) {
      try {
        const zim = deps.zimMedia;
        if (!zim) return { content: "Media generation isn't available.", isError: true };
        const model = ofKind.find((m) => m.id === str(input.model));
        if (!model) return { content: `Unknown model "${str(input.model)}".`, isError: true };
        const mode = catalogModeNames(ofKind).find((m) => m === input.mode);
        const drive = {
          refs: ids(input.reference_ids),
          firstFrame: str(input.opening_image_id) || undefined,
          lastFrame: str(input.closing_image_id) || undefined,
          videoRefs: ids(input.video_reference_ids),
          audioRefs: ids(input.audio_reference_ids),
        };
        const refusal = inputsRefusal(
          model,
          str(input.quality) || undefined,
          {
            images: drive.refs.length,
            videos: drive.videoRefs.length,
            audios: drive.audioRefs.length,
            firstFrame: Boolean(drive.firstFrame),
            lastFrame: Boolean(drive.lastFrame),
          },
          mode,
        );
        if (refusal) return { content: `${refusal} Pick another model or other files.`, isError: true };
        const spent = await agentMonthSpent(ctx.db, ctx.orgId, ctx.agentId);
        const overAllowance = (credits: number | null): ToolOutput | null =>
          credits !== null && spent + credits > limits.monthly
            ? {
                content: `This would pass your monthly media allowance: ${spent} of ${limits.monthly} credits used, and this costs ${credits}. Tell the person; an admin can raise it in your settings.`,
                isError: true,
              }
            : null;
        const early = overAllowance(estimate(input));
        if (early) return early;
        const threadId = replyThreadOf(ctx);
        const agent = await getAgentCached(ctx.db, ctx.orgId, ctx.agentId);
        const who: MediaRequester = {
          type: "agent",
          agentId: ctx.agentId,
          runId: ctx.runId,
          channelId: ctx.channelId,
          threadId,
          name: agent?.name,
        };
        // The files go to the service first: a reference video's price is the service's quote, known only then.
        const { refs, firstFrame, lastFrame, videoRefs, audioRefs, ...request } = await mediaRequestWithFiles(
          deps,
          ctx.orgId,
          who,
          {
            model: model.id,
            prompt: str(input.prompt),
            ...(str(input.quality) ? { quality: str(input.quality) } : {}),
            ...(str(input.aspect) ? { aspect: str(input.aspect) } : {}),
            ...(typeof input.seconds === "number" ? { seconds: input.seconds } : {}),
            ...(typeof input.audio === "boolean" ? { audio: input.audio } : {}),
            ...(mode ? { mode } : {}),
          },
          drive,
        );
        const tokens = { refs, firstFrame, lastFrame, videoRefs, audioRefs };
        // What the catalog couldn't price before the files went (a reference video, pictures an older catalog says
        // nothing of) is the service's quote now.
        let credits = estimate(input);
        if (videoRefs?.length || refs?.length) {
          credits = await quoteCredits(zim, models, { ...request, ...tokens });
          const quoted = overAllowance(credits);
          if (quoted) return quoted;
        }
        // The check above read the month without holding anything: this one holds the credits until the row is in.
        const held = await reserveAllowance(ctx.db, {
          orgId: ctx.orgId,
          agentId: ctx.agentId,
          limit: limits.monthly,
          credits,
          kind,
          model: model.id,
          prompt: request.prompt,
          runId: ctx.runId,
          channelId: ctx.channelId,
          threadId,
        });
        if (held.refused) {
          return {
            content: `This would pass your monthly media allowance: ${held.spent} of ${limits.monthly} credits used or held by your other requests, and this costs ${credits}. Tell the person; an admin can raise it in your settings.`,
            isError: true,
          };
        }
        const { row, generation } = await startGeneration(deps, ctx.orgId, who, {
          idempotencyKey: `run:${ctx.runId}:${ctx.toolUseId ?? crypto.randomUUID()}`,
          request,
          tokens,
          ...(held.reservationId ? { reservationId: held.reservationId } : {}),
        });
        if (generation.status === "failed") {
          return {
            content: `The generation failed: ${generation.error?.message ?? "no reason given"} No credits were spent.`,
            isError: true,
          };
        }
        // After approval there is no live tool chip. Give the generation its place now, even if the agent
        // spends the whole render thinking. The poller and the next reply must both leave that one card in place.
        const shown =
          ctx.resumingApproval &&
          row.status === "running" &&
          (await postFromAgent(deps, row, "", { generations: [pendingOf(row)] }).catch(() => false));
        const posted = shown ? { generationPosted: true } : {};
        if (kind === "video") {
          return {
            content: `The video is being generated (${row.credits} credits, generation id ${row.id}). It shows in your reply as it is being made and takes its place there when it's ready, usually in one to five minutes, saved to the Drive in "${MEDIA_FOLDERS.video}". Don't call this again for the same video, and don't promise to post it: it arrives by itself. ${FRAME_SAYS}`,
            data: { generation: pendingOf(row), ...posted },
          };
        }
        // An image: wait for it here, so it comes with the reply.
        const until = Date.now() + IMAGE_WAIT_MS;
        let current = generation;
        while (current.status === "running" && Date.now() < until && !ctx.signal?.aborted) {
          await Bun.sleep(POLL_EVERY_MS);
          current = await zim.generation(ctx.orgId, row.id);
        }
        if (current.status === "running") {
          return {
            content: `The image is taking longer than usual (${row.credits} credits). It shows in your reply as it is being made and takes its place there when it's ready. ${FRAME_SAYS}`,
            data: { generation: pendingOf(row), ...posted },
          };
        }
        // The turn may have ended while the picture was drawn (a message read halfway): no reply is left to carry it.
        const done = await settleGeneration(deps, row, current, { post: await runIsOver(ctx.db, ctx.runId) });
        if (done.status === "failed")
          return {
            content: `The image failed: ${done.error ?? "no reason given"} The credits went back.`,
            isError: true,
          };
        // Settled here, the job that follows it finds it done and posts nothing.
        return {
          content: `Image generated and saved to the Drive in "${MEDIA_FOLDERS.image}" (${done.credits} credits). ${FRAME_SAYS} Generation id: ${done.id}. Drive file id: ${done.artifactId} (pass it in \`reference_ids\` or \`opening_image_id\` to make a variation or a video from it).`,
          data: {
            ...posted,
            artifact: {
              id: done.artifactId,
              version: 1,
              title: fileTitle("image", done.prompt),
              generation: lookOf(done),
            },
          },
        };
      } catch (error) {
        return failed(error);
      }
    },
  };
}

/**
 * `generate_image` drawn on a person's own ChatGPT or Gemini plan (docs/adr/doug-0159-images-from-a-plan.md): no
 * credits, no model to pick, the plan's own limits. The picture goes to the Drive like a wallet's, and the Mídia page
 * lists it with 0 credits.
 */
function planImageTool(deps: MediaDeps, kind: PlanImageKind): ToolDefinition {
  const name = PLAN_IMAGE_NAMES[kind];
  return {
    name: GENERATE_IMAGE_TOOL,
    description: `Generate an image with AI on the ${name} plan without reference pictures and save it to the Drive. It comes attached to your reply. Drawn on a connected computer, so it spends no credits, only the plan's own image limits. Describe what must look a certain way. It can take a minute or two.`,
    scope: "",
    sensitive: false,
    inputSchema: {
      type: "object",
      properties: {
        prompt: generationPrompt("image"),
        aspect: {
          type: "string",
          description: "Aspect ratio such as 1:1, 16:9 or 9:16; the plan's default when left out.",
        },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
    describe: (input) => ({ title: `Gerar imagem · ${name}`, detail: str(input.prompt).slice(0, 400) }),
    async execute(input, ctx: ToolContext) {
      try {
        const agent = await getAgentCached(ctx.db, ctx.orgId, ctx.agentId);
        if (!agent) return { content: "Agent not found.", isError: true };
        const prompt = str(input.prompt).trim();
        if (!prompt) return { content: "Write what the image shows.", isError: true };
        const aspect = /^\d{1,2}:\d{1,2}$/.test(str(input.aspect)) ? str(input.aspect) : undefined;
        const drawn = await drawOnPlan({ db: ctx.db, machines: deps.machines }, agent, kind, {
          prompt,
          ...(aspect ? { aspect } : {}),
          ...(ctx.runId ? { runId: ctx.runId } : {}),
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        });
        if (!drawn.ok) return { content: `The image wasn't made: ${drawn.why} Tell the person.`, isError: true };
        const threadId = replyThreadOf(ctx);
        const title = fileTitle("image", prompt);
        const ext = EXT[drawn.contentType] ?? "png";
        const artifact = await createFileArtifact(
          deps.artifacts,
          { type: "agent", agentId: ctx.agentId, channelId: ctx.channelId, threadId, runId: ctx.runId },
          ctx.orgId,
          {
            title,
            name: `${
              title
                .replace(/[^\p{L}\p{N} _-]+/gu, "")
                .trim()
                .slice(0, 60) || "imagem"
            }.${ext}`,
            contentType: drawn.contentType,
            bytes: drawn.bytes,
            note: name,
          },
        );
        // Listed on the Mídia page beside the wallet's, at no credits (and outside the monthly allowance).
        await ctx.db
          .insert(mediaGenerations)
          .values({
            id: crypto.randomUUID(),
            orgId: ctx.orgId,
            kind: "image",
            model: kind,
            prompt,
            options: { quality: "", aspect: aspect ?? "", seconds: 0, audio: false },
            credits: 0,
            status: "succeeded",
            agentId: ctx.agentId,
            runId: ctx.runId,
            channelId: ctx.channelId,
            threadId,
            artifactId: artifact.id,
            finishedAt: new Date(),
          })
          .catch(() => null);
        markOrgResource(ctx.orgId, "media_generations");
        return {
          content: `Image generated on the ${name} plan and saved to the Drive (no credits spent); it's attached to your reply. Drive file id: ${artifact.id}.`,
          data: { artifact: { id: artifact.id, version: artifact.version, title: artifact.title } },
        };
      } catch (error) {
        return failed(error);
      }
    },
  };
}

/**
 * `generate_image` and `generate_video`. On the wallet (agents whose monthly allowance isn't 0, on a server with the
 * Zim Mídia service), the catalog in their description is the service's, cached for ten minutes. An agent whose
 * pictures are drawn on a plan (`media_image_via`) gets that `generate_image` instead, with or without the wallet;
 * its videos stay the wallet's.
 */
export function createMediaGenerationToolSource(deps: MediaDeps): ToolSource {
  return {
    name: "media-generation",
    async tools(ctx, listing) {
      if (!ctx.runId) return [];
      const agent = await getAgentCached(ctx.db, ctx.orgId, ctx.agentId);
      if (!agent || agent.archivedAt) return [];
      const via = agent.mediaImageVia;
      const onPlan = (via === "codex" || via === "antigravity") && deps.machines ? via : null;
      const plan = onPlan ? [planImageTool(deps, onPlan)] : [];
      if (!deps.zimMedia || agent.mediaMonthlyCredits <= 0) return plan;
      const entry = catalogEntry(deps.zimMedia, deps.db);
      const prompt = listing && !listing.names && !listing.queries;
      const names = listing?.queries ? listing.exactSearch?.names : listing?.names;
      const unrelated =
        names && !names.some((name) => name === GENERATE_VIDEO_TOOL || (!onPlan && name === GENERATE_IMAGE_TOOL));
      // Discovery keeps a cold wallet off the critical path. Broad searches, actual media calls and
      // callers without discovery still wait for the full catalog, including its approval prices.
      const cold = entry.until <= Date.now();
      if (listing && cold && (unrelated || (prompt && entry.pending))) {
        if (listing.exactSearch) listing.exactSearch.deferred = true;
        else listing.deferred = true;
        if (!prompt) return plan;
      }
      // A catalog read while the service is slow keeps the prompt's two tools where they were: without them the
      // agent's text changes, and the provider's cache of it is lost. A call reads the prices again.
      const last = prompt && cold ? (entry.value ?? (await keptCatalog(deps.db).catch(() => null))) : null;
      const read = entry.pending && prompt ? null : mediaCatalog(deps.zimMedia, deps.db).catch(() => null);
      const catalog =
        (prompt && cold ? await Promise.race([read, Bun.sleep(PROMPT_LIST_GRACE_MS)]) : await read) ?? last;
      if (prompt && cold && (!catalog || catalog === last)) listing.deferred = true;
      const models = catalog?.models;
      if (!models?.length) return plan;
      const limits = { askAbove: agent.mediaAskAbove ?? null, monthly: agent.mediaMonthlyCredits };
      return [
        ...(plan.length ? plan : [mediaTool(deps, "image", models, limits)]),
        mediaTool(deps, "video", models, limits),
      ];
    },
  };
}

// ---------- wallet and top-ups, for the routes ----------

/**
 * A picture, video or audio from a person's computer, sent to the service as a reference (it keeps it for a day).
 * Its kind is read from its bytes; `declared` (the browser's type) only tells an MP4 audio from an MP4 video.
 */
export async function uploadMediaRef(
  deps: MediaDeps,
  orgId: string,
  bytes: Uint8Array,
  declared?: string,
): Promise<MediaRef> {
  const zim = await requireMediaWallet(deps);
  const type = mediaRefType(bytes, declared);
  if (!type) throw new ValidationError("Send a picture, a video or an audio the models take", "media.ref_type");
  if (bytes.byteLength > MEDIA_REF_LIMITS[type.kind])
    throw new ValidationError(`The file is larger than ${MEDIA_REF_LIMITS[type.kind] / MIB} MB`, "media.ref_too_large");
  return zim.uploadRef(orgId, bytes, type.contentType);
}

export async function requireMediaWallet(deps: MediaDeps): Promise<ZimMedia> {
  if (!deps.zimMedia) throw new NotFoundError("Media generation isn't set up on this server");
  return deps.zimMedia;
}
