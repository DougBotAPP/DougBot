import {
  type CSSProperties,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useLayoutEffect,
} from "react";
import {
  animate,
  bounce,
  type CardGesture,
  type DragContext,
  dragInput,
  EASE,
  fly,
  frame,
  KEYS,
  lift,
  reduced,
  useDragEngine,
  withDropSpot,
} from "@/lib/card-drag";

/**
 * Moving cards on a grid of spans (a board's widgets, ADR 0135) with a mouse, a finger or the keyboard. The card lifts
 * as a copy that leans the way it goes, the others slide to their new cells, a pixel well with the card's span marks
 * where it lands, and the drop is handed to the page (`onDrop`), which saves it. The browser's own drag only greys the
 * card out (WebKit often never fires its drop), works on no phone and has no keyboard way, hence pointer events.
 *
 * The grid and the task board share their input and card motion in `card-drag.ts` (ADR 0135).
 *
 * The cards slide (FLIP) on every move under the pointer or the keys, and on a change the page announces with
 * `animateNext` before making it (a resize, a removal): the next render whose order or sizes differ slides from there.
 *
 * What it reads in the page, under `root` (the grid):
 * - `[data-slot="<id>"]`: a cell, in order, its `data-w`/`data-h` its span; `[data-spot]`: the well;
 * - `[data-card]` inside a slot (else its first child): what lifts;
 * - `[data-grip]` inside a slot: the handle; it takes the focus and the keys, and a finger on it needs no hold.
 */

export interface GridItem {
  id: string;
  w: 1 | 2;
  h: 1 | 2;
}

/** A card moved: `index` counts the grid's cards without it, as on screen; `order` is every id after the move. */
export interface GridMove {
  id: string;
  index: number;
  fromIndex: number;
  order: string[];
}

export type GridEntry<T> =
  | { kind: "item"; item: T; state?: "hidden" | "landing" | "picked" }
  | { kind: "spot"; key: string; w: 1 | 2; h: 1 | 2; style: CSSProperties };

interface GridWords<T> {
  picked: (item: T) => string;
  moved: (item: T, position: number, total: number) => string;
  dropped: (item: T, position: number, total: number) => string;
  canceled: (item: T) => string;
}

export interface GridDragOptions<T extends GridItem> {
  /** The cards in the order the data has them. */
  items: T[];
  /** Off (outside Organize): nothing lifts and the page's listeners are off. */
  enabled: boolean;
  /** The page saves the new order; `false` when it took nothing, and the card goes back. */
  onDrop: (move: GridMove) => boolean;
  /** What a screen reader hears. */
  words: GridWords<T>;
}

type Move =
  /** A card under the pointer: hidden in its place, the well where it would land. */
  | { kind: "drag"; id: string; base: string[]; fromIndex: number; index: number; style: CSSProperties }
  /** A card picked with Space or Enter: it moves itself with the arrows until Space, Enter or Esc. */
  | { kind: "pick"; id: string; base: string[]; fromIndex: number; index: number }
  /** Dropped or moved: shown in its new order until the data has it. */
  | { kind: "held"; id: string; order: string[] }
  /** Sent back: hidden in its place until its copy lands there. */
  | { kind: "home"; id: string; base: string[] };

type PickMove = Extract<Move, { kind: "pick" }>;

const FLIP_MS = 240;
/** A change announced with `animateNext` that never came stops waiting after this. */
const FLIP_WAIT_MS = 3000;
/** After the well moves, the pointer goes this far before it moves again: a wide card doesn't swap back and forth. */
const SETTLE_PX = 14;
/** How close to the scroller's top or bottom edge the page starts scrolling under the card, and how fast at most. */
const EDGE = 64;
const SCROLL_STEP = 14;
/** A card leans up to this many degrees with its speed; a wide one less, the same angle sweeps more. */
const CARD_LEAN = 6;
const LEAN_WIDTH = 280;

