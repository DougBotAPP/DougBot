/**
 * How the app stands on each device, pure and unit-tested (docs/adr/doug-0237-big-screens.md). The room the window has
 * decides first: an iPad in a narrow split and an iPhone Duo folded are a phone.
 *
 * - `phone`: one page at a time over the bottom bar.
 * - `ipad`, a desk: the places stand in a rail at the left, and Conversas keeps its list beside the conversation open.
 *   Every other place has all the room that is left.
 * - `duo`, a book: an iPhone Duo open and lying. The left page is the app as in the hand, its bar under the left thumb,
 *   and what it opens stands on the right page, so nothing lies across the fold. What needs both pages takes them.
 */
export type Form = "phone" | "ipad" | "duo";

/** A window at least this wide, and this tall, is a big screen: an iPhone Duo's inner display upright is 669 wide, an
 *  iPhone lying is never 500 tall. */
export const BIG_MIN_WIDTH = 600;
export const BIG_MIN_HEIGHT = 500;
/** The rail's width: a 44 target with air on each side, "Ferramentas" whole under its icon. */
export const RAIL_WIDTH = 80;
/** The conversations' column on an iPad: a phone's row still reads whole in it, and it never outweighs the page. */
export const LIST_MIN = 288;
export const LIST_MAX = 360;
const LIST_SHARE = 0.3;
/** What a page keeps beside the list: a phone's width, or the list gives way. */
export const DETAIL_MIN = 375;
/** A page of reading, settings or a form: its lines stay a length the eye follows. */
export const READING_WIDTH = 720;
/** A conversation on a page wider than this stands in its middle. */
export const CONVERSATION_WIDTH = 820;
/** The system's form sheet on a big screen. */
export const SHEET_WIDTH = 540;
/** The text size past which the list asks for no more room. */
const LIST_SCALE_MAX = 1.25;

export interface ShellInput {
  os: string;
  /** An iPad (`PAD`). */
  pad: boolean;
  width: number;
  height: number;
  left: number;
  right: number;
  fontScale: number;
  /** Conversas is the place on show. */
  chats: boolean;
  /** The page open wants the whole room: both of the book's pages, an iPad's beside the rail (`rooms.ts`). */
  spread: boolean;
  /** The person put an iPad's list away. */
  listHidden: boolean;
}

export interface Shell {
  form: Form;
  rail: number;
  /** The column beside the page: an iPad's conversations, the book's left page. */
  column: number;
  /** What the page has. */
  page: number;
  /** An iPad's list fits here, shown or put away: only then is there a button for it. */
  listFits: boolean;
}

const finite = (n: number) => (Number.isFinite(n) && n > 0 ? n : 0);

/** Android's tablets and foldables keep the layout they have (`features/chat/fold-layout.ts`). */
export function formOf(os: string, pad: boolean, width: number, height: number): Form {
  const w = finite(width);
  const h = finite(height);
  if (os === "android" || w < BIG_MIN_WIDTH || h < BIG_MIN_HEIGHT) return "phone";
  if (pad) return "ipad";
  // Upright, the fold lies across the page: one page over the bar, as on a phone, with a wider one's columns.
  return w > h ? "duo" : "phone";
}

export function shellOf(input: ShellInput): Shell {
  const width = finite(input.width);
  const form = formOf(input.os, input.pad, width, input.height);
  if (form === "phone") return { form, rail: 0, column: 0, page: width, listFits: false };
  if (form === "duo") {
    const column = input.spread ? 0 : Math.floor(width / 2);
    return { form, rail: 0, column, page: width - column, listFits: false };
  }
  const rail = RAIL_WIDTH + finite(input.left);
  const room = width - rail;
  const scale = Math.min(LIST_SCALE_MAX, Math.max(1, finite(input.fontScale)));
  const list = Math.round(Math.min(LIST_MAX, Math.max(LIST_MIN, width * LIST_SHARE)) * scale);
  // What takes the whole page (a board, a canvas) puts the list away while it is open.
  const listFits = input.chats && !input.spread && room - list - finite(input.right) >= DETAIL_MIN;
  const column = listFits && !input.listHidden ? list : 0;
  return { form, rail, column, page: room - column, listFits };
}

/** How many columns of cards at least `min` wide, `gap` apart, fit in `width`: an even number from two up, so none lies
 *  across an iPhone Duo's fold. */
export function columnsIn(width: number, min: number, gap: number, max = 4): number {
  const n = Math.max(1, Math.min(max, Math.floor((finite(width) + gap) / (min + gap))));
  return n > 2 && n % 2 === 1 ? n - 1 : n;
}

/** What a closed iPhone Duo keeps at its right for the camera, the clock and a screen's buttons. No other phone has
 *  room taken from one side while it stands upright. */
export const sideOf = (form: Form, width: number, height: number, right: number) =>
  form === "phone" && height > width ? finite(right) : 0;

/** The least a Duo's short side is of its long one, open or closed. Every other iPhone's is under 0.57. */
const DUO_RATIO = 0.62;

/** An iPhone Duo, open or closed and held either way, by the shape of its screen. */
export function duoOf(os: string, pad: boolean, width: number, height: number) {
  const long = Math.max(finite(width), finite(height));
  return os === "ios" && !pad && long > 0 && Math.min(finite(width), finite(height)) / long >= DUO_RATIO;
}
