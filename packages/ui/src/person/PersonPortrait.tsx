import { useLayoutEffect, useRef, useState } from "react";
import { cx } from "../cx";
import { cropFor, encodeRecipe, N, type PersonRecipe, renderPerson } from "./engine.js";

export type PersonPortraitSize = "xs" | "sm" | "md" | "lg" | "xl" | number;

const SIZE_PX = { xs: 18, sm: 24, md: 36, lg: 56, xl: 112 } as const;
const MAX_PORTRAITS = 256;
const LRU_EVICT_COUNT = 32;

const portraitCache = new Map<string, string>();
let sharedCanvas: HTMLCanvasElement | null = null;
let dataUrlSupported: boolean | undefined;

let drawable: boolean | undefined;
/** Whether this environment has a 2D canvas (asked once). Without one, a portrait shows as its image. */
export function canDrawPortraits(): boolean {
  if (drawable === undefined) {
    try {
      drawable = typeof document !== "undefined" && Boolean(document.createElement("canvas").getContext?.("2d"));
    } catch {
      drawable = false;
    }
  }
  return drawable;
}

/** Forgets whether a canvas draws, so a test that gives the DOM one (or takes it away) is asked again. */
export function resetCanDrawPortraits(): void {
  drawable = undefined;
}

/** Clears the cached person portrait bitmaps and scratch canvas (for tests). */
export function resetPersonPortraits(): void {
  portraitCache.clear();
  sharedCanvas = null;
  dataUrlSupported = undefined;
}

/** Current number of cached person portraits (for tests). */
export function personPortraitCacheSize(): number {
  return portraitCache.size;
}

function sideFromSize(size: PersonPortraitSize | undefined): number | null {
  if (size === undefined) return null;
  if (typeof size === "number") return size > 0 ? size : 36;
  return SIZE_PX[size];
}

function deviceRatio(): number {
  return typeof devicePixelRatio === "number" ? Math.max(1, devicePixelRatio) : 1;
}

/**
 * Renders (or retrieves from the bounded LRU cache) a crisp PNG data URL for the recipe at the exact cell-rounded
 * pixel size. Returns null if the environment cannot draw or encode a 2D canvas.
 */
export function cachedPersonPortraitUrl(
  recipe: Partial<PersonRecipe>,
  side: number,
  crop?: "face" | "full",
): string | null {
  if (typeof document === "undefined" || dataUrlSupported === false) return null;
  const resolvedCrop = crop ?? cropFor(side);
  const cells = resolvedCrop === "face" ? 24 : N;
  const cell = Math.max(1, Math.ceil((side * deviceRatio()) / cells));
  const bitmapPx = cell * cells;
  const recipeKey = encodeRecipe(recipe);
  const key = `${recipeKey}|${resolvedCrop}|${bitmapPx}`;
  const hit = portraitCache.get(key);
  if (hit !== undefined) {
    portraitCache.delete(key);
    portraitCache.set(key, hit);
    return hit;
  }
  sharedCanvas ??= document.createElement("canvas");
  if (!renderPerson(sharedCanvas, recipe, { crop: resolvedCrop, px: bitmapPx })) return null;
  let url = "";
  try {
    url = typeof sharedCanvas.toDataURL === "function" ? sharedCanvas.toDataURL("image/png") : "";
  } catch {
    url = "";
  }
  if (!url.startsWith("data:")) {
    dataUrlSupported = false;
    return null;
  }
  dataUrlSupported = true;
  if (portraitCache.size >= MAX_PORTRAITS) {
    let evicted = 0;
    for (const oldKey of portraitCache.keys()) {
      portraitCache.delete(oldKey);
      evicted += 1;
      if (evicted >= LRU_EVICT_COUNT) break;
    }
  }
  portraitCache.set(key, url);
  return url;
}

function CanvasFallbackPortrait({
  recipe,
  crop,
  side,
  className,
}: {
  recipe: Partial<PersonRecipe>;
  crop?: "face" | "full";
  side: number | null;
  className?: string;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const code = encodeRecipe(recipe);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `code` is the canonical recipe by value
  useLayoutEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const px = side ?? (el.parentElement?.clientWidth || el.clientWidth || 36);
    renderPerson(el, recipe, { crop: crop ?? cropFor(px), px: px * deviceRatio() });
  }, [code, crop, side]);
  return <canvas ref={canvas} className={cx("ac-portrait", className)} />;
}

function MeasuredPersonPortrait({
  recipe,
  crop,
  className,
}: {
  recipe: Partial<PersonRecipe>;
  crop?: "face" | "full";
  className?: string;
}) {
  const [measuredSide, setMeasuredSide] = useState<number>(36);
  const imgRef = useRef<HTMLImageElement>(null);

  useLayoutEffect(() => {
    const el = imgRef.current;
    if (!el) return;
    const next = el.parentElement?.clientWidth || el.clientWidth || 36;
    if (next !== measuredSide) setMeasuredSide(next);
  }, [measuredSide]);

  const src = cachedPersonPortraitUrl(recipe, measuredSide, crop);
  if (src) {
    return (
      <img ref={imgRef} src={src} alt="" draggable={false} data-loaded="" className={cx("ac-portrait", className)} />
    );
  }
  return <CanvasFallbackPortrait recipe={recipe} crop={crop} side={null} className={className} />;
}

/**
 * A person's pixel portrait (ADR 0166), filling its box: the face alone up to
 * 48 px, the whole bust above (`crop` says otherwise). Each cell is a whole
 * number of device pixels, so it stays crisp at any size.
 *
 * Rendered once per unique `(recipe, crop, bitmapPx)` into a shared offscreen
 * canvas and reused from a bounded LRU cache as an `<img>` so repeated portraits
 * across timelines and lists do zero redundant `fillRect` work. When `size` is
 * given, its pixel dimension is derived directly without synchronous `clientWidth`
 * layout reads.
 */
export function PersonPortrait({
  recipe,
  crop,
  size,
  className,
}: {
  recipe: Partial<PersonRecipe>;
  crop?: "face" | "full";
  size?: PersonPortraitSize;
  className?: string;
}) {
  const fixedSide = sideFromSize(size);
  if (fixedSide !== null) {
    const src = cachedPersonPortraitUrl(recipe, fixedSide, crop);
    if (src) {
      return <img src={src} alt="" draggable={false} data-loaded="" className={cx("ac-portrait", className)} />;
    }
    return <CanvasFallbackPortrait recipe={recipe} crop={crop} side={fixedSide} className={className} />;
  }
  return <MeasuredPersonPortrait recipe={recipe} crop={crop} className={className} />;
}
