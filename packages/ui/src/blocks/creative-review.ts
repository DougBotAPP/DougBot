import type { Value } from "./expr";
import { BlockSpecError } from "./spec";

/**
 * Four creative-review parts of a live block (ADR 0113), checked and read here once for the web, the phone and the
 * server: real comments turned into copy arguments (`comment_proof`), the brand-swap test of a generic line
 * (`brand_swap`), spontaneous behind-the-scenes moments in raw footage that a person approves before use
 * (`outtakes`), and a panoramic photo cut into a continuous carousel (`panorama`). The server grounds the files the
 * last two name (`groundCreativeBlock` in packages/engine) and exports the carousel's slides.
 */
export const CREATIVE_PART_TYPES = ["comment_proof", "brand_swap", "outtakes", "panorama"] as const;
export type CreativePartType = (typeof CREATIVE_PART_TYPES)[number];

export const CREATIVE_LIMITS = {
  comments: 8,
  quote: 280,
  outtakes: 8,
  outtakeSources: 5,
  outtakeMinMs: 500,
  outtakeMaxMs: 60_000,
  slidesMin: 2,
  slidesMax: 10,
  /** Width over height a photo needs to be a continuous carousel's: below it, a single post shows it whole. */
  panoramaMinAspect: 1.6,
  /** Each exported slide's width in pixels (Instagram's feed width). */
  slideWidth: 1080,
} as const;

/** What kind of unplanned moment an outtake is; the apps name each in the reader's language. */
export const OUTTAKE_KINDS = ["laugh", "improv", "slip", "reaction", "aside"] as const;
export type OuttakeKind = (typeof OUTTAKE_KINDS)[number];

/** A carousel slide's shape, as width over height. */
export const PANORAMA_RATIOS = { "4:5": 0.8, "1:1": 1, "3:4": 0.75 } as const;
export type PanoramaRatio = keyof typeof PANORAMA_RATIOS;

const UUID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const ID = /^[a-z0-9]{1,16}$/;

export interface CommentProofItem {
  id: string;
  /** The comment as the person wrote it, never reworded. */
  quote: string;
  author?: string;
  /** Where it was said ("Instagram · post de 12/11"): a real comment always has one. */
  source: string;
  /** The benefit the comment revealed. */
  benefit: string;
  /** The copy argument made from it. */
  argument: string;
}

export interface OuttakeItem {
  id: string;
  artifactId: string;
  version: number;
  sourceInMs: number;
  sourceOutMs: number;
  kind: OuttakeKind;
  label: string;
  /** What is heard or seen in the moment, from the footage itself: the proof it happened. */
  heard: string;
  why?: string;
}

export type CreativeReviewPart =
  | { type: "comment_proof"; name: string; label?: string; items: CommentProofItem[] }
  | {
      type: "brand_swap";
      name: string;
      label?: string;
      brand: string;
      rival: string;
      text: string;
      generic: boolean;
      why?: string;
      differential?: string;
      question?: string;
    }
  | { type: "outtakes"; name: string; label?: string; items: OuttakeItem[] }
  | {
      type: "panorama";
      name: string;
      label?: string;
      artifactId: string;
      version: number;
      slides: number;
      ratio: PanoramaRatio;
      why: string;
      /** The photo's width over height, written by the server when the block is shown. */
      aspect?: number;
    };

export interface SwapPiece {
  text: string;
  brand: boolean;
}

export interface PanoramaRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PanoramaGeometry {
  /** Which way the crop slides when dragged; null when the whole photo fits. */
  axis: "x" | "y" | null;
  window: PanoramaRect;
  frames: PanoramaRect[];
}

export type OuttakeDecision = "approved" | "declined";

export type CreativeReviewView =
  | {
      kind: "comment_proof";
      name: string;
      label: string;
      items: (CommentProofItem & { selected: boolean })[];
      selected: string[];
    }
  | {
      kind: "brand_swap";
      name: string;
      label: string;
      brand: string;
      rival: string;
      original: SwapPiece[];
      swapped: SwapPiece[];
      mentions: number;
      generic: boolean;
      why: string;
      /** The agent's differential, or the one a person typed in the block. */
      differential: string;
      /** No differential came with the copy: the block asks for it. */
      asks: boolean;
      question: string;
    }
  | {
      kind: "outtakes";
      name: string;
      label: string;
      items: (OuttakeItem & { stateKey: string; decision: OuttakeDecision | null })[];
      approved: string[];
      pending: number;
    }
  | {
      kind: "panorama";
      name: string;
      label: string;
      artifactId: string;
      version: number;
      ratio: PanoramaRatio;
      slideRatio: number;
      why: string;
      aspect: number | null;
      slides: number;
      offset: number;
      geometry: PanoramaGeometry | null;
      slidesKey: string;
      filesKey: string;
      files: string[];
    };

