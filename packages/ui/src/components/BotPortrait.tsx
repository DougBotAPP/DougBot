/**
 * A bot standing still in its own material (docs/adr/doug-0083-bot-alive.md, addendum 2026-12-09): where a face may
 * not stay alive (the desktop app at rest, a device that draws on its processor, a page past its living faces), the kit
 * draws it once, off the page, and the face shows that picture. Glass and plush stay glass and plush at rest: only the
 * motion stops. Every face alike shares one picture, so a list of fifty agents costs as many drawings as it has
 * different bots, once, and nothing per frame.
 *
 * Until the picture is ready (and where the kit can't draw at all) the face is `BotFace`, the same figure in SVG.
 */
import { useLayoutEffect, useRef, useState } from "react";
import type { DougBotEstado, DougBotOpcoes } from "../brand/dougbot-avatar.js";
import type { EstadoDoKit, FundoDoKit, MaterialDoKit } from "../brand/dougbot-avatares.js";
import { cx } from "../cx";
import { useDocumentFundo } from "../hooks/useDocumentFundo";
import { useFaceWidth } from "../hooks/useFaceWidth";
import { watchPortrait } from "./avatar-motion";
import { BotFace } from "./BotFace";

/** The kit's picture of one face: its pixels and where the canvas stood in the face's box. */
export interface Portrait {
  src: string;
  left: number;
  top: number;
  width: number;
  height: number;
}

type Kit = typeof import("../brand/bot-kit");

const MAX_PORTRAITS = 300;
const LRU_EVICT_COUNT = 32;
type Result = Portrait | "failed";
type Listener = (result: Result) => void;
const portraits = new Map<string, Result>();
const waiting = new Map<string, Set<Listener>>();
const queue = new Map<string, () => "async" | Portrait | null>();
let cursor = queue.entries();
let kitLoading: Promise<Kit | null> | null = null;
let frame: number | undefined;
/** At most this long of drawing per frame: a page of new faces fills in over a few frames, never in one long task. */
const FRAME_BUDGET_MS = 8;

function loadKit(): Promise<Kit | null> {
  // The options helper imports the 3D engine too. Keep both behind the same request.
  kitLoading ??= import("../brand/bot-kit").then(
    (m) => m,
    () => null,
  );
  return kitLoading;
}

/** What one portrait is drawn from: who, how it feels, its size, the ground and the screen's density. */
export function portraitKey(
  bot: DougBotOpcoes,
  o: { estado: EstadoDoKit; px: number; fundo: FundoDoKit; material: MaterialDoKit; dpr: number },
): string {
  return JSON.stringify([
    bot.bot,
    bot.forma,
    bot.figura,
    bot.cor,
    bot.olhos,
    bot.acessorio,
    o.material,
    o.estado,
    o.px,
    o.fundo,
    o.dpr,
  ]);
}

let sharedStage: HTMLDivElement | null = null;
let sharedScratch: HTMLCanvasElement | null = null;
let encodingAsync = false;
let drawEpoch = 0;

function ensureStage(px: number): HTMLDivElement {
  if (!sharedStage?.isConnected) {
    sharedStage = document.createElement("div");
    sharedStage.setAttribute("aria-hidden", "true");
    document.body.append(sharedStage);
  }
  sharedStage.replaceChildren();
  sharedStage.style.cssText = `position:fixed;left:-10000px;top:0;width:${px}px;height:${px}px;pointer-events:none;contain:strict`;
  return sharedStage;
}

function revokePortrait(entry: Portrait | "failed" | undefined): void {
  if (!entry || entry === "failed" || !entry.src.startsWith("blob:")) return;
  try {
    URL.revokeObjectURL(entry.src);
  } catch {
    // Ignore revoke failures in environments without URL.revokeObjectURL.
  }
}

/**
 * Draws one still face with the kit in a reused offscreen box of `px` and keeps its encoded image.
 * Prefers async `toBlob` + object URL so large avatar bursts don't stall the main thread with sync base64 encoding,
 * falling back to `toDataURL` where `toBlob` / `URL.createObjectURL` are unavailable.
 */
