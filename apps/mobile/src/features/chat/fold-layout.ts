export type Posture = { axis: "flat" | "book" | "table"; start: number; end: number };
export type LayoutChoice = "auto" | "single" | "table";
export function panels(
  choice: LayoutChoice,
  fold: Posture,
  width: number,
  height: number,
  scale: number,
  top: number,
  bottom: number,
  typing: boolean,
  composer: number,
) {
  const single = { rail: 0, gap: 0, lower: 0 };
  if (choice === "single") return single;
  const factor = Math.max(1, scale);
  if (choice === "table" || fold.axis === "table") {
    if (typing || fold.axis === "book") return single;
    const measured = fold.axis === "table" && fold.start > 0 && fold.end >= fold.start && fold.end < height;
    if (!measured && (choice !== "table" || width >= height)) return single;
    const edge = measured ? fold.start : height / 2;
    const end = measured ? fold.end : edge;
    const lower = Math.floor(height - end - 8);
    if (
      !Number.isFinite(lower) ||
      end < edge ||
      edge - top - 8 < 152 * factor ||
      lower - bottom < 144 * factor ||
      composer + 60 > lower
    )
      return single;
    return { ...single, lower, gap: 16 + end - edge };
  }
  const book = fold.axis === "book";
  const rail = book ? fold.start - 8 : Math.min(360 * factor, Math.max(width * 0.34, 280 * factor));
  const gap = 16 + (book ? fold.end - fold.start : 0);
  return gap >= 16 && rail >= 280 * factor && width - rail - gap >= 360 * factor ? { rail, gap, lower: 0 } : single;
}

// Classify the available surface, not the hinge. A soft keyboard can shorten a
// phone's window but does not turn its physical screen into a compact display.
export function compactSurface(width: number, height: number, screenHeight: number) {
  return width > 0 && height > 0 && width <= 480 && height <= 460 && screenHeight <= 520;
}

export type CoverRoute = "/activity" | "/missions";
export type CoverIntent = { owner: string; route: CoverRoute };

export function coverAction(intent: CoverIntent | null, owner: string | null, compact: boolean, blocked: boolean) {
  if (!intent || !owner || intent.owner !== owner) return { keep: null, open: null };
  if (compact || blocked) return { keep: intent, open: null };
  return { keep: null, open: intent.route };
}