/** What a part's checker lends: the same rules every other part is checked with. */
export interface CreativeChecker {
  text(v: unknown, at: string, max: number, required?: boolean): string;
  number(v: unknown, at: string): number;
  name(v: unknown, at: string): string;
  input(name: string, at: string): void;
  implicit(name: string): void;
}

export function isCreativePartType(type: string): type is CreativePartType {
  return (CREATIVE_PART_TYPES as readonly string[]).includes(type);
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function items(raw: unknown, at: string, max: number, what: string): Record<string, unknown>[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > max)
    throw new BlockSpecError(`${at}.items must list 1 to ${max} ${what}`);
  return raw.map((x, i) => {
    if (!isObject(x)) throw new BlockSpecError(`${at}.items[${i}] must be an object`);
    return x;
  });
}

function uniqueId(v: unknown, at: string, seen: Set<string>): string {
  if (typeof v !== "string" || !ID.test(v)) throw new BlockSpecError(`${at} must be 1-16 lowercase letters or digits`);
  if (seen.has(v)) throw new BlockSpecError(`${at}: the id "${v}" is used twice`);
  seen.add(v);
  return v;
}

/** One of the four parts as the agent sent it, checked and cleaned (`parseBlockSpec` calls it). */
export function parseCreativePart(
  type: CreativePartType,
  raw: Record<string, unknown>,
  at: string,
  c: CreativeChecker,
): CreativeReviewPart {
  const name = c.name(raw.name, `${at}.name`);
  const label = c.text(raw.label, `${at}.label`, 80, false);
  const head = { name, ...(label ? { label } : {}) };
  switch (type) {
    case "comment_proof": {
      c.input(name, at);
      const seen = new Set<string>();
      const list = items(raw.items, at, CREATIVE_LIMITS.comments, "comments").map((x, i) => {
        const where = `${at}.items[${i}]`;
        const author = c.text(x.author, `${where}.author`, 60, false);
        const quote = c.text(x.quote, `${where}.quote`, CREATIVE_LIMITS.quote).trim();
        if (!quote) throw new BlockSpecError(`${where}.quote is empty: copy the real comment word for word`);
        return {
          id: uniqueId(x.id, `${where}.id`, seen),
          quote,
          ...(author ? { author } : {}),
          source: c.text(x.source, `${where}.source`, 80),
          benefit: c.text(x.benefit, `${where}.benefit`, 120),
          argument: c.text(x.argument, `${where}.argument`, 240),
        };
      });
      return { type, ...head, items: list };
    }
    case "brand_swap": {
      c.input(name, at);
      const brand = c.text(raw.brand, `${at}.brand`, 60).trim();
      const rival = c.text(raw.rival, `${at}.rival`, 60).trim();
      if (!brand || !rival || brand.toLocaleLowerCase() === rival.toLocaleLowerCase())
        throw new BlockSpecError(`${at}: brand and rival must be two different names`);
      if (typeof raw.generic !== "boolean") throw new BlockSpecError(`${at}.generic must be true or false`);
      const why = c.text(raw.why, `${at}.why`, 200, false);
      const differential = c.text(raw.differential, `${at}.differential`, 200, false).trim();
      const question = c.text(raw.question, `${at}.question`, 160, false);
      return {
        type,
        ...head,
        brand,
        rival,
        text: c.text(raw.text, `${at}.text`, 600),
        generic: raw.generic,
        ...(why ? { why } : {}),
        ...(differential ? { differential } : {}),
        ...(question ? { question } : {}),
      };
    }
    case "outtakes": {
      const seen = new Set<string>();
      const sources = new Set<string>();
      const list = items(raw.items, at, CREATIVE_LIMITS.outtakes, "moments").map((x, i): OuttakeItem => {
        const where = `${at}.items[${i}]`;
        const id = uniqueId(x.id, `${where}.id`, seen);
        const artifactId = c.text(x.artifactId, `${where}.artifactId`, 36);
        if (!UUID.test(artifactId)) throw new BlockSpecError(`${where}.artifactId must be an uploaded video's id`);
        const version = c.number(x.version ?? 1, `${where}.version`);
        const sourceInMs = c.number(x.sourceInMs, `${where}.sourceInMs`);
        const sourceOutMs = c.number(x.sourceOutMs, `${where}.sourceOutMs`);
        const length = sourceOutMs - sourceInMs;
        if (
          !Number.isInteger(version) ||
          version < 1 ||
          !Number.isInteger(sourceInMs) ||
          !Number.isInteger(sourceOutMs) ||
          sourceInMs < 0 ||
          sourceOutMs > 21_600_000 ||
          length < CREATIVE_LIMITS.outtakeMinMs ||
          length > CREATIVE_LIMITS.outtakeMaxMs
        )
          throw new BlockSpecError(`${where}: use the footage's own milliseconds, 0.5 s to 60 s per moment`);
        if (typeof x.kind !== "string" || !(OUTTAKE_KINDS as readonly string[]).includes(x.kind))
          throw new BlockSpecError(`${where}.kind is one of ${OUTTAKE_KINDS.join(", ")}`);
        const heard = c.text(x.heard, `${where}.heard`, 240).trim();
        if (!heard) throw new BlockSpecError(`${where}.heard: say what is heard or seen in the footage there`);
        const why = c.text(x.why, `${where}.why`, 160, false);
        sources.add(`${artifactId}@${version}`);
        c.implicit(`${name}_${id}`);
        return {
          id,
          artifactId,
          version,
          sourceInMs,
          sourceOutMs,
          kind: x.kind as OuttakeKind,
          label: c.text(x.label, `${where}.label`, 60),
          heard,
          ...(why ? { why } : {}),
        };
      });
      if (sources.size > CREATIVE_LIMITS.outtakeSources)
        throw new BlockSpecError(`${at}: use at most ${CREATIVE_LIMITS.outtakeSources} videos`);
      return { type, ...head, items: list };
    }
    case "panorama": {
      c.input(name, at);
      c.implicit(`${name}_n`);
      c.implicit(`${name}_files`);
      const artifactId = c.text(raw.artifactId, `${at}.artifactId`, 36);
      if (!UUID.test(artifactId)) throw new BlockSpecError(`${at}.artifactId must be an uploaded photo's id`);
      const version = c.number(raw.version ?? 1, `${at}.version`);
      const slides = c.number(raw.slides, `${at}.slides`);
      if (!Number.isInteger(version) || version < 1) throw new BlockSpecError(`${at}.version must be 1 or more`);
      if (!Number.isInteger(slides) || slides < CREATIVE_LIMITS.slidesMin || slides > CREATIVE_LIMITS.slidesMax)
        throw new BlockSpecError(
          `${at}.slides must be ${CREATIVE_LIMITS.slidesMin} to ${CREATIVE_LIMITS.slidesMax} whole slides`,
        );
      const ratio = raw.ratio ?? "4:5";
      if (typeof ratio !== "string" || !Object.hasOwn(PANORAMA_RATIOS, ratio))
        throw new BlockSpecError(`${at}.ratio is one of ${Object.keys(PANORAMA_RATIOS).join(", ")}`);
      let aspect: number | undefined;
      if (raw.aspect !== undefined) {
        aspect = c.number(raw.aspect, `${at}.aspect`);
        if (aspect <= 0 || aspect > 100) throw new BlockSpecError(`${at}.aspect must be the photo's width over height`);
      }
      return {
        type,
        ...head,
        artifactId,
        version,
        slides,
        ratio: ratio as PanoramaRatio,
        why: c.text(raw.why, `${at}.why`, 200),
        ...(aspect !== undefined ? { aspect } : {}),
      };
    }
  }
}

