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
 * A category or a sector (`section[data-order]`) is taken by its title and moved among the others the same way (addendum
 * 2026-12-25): the whole part follows the pointer, the others make room, and let go it glides to its place before the
 * list changes. Its boxes are the page's own (`offsetTop`), which no transform on the way moves.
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
/**
 * A part let go is at its place when its glide ends (180 in lab.css), or after this where none is heard; then how long
 * the list may take to show its new order.
 */
const LAND_MS = 360;
const SETTLE_MS = 400;

export interface PartDragOptions {
  /** Whether part `part` takes the row `key` (never the part it is in, but for a place among Fixadas). */
  accepts(key: string, part: string): boolean;
  /** Whether a part's rows are in an order the hand chooses (Fixadas), so a line shows where the row would land. */
  ordered(part: string): boolean;
  /** The row let go on a part that takes it; `index`, its place among that part's rows (itself left out). */
  onDrop(key: string, part: string, index: number): void;
  /** Whether rows are taken too; the strip of faces has them while it shows (`side-drag.ts`). Yes, unless it says no. */
  rows?(): boolean;
  /** The part let go in another place: `index`, where it stands among the parts that move. */
  onOrder?(part: string, index: number): void;
  /** A row is held (true) or let go (false): what isn't shown at rest (an empty category) may show meanwhile. */
  onHold?(holding: boolean): void;
}