const inside = (r: DOMRect, x: number, y: number) => x >= r.left && x < r.right && y >= r.top && y < r.bottom;

/** Where an element sits in the layout, without the slide it may be in the middle of. */
function restRect(el: Element): DOMRect {
  const r = el.getBoundingClientRect();
  const t = typeof getComputedStyle === "function" ? getComputedStyle(el).transform : "";
  if (!t || t === "none" || typeof DOMMatrixReadOnly !== "function") return r;
  try {
    const m = new DOMMatrixReadOnly(t);
    if (!m.e && !m.f) return r;
    return new DOMRect(r.left - m.e, r.top - m.f, r.width, r.height);
  } catch {
    return r;
  }
}

/** `ids` with `id` taken out and put back at `index` (counted without it). */
function placed(ids: readonly string[], id: string, index: number) {
  const rest = ids.filter((x) => x !== id);
  rest.splice(Math.max(0, Math.min(index, rest.length)), 0, id);
  return rest;
}

/** The element that scrolls the page under the grid (the work area, else the document). */
function scrollerOf(el: HTMLElement | null): HTMLElement | null {
  for (let p = el?.parentElement; p; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY;
    if ((o === "auto" || o === "scroll") && p.scrollHeight > p.clientHeight) return p;
  }
  return (document.scrollingElement as HTMLElement | null) ?? null;
}

interface Press {
  id: string;
  slot: HTMLElement;
}

interface GridLayoutCache {
  spot: DOMRect | null;
  cells: { id: string; rect: DOMRect }[];
  last: DOMRect | null;
  bottom: number;
}

interface ScrollerBounds {
  top: number;
  bottom: number;
}

interface Gesture extends CardGesture {
  base: string[];
  others: string[];
  lean: number;
  /** The cell the pointer was last over when the well moved, and where the pointer was then. */
  over: string | null;
  atX: number;
  atY: number;
  scroller: HTMLElement | null;
  scrollerBounds: ScrollerBounds | null;
  layout: GridLayoutCache | null;
  lastTransform: string;
  unwatch: () => void;
}