/** The values each part starts with before anyone touches it. */
export function creativeDefaults(p: CreativeReviewPart): Record<string, Value> {
  switch (p.type) {
    case "comment_proof":
      return { [p.name]: [] };
    case "brand_swap":
      return { [p.name]: "" };
    case "outtakes":
      return Object.fromEntries(p.items.map((x) => [`${p.name}_${x.id}`, null]));
    case "panorama":
      return { [p.name]: 0.5, [`${p.name}_n`]: p.slides, [`${p.name}_files`]: [] };
  }
}

/** The words a part shows, for search (`blockSpecText`). */
export function creativeText(p: CreativeReviewPart): string[] {
  switch (p.type) {
    case "comment_proof":
      return p.items.flatMap((x) => [x.quote, x.benefit, x.argument]);
    case "brand_swap":
      return [p.text, p.brand, ...(p.differential ? [p.differential] : [])];
    case "outtakes":
      return p.items.flatMap((x) => [x.label, x.heard]);
    case "panorama":
      return [p.why];
  }
}

/** Every place `brand` is named in `text`, ignoring case, split into pieces the apps can mark. */
function piecesOf(text: string, brand: string, put: string): { pieces: SwapPiece[]; mentions: number } {
  const pieces: SwapPiece[] = [];
  const lower = text.toLocaleLowerCase();
  const needle = brand.toLocaleLowerCase();
  let at = 0;
  let mentions = 0;
  while (needle) {
    const found = lower.indexOf(needle, at);
    if (found < 0) break;
    if (found > at) pieces.push({ text: text.slice(at, found), brand: false });
    pieces.push({ text: put, brand: true });
    mentions++;
    at = found + needle.length;
  }
  if (at < text.length) pieces.push({ text: text.slice(at), brand: false });
  return { pieces, mentions };
}