function drawPortrait(
  k: Kit,
  key: string,
  bot: DougBotOpcoes,
  o: { estado: EstadoDoKit; px: number; fundo: FundoDoKit; material: MaterialDoKit },
): "async" | Portrait | null {
  if (typeof document === "undefined" || !document.body) return null;
  const host = ensureStage(o.px);
  const avatar = k.montarAvatar(host, {
    ...k.opcoesDoBot(bot),
    estado: o.estado,
    material: o.material,
    fundo: o.fundo,
    parado: true,
    seguir: false,
    rotulo: "",
  });
  try {
    const canvas = host.querySelector("canvas");
    if (!canvas || canvas.width === 0 || canvas.height === 0) return null;
    const left = Number.parseFloat(canvas.style.left) || 0;
    const top = Number.parseFloat(canvas.style.top) || 0;
    const width = Number.parseFloat(canvas.style.width) || canvas.width;
    const height = Number.parseFloat(canvas.style.height) || canvas.height;

    if (!sharedScratch) sharedScratch = document.createElement("canvas");
    const scratchCtx = sharedScratch.getContext?.("2d") as CanvasRenderingContext2D | null;
    if (scratchCtx && typeof sharedScratch.toBlob === "function" && typeof URL.createObjectURL === "function") {
      sharedScratch.width = canvas.width;
      sharedScratch.height = canvas.height;
      scratchCtx.clearRect(0, 0, canvas.width, canvas.height);
      scratchCtx.drawImage(canvas, 0, 0);
      const epoch = drawEpoch;
      encodingAsync = true;
      try {
        sharedScratch.toBlob((blob) => {
          if (epoch !== drawEpoch) return;
          encodingAsync = false;
          let result: Result = "failed";
          try {
            if (blob) result = { src: URL.createObjectURL(blob), left, top, width, height };
          } catch {
            // Object URLs can be unavailable even when the canvas encoded successfully.
          } finally {
            settle(key, result);
            scheduleDraw();
          }
        }, "image/png");
      } catch (error) {
        encodingAsync = false;
        throw error;
      }
      return "async";
    }

    return { src: canvas.toDataURL("image/png"), left, top, width, height };
  } finally {
    avatar.destruir();
    host.replaceChildren();
  }
}

function settle(key: string, result: Portrait | "failed"): void {
  if (portraits.size >= MAX_PORTRAITS && !portraits.has(key)) {
    let evicted = 0;
    for (const [oldKey, oldEntry] of portraits) {
      portraits.delete(oldKey);
      revokePortrait(oldEntry);
      evicted += 1;
      if (evicted >= LRU_EVICT_COUNT) break;
    }
  }
  const previous = portraits.get(key);
  if (previous !== result) revokePortrait(previous);
  if (previous !== undefined) portraits.delete(key);
  portraits.set(key, result);
  const told = waiting.get(key);
  waiting.delete(key);
  if (told) for (const fn of told) fn(result);
}

function scheduleDraw() {
  if (!encodingAsync && queue.size && frame === undefined) frame = requestAnimationFrame(drain);
}

function drain(): void {
  frame = undefined;
  if (encodingAsync) return;
  const start = performance.now();
  while (queue.size && performance.now() - start < FRAME_BUDGET_MS) {
    const next = cursor.next();
    if (next.done) break;
    const [key, run] = next.value;
    queue.delete(key);
    if (portraits.has(key)) continue;
    let made: "async" | Portrait | null = null;
    try {
      made = run();
    } catch {
      made = null;
    }
    if (made === "async") break;
    settle(key, made ?? "failed");
  }
  scheduleDraw();
}

/**
 * Deliver the cached result immediately or draw it once for all subscribers when the kit and a frame are ready.
 */