/** Everything that happens outside React's renders: the press, the copy, the page's listeners, the motion. */
function createEngine<T extends GridItem>(ctx: DragContext<GridDragOptions<T>, Move>) {
  /** Where the cells were before a change, to slide them from there once a render shows it (`key` is the last one). */
  let flip: { rects: Map<string, DOMRect>; key: string; at: number } | null = null;
  /** The order and sizes on screen at the last render. */
  let shown = "";
  /** What to do once the next render is on screen. */
  let after: (() => void) | null = null;
  /** The slide each cell is in, so a new one starts from where it is. */
  const slides = new WeakMap<Element, Animation>();

  const items = () => ctx.options().items;
  const itemOf = (id: string) => items().find((i) => i.id === id);
  /** The order on screen: a move waiting for the data counts. */
  const current = () => {
    const m = ctx.move();
    const ids = items().map((i) => i.id);
    if (m?.kind !== "held") return ids;
    return [...m.order.filter((id) => ids.includes(id)), ...ids.filter((id) => !m.order.includes(id))];
  };
  const slots = () =>
    [...(ctx.root.current?.querySelectorAll<HTMLElement>("[data-slot]") ?? [])].filter((el) => !el.hidden);
  const slotOf = (id: string) =>
    [...(ctx.root.current?.querySelectorAll<HTMLElement>("[data-slot]") ?? [])].find((el) => el.dataset.slot === id);
  const gripOf = (id: string) => slotOf(id)?.querySelector<HTMLElement>("[data-grip]");
  const cardIn = (slot: HTMLElement) =>
    slot.querySelector<HTMLElement>("[data-card]") ?? (slot.firstElementChild as HTMLElement | null);
  const remember = () => {
    flip = {
      rects: new Map(slots().map((el) => [el.dataset.slot ?? "", el.getBoundingClientRect()])),
      key: shown,
      at: Date.now(),
    };
  };
  const refocus = (id: string) => () => gripOf(id)?.focus({ preventScroll: true });

  const measureScroller = (page: HTMLElement | null): ScrollerBounds | null => {
    if (!page) return null;
    const whole = page === document.scrollingElement;
    if (whole) return { top: 0, bottom: window.innerHeight };
    const r = page.getBoundingClientRect();
    const low = r.bottom > 0 ? r.bottom : window.innerHeight;
    return { top: Math.max(0, r.top), bottom: Math.min(window.innerHeight, low) };
  };

  const buildLayoutFromRects = (
    el: HTMLElement,
    others: readonly string[],
    rectById?: ReadonlyMap<string, DOMRect>,
    spotRect?: DOMRect | null,
  ): GridLayoutCache => {
    const spot =
      spotRect !== undefined
        ? spotRect
        : (() => {
            const s = el.querySelector<HTMLElement>("[data-spot]");
            return s ? restRect(s) : null;
          })();
    const cells: { id: string; rect: DOMRect }[] = [];
    let last: DOMRect | null = null;
    let bottom = Number.NEGATIVE_INFINITY;
    const lastId = others.at(-1);
    if (rectById) {
      for (const [id, r] of rectById) {
        cells.push({ id, rect: r });
        if (r.bottom > bottom) bottom = r.bottom;
        if (id === lastId) last = r;
      }
    } else {
      for (const s of slots()) {
        const id = s.dataset.slot ?? "";
        const r = restRect(s);
        cells.push({ id, rect: r });
        if (r.bottom > bottom) bottom = r.bottom;
        if (id === lastId) last = r;
      }
    }
    return { spot, cells, last, bottom };
  };

  function start(p: Press, x: number, y: number) {
    const base = current();
    const fromIndex = base.indexOf(p.id);
    const card = cardIn(p.slot);
    if (!card || !p.slot.isConnected || fromIndex < 0) return;
    const { gesture, rect } = lift(card, "widget", x, y);
    const most = CARD_LEAN * Math.min(1, LEAN_WIDTH / Math.max(1, rect.width));
    const scroller = scrollerOf(ctx.root.current);
    const onScroll = () => {
      if (input.gesture) input.gesture.layout = null;
    };
    const onResize = () => {
      if (input.gesture) {
        input.gesture.layout = null;
        input.gesture.scrollerBounds = null;
      }
    };
    window.addEventListener("scroll", onScroll, { capture: true, passive: true });
    window.addEventListener("resize", onResize, { passive: true });
    const g: Gesture = {
      id: p.id,
      base,
      others: base.filter((id) => id !== p.id),
      fromIndex,
      ...gesture,
      lean: most,
      index: fromIndex,
      over: p.id,
      atX: x,
      atY: y,
      scroller,
      scrollerBounds: measureScroller(scroller),
      layout: null,
      lastTransform: "",
      unwatch: () => {
        window.removeEventListener("scroll", onScroll, true);
        window.removeEventListener("resize", onResize);
      },
    };
    input.lift(g);
    const radius = getComputedStyle(card).borderRadius;
    remember();
    ctx.setMove({
      kind: "drag",
      id: p.id,
      base,
      fromIndex,
      index: fromIndex,
      style: { minHeight: rect.height, ...(radius ? { borderRadius: radius } : {}) },
    });
    lean();
    g.raf = frame(tick);
  }

  /** A little weight: the card leans into the way it moves and settles when it stops. */
  function lean() {
    const g = input.gesture;
    if (!g) return;
    g.vx = g.vx * 0.8 + (g.x - g.last) * 0.2;
    g.last = g.x;
    const f = g.lean / CARD_LEAN;
    const tilt = g.still ? 0 : Math.max(-g.lean, Math.min(g.lean, (g.vx * 0.6 - 1.2) * f));
    const scale = 1 + 0.035 * f;
    const next = `translate(${g.x - g.ox}px, ${g.y - g.oy}px) rotate(${tilt.toFixed(2)}deg) scale(${scale})`;
    if (next !== g.lastTransform) {
      g.lastTransform = next;
      g.ghost.style.transform = next;
    }
  }

  function tick() {
    const g = input.gesture;
    if (!g) return;
    // Near the top or the bottom the page scrolls under the card, faster the closer it gets.
    // Check edge scroll BEFORE mutating ghost transform to prevent read-after-write reflows.
    const page = g.scroller;
    if (page) {
      if (!g.scrollerBounds) g.scrollerBounds = measureScroller(page);
      const bounds = g.scrollerBounds;
      if (bounds && bounds.bottom - bounds.top > EDGE * 3) {
        const was = page.scrollTop;
        const speed = (gap: number) => Math.max(2, Math.round(SCROLL_STEP * (1 - Math.max(0, gap) / EDGE)));
        if (g.y > bounds.bottom - EDGE) page.scrollTop += speed(bounds.bottom - g.y);
        else if (g.y < bounds.top + EDGE) page.scrollTop -= speed(g.y - bounds.top);
        if (page.scrollTop !== was) {
          g.layout = null;
          place();
        }
      }
    }
    lean();
    g.raf = frame(tick);
  }

  /**
   * Where the card would land: over another card it takes that card's place (before it going back, after it going
   * on); past the last card, the end; over the well or a gap, where it is.
   */
  function place() {
    const g = input.gesture;
    const el = ctx.root.current;
    if (!g || !el) return;
    if (!g.layout) g.layout = buildLayoutFromRects(el, g.others);
    const layout = g.layout;
    if (layout.spot && inside(layout.spot, g.x, g.y)) {
      g.over = null;
      return;
    }
    const under = layout.cells.find((c) => inside(c.rect, g.x, g.y));
    let index: number;
    let over: string | null = null;
    if (under) {
      over = under.id || null;
      if (!over || over === g.over) return;
      const j = g.others.indexOf(over);
      if (j < 0) return;
      index = j >= g.index ? j + 1 : j;
    } else {
      const r = layout.last;
      if (!r) return;
      const past = g.y >= layout.bottom || (g.y >= r.top && g.y < r.bottom && g.x >= r.right);
      if (!past) return;
      index = g.others.length;
    }
    if (index === g.index) {
      g.over = over;
      return;
    }
    // Right after the well moved the cells are still sliding: wait for the pointer to go on a little.
    if (Math.hypot(g.x - g.atX, g.y - g.atY) < SETTLE_PX) return;
    g.over = over;
    g.index = index;
    g.atX = g.x;
    g.atY = g.y;
    remember();
    g.layout = null;
    ctx.setMove((m) => (m?.kind === "drag" && m.id === g.id ? { ...m, index } : m));
  }

  function end(g: Gesture, cancel: boolean) {
    g.unwatch();
    if (cancel || g.index === g.fromIndex) return home(g);
    const spot = ctx.root.current?.querySelector<HTMLElement>("[data-spot]")?.getBoundingClientRect();
    fly(g.ghost, spot, "widget", 220, () => commit(g, spot));
  }

  /** Back where it was: the others close the gap, the copy flies home, the card shows once it lands. */
  function home(g: Gesture) {
    remember();
    if (reduced()) {
      g.ghost.remove();
      ctx.setMove(null);
      return;
    }
    ctx.setMove({ kind: "home", id: g.id, base: g.base });
    after = () => {
      const slot = slotOf(g.id);
      const card = slot ? cardIn(slot) : null;
      fly(g.ghost, card?.getBoundingClientRect(), "widget", 260, () => {
        g.ghost.remove();
        ctx.setMove((m) => (m?.kind === "home" && m.id === g.id ? null : m));
      });
    };
  }

  function commit(g: Gesture, spot: DOMRect | undefined) {
    g.ghost.remove();
    remember();
    if (spot) flip?.rects.set(g.id, spot);
    const order = placed(g.base, g.id, g.index);
    const taken =
      itemOf(g.id) !== undefined && ctx.options().onDrop({ id: g.id, index: g.index, fromIndex: g.fromIndex, order });
    ctx.setMove(taken ? { kind: "held", id: g.id, order } : null);
    after = () => landed(g.id);
  }

  /** The card settles with a small bounce, its grip in focus. */
  function landed(id: string) {
    refocus(id)();
    const slot = slotOf(id);
    const card = slot ? cardIn(slot) : null;
    if (!card || reduced()) return;
    bounce(card);
  }

  // ── Keyboard: the grip's arrows move the card; Space or Enter picks it up, the arrows carry it, Space or Enter
  //    drops it, Esc puts it back ──

  /** The place an arrow leads to: Left and Right one card, Up and Down the card above or below in the grid. */
  function stepIndex(base: string[], id: string, index: number, key: string) {
    const others = base.filter((x) => x !== id);
    const forward = key === "ArrowRight" || key === "ArrowDown";
    const one = Math.max(0, Math.min(others.length, index + (forward ? 1 : -1)));
    if (key === "ArrowLeft" || key === "ArrowRight") return one;
    const own = slotOf(id);
    const r = own ? restRect(own) : null;
    // Nothing laid out (a hidden board): one card.
    if (!r?.width || !r.height) return one;
    const cx = r.left + r.width / 2;
    const row = others
      .map((x, j) => {
        const slot = slotOf(x);
        return { j, r: slot ? restRect(slot) : null };
      })
      .filter((c): c is { j: number; r: DOMRect } =>
        c.r ? (forward ? c.r.top >= r.bottom - 1 : c.r.bottom <= r.top + 1) : false,
      );
    if (!row.length) return index;
    // The nearest row that way, then the card in it nearest across.
    const edge = forward ? Math.min(...row.map((c) => c.r.top)) : Math.max(...row.map((c) => c.r.bottom));
    const near = row
      .filter((c) => Math.abs((forward ? c.r.top : c.r.bottom) - edge) < 4)
      .sort((a, b) => Math.abs(a.r.left + a.r.width / 2 - cx) - Math.abs(b.r.left + b.r.width / 2 - cx))[0];
    if (!near) return index;
    return near.j >= index ? near.j + 1 : near.j;
  }

  function say(id: string, word: "moved" | "dropped", order: string[]) {
    const item = itemOf(id);
    if (item) ctx.say(ctx.options().words[word](item, order.indexOf(id) + 1, order.length));
  }

  function step(m: PickMove, key: string) {
    const index = stepIndex(m.base, m.id, m.index, key);
    if (index === m.index) return;
    remember();
    ctx.setMove({ ...m, index });
    after = refocus(m.id);
    say(m.id, "moved", placed(m.base, m.id, index));
  }

  function dropPick(m: PickMove) {
    const order = placed(m.base, m.id, m.index);
    say(m.id, "dropped", order);
    if (m.index === m.fromIndex) {
      ctx.setMove(null);
      after = refocus(m.id);
      return;
    }
    remember();
    const taken = ctx.options().onDrop({ id: m.id, index: m.index, fromIndex: m.fromIndex, order });
    ctx.setMove(taken ? { kind: "held", id: m.id, order } : null);
    after = () => landed(m.id);
  }

  function cancelPick(m: PickMove, back: boolean) {
    remember();
    ctx.setMove(null);
    if (back) after = refocus(m.id);
    const item = itemOf(m.id);
    if (item) ctx.say(ctx.options().words.canceled(item));
  }

  const input = dragInput<Press, Gesture, PickMove>({
    dragging: "wb-dragging",
    start,
    lean,
    place,
    end,
    cancelPick,
    step,
    picked: () => {
      const m = ctx.move();
      return m?.kind === "pick" ? m : null;
    },
    pickedElement: (m) => slotOf(m.id),
    onBoard: (target) => target instanceof Node && !!ctx.root.current?.contains(target),
    dropPick: (m, e) => {
      if (!e.repeat) dropPick(m);
    },
    detach: () => {
      input.gesture?.unwatch();
      const m = ctx.move();
      if (m && m.kind !== "held") ctx.setMove(null);
    },
  });

  return {
    remember,
    attach: input.attach,

    pointerDown(e: ReactPointerEvent<HTMLElement>, item: T) {
      const m = ctx.move();
      if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey || input.gesture) return;
      if (m && m.kind !== "held") return;
      const target = e.target instanceof Element ? e.target : null;
      const onGrip = Boolean(target?.closest("[data-grip]"));
      if (!onGrip && target?.closest("button, a, input, textarea, select, [role='menuitem']")) return;
      input.pressAt(e, { id: item.id, slot: e.currentTarget }, onGrip);
    },

    keyDown(e: ReactKeyboardEvent<HTMLElement>, item: T) {
      if (e.repeat && !KEYS.includes(e.key)) return;
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || input.gesture) return;
      const m = ctx.move();
      if (m && m.kind !== "held") return;
      const base = current();
      const fromIndex = base.indexOf(item.id);
      if (fromIndex < 0) return;
      if (e.key === " " || e.key === "Enter") {
        e.preventDefault();
        ctx.setMove({ kind: "pick", id: item.id, base, fromIndex, index: fromIndex });
        ctx.say(ctx.options().words.picked(item));
        return;
      }
      if (!KEYS.includes(e.key)) return;
      e.preventDefault();
      // Not picked up: each arrow is a move of its own, saved at once.
      const index = stepIndex(base, item.id, fromIndex, e.key);
      if (index === fromIndex) return;
      const order = placed(base, item.id, index);
      remember();
      if (!ctx.options().onDrop({ id: item.id, index, fromIndex, order })) return;
      ctx.setMove({ kind: "held", id: item.id, order });
      after = refocus(item.id);
      say(item.id, "moved", order);
    },

    /**
     * After each render, before it paints: when the order or a size changed since `remember`, the cells slide (and
     * grow) from where they were; then what waited for the render runs.
     */
    settle(move: Move | null, key: string) {
      shown = key;
      const before = flip;
      if (before && (before.key !== key || Date.now() - before.at > FLIP_WAIT_MS)) flip = null;
      const g = input.gesture;
      const rootEl = ctx.root.current;
      if (before && before.key !== key && !reduced()) {
        const visibleSlots = slots();
        // Pass 1: cancel active slides so every slot sits at its exact rest position.
        for (const el of visibleSlots) {
          const s = slides.get(el);
          if (s && s.playState === "running") s.cancel();
        }
        // Pass 2: batch all layout reads in one pass (and populate drag cache directly with zero getComputedStyle!).
        const afterRects = new Map<string, DOMRect>();
        const measured: { el: HTMLElement; b: DOMRect; a: DOMRect }[] = [];
        for (const el of visibleSlots) {
          const id = el.dataset.slot ?? "";
          const a = el.getBoundingClientRect();
          afterRects.set(id, a);
          const b = before.rects.get(id);
          if (b) measured.push({ el, b, a });
        }
        const spotEl = rootEl?.querySelector<HTMLElement>("[data-spot]") ?? null;
        const spotRect = spotEl ? spotEl.getBoundingClientRect() : null;
        if (g && rootEl) g.layout = buildLayoutFromRects(rootEl, g.others, afterRects, spotRect);
        // Pass 3: start all FLIP animations after all reads finish.
        for (const { el, b, a } of measured) {
          const dx = b.left - a.left;
          const dy = b.top - a.top;
          const sx = a.width ? b.width / a.width : 1;
          const sy = a.height ? b.height / a.height : 1;
          const grew = Math.abs(sx - 1) > 0.01 || Math.abs(sy - 1) > 0.01;
          if (!dx && !dy && !grew) continue;
          const from = grew
            ? { transform: `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})`, transformOrigin: "0 0", opacity: 0.7 }
            : { transform: `translate(${dx}px, ${dy}px)` };
          const to = grew ? { transform: "none", transformOrigin: "0 0", opacity: 1 } : { transform: "none" };
          const slide = animate(el, [from, to], { duration: grew ? FLIP_MS + 60 : FLIP_MS, easing: EASE });
          if (slide) slides.set(el, slide);
        }
        animate(
          spotEl,
          [
            { opacity: 0, transform: "scale(.94)" },
            { opacity: 1, transform: "none" },
          ],
          { duration: 180, easing: "ease-out" },
        );
      } else if (g) {
        g.layout = null;
      }
      const then = after;
      after = null;
      then?.();
      // A move waits in its order until the data has it.
      if (move?.kind === "held") {
        const ids = items().map((i) => i.id);
        if (ids.join(",") === move.order.filter((id) => ids.includes(id)).join(","))
          ctx.setMove((m) => (m === move ? null : m));
      }
    },
  };
}