/**
 * The brand-swap test: the copy as written (its brand marked) and the same copy signed by `rival`. A line that reads
 * as true for the rival says nothing only the brand can say.
 */
export function swapBrand(text: string, brand: string, rival: string) {
  const original = piecesOf(text, brand, brand);
  const swapped = piecesOf(text, brand, rival);
  return { original: original.pieces, swapped: swapped.pieces, mentions: original.mentions };
}

const clamp01 = (n: number) => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0.5);

/**
 * Where a continuous carousel cuts a photo of `aspect` (width over height) into `slides` slides of `slideRatio`, in
 * fractions of the photo: the window the slides cover together, as large as the photo allows, moved by `offset` (0 to
 * 1) along the side that has room, and each slide's piece side by side, so one slide ends where the next begins.
 */
export function panoramaGeometry(aspect: number, slides: number, slideRatio: number, offset: number): PanoramaGeometry {
  const together = slides * slideRatio;
  const at = clamp01(offset);
  let crop: PanoramaRect;
  let axis: PanoramaGeometry["axis"] = null;
  if (aspect >= together) {
    const w = together / aspect;
    crop = { x: (1 - w) * at, y: 0, w, h: 1 };
    if (w < 0.999) axis = "x";
  } else {
    const h = aspect / together;
    crop = { x: 0, y: (1 - h) * at, w: 1, h };
    if (h < 0.999) axis = "y";
  }
  const frames = Array.from({ length: slides }, (_, i) => ({
    x: crop.x + (crop.w * i) / slides,
    y: crop.y,
    w: crop.w / slides,
    h: crop.h,
  }));
  return { axis, window: crop, frames };
}

/**
 * The same cut in the photo's own pixels, for the export: whole pixels, every slide as wide as the others give or take
 * one, and each one starting exactly where the one before ends, so the carousel joins with no gap or repeat.
 */
export function panoramaPixels(
  width: number,
  height: number,
  slides: number,
  slideRatio: number,
  offset: number,
): PanoramaRect[] {
  const { window: crop } = panoramaGeometry(width / height, slides, slideRatio, offset);
  const left = crop.x * width;
  const span = crop.w * width;
  const y = Math.round(crop.y * height);
  const h = Math.max(1, Math.min(height - y, Math.round(crop.h * height)));
  const edge = (i: number) => Math.min(width, Math.max(0, Math.round(left + (span * i) / slides)));
  return Array.from({ length: slides }, (_, i) => ({ x: edge(i), y, w: Math.max(1, edge(i + 1) - edge(i)), h }));
}

/**
 * Whether a photo is a carousel opportunity and with how many slides: wide enough (`panoramaMinAspect`), and the
 * slide count that keeps the whole width with the least crop.
 */
