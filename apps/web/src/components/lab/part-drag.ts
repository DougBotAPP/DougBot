/*
 * A conversation moved to another part of the list by hand (docs/adr/doug-0045-simple-mode.md, addendum 2026-12-18,
 * "moved by hand"): on Todas in parts, a row is dragged up or down and let go on another part (Fixadas, a category,
 * a sector, Outras conversas) to go there. What each part takes and what letting go does are the sidebar's
 * (`PartDragOptions`); this only follows the pointer.
 *
 * No library, as `side-drag.ts` (the strip of faces, which owns the rows while the strip is shown): pointer events on
 * the list's scroller, the document listening while a press lasts. Mouse and pen only: a finger held on a row opens
 * its menu, which has the same moves, and so has the keyboard's menu key. It is the real row that follows the pointer,
 * never a copy: an agent's face is a living canvas no clone would draw.
 *
 * Framework-free: it reads `section[data-part]` for the parts and `li[data-row-key]` for their rows. What it shows on
 * the way is CSS's (lab.css, "A row moved to another part"): `data-moving` on the held row, `data-drop` on the part
 * that would take it (`line`, with `--drop-line`, where it would land among Fixadas), `lab-side-dragging` on the body.
 */

/** How far a press moves before it is a drag (the house's `MOUSE_SLOP`). */
const SLOP = 5;
/** Near the scroller's top or foot the list scrolls under a held row, this much a frame. */
const EDGE = 48;
const SCROLL_STEP = 12;
/** A part whose box the pointer is between: the nearest, if it is this close. */
const NEAR = 16;

export interface PartDragOptions {
  /** Whether part `part` takes the row `key` (never the part it is in, but for a place among Fixadas). */
  accepts(key: string, part: string): boolean;
  /** Whether a part's rows are in an order the hand chooses (Fixadas), so a line shows where the row would land. */
  ordered(part: string): boolean;
  /** The row let go on a part that takes it; `index`, its place among that part's rows (itself left out). */
  onDrop(key: string, part: string, index: number): void;
  /** A row is held (true) or let go (false): what isn't shown at rest (an empty category) may show meanwhile. */
  onHold?(holding: boolean): void;
}

export interface PartDrag {
  detach(): void;
}

/** The part, of the boxes given, that a point `y` is over: the one it is in, else the nearest within `NEAR`. */
export function partAt(boxes: readonly { top: number; bottom: number }[], y: number): number {
  let best = -1;
  let nearest = NEAR;
  for (let i = 0; i < boxes.length; i++) {
    const box = boxes[i];
    if (!box) continue;
    if (y >= box.top && y < box.bottom) return i;
    const far = y < box.top ? box.top - y : y - box.bottom;
    if (far <= nearest) {
      best = i;
      nearest = far;
    }
  }
  return best;
}

/** The place among rows (their boxes, top to bottom) a point `y` lands at: before the first whose middle is under it. */
export function placeAt(rows: readonly { top: number; bottom: number }[], y: number): number {
  const k = rows.findIndex((r) => y < (r.top + r.bottom) / 2);
  return k < 0 ? rows.length : k;
}

interface Press {
  id: number;
  key: string;
  row: HTMLElement;
  x: number;
  y: number;
}

interface Held extends Press {
  /** The scroller's scroll when the row was taken: the row moves with what the list scrolled too. */
  scroll: number;
  part: HTMLElement | null;
  index: number;
}