/**
 * The page's side: what each cell shows while a card moves (`entries`), the props of a cell (`cell`) and of its grip
 * (`grip`), the line a screen reader hears (`live`), and `animateNext` before a change of the page's own.
 */
export function useGridDrag<T extends GridItem>(options: GridDragOptions<T>) {
  const { enabled, items } = options;
  const { root, move, live, engine } = useDragEngine(options, createEngine<T>, enabled);
  const byId = new Map(items.map((i) => [i.id, i]));
  const ordered = (ids: readonly string[]) => [
    ...ids.flatMap((id) => byId.get(id) ?? []),
    ...items.filter((i) => !ids.includes(i.id)),
  ];
  const entries: GridEntry<T>[] = (() => {
    const m = move;
    const card = (item: T, state?: "hidden" | "landing" | "picked"): GridEntry<T> => ({ kind: "item", item, state });
    if (!m) return items.map((i) => card(i));
    if (m.kind === "held") return ordered(m.order).map((i) => card(i));
    if (m.kind === "home") return ordered(m.base).map((i) => card(i, i.id === m.id ? "landing" : undefined));
    if (m.kind === "pick")
      return ordered(placed(m.base, m.id, m.index)).map((i) => card(i, i.id === m.id ? "picked" : undefined));
    // Under the pointer: the card hidden in its place, the well with its span where it would land.
    const dragged = byId.get(m.id);
    const spot: GridEntry<T> = {
      kind: "spot",
      key: "spot",
      w: dragged?.w ?? 1,
      h: dragged?.h ?? 1,
      style: m.style,
    };
    return withDropSpot(ordered(m.base), (i) => i.id === m.id, card, spot, m.index);
  })();
  const key = entries
    .map((e) =>
      e.kind === "spot" ? `spot:${e.w}${e.h}` : `${e.item.id}:${e.item.w}${e.item.h}${e.state === "hidden" ? "-" : ""}`,
    )
    .join(",");
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-settle when move, layout key, or items change (e.g. clearing a held drop)
  useLayoutEffect(() => engine.settle(move, key), [engine, move, key, items]);

  const moving = move?.kind === "drag" || move?.kind === "pick" ? move : null;
  return {
    root,
    entries,
    /** A card is moving (under the pointer or picked up). */
    active: moving !== null,
    live,
    /** Before a change of the page's own (a resize, a removal): the cells slide when it shows. */
    animateNext: () => engine.remember(),
    cell: (item: T) =>
      enabled
        ? {
            draggable: false as const,
            onDragStart: (e: ReactDragEvent) => e.preventDefault(),
            onPointerDown: (e: ReactPointerEvent<HTMLElement>) => engine.pointerDown(e, item),
          }
        : {},
    grip: (item: T) => ({
      "data-grip": "",
      onKeyDown: (e: ReactKeyboardEvent<HTMLElement>) => engine.keyDown(e, item),
    }),
  };
}
