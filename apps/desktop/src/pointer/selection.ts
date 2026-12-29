import { SCREEN_LIMITS } from "@dougbot/ui/screen-ref";
import type { ScreenHitRect, ScreenHitTarget } from "../host/types";

export type Point = Pick<ScreenHitRect, "x" | "y">;
export type Size = Pick<ScreenHitRect, "width" | "height">;
export interface Pin {
  id: string;
  hit: ScreenHitTarget;
}

export const MAX_PINS = SCREEN_LIMITS.maxItems;
const EDGE = 12;
const GAP = 12;

export function region(start: Point, end: Point): ScreenHitRect | null {
  const width = Math.abs(end.x - start.x);
  const height = Math.abs(end.y - start.y);
  if (width < 16 || height < 16) return null;
  return { x: Math.min(start.x, end.x), y: Math.min(start.y, end.y), width, height };
}

export function contains(rect: ScreenHitRect, point: Point): boolean {
  return point.x >= rect.x && point.x < rect.x + rect.width && point.y >= rect.y && point.y < rect.y + rect.height;
}

export function inView(point: Point, panel: Size, viewport: Size): Point {
  return {
    x: Math.round(Math.max(EDGE, Math.min(point.x, viewport.width - panel.width - EDGE))),
    y: Math.round(Math.max(EDGE, Math.min(point.y, viewport.height - panel.height - EDGE))),
  };
}

export function placePanel(targets: ScreenHitRect[], panel: Size, viewport: Size): Point {
  const anchor = targets[targets.length - 1];
  if (!anchor) {
    return inView({ x: (viewport.width - panel.width) / 2, y: viewport.height * 0.22 }, panel, viewport);
  }
  const panelW = panel.width;
  const panelH = panel.height;
  const maxX = viewport.width - panelW - EDGE;
  const maxY = viewport.height - panelH - EDGE;
  const centerX = Math.round(Math.max(EDGE, Math.min(anchor.x + (anchor.width - panelW) / 2, maxX)));
  const centerY = Math.round(Math.max(EDGE, Math.min(anchor.y + (anchor.height - panelH) / 2, maxY)));

  let bestX = 0;
  let bestY = 0;
  let bestArea = Number.POSITIVE_INFINITY;

  for (let c = 0; c < 4; c += 1) {
    let px: number;
    let py: number;
    if (c === 0) {
      px = centerX;
      py = Math.round(Math.max(EDGE, Math.min(anchor.y + anchor.height + GAP, maxY)));
    } else if (c === 1) {
      px = centerX;
      py = Math.round(Math.max(EDGE, Math.min(anchor.y - panelH - GAP, maxY)));
    } else if (c === 2) {
      px = Math.round(Math.max(EDGE, Math.min(anchor.x + anchor.width + GAP, maxX)));
      py = centerY;
    } else {
      px = Math.round(Math.max(EDGE, Math.min(anchor.x - panelW - GAP, maxX)));
      py = centerY;
    }

    let area = 0;
    const pRight = px + panelW;
    const pBottom = py + panelH;
    for (const rect of targets) {
      const width = Math.min(pRight, rect.x + rect.width + GAP) - Math.max(px, rect.x - GAP);
      if (width <= 0) continue;
      const height = Math.min(pBottom, rect.y + rect.height + GAP) - Math.max(py, rect.y - GAP);
      if (height > 0) {
        area += width * height;
        if (area >= bestArea) break;
      }
    }

    if (c === 0 || area < bestArea) {
      bestArea = area;
      bestX = px;
      bestY = py;
      if (area === 0) break;
    }
  }

  return { x: bestX, y: bestY };
}
