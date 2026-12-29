import { useSyncExternalStore } from "react";
import { STORAGE_KEYS, storage } from "@/lib/storage";

/*
 * The width of the pane docked beside a conversation (an agent's side in its DM, a thread, the search, an agent's page),
 * as the person dragged its left edge (`RightPaneResizer.tsx`). Kept per device, as the sidebar's width is
 * (`sidebar-width.ts`): a laptop and a wide monitor want different widths. The conversation carries it as
 * `--right-pane-w` and every rule that sizes a docked pane reads it, each with its own default.
 */

/** The narrowest pane that still reads, the default the resizer starts from, the widest. */
export const MIN_WIDTH = 320;
export const DEFAULT_WIDTH = 380;
export const MAX_WIDTH = 640;
/** And never more than this share of the window, so the conversation keeps at least half of it. */
const MAX_SHARE = 0.5;

/** Whose width: every pane beside a conversation shares one, a file's editor (`editor`) keeps its own, wider. */
export type PaneKind = "side" | "editor";
/**
 * An editor takes all but what the conversation needs to be used (`chat`, the same 360 google-doc.css keeps in the
 * grid) and the gap between them. Its default is that file's too.
 */
const EDITOR = { min: 420, chat: 360, gap: 12, share: 0.46 };
/** The sidebar and the page's margins, where the room beside them wasn't measured yet. */
const SIDEBAR = 316;

export interface PaneLimits {
  min: number;
  def: number;
  max: number;
}

/** The limits at this window's width; `room`, what the conversation and an editor share, beside the sidebar. */
export function paneLimits(viewport: number, kind: PaneKind = "side", room = viewport - SIDEBAR): PaneLimits {
  if (kind === "editor") {
    const max = Math.max(EDITOR.min, Math.floor(room) - EDITOR.chat - EDITOR.gap);
    return { min: EDITOR.min, def: Math.min(max, Math.round(viewport * EDITOR.share)), max };
  }
  const max = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.floor(viewport * MAX_SHARE)));
  return { min: MIN_WIDTH, def: Math.min(DEFAULT_WIDTH, max), max };
}

/** A width inside the limits, in whole pixels. */
export function clampPane(px: number, limits: PaneLimits): number {
  if (!Number.isFinite(px)) return limits.def;
  return Math.round(Math.min(limits.max, Math.max(limits.min, px)));
}

/** Where a drag lands: the pane's left edge moves, so its width is what it was plus how far the pointer went left. */
export function dragRightPane(raw: number, limits: PaneLimits): number {
  return clampPane(raw, limits);
}

/** A step of the keyboard on the edge (16, 64 with Shift). The edge is on the pane's left: ← widens it. */
export const KEY_STEP = 16;
export const KEY_STEP_BIG = 64;

export function keyRightPane(key: string, shift: boolean, current: number, limits: PaneLimits): number | null {
  const step = shift ? KEY_STEP_BIG : KEY_STEP;
  switch (key) {
    case "ArrowLeft":
      return clampPane(current + step, limits);
    case "ArrowRight":
      return clampPane(current - step, limits);
    case "Home":
      return limits.min;
    case "End":
      return limits.max;
    default:
      return null;
  }
}

/** A stored width read back: a whole number of pixels, or nothing (unset, or anything else saved there). */
export function parsePaneWidth(value: string | null): number | null {
  if (!value || !/^\d{3,4}$/.test(value)) return null;
  return Number(value);
}

const EVENT = "dougbot:right-pane-width";
const KEY: Record<PaneKind, string> = { side: STORAGE_KEYS.rightPaneWidth, editor: STORAGE_KEYS.editorPaneWidth };
const readKept = (kind: PaneKind) => parsePaneWidth(storage.get(KEY[kind]));
const chosen: Record<PaneKind, number | null> = { side: readKept("side"), editor: readKept("editor") };

/** Keeps a width the person chose, or forgets it (`null`, a double click on the edge: each pane's default again). */
export function setPaneWidth(width: number | null, kind: PaneKind = "side") {
  const px = width === null ? null : Math.round(width);
  chosen[kind] = px;
  if (px === null) storage.remove(KEY[kind]);
  else storage.set(KEY[kind], String(px));
  window.dispatchEvent(new Event(EVENT));
}

/** As a page load finds it (the test harness starts a fresh app in the same process). */
export function loadPaneWidth() {
  chosen.side = readKept("side");
  chosen.editor = readKept("editor");
}

const subscribe = (cb: () => void) => {
  let frame: number | null = null;
  const onResize = () => {
    if (frame !== null) return;
    if (typeof requestAnimationFrame !== "function") {
      cb();
      return;
    }
    frame = requestAnimationFrame(() => {
      frame = null;
      cb();
    });
  };
  window.addEventListener(EVENT, cb);
  window.addEventListener("resize", onResize);
  return () => {
    window.removeEventListener(EVENT, cb);
    window.removeEventListener("resize", onResize);
    if (frame !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame);
  };
};

/**
 * The width the person chose, inside this window's limits; null while they chose none (each pane's own default). An
 * editor's is given as chosen: the grid holds it to the room there is, which the sidebar changes too.
 */
export function chosenPaneWidth(kind: PaneKind = "side"): number | null {
  const px = chosen[kind];
  if (px === null) return null;
  return kind === "editor" ? Math.max(EDITOR.min, px) : clampPane(px, paneLimits(window.innerWidth, kind));
}

export function useRightPaneWidth(kind: PaneKind = "side"): number | null {
  return useSyncExternalStore(
    subscribe,
    () => chosenPaneWidth(kind),
    () => null,
  );
}
