import { bodyTones, PIXEL_ART } from "@dougbot/ui";
import {
  type CSSProperties,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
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
  lift,
  reduced,
  useDragEngine,
  withDropSpot,
} from "@/lib/card-drag";
import { awayAt, awayGroup, awayOf, lightAway } from "@/lib/drop-away";

/**
 * Moving tasks on Tarefas (the board's columns, the list's groups) with a mouse, a finger or the keyboard. The card
 * lifts as a copy that leans the way it goes, the others make room for it, a pixel well in its size marks where it
 * lands, and the drop is handed to the page (`onDrop`), which saves it. The native drag of the browser only greys the
 * card out and draws a line, works on no phone and has no keyboard way, hence pointer events.
 *
 * What it reads in the page, under `root`:
 * - `[data-drop="<group>"]`: where cards land; its `[data-slot="<slot>"]` elements are the cards, in order (the slot
 *   is what `slot` of the hook gives: the item's id, or the item and its group where an item repeats);
 * - `[data-col]` around a drop zone: the box the pointer is measured against (a column, a group of the list);
 * - `[data-card]` inside a slot: what lifts and what gets the focus;
 * - `[data-count="<group>"]`: a group's count, which pops when a card arrives or leaves.
 *
 * With `away`, also the places outside the board marked `[data-drop-away]` (`lib/drop-away.ts`): a card dropped on
 * one is handed to `onDrop` with `to` = `away:<where>`, and leaves the board.
 */

export interface DragGroup<T> {
  id: string;
  items: T[];
}

/** A card dropped somewhere: `index` counts the destination's cards without it, as on screen. */
export interface CardMove {
  id: string;
  from: string;
  to: string;
  index: number;
  fromIndex: number;
}

/**
 * What the page did with a drop. `changed: false` sends the card back where the data has it. `burst`: a card that got
 * done gives off a few pixels, in its agent's color (a color name) or neutral (`null`).
 */
export interface DropResult {
  changed: boolean;
  burst?: string | null;
}

export type DragEntry<T> =
  | { kind: "card"; item: T; state?: "hidden" | "landing" | "picked" }
  | { kind: "spot"; key: string; style: CSSProperties };

interface DragWords<T> {
  picked: (item: T) => string;
  moved: (item: T, group: string, position: number, total: number) => string;
  dropped: (item: T, group: string) => string;
  canceled: (item: T) => string;
}

export interface IssueDragOptions<T extends { id: string }> {
  /** The groups on screen in order (the board's columns left to right, the list's groups top to bottom). */
  groups: DragGroup<T>[];
  /** On the board Left and Right go across groups; in the list Up and Down go on into the next one. */
  layout: "board" | "list";
  onDrop: (move: CardMove, item: T) => DropResult;
  /** Cards may also be dropped on the places outside the board marked `[data-drop-away]`. */
  away?: boolean;
  /**
   * The same item shows in several groups (a task under each of who has it): a card is then named by its item and its
   * group, and one that moves leaves only the group it was taken from.
   */
  repeats?: boolean;
  /** What a screen reader hears. */
  words: DragWords<T>;
}

type Move =
  /** A card under the pointer: it stays in its place hidden, the well where it would land. */
  | { kind: "drag"; id: string; from: string; fromIndex: number; to: string; index: number; style: CSSProperties }
  /** A card picked with Space: it moves itself with the arrows until Space, Enter or Esc. */
  | { kind: "pick"; id: string; from: string; fromIndex: number; to: string; index: number }
  /** Dropped: shown where it fell until the data has its move. */
  | { kind: "held"; id: string; from: string; to: string; index: number; item: unknown }
  /** Sent back: hidden in its place until its copy lands there. */
  | { kind: "home"; id: string; from: string };

type PickMove = Extract<Move, { kind: "pick" }>;

/** What names a card on screen (`data-slot`): its item, with its group where an item shows in several. */
const slotKey = (id: string, group: string, repeats?: boolean) => (repeats ? `${id}@${group}` : id);

const FLIP_MS = 200;
/** How close to an edge the board (sideways) or the page (up and down) starts scrolling under the card. */
const EDGE = 60;
const SCROLL_STEP = 12;
/** A card leans up to this many degrees with its speed; a wide row much less, the same angle sweeps the page. */
const CARD_LEAN = 6;
const ROW_LEAN = 1.2;

