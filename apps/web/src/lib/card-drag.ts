import {
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

const HOLD_MS = 260;
const MOUSE_SLOP = 5;
const TOUCH_SLOP = 8;
export const EASE = "cubic-bezier(.2,.8,.2,1)";
const LAND_EASE = "cubic-bezier(.2,.9,.25,1.15)";
/** A move the data never caught up with (a refused save) goes back to what the data says after this. */
const HELD_MS = 4000;
export const KEYS = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"];

export const reduced = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

export function animate(el: Element | null | undefined, frames: Keyframe[], options: KeyframeAnimationOptions) {
  return el && typeof el.animate === "function" ? el.animate(frames, options) : null;
}

export const frame = (run: () => void) =>
  typeof requestAnimationFrame === "function" ? requestAnimationFrame(run) : window.setTimeout(run, 16);
const cancelFrame = (id: number) =>
  typeof cancelAnimationFrame === "function" ? cancelAnimationFrame(id) : window.clearTimeout(id);

/** The card's copy that follows the pointer (a list row inside a list of its own, so it keeps its grid). */
export function lift(card: HTMLElement, kind: "widget" | "row" | "card", x: number, y: number) {
  const rect = card.getBoundingClientRect();
  const ghost = document.createElement("div");
  ghost.className = kind === "widget" ? "wb-ghost" : "issue-ghost";
  ghost.setAttribute("aria-hidden", "true");
  ghost.inert = true;
  ghost.style.width = `${rect.width}px`;
  const clone = card.cloneNode(true) as HTMLElement;
  if (kind === "widget") {
    // A grid cell stretches its card. Keep its size when it leaves the grid.
    clone.style.height = `${rect.height}px`;
    clone.style.margin = "0";
  }
  // Canvases don't copy their pixels: each one is drawn again.
  const from = card.querySelectorAll("canvas");
  clone.querySelectorAll("canvas").forEach((canvas, i) => {
    const source = from[i];
    try {
      if (source) canvas.getContext("2d")?.drawImage(source, 0, 0);
    } catch {
      return;
    }
  });
  if (kind === "row") {
    const list = document.createElement("ul");
    list.className = "issue-list";
    const item = document.createElement("li");
    item.append(clone);
    list.append(item);
    ghost.append(list);
  } else ghost.append(clone);
  document.body.append(ghost);
  // Rows follow the pointer vertically. Other cards lean with horizontal motion.
  const gesture = {
    ghost,
    x,
    y,
    ox: x - rect.left,
    oy: y - rect.top,
    vx: 0,
    last: kind === "row" ? y : x,
    still: reduced(),
    raf: 0,
  };
  return { gesture, rect };
}

/**
 * The copy flies to `to` and then `done` runs (at once without motion or a place to go). `away`: the place is smaller
 * than the card (a tab), so the copy shrinks into its middle and fades.
 */
export function fly(
  ghost: HTMLElement,
  to: DOMRect | undefined,
  kind: "widget" | "card" | "away",
  ms: number,
  done: () => void,
) {
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    done();
  };
  const opacity = kind === "widget" ? {} : { opacity: 1 };
  const flight =
    to && !reduced()
      ? animate(
          ghost,
          [
            { transform: ghost.style.transform, ...opacity },
            kind === "away"
              ? {
                  // The copy turns about 30% 20% of itself (issues.css): that point goes to the place's middle.
                  transform: `translate(${to.left + to.width / 2 - ghost.offsetWidth * 0.3}px, ${
                    to.top + to.height / 2 - ghost.offsetHeight * 0.2
                  }px) rotate(0deg) scale(.2)`,
                  opacity: 0,
                }
              : { transform: `translate(${to.left}px, ${to.top}px) rotate(0deg) scale(1)`, ...opacity },
          ],
          { duration: ms, easing: LAND_EASE, fill: "forwards" },
        )
      : null;
  if (!flight) return finish();
  flight.onfinish = finish;
  flight.oncancel = finish;
  // A tab in the background runs no animation: the drop still lands.
  window.setTimeout(finish, ms + 250);
}

export function bounce(card: HTMLElement) {
  animate(card, [{ transform: "scale(1.03)" }, { transform: "scale(.99)" }, { transform: "none" }], {
    duration: 380,
    easing: EASE,
  });
}