function portraitFor(
  key: string,
  bot: DougBotOpcoes,
  o: { estado: EstadoDoKit; px: number; fundo: FundoDoKit; material: MaterialDoKit },
  onReady: Listener,
): () => void {
  const have = portraits.get(key);
  if (have) {
    // Keep recently read entries warm in the LRU map.
    portraits.delete(key);
    portraits.set(key, have);
    onReady(have);
    return () => {};
  }
  const first = !waiting.has(key);
  const told = waiting.get(key) ?? new Set<Listener>();
  waiting.set(key, told);
  told.add(onReady);
  if (first && typeof requestAnimationFrame !== "undefined") {
    void loadKit().then((k) => {
      if (waiting.get(key) !== told) return;
      if (!k) {
        settle(key, "failed");
        return;
      }
      if (!queue.size) cursor = queue.entries();
      queue.set(key, () => drawPortrait(k, key, bot, o));
      scheduleDraw();
    });
  }
  return () => {
    told.delete(onReady);
    if (told.size === 0 && waiting.get(key) === told) {
      waiting.delete(key);
      queue.delete(key);
    }
  };
}

/** The SVG drawer's states (the kit's `pensando` is its `trabalhando`). */
const svgEstado = (e: EstadoDoKit): DougBotEstado => (e === "pensando" ? "trabalhando" : e);

/**
 * A still bot in its material: the kit's picture of it once drawn, `BotFace` until then. `guess` is the box's size before
 * it is measured (the class's), so the first picture is drawn at the size the face has.
 */
export function BotPortrait({
  bot,
  estado = "ok",
  guess = 36,
  className,
}: {
  bot: DougBotOpcoes;
  estado?: EstadoDoKit;
  guess?: number;
  className?: string;
}) {
  const fundo = useDocumentFundo();
  const box = useRef<HTMLSpanElement>(null);
  const measured = useFaceWidth(box);
  const px = measured ?? guess;
  // Keep the result in state. The compiler can reuse a map lookup when the key stays the same.
  const [drawn, setDrawn] = useState<{ key: string; result: Result }>();
  const material: MaterialDoKit = bot.materialDoKit ?? "vidro";
  const dpr = typeof window === "undefined" ? 1 : window.devicePixelRatio || 1;
  const key = portraitKey(bot, { estado, px, fundo, material, dpr });
  const have = drawn?.key === key ? drawn.result : portraits.get(key);
  const ready = have && have !== "failed" ? have : null;
  // A ready picture scales with the box. Only request a new drawing once its actual size is known.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the key is everything that is drawn
  useLayoutEffect(() => {
    if (!measured || have || !box.current) return;
    return watchPortrait(box.current, () =>
      portraitFor(key, bot, { estado, px, fundo, material }, (result) => setDrawn({ key, result })),
    );
  }, [key, measured, have]);
  // In shares of the box it was drawn for: a box that changes size later scales its picture, never spills it.
  const share = (n: number) => `${(n / px) * 100}%`;
  return (
    <span ref={box} className={cx("ac-bot", "ac-bot--retrato", className)} data-estado={svgEstado(estado)}>
      {ready ? (
        <span className="ac-bot__retrato">
          <img
            src={ready.src}
            alt=""
            draggable={false}
            decoding="async"
            style={{
              left: share(ready.left),
              top: share(ready.top),
              width: share(ready.width),
              height: share(ready.height),
            }}
          />
        </span>
      ) : (
        <BotFace bot={bot} estado={svgEstado(estado)} guess={guess} />
      )}
    </span>
  );
}

/** Forgets every portrait: for the tests. */
export function resetBotPortraits(): void {
  drawEpoch += 1;
  encodingAsync = false;
  for (const entry of portraits.values()) revokePortrait(entry);
  portraits.clear();
  waiting.clear();
  queue.clear();
  cursor = queue.entries();
  if (frame !== undefined && typeof cancelAnimationFrame !== "undefined") cancelAnimationFrame(frame);
  frame = undefined;
  sharedStage?.remove();
  sharedStage = null;
  sharedScratch = null;
}

/** Puts a portrait in place as if the kit drew it: for the tests. */
export function seedBotPortrait(key: string, portrait: Portrait): void {
  settle(key, portrait);
}
