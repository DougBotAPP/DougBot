export type MediaGenKind = "image" | "video";

export type MediaPrice = number | { perSecond: boolean; credits: number; silentCredits: number };

/** What a video model takes besides the prompt, as the Zim Studio offers it. */
export interface MediaInputs {
  /** Reference images (multi-reference). */
  images: number;
  /** Reference videos. */
  videos: number;
  /** Reference audios. */
  audios: number;
  firstFrame: boolean;
  /** A last frame, only with a first one. */
  lastFrame: boolean;
  /** A quality that takes another number of reference images than `images`. */
  imagesByQuality?: Record<string, number>;
  /** References or frames, never both in one request. */
  framesOrRefs?: boolean;
  /** The only picture it takes is the first frame. */
  firstFrameOnly?: boolean;
}

/**
 * The Studio's names for what a quality does: `text_to_video`, `multi_reference`, `first_n_last_frames`,
 * `video_reference`, `edit`, `extend`.
 */
export type MediaMode = string;

/** The modes a request may name (`MediaRequest.mode`); without one the service works it out from the files. */
export const MEDIA_MODES = [
  "text_to_video",
  "multi_reference",
  "first_n_last_frames",
  "video_reference",
  "edit",
  "extend",
] as const;
/**
 * A request's mode: one of `MEDIA_MODES`, or a newer one a catalog v2 names in a model's `modes`
 * (docs/adr/doug-0168-media-catalog-in-the-cloud.md); the service holds each model to its own.
 */
export type MediaRequestMode = (typeof MEDIA_MODES)[number] | (string & {});
/**
 * One way in a video model offers at one quality, as a catalog v2 describes it
 * (docs/adr/doug-0168-media-catalog-in-the-cloud.md): the slots the page draws and the service's name for it, so a
 * mode added in the cloud shows on every server without an update.
 */
export interface MediaModeEntry {
  /** The page's name: `text`, `first`, `frames`, `references`, `video_reference`, `edit`, `extend`, or a newer one. */
  id: string;
  /** The service's name, sent as the request's `mode`. */
  service: string;
  /** For a mode the apps have no words for: its name and a line about it, by language (`pt`, `en`). */
  label?: Record<string, string>;
  hint?: Record<string, string>;
  firstFrame: boolean;
  lastFrame: boolean;
  /** The one video the mode works on, its own large slot. */
  video: boolean;
  images: number;
  videos: number;
  audios: number;
  /** The modes to fall back on when this one isn't offered any more, nearest first. */
  near?: string[];
}

/**
 * What reference pictures add to a price (a catalog v2's): each one past the first `free` costs `credits`; `base` is
 * an image's price before rounding, which the service rounds once with them.
 */
export interface MediaRefPrice {
  free: number;
  credits: number;
  base?: number;
}

export interface MediaModel {
  id: string;
  kind: MediaGenKind;
  label: string;
  description: string;
  /** What it's best at, a few words (newer catalogs). */
  bestFor?: string;
  /** Just added to the catalog (newer catalogs). */
  isNew?: boolean;
  qualities: string[];
  defaultQuality: string;
  aspects: string[];
  /** Only where the aspects change with the quality. */
  aspectsByQuality?: Record<string, string[]>;
  /** Images: how many reference pictures (0 takes none). */
  maxRefs?: number;
  /** Videos. */
  durations?: { min: number; max: number; fixed?: number[]; default: number };
  audio?: "optional" | "always" | "none";
  /** The older form of `inputs.firstFrame`. */
  firstFrame?: boolean;
  inputs?: MediaInputs;
  modesByQuality?: Record<string, MediaMode[]>;
  prices: Record<string, MediaPrice>;
  /** Catalog v2: the ways in per quality, read before `inputs` and `modesByQuality`. */
  modes?: Record<string, MediaModeEntry[]>;
  /** Catalog v2: whose model it is, for its logo (`zim`, `google`, `bytedance`…). */
  brand?: string;
  /** Catalog v2: what reference pictures add per quality, where they cost anything. */
  refPrices?: Record<string, MediaRefPrice>;
}

export interface MediaPack {
  id: string;
  brl: number;
  credits: number;
  highlight?: boolean;
}

export interface MediaRequest {
  model: string;
  prompt: string;
  quality?: string;
  aspect?: string;
  seconds?: number;
  audio?: boolean;
  /** Tokens from `uploadRef`: reference images. */
  refs?: string[];
  /** An image token. */
  firstFrame?: string;
  /** An image token, only with `firstFrame`. */
  lastFrame?: string;
  /** Video tokens. */
  videoRefs?: string[];
  /** Audio tokens. */
  audioRefs?: string[];
  /**
   * What to do with the files, the Studio's mode: an `edit` or `extend` changes or continues the one video in
   * `videoRefs`, where the same files alone would read as references. Left out, the service works it out.
   */
  mode?: MediaRequestMode;
}

export type MediaRefKind = "image" | "video" | "audio";

/** A file the service keeps for a day to hand its provider; `seconds` for a video or an audio, measured there. */
export interface MediaRef {
  ref: string;
  kind: MediaRefKind;
  seconds?: number;
}