export function attachPartDrag(scroller: HTMLElement, options: () => PartDragOptions): PartDrag {
  const doc = scroller.ownerDocument;
  const win = doc.defaultView as Window & typeof globalThis;
  let press: Press | null = null;
  let held: Held | null = null;
  let frame = 0;
  const pointer = { x: 0, y: 0 };

  const parts = () => [...scroller.querySelectorAll<HTMLElement>("section[data-part]")];
  const rowsOf = (part: HTMLElement, without: HTMLElement) =>
    [...part.querySelectorAll<HTMLElement>("li[data-row-key]")].filter((el) => el !== without);

  const mark = (part: HTMLElement | null, line: number | null) => {
    for (const el of parts()) {
      if (el !== part) {
        delete el.dataset.drop;
        el.style.removeProperty("--drop-line");
      }
    }
    if (!part) return;
    part.dataset.drop = line === null ? "" : "line";
    if (line === null) part.style.removeProperty("--drop-line");
    else part.style.setProperty("--drop-line", `${line}px`);
  };

  /** Where the held row is, and the part under it that would take it. */
  const follow = (h: Held) => {
    h.row.style.transform = `translate3d(0, ${pointer.y - h.y + scroller.scrollTop - h.scroll}px, 0)`;
    const all = parts();
    const i = partAt(
      all.map((el) => el.getBoundingClientRect()),
      pointer.y,
    );
    const over = all[i] ?? null;
    const name = over?.dataset.part ?? "";
    const opts = options();
    if (!over || !name || !opts.accepts(h.key, name)) {
      h.part = null;
      h.index = -1;
      mark(null, null);
      return;
    }
    const rows = over.dataset.open !== undefined ? rowsOf(over, h.row) : [];
    const boxes = rows.map((el) => el.getBoundingClientRect());
    h.part = over;
    h.index = placeAt(boxes, pointer.y);
    if (!opts.ordered(name)) {
      mark(over, null);
      return;
    }
    // The line between two rows (or under the last), from the part's own top.
    const top = over.getBoundingClientRect().top;
    const before = boxes[h.index];
    const after = boxes[h.index - 1];
    const y = before ? before.top : after ? after.bottom : over.getBoundingClientRect().bottom;
    mark(over, y - top);
  };

  /** Near the scroller's top or foot the list scrolls under the row, a frame at a time while it is held there. */
  const tick = () => {
    frame = 0;
    const h = held;
    if (!h) return;
    const box = scroller.getBoundingClientRect();
    const step = pointer.y < box.top + EDGE ? -SCROLL_STEP : pointer.y > box.bottom - EDGE ? SCROLL_STEP : 0;
    const before = scroller.scrollTop;
    if (step) scroller.scrollTop = before + step;
    follow(h);
    if (step && scroller.scrollTop !== before) frame = win.requestAnimationFrame(tick);
  };

  const begin = (p: Press) => {
    press = null;
    held = { ...p, scroll: scroller.scrollTop, part: null, index: -1 };
    p.row.dataset.moving = "";
    doc.body.classList.add("lab-side-dragging");
    doc.getSelection?.()?.removeAllRanges();
    options().onHold?.(true);
    follow(held);
  };

  const clear = () => {
    const h = held;
    held = null;
    if (frame) win.cancelAnimationFrame(frame);
    frame = 0;
    if (h) {
      delete h.row.dataset.moving;
      h.row.style.removeProperty("transform");
    }
    mark(null, null);
    doc.body.classList.remove("lab-side-dragging");
    unlisten();
    if (h) options().onHold?.(false);
  };

  /** The press that ends a drag isn't a click on what is under it (the row's own link, most of the time). */
  const swallowClick = () => {
    const stop = (e: Event) => {
      e.preventDefault();
      e.stopPropagation();
    };
    win.addEventListener("click", stop, { capture: true, once: true });
    win.setTimeout(() => win.removeEventListener("click", stop, true), 0);
  };

  const onMove = (e: PointerEvent) => {
    pointer.x = e.clientX;
    pointer.y = e.clientY;
    if (press && e.pointerId === press.id) {
      if (Math.hypot(e.clientX - press.x, e.clientY - press.y) >= SLOP) begin(press);
      return;
    }
    if (!held) return;
    follow(held);
    if (!frame) frame = win.requestAnimationFrame(tick);
  };
  const onUp = (e: PointerEvent) => {
    pointer.x = e.clientX;
    pointer.y = e.clientY;
    if (press) {
      press = null;
      unlisten();
      return;
    }
    const h = held;
    if (!h) return;
    follow(h);
    const part = h.part?.dataset.part;
    const { key, index } = h;
    swallowClick();
    clear();
    if (part) options().onDrop(key, part, index);
  };
  /** Esc, the window losing the keys, the browser taking the pointer: the row back where it was. */
  const giveUp = () => {
    if (press) {
      press = null;
      unlisten();
      return;
    }
    if (!held) return;
    // The button is still down: the release that follows is no click either.
    const up = () => {
      doc.removeEventListener("pointerup", up, true);
      swallowClick();
    };
    doc.addEventListener("pointerup", up, true);
    clear();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || !held) return;
    e.preventDefault();
    e.stopPropagation();
    giveUp();
  };
  function listen() {
    doc.addEventListener("pointermove", onMove);
    doc.addEventListener("pointerup", onUp);
    doc.addEventListener("pointercancel", giveUp);
    doc.addEventListener("keydown", onKey, true);
    win.addEventListener("blur", giveUp);
  }
  function unlisten() {
    doc.removeEventListener("pointermove", onMove);
    doc.removeEventListener("pointerup", onUp);
    doc.removeEventListener("pointercancel", giveUp);
    doc.removeEventListener("keydown", onKey, true);
    win.removeEventListener("blur", giveUp);
  }

  const onDown = (e: PointerEvent) => {
    if (press || held || e.button !== 0 || e.pointerType === "touch") return;
    if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    const target = e.target instanceof win.Element ? e.target : null;
    // A row is taken anywhere but by its "…", which opens its menu; and only a row of a part.
    const row = target?.closest(".lab-side__row-more") ? null : target?.closest<HTMLElement>("li[data-row-key]");
    const key = row?.dataset.rowKey;
    if (!row || !key || !scroller.contains(row) || !row.closest("section[data-part]")) return;
    press = { id: e.pointerId, key, row, x: e.clientX, y: e.clientY };
    pointer.x = e.clientX;
    pointer.y = e.clientY;
    listen();
  };
  /** A link and a photo are things the browser drags by itself: never while a row is pressed or held. */
  const onNativeDrag = (e: Event) => {
    if (press || held) e.preventDefault();
  };
  scroller.addEventListener("pointerdown", onDown);
  scroller.addEventListener("dragstart", onNativeDrag, true);

  return {
    detach() {
      press = null;
      clear();
      scroller.removeEventListener("pointerdown", onDown);
      scroller.removeEventListener("dragstart", onNativeDrag, true);
    },
  };
}