export interface DragContext<Options, Move> {
  root: RefObject<HTMLDivElement | null>;
  options: () => Options;
  move: () => Move | null;
  setMove: (next: Move | null | ((m: Move | null) => Move | null)) => void;
  say: (text: string) => void;
}

/** Keep one engine for the life of the view, with the current options and move even between renders. */
export function useDragEngine<
  Options,
  Move extends { kind: string },
  Engine extends { attach: () => () => void; remember: () => void },
>(options: Options, create: (ctx: DragContext<Options, Move>) => Engine, enabled = true) {
  const root = useRef<HTMLDivElement>(null);
  const [move, setMove] = useState<Move | null>(null);
  const [live, setLive] = useState("");
  const moveRef = useRef(move);
  moveRef.current = move;
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const update = useCallback<DragContext<Options, Move>["setMove"]>((next) => {
    const value = typeof next === "function" ? next(moveRef.current) : next;
    moveRef.current = value;
    setMove(value);
  }, []);
  const [engine] = useState(() =>
    create({
      root,
      options: () => optionsRef.current,
      move: () => moveRef.current,
      setMove: update,
      say: setLive,
    }),
  );
  useEffect(() => (enabled ? engine.attach() : undefined), [engine, enabled]);
  // Roll back a refused save only if it is still the move on screen.
  useEffect(() => {
    if (move?.kind !== "held") return;
    const timer = window.setTimeout(() => {
      engine.remember();
      update((m) => (m === move ? null : m));
    }, HELD_MS);
    return () => window.clearTimeout(timer);
  }, [engine, move, update]);
  return { root, move, live, engine };
}

/** The lifted card still occupies a hidden slot. Only visible cards count towards the drop index. */
export function withDropSpot<T, E>(
  items: readonly T[],
  taken: (item: T) => boolean,
  card: (item: T, state?: "hidden") => E,
  spot: E,
  index: number | null,
): E[] {
  const out: E[] = [];
  let k = 0;
  for (const i of items) {
    if (taken(i)) {
      out.push(card(i, "hidden"));
      continue;
    }
    if (k === index) out.push(spot);
    out.push(card(i));
    k++;
  }
  if (index !== null && index >= k) out.push(spot);
  return out;
}

interface DragActions<P, G, Pick> {
  dragging: string;
  start: (press: P, x: number, y: number) => void;
  lean: () => void;
  place: () => void;
  end: (g: G, cancel: boolean) => void;
  onBoard: (target: EventTarget | null) => boolean;
  picked: () => Pick | null;
  pickedElement: (m: Pick) => HTMLElement | null | undefined;
  cancelPick: (m: Pick, refocus: boolean) => void;
  dropPick: (m: Pick, event: KeyboardEvent) => void;
  step: (m: Pick, key: string) => void;
  clearTarget?: () => void;
  detach?: () => void;
}

export type CardGesture = ReturnType<typeof lift>["gesture"] & {
  id: string;
  fromIndex: number;
  index: number;
};

