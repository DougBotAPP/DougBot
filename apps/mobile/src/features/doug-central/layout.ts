/**
 * How Doug Central lays itself out on a phone and on a tablet (docs/adr/doug-0212-doug-central.md, addendum of the
 * phone): pure, from the window's size alone, so every breakpoint is unit-tested. A phone (under 768 points wide)
 * holds the Dougs in a 2 × 2 grid for the thumb, or a sideways row past four, and the decision in front stacked. A
 * tablet (768 and up) centers the page at most 960 wide, the Dougs in four columns and the decision in two (its
 * picture beside its words). Lying down from 900 wide, a Doug's conversation opens beside the list (master and
 * detail) instead of over it. Sheets on a tablet are a centered card, never stretched from edge to edge.
 */

/** From this width the window is a tablet's (an iPad in portrait, an Android tablet). */
export const TABLET_MIN = 768;
/** An iPad lying down (or a large one standing): the widest page. */
export const WIDE_MIN = 1024;
/** From this width, lying down, a Doug's conversation sits beside the list. */
export const SPLIT_MIN = 900;
/** The page's widest column on a tablet. */
export const CENTRAL_MAX_WIDTH = 960;
/** A sheet's width on a tablet: a card in the middle, as the system's form sheets. */
export const SHEET_MAX_WIDTH = 560;
/** The phone's grid holds this many Dougs; past it they scroll sideways in one row. */
export const PHONE_GRID_MAX = 4;
/** The space between two Dougs' cards. */
export const TILE_GAP = 10;
/** A phone's side margin (the redesign's 16, `SCREEN_X`). */
const PHONE_GUTTER = 16;
/** A tablet's side margin. */
const TABLET_GUTTER = 24;
/** A sideways row shows two cards and a slice of the third, so it reads as one that scrolls. */
const ROW_VISIBLE = 2.35;

export interface CentralLayout {
  device: "phone" | "tablet";
  landscape: boolean;
  /** The page's side margin. */
  gutter: number;
  /** The column the page's content takes, centered in the window. */
  contentWidth: number;
  roster: {
    /** Cards per row. */
    columns: 2 | 4;
    /** True: one row that scrolls sideways (a phone with more than four Dougs). */
    scroll: boolean;
    /** One card's width. */
    tileWidth: number;
  };
  /** The decision in front: `stacked` (picture over words) or `split` (side by side). */
  hero: "stacked" | "split";
  /** A Doug's conversation is open beside the list (master and detail), not over it. */
  split: boolean;
  /** The list's width beside a conversation (0 when not split). */
  masterWidth: number;
  /** A sheet's width; null: from edge to edge, as on a phone standing up. */
  sheetWidth: number | null;
}

/** A window wide enough, lying down, for a conversation beside the list. */
export const canSplit = (width: number, height: number) => width >= TABLET_MIN && width > height && width >= SPLIT_MIN;

const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));
const finite = (n: number, fallback: number) => (Number.isFinite(n) && n > 0 ? n : fallback);

/**
 * The layout for a window `width` × `height` points showing `dougs` Dougs, `chatting` while a Doug's conversation is
 * open (only then may the page split in two).
 */
export function centralLayout(width: number, height: number, dougs = 0, chatting = false): CentralLayout {
  const w = finite(width, 375);
  const h = finite(height, 812);
  const landscape = w > h;
  const tablet = w >= TABLET_MIN;
  const gutter = tablet ? TABLET_GUTTER : PHONE_GUTTER;
  const split = chatting && canSplit(w, h);
  const masterWidth = split ? Math.round(clamp(w * 0.38, 340, 440)) : 0;
  // Beside a conversation the list is the master column; else the page, centered and at most 960 on a tablet.
  const column = split ? masterWidth - gutter * 2 : w - gutter * 2;
  const contentWidth = Math.round(tablet && !split ? Math.min(column, CENTRAL_MAX_WIDTH) : column);
  // Beside a conversation the master column is a phone's width: two Dougs a row, the decision stacked.
  const columns: 2 | 4 = tablet && !split ? 4 : 2;
  const scroll = !tablet && dougs > PHONE_GRID_MAX;
  const tileWidth = scroll
    ? Math.floor((contentWidth - TILE_GAP * 2) / ROW_VISIBLE)
    : Math.floor((contentWidth - TILE_GAP * (columns - 1)) / columns);
  return {
    device: tablet ? "tablet" : "phone",
    landscape,
    gutter,
    contentWidth,
    roster: { columns, scroll, tileWidth },
    hero: tablet && !split ? "split" : "stacked",
    split,
    masterWidth,
    sheetWidth: tablet ? Math.min(SHEET_MAX_WIDTH, Math.round(w - gutter * 4)) : null,
  };
}