/** A quality or locale is a key supplied by the catalog, never an inherited object property. */
export function catalogValue<T>(values: Record<string, T> | undefined, key: string): T | undefined {
  return values && Object.hasOwn(values, key) ? values[key] : undefined;
}

/** A model's ways in at a quality as a catalog v2 lists them; null for an older catalog (the rules below decide). */
export function catalogModes(model: MediaModel, quality: string): MediaModeEntry[] | null {
  if (model.kind !== "video" || !model.modes) return null;
  return catalogValue(model.modes, quality) ?? [];
}

/** The largest reference file of each kind, in bytes: what the server and the service take. */
export const MEDIA_REF_LIMITS: Record<MediaRefKind, number> = {
  image: 12 * 1024 * 1024,
  video: 50 * 1024 * 1024,
  audio: 15 * 1024 * 1024,
};

/** Per-quality maxima across the modes a video model offers, or the legacy catalog's input limits. */
export interface MediaInputLimits {
  images: number;
  videos: number;
  audios: number;
  firstFrame: boolean;
  lastFrame: boolean;
  /** References or frames, never both. */
  framesOrRefs: boolean;
}

export function mediaInputs(model: MediaModel | undefined, quality?: string): MediaInputLimits {
  const limits = { images: 0, videos: 0, audios: 0, firstFrame: false, lastFrame: false, framesOrRefs: false };
  if (!model) return limits;
  if (model.kind === "image") return { ...limits, images: model.maxRefs ?? model.inputs?.images ?? 0 };
  const q = quality ?? model.defaultQuality;
  const entries = catalogModes(model, q);
  if (entries) {
    for (const entry of entries) {
      limits.images = Math.max(limits.images, entry.images);
      limits.videos = Math.max(limits.videos, entry.videos + (entry.video ? 1 : 0));
      limits.audios = Math.max(limits.audios, entry.audios);
      limits.firstFrame ||= entry.firstFrame;
      limits.lastFrame ||= entry.lastFrame;
    }
    limits.framesOrRefs = limits.firstFrame && limits.images + limits.videos + limits.audios > 0;
    return limits;
  }
  const i = model.inputs;
  const firstFrame = i?.firstFrame ?? model.firstFrame ?? false;
  const out: MediaInputLimits = {
    images: i ? (catalogValue(i.imagesByQuality, q) ?? i.images) : 0,
    videos: i?.videos ?? 0,
    audios: i?.audios ?? 0,
    firstFrame,
    lastFrame: firstFrame && (i?.lastFrame ?? false),
    framesOrRefs: false,
  };
  if (i?.firstFrameOnly) {
    out.images = 0;
    out.lastFrame = false;
  }
  const modes = catalogValue(model.modesByQuality, q);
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
export function mediaAspects(model: MediaModel | undefined, quality?: string): string[] {
  if (!model) return [];
  return catalogValue(model.aspectsByQuality, quality ?? model.defaultQuality) ?? model.aspects;
}

/**
 * The price of a request, the service's arithmetic (half to even, at least 10); null when it doesn't fit the model,
 * when a reference video is in it (its own seconds can count: only the service's quote knows, `useMediaQuote`) and
 * when reference pictures are in it and the catalog doesn't say what they add (an older catalog: the quote again).
 */
export function mediaPrice(
  model: MediaModel | undefined,
  input: { quality?: string; seconds?: number; audio?: boolean; videoRefs?: string[]; refs?: string[] },
): number | null {
  if (!model || input.videoRefs?.length) return null;
  const quality = input.quality ?? model.defaultQuality;
  const price = catalogValue(model.prices, quality);
  if (price === undefined) return null;
  const extra = mediaRefsExtra(model, quality, input.refs?.length ?? 0);
  if (extra === null) return null;
  if (typeof price === "number")
    return extra ? roundCredits((catalogValue(model.refPrices, quality)?.base ?? price) + extra) : price;
  const silent = model.audio === "none" || (model.audio === "optional" && input.audio === false);
  const perUnit = silent ? price.silentCredits : price.credits;
  const d = model.durations;
  const asked = Math.round(input.seconds ?? d?.default ?? 5);
  const seconds = d?.fixed?.length ? (d.fixed.find((s) => s >= asked) ?? Math.max(...d.fixed)) : asked;
  return roundCredits((price.perSecond ? perUnit * seconds : perUnit) + extra);
}

/**
 * What `count` reference pictures add to a price at `quality` (catalog v2's `refPrices`): 0 with none or where they
 * cost nothing; null when there are some and the catalog is older than v2, so nobody shows a price that leaves them
 * out.
 */
export function mediaRefsExtra(model: MediaModel, quality: string, count: number): number | null {
  if (count <= 0) return 0;
  if (!model.refPrices) return null;
  const rule = catalogValue(model.refPrices, quality);
  return rule ? Math.max(0, count - rule.free) * rule.credits : 0;
}

/** The service's rounding of credits: half to even, at least 10. */
function roundCredits(value: number): number {
  const floor = Math.floor(value);
  const half = Math.abs(value - floor - 0.5) < 1e-8;
  return Math.max(10, half ? (floor % 2 === 0 ? floor : floor + 1) : Math.round(value));
}