export function panoramaFit(width: number, height: number, ratio: PanoramaRatio = "4:5") {
  const aspect = width > 0 && height > 0 ? width / height : 0;
  const slides = Math.min(
    CREATIVE_LIMITS.slidesMax,
    Math.max(CREATIVE_LIMITS.slidesMin, Math.round(aspect / PANORAMA_RATIOS[ratio])),
  );
  return { aspect, slides, opportunity: aspect >= CREATIVE_LIMITS.panoramaMinAspect };
}

/** An exported slide's size in pixels. */
export function panoramaSlideSize(ratio: PanoramaRatio) {
  return {
    width: CREATIVE_LIMITS.slideWidth,
    height: Math.round(CREATIVE_LIMITS.slideWidth / PANORAMA_RATIOS[ratio]),
  };
}

const stringsOf = (v: Value | undefined): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

/** A part as the apps draw it, from the block's values now. */
export function viewCreativePart(
  p: CreativeReviewPart,
  key: string,
  values: Record<string, Value>,
): CreativeReviewView & { key: string } {
  const label = p.label ?? "";
  switch (p.type) {
    case "comment_proof": {
      const ids = new Set(p.items.map((x) => x.id));
      const selectedSet = new Set<string>();
      for (const id of stringsOf(values[p.name])) {
        if (ids.has(id)) selectedSet.add(id);
      }
      const selected = [...selectedSet];
      return {
        key,
        kind: "comment_proof",
        name: p.name,
        label,
        items: p.items.map((x) => ({ ...x, selected: selectedSet.has(x.id) })),
        selected,
      };
    }
    case "brand_swap": {
      const typed = values[p.name];
      const given = p.differential ?? "";
      const differential = given || (typeof typed === "string" ? typed.trim() : "");
      return {
        key,
        kind: "brand_swap",
        name: p.name,
        label,
        brand: p.brand,
        rival: p.rival,
        ...swapBrand(p.text, p.brand, p.rival),
        generic: p.generic,
        why: p.why ?? "",
        differential,
        asks: !given,
        question: p.question ?? "",
      };
    }
    case "outtakes": {
      const list = p.items.map((x) => {
        const stateKey = `${p.name}_${x.id}`;
        const v = values[stateKey];
        const decision: OuttakeDecision | null = v === "approved" || v === "declined" ? v : null;
        return { ...x, stateKey, decision };
      });
      return {
        key,
        kind: "outtakes",
        name: p.name,
        label,
        items: list,
        approved: list.filter((x) => x.decision === "approved").map((x) => x.id),
        pending: list.filter((x) => x.decision === null).length,
      };
    }
    case "panorama": {
      const rawSlides = values[`${p.name}_n`];
      const slides =
        typeof rawSlides === "number" && Number.isInteger(rawSlides)
          ? Math.min(CREATIVE_LIMITS.slidesMax, Math.max(CREATIVE_LIMITS.slidesMin, rawSlides))
          : p.slides;
      const rawOffset = values[p.name];
      const offset = clamp01(typeof rawOffset === "number" ? rawOffset : 0.5);
      const slideRatio = PANORAMA_RATIOS[p.ratio];
      return {
        key,
        kind: "panorama",
        name: p.name,
        label,
        artifactId: p.artifactId,
        version: p.version,
        ratio: p.ratio,
        slideRatio,
        why: p.why,
        aspect: p.aspect ?? null,
        slides,
        offset,
        geometry: p.aspect ? panoramaGeometry(p.aspect, slides, slideRatio, offset) : null,
        slidesKey: `${p.name}_n`,
        filesKey: `${p.name}_files`,
        files: stringsOf(values[`${p.name}_files`]),
      };
    }
  }
}

/**
 * The offset after dragging the crop `pixels` along its `axis` over a preview that shows the whole photo `size` pixels
 * long that way: the crop follows the finger, and stops at the photo's edges.
 */
export function draggedOffset(geometry: PanoramaGeometry, start: number, pixels: number, size: number): number {
  if (!geometry.axis || size <= 0) return clamp01(start);
  const room = geometry.axis === "x" ? 1 - geometry.window.w : 1 - geometry.window.h;
  if (room <= 0) return clamp01(start);
  return clamp01(start + pixels / size / room);
}
