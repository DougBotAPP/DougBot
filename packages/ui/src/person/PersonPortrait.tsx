import { useLayoutEffect, useRef } from "react";
import { cx } from "../cx";
import { cropFor, encodeRecipe, type PersonRecipe, renderPerson } from "./engine.js";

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

interface PortraitJob {
  recipe: Partial<PersonRecipe>;
  crop?: "face" | "full";
}

const pendingPortraits = new Map<HTMLCanvasElement, PortraitJob>();
let flushScheduled = false;

function flushPortraits(): void {
  flushScheduled = false;
  if (pendingPortraits.size === 0) return;
  const batch = Array.from(pendingPortraits.entries());
  pendingPortraits.clear();
  const ratio = typeof devicePixelRatio === "number" ? Math.max(1, devicePixelRatio) : 1;
  // Read phase: batch all clientWidth reads before any canvas width/height writes so layout runs once per commit.
  const work: Array<{ el: HTMLCanvasElement; recipe: Partial<PersonRecipe>; crop: "face" | "full"; px: number }> = [];
  for (const [el, job] of batch) {
    const side = el.parentElement?.clientWidth || el.clientWidth || 36;
    work.push({ el, recipe: job.recipe, crop: job.crop ?? cropFor(side), px: side * ratio });
  }
  // Write phase: paint every queued portrait without interleaved layout reads.
  for (const item of work) {
    renderPerson(item.el, item.recipe, { crop: item.crop, px: item.px });
  }
}

function schedulePortrait(el: HTMLCanvasElement, job: PortraitJob): void {
  if (
    typeof queueMicrotask !== "function" ||
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT
  ) {
    const side = el.parentElement?.clientWidth || el.clientWidth || 36;
    const ratio = typeof devicePixelRatio === "number" ? Math.max(1, devicePixelRatio) : 1;
    renderPerson(el, job.recipe, { crop: job.crop ?? cropFor(side), px: side * ratio });
    return;
  }
  pendingPortraits.set(el, job);
  if (!flushScheduled) {
    flushScheduled = true;
    queueMicrotask(flushPortraits);
  }
}

/**
 * A person's pixel portrait (ADR 0166), filling its box: the face alone up to
 * 48 px, the whole bust above (`crop` says otherwise). Each cell is a whole
 * number of device pixels, so it stays crisp at any size.
 */
export function PersonPortrait({
  recipe,
  crop,
  className,
}: {
  recipe: Partial<PersonRecipe>;
  crop?: "face" | "full";
  className?: string;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const code = encodeRecipe(recipe);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `code` is the canonical recipe by value
  useLayoutEffect(() => {
    const el = canvas.current;
    if (!el) return;
    schedulePortrait(el, { recipe, crop });
    return () => {
      pendingPortraits.delete(el);
    };
  }, [code, crop]);
  return <canvas ref={canvas} className={cx("ac-portrait", className)} />;
}