/** A single press, gesture and click guard per mounted board. */
export function dragInput<P, G extends CardGesture, Pick>(actions: DragActions<P, G, Pick>) {
  let gesture: G | null = null;
  let press: { source: P; x: number; y: number; hold: boolean; timer: number } | null = null;
  const clearPress = () => {
    if (press) window.clearTimeout(press.timer);
    press = null;
  };
  const end = (cancel: boolean) => {
    const g = gesture;
    if (!g) return;
    gesture = null;
    cancelFrame(g.raf);
    document.body.classList.remove(actions.dragging);
    actions.clearTarget?.();
    actions.end(g, cancel);
  };
  /** The click that ends a drag opens nothing; taken off when it comes, shortly after, or when the screen goes. */
  let swallow: ((e: MouseEvent) => void) | null = null;
  const unswallow = () => {
    if (swallow) document.removeEventListener("click", swallow, true);
    swallow = null;
  };

  return {
    get gesture() {
      return gesture;
    },
    lift(g: G) {
      gesture = g;
      document.body.classList.add(actions.dragging);
    },
    pressAt(e: ReactPointerEvent<HTMLElement>, source: P, onGrip = false) {
      clearPress();
      const p = { source, x: e.clientX, y: e.clientY, hold: e.pointerType === "touch" && !onGrip, timer: 0 };
      press = p;
      // A quick swipe still scrolls. A finger on the grip can lift without a hold.
      if (p.hold)
        p.timer = window.setTimeout(() => {
          if (press !== p) return;
          press = null;
          navigator.vibrate?.(8);
          actions.start(p.source, p.x, p.y);
        }, HOLD_MS);
    },
    /** The page's listeners while the screen is open; the returned function takes them off. */
    attach() {
      const onMove = (e: PointerEvent) => {
        if (gesture) {
          gesture.x = e.clientX;
          gesture.y = e.clientY;
          // Read/hit-test before mutating ghost transform to avoid forced read-after-write layout.
          actions.place();
          actions.lean();
          return;
        }
        const p = press;
        if (!p) return;
        const distance = Math.hypot(e.clientX - p.x, e.clientY - p.y);
        if (p.hold) {
          if (distance > TOUCH_SLOP) clearPress();
          return;
        }
        if (distance > MOUSE_SLOP) {
          press = null;
          actions.start(p.source, e.clientX, e.clientY);
        }
      };
      const onUp = () => {
        clearPress();
        if (!gesture) return;
        end(false);
        unswallow();
        // Only the click that ends the drag, on the board or the list: a click elsewhere (the toast's Desfazer)
        // goes through.
        const stop = (e: MouseEvent) => {
          const on = actions.onBoard(e.target);
          unswallow();
          if (!on) return;
          e.preventDefault();
          e.stopPropagation();
        };
        swallow = stop;
        document.addEventListener("click", stop, true);
        window.setTimeout(() => {
          if (swallow === stop) unswallow();
        }, 60);
      };
      const onCancel = () => {
        clearPress();
        if (gesture) end(true);
      };
      // A press anywhere but on the picked card puts it back.
      const onDown = (e: PointerEvent) => {
        const m = actions.picked();
        if (!m) return;
        if (!(e.target instanceof Node && actions.pickedElement(m)?.contains(e.target))) actions.cancelPick(m, false);
      };
      const onKey = (e: KeyboardEvent) => {
        if (gesture) {
          if (e.key !== "Escape") return;
          e.preventDefault();
          e.stopPropagation();
          return end(true);
        }
        const m = actions.picked();
        if (!m) return;
        if (e.key === "Tab") return actions.cancelPick(m, false);
        if (![...KEYS, " ", "Enter", "Escape"].includes(e.key)) return;
        e.preventDefault();
        e.stopPropagation();
        if (e.key === "Escape") actions.cancelPick(m, true);
        else if (e.key === " " || e.key === "Enter") actions.dropPick(m, e);
        else actions.step(m, e.key);
      };
      // While a card is held, a finger moves it instead of the page, and a long press opens no menu.
      const onTouch = (e: TouchEvent) => {
        if (gesture) e.preventDefault();
      };
      const onMenu = (e: Event) => {
        if (gesture || press?.hold) e.preventDefault();
      };
      document.addEventListener("pointermove", onMove);
      document.addEventListener("pointerup", onUp);
      document.addEventListener("pointercancel", onCancel);
      document.addEventListener("pointerdown", onDown, true);
      document.addEventListener("keydown", onKey, true);
      document.addEventListener("touchmove", onTouch, { passive: false });
      document.addEventListener("contextmenu", onMenu, true);
      window.addEventListener("blur", onCancel);
      return () => {
        document.removeEventListener("pointermove", onMove);
        document.removeEventListener("pointerup", onUp);
        document.removeEventListener("pointercancel", onCancel);
        document.removeEventListener("pointerdown", onDown, true);
        document.removeEventListener("keydown", onKey, true);
        document.removeEventListener("touchmove", onTouch);
        document.removeEventListener("contextmenu", onMenu, true);
        window.removeEventListener("blur", onCancel);
        unswallow();
        clearPress();
        const g = gesture;
        gesture = null;
        if (g) {
          cancelFrame(g.raf);
          g.ghost.remove();
          document.body.classList.remove(actions.dragging);
          actions.clearTarget?.();
        }
        actions.detach?.();
      };
    },
  };
}