export interface PartDrag {
  /** The list shows the new order: what the hand moved gives way to it, in the same frame. */
  settle(): void;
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

/**
 * A part moved by `by` among the others (their boxes at rest, top to bottom): how far it goes (never past the first or
 * the last), its place, and how far from its own that place is. It passes another once its leading edge is past that
 * one's middle, so a long part need not go all its length.
 */
export function carryAt(boxes: readonly { top: number; bottom: number }[], from: number, by: number) {
  const own = boxes[from];
  const first = boxes[0];
  const last = boxes[boxes.length - 1];
  if (!own || !first || !last) return { by: 0, index: from, land: 0 };
  const d = Math.min(Math.max(by, first.top - own.top), last.bottom - own.bottom);
  let index = from;
  boxes.forEach((b, i) => {
    const mid = (b.top + b.bottom) / 2;
    if (i < from && own.top + d < mid) index--;
    if (i > from && own.bottom + d > mid) index++;
  });
  const there = boxes[index] ?? own;
  return { by: d, index, land: index < from ? there.top - own.top : there.bottom - own.bottom };
}

interface Press {
  id: number;
  key: string;
  /** The row taken, or the whole part (`whole`). */
  row: HTMLElement;
  whole: boolean;
  x: number;
  y: number;
}

interface Held extends Press {
  /** The scroller's scroll when the row was taken: the row moves with what the list scrolled too. */
  scroll: number;
  part: HTMLElement | null;
  index: number;
  /** A held part's place, how far from its own. */
  land: number;
}

/** A part let go, on its way to its place, and then until the list shows it there (`told`). */
interface Landing {
  key: string;
  /** Its new place; null when it goes back to its own. */
  index: number | null;
  told: boolean;
  timer: number;
}

interface RowSnap {
  top: number;
  bottom: number;
}

interface PartSnap {
  el: HTMLElement;
  name: string;
  top: number;
  bottom: number;
  rows: RowSnap[];
}

interface RowsSnapshot {
  scrollTop: number;
  parts: PartSnap[];
}

interface OrderSnapshot {
  all: HTMLElement[];
  from: number;
  boxes: { top: number; bottom: number }[];
  ownTop: number;
  ownHeight: number;
  room: number;
}

export function attachPartDrag(scroller: HTMLElement, options: () => PartDragOptions): PartDrag {
  const doc = scroller.ownerDocument;
  const win = doc.defaultView as Window & typeof globalThis;
  let press: Press | null = null;
  let held: Held | null = null;
  let landing: Landing | null = null;
  let frame = 0;
  const pointer = { x: 0, y: 0 };

  let scrollerBox: { top: number; bottom: number } | null = null;
  let rowsSnap: RowsSnapshot | null = null;
  let orderSnap: OrderSnapshot | null = null;
  let snapDirty = true;
  let scrollDirty = false;
  let cachedScrollTop = 0;
  let observer: MutationObserver | null = null;

  let markedPart: HTMLElement | null = null;
  let markedDrop: "" | "line" | null = null;
  let markedLine: string | null = null;
  let lastRowTransform = "";
  let lastOrderTop = "";
  let lastOrderH = "";
  const lastCarryTransforms = new WeakMap<HTMLElement, string>();

  const parts = () => [...scroller.querySelectorAll<HTMLElement>("section[data-part]")];
  const rowsOf = (part: HTMLElement, without: HTMLElement) =>
    [...part.querySelectorAll<HTMLElement>("li[data-row-key]")].filter((el) => el !== without);

  const invalidateSnap = () => {
    snapDirty = true;
  };
  const onScroll = () => {
    snapDirty = true;
    scrollDirty = true;
  };
  const invalidateAll = () => {
    snapDirty = true;
    scrollDirty = true;
    scrollerBox = null;
  };

  const resetCache = () => {
    scrollerBox = null;
    rowsSnap = null;
    orderSnap = null;
    snapDirty = true;
    scrollDirty = false;
    lastRowTransform = "";
    lastOrderTop = "";
    lastOrderH = "";
  };

  const mark = (part: HTMLElement | null, line: number | null) => {
    const nextDrop: "" | "line" | null = part ? (line === null ? "" : "line") : null;
    const nextLine = part && line !== null ? `${line}px` : null;
    if (markedPart === part && markedDrop === nextDrop && markedLine === nextLine) return;
    if (markedPart && markedPart !== part) {
      delete markedPart.dataset.drop;
      markedPart.style.removeProperty("--drop-line");
    }
    markedPart = part;
    markedDrop = nextDrop;
    markedLine = nextLine;
    if (!part) return;
    if (part.dataset.drop !== nextDrop) part.dataset.drop = nextDrop ?? "";
    if (nextLine === null) part.style.removeProperty("--drop-line");
    else part.style.setProperty("--drop-line", nextLine);
  };

  const ordered = () => [...scroller.querySelectorAll<HTMLElement>("section[data-order]")];

  const readOrderSnap = (h: Held): OrderSnapshot | null => {
    const all = ordered();
    const from = all.indexOf(h.row);
    const own = all[from];
    if (!own) return null;
    const boxes = all.map((el) => ({ top: el.offsetTop, bottom: el.offsetTop + el.offsetHeight }));
    const ownBox = boxes[from];
    if (!ownBox) return null;
    const ownTop = ownBox.top;
    const ownHeight = ownBox.bottom - ownBox.top;
    const gap = Math.max(0, (boxes[1]?.top ?? 0) - (boxes[0]?.bottom ?? 0));
    return { all, from, boxes, ownTop, ownHeight, room: ownHeight + gap };
  };

  const readRowsSnap = (h: Held): RowsSnapshot => {
    const all = parts();
    const scrollTop = scroller.scrollTop;
    const partSnaps: PartSnap[] = all.map((el) => {
      const r = el.getBoundingClientRect();
      const openRows = el.dataset.open !== undefined ? rowsOf(el, h.row) : [];
      const rowBoxes = openRows.map((row) => {
        const b = row.getBoundingClientRect();
        return { top: b.top, bottom: b.bottom };
      });
      return { el, name: el.dataset.part ?? "", top: r.top, bottom: r.bottom, rows: rowBoxes };
    });
    return { scrollTop, parts: partSnaps };
  };

  /** Where the held part is: the others make room, and a plate shows where it would land. */
  const carry = (h: Held) => {
    // Phase 1: reads (only on drag start or after DOM/scroll/resize invalidation).
    if (!h.row.isConnected) {
      giveUp();
      return;
    }
    if (!orderSnap || snapDirty) {
      orderSnap = readOrderSnap(h);
      if (scrollDirty) {
        cachedScrollTop = scroller.scrollTop;
        scrollDirty = false;
      }
      snapDirty = false;
    }
    const snap = orderSnap;
    if (!snap) {
      giveUp();
      return;
    }
    const to = carryAt(snap.boxes, snap.from, pointer.y - h.y + cachedScrollTop - h.scroll);
    // Phase 2: dirty-checked writes only.
    for (let i = 0; i < snap.all.length; i++) {
      const el = snap.all[i];
      if (!el) continue;
      const by =
        i === snap.from
          ? to.by
          : i >= to.index && i < snap.from
            ? snap.room
            : i <= to.index && i > snap.from
              ? -snap.room
              : 0;
      const nextTransform = by ? `translate3d(0, ${by}px, 0)` : "";
      if ((lastCarryTransforms.get(el) ?? "") !== nextTransform) {
        lastCarryTransforms.set(el, nextTransform);
        if (nextTransform) el.style.transform = nextTransform;
        else el.style.removeProperty("transform");
      }
    }
    const nextOrderTop = `${snap.ownTop + to.land}px`;
    if (lastOrderTop !== nextOrderTop) {
      lastOrderTop = nextOrderTop;
      scroller.style.setProperty("--order-top", nextOrderTop);
    }
    const nextOrderH = `${snap.ownHeight}px`;
    if (lastOrderH !== nextOrderH) {
      lastOrderH = nextOrderH;
      scroller.style.setProperty("--order-h", nextOrderH);
    }
    h.index = to.index;
    h.land = to.land;
  };

  /** Every part back where the page has it, with nothing gliding there: the page is already as the hand left it. */
  const uncarry = () => {
    for (const el of scroller.querySelectorAll<HTMLElement>("section[data-part]")) {
      el.style.removeProperty("transform");
      lastCarryTransforms.delete(el);
      delete el.dataset.carried;
    }
    scroller.style.removeProperty("--order-top");
    scroller.style.removeProperty("--order-h");
    lastOrderTop = "";
    lastOrderH = "";
    // The rows the page moved with their part come back into it: two frames in which none of them fades in again.
    scroller.dataset.ordering = "landed";
    win.requestAnimationFrame(() =>
      win.requestAnimationFrame(() => {
        if (scroller.dataset.ordering === "landed") delete scroller.dataset.ordering;
      }),
    );
  };

  const settle = () => {
    if (!landing?.told) return;
    win.clearTimeout(landing.timer);
    landing = null;
    uncarry();
  };
  /** At its place: the list is told, and shows it there (`settle`); if it never does, the part goes back. */
  const tell = () => {
    const l = landing;
    if (!l || l.told) return;
    win.clearTimeout(l.timer);
    l.told = true;
    if (l.index === null) {
      settle();
      return;
    }
    l.timer = win.setTimeout(settle, SETTLE_MS);
    options().onOrder?.(l.key, l.index);
  };
  const land = (h: Held, from: number) => {
    held = null;
    if (frame) win.cancelAnimationFrame(frame);
    frame = 0;
    resetCache();
    doc.body.classList.remove("lab-side-dragging");
    unlisten();
    landing = { key: h.key, index: h.index === from ? null : h.index, told: false, timer: 0 };
    if (win.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      tell();
      return;
    }
    h.row.dataset.carried = "landing";
    h.row.style.transform = `translate3d(0, ${h.land}px, 0)`;
    landing.timer = win.setTimeout(tell, LAND_MS);
    const ended = (e: TransitionEvent) => {
      if (e.target !== h.row || e.propertyName !== "transform") return;
      h.row.removeEventListener("transitionend", ended);
      tell();
    };
    h.row.addEventListener("transitionend", ended);
  };

  /** Where the held row is, and the part under it that would take it. */
  const follow = (h: Held) => {
    if (h.whole) {
      carry(h);
      return;
    }
    // Phase 1: reads (cached geometry snapshot, refreshed only on drag start / scroll / resize / DOM mutation).
    if (!rowsSnap || snapDirty || scrollDirty) {
      if (scrollDirty) {
        cachedScrollTop = scroller.scrollTop;
        scrollDirty = false;
      }
      rowsSnap = readRowsSnap(h);
      cachedScrollTop = rowsSnap.scrollTop;
      snapDirty = false;
    }
    const i = partAt(rowsSnap.parts, pointer.y);
    const overSnap = rowsSnap.parts[i] ?? null;
    const opts = options();
    const nextTransform = `translate3d(0, ${pointer.y - h.y + cachedScrollTop - h.scroll}px, 0)`;

    let nextPart: HTMLElement | null = null;
    let nextIndex = -1;
    let nextLine: number | null = null;
    if (overSnap?.name && opts.accepts(h.key, overSnap.name)) {
      nextPart = overSnap.el;
      nextIndex = placeAt(overSnap.rows, pointer.y);
      if (opts.ordered(overSnap.name)) {
        // The line between two rows (or under the last), from the part's own top.
        const before = overSnap.rows[nextIndex];
        const after = overSnap.rows[nextIndex - 1];
        const y = before ? before.top : after ? after.bottom : overSnap.bottom;
        nextLine = y - overSnap.top;
      }
    }

    // Phase 2: dirty-checked writes only.
    if (lastRowTransform !== nextTransform) {
      lastRowTransform = nextTransform;
      h.row.style.transform = nextTransform;
    }
    h.part = nextPart;
    h.index = nextIndex;
    mark(nextPart, nextLine);
  };

  /** Near the scroller's top or foot the list scrolls under the row, a frame at a time while it is held there. */
  const tick = () => {
    frame = 0;
    const h = held;
    if (!h) return;
    if (!scrollerBox) {
      const r = scroller.getBoundingClientRect();
      scrollerBox = { top: r.top, bottom: r.bottom };
    }
    const step =
      pointer.y < scrollerBox.top + EDGE ? -SCROLL_STEP : pointer.y > scrollerBox.bottom - EDGE ? SCROLL_STEP : 0;
    let scrolled = false;
    if (step) {
      const before = scroller.scrollTop;
      scroller.scrollTop = before + step;
      const after = scroller.scrollTop;
      cachedScrollTop = after;
      scrollDirty = false;
      if (after !== before) {
        scrolled = true;
        snapDirty = true;
      }
    }
    follow(h);
    if (scrolled && held === h) frame = win.requestAnimationFrame(tick);
  };

  const begin = (p: Press) => {
    press = null;
    resetCache();
    cachedScrollTop = scroller.scrollTop;
    held = { ...p, scroll: cachedScrollTop, part: null, index: -1, land: 0 };
    doc.body.classList.add("lab-side-dragging");
    doc.getSelection?.()?.removeAllRanges();
    if (p.whole) {
      p.row.dataset.carried = "";
      scroller.dataset.ordering = "moving";
    } else {
      p.row.dataset.moving = "";
      options().onHold?.(true);
    }
    if (typeof win.MutationObserver === "function") {
      observer = new win.MutationObserver(invalidateSnap);
      observer.observe(scroller, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["data-part", "data-open", "data-order"],
      });
    }
    follow(held);
  };