interface Press {
  id: string;
  group: string;
  card: HTMLElement;
}

interface Gesture extends CardGesture {
  from: string;
  to: string;
  left0: number;
  row: boolean;
  /** The place outside the board it is over (`to` is then `away:<where>`). */
  awayBox: HTMLElement | null;
}

/** A card that got done gives off a few pixels from its edges, in its agent's tones or the ink's. */
export function pixelBurst(el: HTMLElement, color: string | null) {
  const r = el.getBoundingClientRect();
  const canvas = document.createElement("canvas");
  const g = canvas.getContext("2d");
  if (!g) return;
  const pad = 40;
  const w = r.width + pad * 2;
  const h = r.height + pad * 2;
  canvas.width = w * 2;
  canvas.height = h * 2;
  canvas.className = "issue-burst";
  canvas.setAttribute("aria-hidden", "true");
  Object.assign(canvas.style, {
    left: `${r.left - pad}px`,
    top: `${r.top - pad}px`,
    width: `${w}px`,
    height: `${h}px`,
  });
  const css = getComputedStyle(el);
  const tones = color
    ? bodyTones(color)
    : ["--ink", "--ink2", "--muted", "--faint"].map((v) => css.getPropertyValue(v).trim() || "#6f6f6a");
  const pixels = Array.from({ length: 18 }, (_, i) => {
    const edge = i % 4;
    const u = Math.random();
    const x = edge === 0 || edge === 2 ? pad + u * r.width : edge === 1 ? pad + r.width : pad;
    const y = edge === 1 || edge === 3 ? pad + u * r.height : edge === 2 ? pad + r.height : pad;
    const a = Math.atan2(y - h / 2, x - w / 2) + (Math.random() - 0.5) * 0.6;
    const speed = 1.2 + Math.random() * 1.6;
    return {
      x,
      y,
      vx: Math.cos(a) * speed,
      vy: Math.sin(a) * speed - 0.4,
      color: tones[(i % 3) + 1] ?? tones[0] ?? "#6f6f6a",
      size: Math.random() < 0.5 ? 3 : 4,
    };
  });
  document.body.append(canvas);
  let f = 0;
  const step = () => {
    g.clearRect(0, 0, canvas.width, canvas.height);
    g.globalAlpha = Math.max(0, 1 - f / 34);
    for (const p of pixels) {
      p.x += p.vx;
      p.y += p.vy;
      p.vy += 0.06;
      g.fillStyle = p.color;
      if (PIXEL_ART) {
        g.fillRect(Math.round(p.x) * 2, Math.round(p.y) * 2, p.size * 2, p.size * 2);
      } else {
        g.beginPath();
        g.arc(Math.round(p.x) * 2, Math.round(p.y) * 2, p.size, 0, Math.PI * 2);
        g.fill();
      }
    }
    if (++f < 36) frame(step);
    else canvas.remove();
  };
  frame(step);
}

function dragItem<T extends { id: string }>(groups: DragGroup<T>[], id: string) {
  for (const g of groups) {
    const item = g.items.find((i) => i.id === id);
    if (item) return item;
  }
}

