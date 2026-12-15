import type { BrowserWindow } from "electron";
import type { ScreenHitRect } from "./screen-hit";

export function outsidePanel(
  panel: ScreenHitRect,
  display: ScreenHitRect,
  point: { x: number; y: number },
  zones?: ScreenHitRect[],
): boolean {
  if (zones?.length) return zones.every((zone) => outsidePanel(zone, display, point));
  const left = point.x - display.x - panel.x;
  const top = point.y - display.y - panel.y;
  return left < -4 || top < -4 || left >= panel.width + 4 || top >= panel.height + 4;
}

export class SidebarRegion {
  private state: "initial" | "sidebar" | "full" = "initial";

  constructor(private readonly target: Pick<BrowserWindow, "setShape" | "isDestroyed" | "getContentBounds">) {}

  update(rect: ScreenHitRect | null, resized = false) {
    if (this.target.isDestroyed() || typeof this.target.setShape !== "function") return false;
    if (!rect && (this.state === "initial" || (this.state === "full" && !resized))) return false;
    const { width, height } = this.target.getContentBounds();
    if (
      rect &&
      Number.isSafeInteger(rect.x) &&
      Number.isSafeInteger(rect.y) &&
      Number.isSafeInteger(rect.width) &&
      Number.isSafeInteger(rect.height) &&
      rect.x >= 0 &&
      rect.y >= 0 &&
      rect.width > 0 &&
      rect.height > 0 &&
      rect.x + rect.width <= width &&
      rect.y + rect.height <= height
    ) {
      this.target.setShape([rect]);
      this.state = "sidebar";
      return true;
    }
    if (this.state === "sidebar" || (resized && this.state === "full")) {
      this.target.setShape([{ x: 0, y: 0, width, height }]);
      this.state = "full";
    }
    return false;
  }
}