  const clear = () => {
    const h = held;
    held = null;
    if (frame) win.cancelAnimationFrame(frame);
    frame = 0;
    resetCache();
    if (h?.whole) uncarry();
    else if (h) {
      delete h.row.dataset.moving;
      h.row.style.removeProperty("transform");
    }
    mark(null, null);
    doc.body.classList.remove("lab-side-dragging");
    unlisten();
    if (h && !h.whole) options().onHold?.(false);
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
    if (frame) {
      win.cancelAnimationFrame(frame);
      frame = 0;
    }
    follow(h);
    // Its part went while it was held: nothing to let go.
    if (held !== h) return;
    if (h.whole) {
      const from = orderSnap?.from ?? ordered().indexOf(h.row);
      swallowClick();
      land(h, from);
      return;
    }
    const part = h.part?.dataset.part;
    const { key, index } = h;
    swallowClick();
    clear();
    if (part) options().onDrop(key, part, index);
  };
  /** Esc, the window losing the keys, the browser taking the pointer: the row back where it was. */
  function giveUp() {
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
  }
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
    win.addEventListener("resize", invalidateAll, { passive: true });
    scroller.addEventListener("scroll", onScroll, { passive: true });
  }
  function unlisten() {
    doc.removeEventListener("pointermove", onMove);
    doc.removeEventListener("pointerup", onUp);
    doc.removeEventListener("pointercancel", giveUp);
    doc.removeEventListener("keydown", onKey, true);
    win.removeEventListener("blur", giveUp);
    win.removeEventListener("resize", invalidateAll);
    scroller.removeEventListener("scroll", onScroll);
    observer?.disconnect();
    observer = null;
  }

  const take = (e: PointerEvent, key: string, row: HTMLElement, whole: boolean) => {
    press = { id: e.pointerId, key, row, whole, x: e.clientX, y: e.clientY };
    pointer.x = e.clientX;
    pointer.y = e.clientY;
    listen();
  };
  const onDown = (e: PointerEvent) => {
    if (press || held || landing || e.button !== 0 || e.pointerType === "touch") return;
    if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    const target = e.target instanceof win.Element ? e.target : null;
    // A part that moves is taken by its title.
    const part = target?.closest(".lab-side__part-toggle")?.closest<HTMLElement>("section[data-order]");
    if (part?.dataset.part && scroller.contains(part)) {
      take(e, part.dataset.part, part, true);
      return;
    }
    if (options().rows?.() === false) return;
    // A row is taken anywhere but by its "…", which opens its menu; and only a row of a part.
    const row = target?.closest(".lab-side__row-more") ? null : target?.closest<HTMLElement>("li[data-row-key]");
    const key = row?.dataset.rowKey;
    if (!row || !key || !scroller.contains(row) || !row.closest("section[data-part]")) return;
    take(e, key, row, false);
  };
  /** A link and a photo are things the browser drags by itself: never while a row is pressed or held. */
  const onNativeDrag = (e: Event) => {
    if (press || held) e.preventDefault();
  };
  scroller.addEventListener("pointerdown", onDown);
  scroller.addEventListener("dragstart", onNativeDrag, true);

  return {
    settle,
    detach() {
      press = null;
      // Let go already: its place is kept, whatever closes the list.
      tell();
      settle();
      clear();
      scroller.removeEventListener("pointerdown", onDown);
      scroller.removeEventListener("dragstart", onNativeDrag, true);
    },
  };
}