/** Everything that happens outside React's renders: the press, the copy, the page's listeners, the motion. */
function createEngine<T extends { id: string }>(ctx: DragContext<IssueDragOptions<T>, Move>) {
  /** Where the cards were before the next render, to slide them from there. */
  let flip: Map<string, DOMRect> | null = null;
  /** What to do once the next render is on screen. */
  let after: (() => void) | null = null;

  const groups = () => ctx.options().groups;
  const itemOf = (id: string) => dragItem(groups(), id);
  const itemsOf = (group: string) => groups().find((g) => g.id === group)?.items ?? [];
  const othersIn = (group: string, id: string) => itemsOf(group).filter((i) => i.id !== id);
  const indexIn = (group: string, id: string) => itemsOf(group).findIndex((i) => i.id === id);
  const slots = () =>
    [...(ctx.root.current?.querySelectorAll<HTMLElement>("[data-slot]") ?? [])].filter((el) => !el.hidden);
  const rects = () => new Map(slots().map((el) => [el.dataset.slot ?? "", el.getBoundingClientRect()]));
  const remember = () => {
    flip = rects();
  };
  const slotOf = (id: string, group: string) => slotKey(id, group, ctx.options().repeats);
  const cardOf = (id: string, group: string) =>
    ctx.root.current?.querySelector<HTMLElement>(`[data-slot="${slotOf(id, group)}"] [data-card]`);

  function start(p: Press, x: number, y: number) {
    const slot = p.card.closest<HTMLElement>("[data-slot]");
    const fromIndex = indexIn(p.group, p.id);
    if (!slot || !p.card.isConnected || fromIndex < 0) return;
    const row = slot.tagName === "LI";
    const { gesture, rect } = lift(p.card, row ? "row" : "card", x, y);
    const g: Gesture = {
      id: p.id,
      from: p.group,
      fromIndex,
      ...gesture,
      row,
      left0: rect.left,
      to: p.group,
      index: fromIndex,
      awayBox: null,
    };
    input.lift(g);
    const radius = getComputedStyle(p.card).borderRadius;
    ctx.setMove({
      kind: "drag",
      id: p.id,
      from: p.group,
      fromIndex,
      to: p.group,
      index: fromIndex,
      style: { height: rect.height, ...(radius && !row ? { borderRadius: radius } : {}) },
    });
    lean();
    g.raf = frame(tick);
  }

  /** A little weight: the card leans into the way it moves and settles when it stops. */
  function lean() {
    const g = input.gesture;
    if (!g) return;
    const at = g.row ? g.y : g.x;
    g.vx = g.vx * 0.8 + (at - g.last) * 0.2;
    g.last = at;
    const most = g.row ? ROW_LEAN : CARD_LEAN;
    const tilt = g.still ? 0 : Math.max(-most, Math.min(most, g.vx * (g.row ? 0.1 : 0.6) - (g.row ? 0.3 : 1.2)));
    // A row only goes up and down: sideways means nothing in a list.
    const x = g.row ? g.left0 : g.x - g.ox;
    const scale = g.row ? 1.01 : 1.035;
    g.ghost.style.transform = `translate(${x}px, ${g.y - g.oy}px) rotate(${tilt}deg) scale(${scale})`;
  }

  function tick() {
    const g = input.gesture;
    if (!g) return;
    lean();
    // Over a place outside the board nothing scrolls: it stays under the pointer.
    if (g.awayBox) {
      g.raf = frame(tick);
      return;
    }
    // Near an edge the board (or the page) scrolls under the card.
    const el = ctx.root.current;
    let scrolled = false;
    const board = el?.querySelector<HTMLElement>(".issues-boardwrap");
    if (board) {
      const r = board.getBoundingClientRect();
      const was = board.scrollLeft;
      if (r.width > 0 && g.x > r.right - EDGE) board.scrollLeft += SCROLL_STEP;
      else if (r.width > 0 && g.x < r.left + EDGE) board.scrollLeft -= SCROLL_STEP;
      scrolled ||= board.scrollLeft !== was;
    }
    // A column whose cards scroll on their own (a board that fills the window), and the list's table where it does,
    // scroll under the card near their ends.
    for (const list of el?.querySelectorAll<HTMLElement>(".issues-col__cards, .issue-tablewrap") ?? []) {
      if (list.scrollHeight <= list.clientHeight) continue;
      const r = list.getBoundingClientRect();
      if (g.x < r.left || g.x > r.right || g.y < r.top || g.y > r.bottom) continue;
      const was = list.scrollTop;
      // A third of a short column at most at each end, so its middle stays a place to drop.
      const edge = Math.min(EDGE, r.height / 3);
      if (g.y > r.bottom - edge) list.scrollTop += SCROLL_STEP;
      else if (g.y < r.top + edge) list.scrollTop -= SCROLL_STEP;
      scrolled ||= list.scrollTop !== was;
    }
    const page = el?.closest<HTMLElement>(".shell__main");
    if (page) {
      const r = page.getBoundingClientRect();
      const was = page.scrollTop;
      const top = Math.max(0, r.top);
      const bottom = Math.min(window.innerHeight, r.bottom > 0 ? r.bottom : window.innerHeight);
      if (g.y > bottom - EDGE) page.scrollTop += SCROLL_STEP;
      else if (g.y < top + EDGE) page.scrollTop -= SCROLL_STEP;
      scrolled ||= page.scrollTop !== was;
    }
    if (scrolled) place();
    g.raf = frame(tick);
  }

  /** The group nearest the pointer, and the place in it: before the first card whose middle is below. */
  function place() {
    const g = input.gesture;
    const el = ctx.root.current;
    if (!g || !el) return;
    if (ctx.options().away) {
      const away = awayAt(g.x, g.y);
      g.awayBox = away?.box ?? null;
      lightAway(g.awayBox);
      if (away) {
        const to = awayGroup(away.where);
        if (to === g.to) return;
        g.to = to;
        g.index = 0;
        remember();
        ctx.setMove((m) => (m?.kind === "drag" && m.id === g.id ? { ...m, to, index: 0 } : m));
        return;
      }
    }
    let best: HTMLElement | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const zone of el.querySelectorAll<HTMLElement>("[data-drop]")) {
      const r = (zone.closest<HTMLElement>("[data-col]") ?? zone).getBoundingClientRect();
      const dx = g.x < r.left ? r.left - g.x : g.x > r.right ? g.x - r.right : 0;
      const dy = g.y < r.top ? r.top - g.y : g.y > r.bottom ? g.y - r.bottom : 0;
      // Sideways counts more: on the board the column under the pointer wins over the one below it.
      const distance = dx * 3 + dy;
      if (distance < bestDistance) {
        bestDistance = distance;
        best = zone;
      }
    }
    if (!best) return;
    const to = best.dataset.drop ?? "";
    const cards = [...best.querySelectorAll<HTMLElement>("[data-slot]")].filter((s) => !s.hidden);
    const k = cards.findIndex((s) => {
      const r = s.getBoundingClientRect();
      return g.y < r.top + r.height / 2;
    });
    const index = k < 0 ? cards.length : k;
    if (to === g.to && index === g.index) return;
    g.to = to;
    g.index = index;
    remember();
    ctx.setMove((m) => (m?.kind === "drag" && m.id === g.id ? { ...m, to, index } : m));
  }

  function end(g: Gesture, cancel: boolean) {
    if (cancel || (g.to === g.from && g.index === g.fromIndex)) return home(g);
    // Dropped on a place outside the board, it flies into that place.
    const away = awayOf(g.to) !== null;
    const spot = (
      away ? g.awayBox : ctx.root.current?.querySelector<HTMLElement>("[data-spot]")
    )?.getBoundingClientRect();
    fly(g.ghost, spot, away ? "away" : "card", 220, () => commit(g, away ? undefined : spot));
  }

  /** Back where it was: the others close the gap, the copy flies home, the card shows once it lands. */
  function home(g: Gesture) {
    remember();
    if (reduced()) {
      g.ghost.remove();
      ctx.setMove(null);
      return;
    }
    ctx.setMove({ kind: "home", id: g.id, from: g.from });
    after = () =>
      fly(g.ghost, cardOf(g.id, g.from)?.getBoundingClientRect(), "card", 260, () => {
        g.ghost.remove();
        ctx.setMove((m) => (m?.kind === "home" && m.id === g.id ? null : m));
      });
  }

  function commit(g: Gesture, spot: DOMRect | undefined) {
    g.ghost.remove();
    const before = rects();
    if (spot) before.set(slotOf(g.id, g.to), spot);
    flip = before;
    const item = itemOf(g.id);
    const result = item
      ? ctx.options().onDrop({ id: g.id, from: g.from, to: g.to, index: g.index, fromIndex: g.fromIndex }, item)
      : { changed: false };
    ctx.setMove(
      result.changed && item ? { kind: "held", id: g.id, from: g.from, to: g.to, index: g.index, item } : null,
    );
    after = () => landed(g.id, g.from, g.to, result);
  }

  /** The card settles with a small bounce, the counts pop, a task done gives off its pixels. */
  function landed(id: string, from: string, to: string, result: DropResult) {
    const card = cardOf(id, to);
    card?.focus({ preventScroll: true });
    if (!card || reduced()) return;
    bounce(card);
    if (result.changed && from !== to) for (const group of [from, to]) bump(group);
    if (result.burst !== undefined) pixelBurst(card, result.burst);
  }

  function bump(group: string) {
    for (const el of ctx.root.current?.querySelectorAll(`[data-count="${group}"]`) ?? [])
      animate(el, [{ transform: "scale(1)" }, { transform: "scale(1.45)" }, { transform: "scale(1)" }], {
        duration: 360,
        easing: EASE,
      });
  }

  // ── Keyboard: Space picks the card up, the arrows move it, Space or Enter drops it, Esc puts it back ──

  function step(m: PickMove, key: string) {
    const { groups: list, layout, words } = ctx.options();
    const at = list.findIndex((g) => g.id === m.to);
    const room = (group: string) => othersIn(group, m.id).length;
    const forward = key === "ArrowDown" || key === "ArrowRight";
    let to = m.to;
    let index = m.index;
    if (key === "ArrowLeft" || key === "ArrowRight") {
      const next = layout === "board" ? list[at + (forward ? 1 : -1)] : undefined;
      if (!next) return;
      to = next.id;
      index = Math.min(m.index, room(next.id));
    } else {
      if (forward ? m.index < room(m.to) : m.index > 0) index = m.index + (forward ? 1 : -1);
      else {
        const next = layout === "list" ? list[at + (forward ? 1 : -1)] : undefined;
        if (!next) return;
        to = next.id;
        index = forward ? 0 : room(next.id);
      }
    }
    remember();
    ctx.setMove({ ...m, to, index });
    after = () => cardOf(m.id, to)?.focus();
    const item = itemOf(m.id);
    if (item) ctx.say(words.moved(item, to, index + 1, room(to) + 1));
  }

  function dropPick(m: PickMove) {
    const { words, onDrop } = ctx.options();
    const item = itemOf(m.id);
    if (!item) return ctx.setMove(null);
    ctx.say(words.dropped(item, m.to));
    if (m.to === m.from && m.index === m.fromIndex) {
      ctx.setMove(null);
      return;
    }
    remember();
    const result = onDrop({ id: m.id, from: m.from, to: m.to, index: m.index, fromIndex: m.fromIndex }, item);
    ctx.setMove(result.changed ? { kind: "held", id: m.id, from: m.from, to: m.to, index: m.index, item } : null);
    after = () => landed(m.id, m.from, m.to, result);
  }

  function cancelPick(m: PickMove, refocus: boolean) {
    remember();
    ctx.setMove(null);
    if (refocus) after = () => cardOf(m.id, m.from)?.focus();
    const item = itemOf(m.id);
    if (item) ctx.say(ctx.options().words.canceled(item));
  }

  const input = dragInput<Press, Gesture, PickMove>({
    dragging: "issues-dragging",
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
    pickedElement: (m) => cardOf(m.id, m.to),
    onBoard: (target) => target instanceof Element && !!target.closest(".issues-boardwrap, .issues-groups"),
    dropPick,
    clearTarget: () => lightAway(null),
  });

  return {
    remember,
    attach: input.attach,

    pointerDown(e: ReactPointerEvent<HTMLElement>, item: T, group: string) {
      if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey || ctx.move() || input.gesture) return;
      if (e.target instanceof Element && e.target.closest("button, input, textarea, select")) return;
      input.pressAt(e, { id: item.id, group, card: e.currentTarget });
    },

    keyDown(e: ReactKeyboardEvent<HTMLElement>, item: T, group: string) {
      if (e.key !== " " || e.repeat || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      if (ctx.move() || input.gesture) return;
      const fromIndex = indexIn(group, item.id);
      if (fromIndex < 0) return;
      e.preventDefault();
      ctx.setMove({ kind: "pick", id: item.id, from: group, fromIndex, to: group, index: fromIndex });
      ctx.say(ctx.options().words.picked(item));
    },

    /** After each render, before it paints: the cards slide from where they were, and what waited for it runs. */
    settle(move: Move | null) {
      const before = flip;
      flip = null;
      if (before && !reduced()) {
        for (const el of slots()) {
          const b = before.get(el.dataset.slot ?? "");
          if (!b) continue;
          const a = el.getBoundingClientRect();
          const dx = b.left - a.left;
          const dy = b.top - a.top;
          if (dx || dy)
            animate(el, [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], {
              duration: FLIP_MS,
              easing: EASE,
            });
        }
        animate(
          ctx.root.current?.querySelector("[data-spot]"),
          [
            { opacity: 0, transform: "scaleY(.6)" },
            { opacity: 1, transform: "none" },
          ],
          { duration: 160, easing: "ease-out" },
        );
      }
      const then = after;
      after = null;
      then?.();
      // A dropped card waits where it fell until the data has its move (or says otherwise).
      if (move?.kind === "held" && itemOf(move.id) !== move.item) {
        remember();
        ctx.setMove((m) => (m === move ? null : m));
      }
    },
  };
}

/**
 * The page's side: where each card goes while one moves (`entries`), how many each group shows, the group a card
 * would land in, the props of a card (`card`), and the line a screen reader hears (`live`).
 */
export function useIssueDrag<T extends { id: string }>(options: IssueDragOptions<T>) {
  const { root, move, live, engine } = useDragEngine(options, createEngine<T>);
  useLayoutEffect(() => engine.settle(move));

  const byGroup = new Map<string, T[]>();
  for (const { id, items } of options.groups) if (!byGroup.has(id)) byGroup.set(id, items);
  const current = move && move.kind !== "home" ? dragItem(options.groups, move.id) : undefined;
  const entries = (group: string): DragEntry<T>[] => {
    const items = byGroup.get(group) ?? [];
    const card = (item: T, state?: "hidden" | "landing" | "picked"): DragEntry<T> => ({ kind: "card", item, state });
    const m = move;
    if (!m) return items.map((i) => card(i));
    // Where an item repeats, only its card in the group it was taken from moves; its others stay as they are.
    const taken = (i: T) => i.id === m.id && group === m.from;
    if (m.kind === "home") return items.map((i) => card(i, taken(i) ? "landing" : undefined));
    if (m.kind === "drag") {
      const spot: DragEntry<T> = { kind: "spot", key: `spot:${m.to}:${m.index}`, style: m.style };
      return withDropSpot(items, taken, card, spot, m.to === group ? m.index : null);
    }
    // Picked or just dropped: the card shows where it goes.
    const item = current ?? (m.kind === "held" ? (m.item as T) : undefined);
    // It shows once where it goes: the card it had there already gives way to it.
    const rest = group === m.from || group === m.to ? items.filter((i) => i.id !== m.id) : items;
    if (m.to !== group || !item) return rest.map((i) => card(i));
    const at = Math.min(m.index, rest.length);
    return [
      ...rest.slice(0, at).map((i) => card(i)),
      card(item, m.kind === "pick" ? "picked" : undefined),
      ...rest.slice(at).map((i) => card(i)),
    ];
  };

  const moving = move?.kind === "drag" || move?.kind === "pick" ? move : null;
  return {
    root,
    entries,
    /** The cards a group holds on screen (a card under the pointer still counts where it came from). */
    count: (group: string) =>
      move?.kind === "pick" || move?.kind === "held" ? entries(group).length : (byGroup.get(group)?.length ?? 0),
    /** A card is moving: empty groups show, each saying what a drop there does. */
    active: moving !== null,
    /** The group the moving card would land in. */
    over: moving?.to ?? null,
    /** The item under the pointer, while one is (the keys' pick moves only among the groups). */
    dragging: move?.kind === "drag" ? (current ?? null) : null,
    live,
    /** A card's `data-slot` in a group. */
    slot: (item: T, group: string) => slotKey(item.id, group, options.repeats),
    card: useCallback(
      (item: T, group: string) => ({
        draggable: false as const,
        onDragStart: (e: ReactDragEvent) => e.preventDefault(),
        onPointerDown: (e: ReactPointerEvent<HTMLElement>) => engine.pointerDown(e, item, group),
        onKeyDown: (e: ReactKeyboardEvent<HTMLElement>) => engine.keyDown(e, item, group),
      }),
      [engine],
    ),
  };
}

export type IssueDrag<T extends { id: string }> = ReturnType<typeof useIssueDrag<T>>;
