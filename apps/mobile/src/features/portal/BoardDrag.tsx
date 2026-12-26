import {
  createContext,
  type ReactNode,
  type RefObject,
  use,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { AppState, type LayoutChangeEvent, Platform, StyleSheet, View, type ViewStyle } from "react-native";
import { GestureDetector, type NativeGesture, usePanGesture } from "react-native-gesture-handler";
import Animated, {
  type AnimatedRef,
  cancelAnimation,
  Easing,
  measure,
  type SharedValue,
  useAnimatedReaction,
  useAnimatedRef,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { scheduleOnRN, scheduleOnUI } from "react-native-worklets";
import { haptics } from "@/ui";
import {
  advanceScroll,
  BOARD_SCROLL,
  boardEdgeVelocity,
  cardShift,
  cardSlotAt,
  columnAt,
  DRAG_GAP,
  DRAG_HOLD_MS,
  DRAG_SCALE,
  DRAG_STILL,
  DRAG_TILT_DEG,
  type DragListGeo,
  LIST_SCALE,
  LIST_TILT_DEG,
  LIST_ZOOM,
  LIST_ZOOM_TOP,
  listCenterX,
  listEdge,
  listEdgeSpeed,
  listGrowth,
  maxBoardScroll,
  slotTop,
  targetBoardScroll,
} from "./drag";
import { BOARD, listShift, listSlotAt } from "./model";

/*
 * Dragging on a board as Trello's app drags (ADR 9001): a card, or a list by its head, held still for a moment lifts
 * (a card tilts slightly; a list zooms the board out to an overview so 2-3 columns fit side by side) and follows
 * the finger; sibling cards/lists slide smoothly on the UI thread, the board continuously edge-scrolls when near a
 * viewport edge and a long list scrolls near its top and bottom; letting go glides it into place while zooming back.
 *
 * All per-frame state lives in primitive shared values (zero per-frame JS allocations) and `held` React state lives
 * in its own context consumed only by `DragOverlay`, so lifting/dropping never forces the board's columns or cards
 * to re-render.
 */

const IDLE = 0;
/** The finger holds it. */
const HELD = 2;
/** Let go: flying to its place, then waiting for the board to show it there. */
const DROPPING = 3;

const CARD = 0;
const LIST = 1;

/** The longest a drop waits for the board to show the card in its new place before it lets go anyway. */
const SETTLE_MS = 900;
/** Flight and zoom durations (ms). */
const DROP_MS = 200;
const DROP_LIST_MS = 240;
const LIFT_MS = 140;
const LIFT_LIST_MS = 160;
const CARD_SHIFT_MS = 150;
const TRASH_SCALE_MS = 140;
const TRASH_ZOOM_BACK_MS = 180;
const AUTO_SCROLL_RELEASE_MS = 80;
const LIST_SLIDE_SPRING = { damping: 28, stiffness: 320, mass: 0.8 } as const;

type Dims = {
  step: number;
  width: number;
  height: number;
  boxHeight: number;
  /** Per column: whether a card can land in it. */
  droppable: boolean[];
  /** Whether a card can land anywhere in a list (the Cronograma) or only at its end (the Quadro). */
  orderable: boolean;
  /** Lists: the columns before the first list ("new list" while it is open), and how many lists there are. */
  lists0: number;
  listCount: number;
  /** How close to the board's foot a held list is over the trash. */
  trashZone: number;
  /** Reduced motion: no tilt, no flights. */
  reduced: boolean;
};

/** What was lifted, for the board to draw it again in the overlay. */
export type Held = { kind: "card" | "list"; id: string; from: number; index: number; width: number; height: number };
export type HeldState = (Held & { settling: boolean }) | null;
export type CardDrop = { id: string; fromL: number; fromI: number; toL: number; toI: number };
export type ListDrop = { id: string; from: number; slot: number; trash: boolean };

type ListEntry = {
  ref: RefObject<{ scrollTo: (o: { y: number; animated?: boolean }) => void } | null>;
  top: number;
  left: number;
  height: number;
  padTop: number;
  /** Where its cards start across the box. */
  padX: number;
  content: number;
  scroll: number;
  /** Each card's place in the list and its height. */
  cards: Map<string, { k: number; h: number }>;
};

export type BoardDragOptions = {
  pager: RefObject<{ scrollToOffset: (o: { offset: number; animated?: boolean }) => void } | null>;
  /** The board's columns, in order: whether each takes a card. */
  droppable: boolean[];
  orderable: boolean;
  step: number;
  width: number;
  height: number;
  boxHeight?: number;
  lists0?: number;
  listCount?: number;
  trashZone?: number;
  reduced: boolean;
  /** The board's data: when it changes after a drop, the moved card is drawn where it landed and the drag ends. */
  version: unknown;
  /** Saves a card's move; true when a change is on its way (the drag ends when `version` changes). */
  onCardDrop?: (drop: CardDrop) => boolean;
  /** A card held and let go where it was, without moving: its quick actions. */
  onCardHold?: (id: string) => void;
  onListDrop?: (drop: ListDrop) => boolean;
};

export type BoardDrag = ReturnType<typeof useBoardDrag>;
type BoardDragContextValue = BoardDrag["ctx"];

const Ctx = createContext<BoardDragContextValue | null>(null);
const HeldCtx = createContext<HeldState>(null);

export function BoardDragProvider({ value, children }: { value: BoardDrag; children: ReactNode }) {
  return (
    <Ctx.Provider value={value.ctx}>
      <HeldCtx.Provider value={value.held}>{children}</HeldCtx.Provider>
    </Ctx.Provider>
  );
}

const useEngine = () => {
  const engine = use(Ctx);
  if (!engine) throw new Error("BoardDrag: no board around");
  return engine;
};

const NOT_DRAGGED = { current: false };

export function useBoardDrag(o: BoardDragOptions) {
  const opts = useRef(o);
  opts.current = o;
  const boardRef = useAnimatedRef<Animated.View>();

  // Primitive shared values (zero per-frame object allocations on UI thread).
  const phase = useSharedValue(IDLE);
  const dragKind = useSharedValue(CARD);
  const heldId = useSharedValue("");
  const fromL = useSharedValue(-1);
  const fromI = useSharedValue(-1);
  const toL = useSharedValue(-1);
  const toI = useSharedValue(-1);
  const heldStepH = useSharedValue(0);
  const overTrash = useSharedValue(0);
  const trashScale = useSharedValue(1);
  const boardZoom = useSharedValue(1);
  const overlayShown = useSharedValue(0);
  const ready = useSharedValue(0);
  const fingerX = useSharedValue(0);
  const fingerY = useSharedValue(0);
  const originX = useSharedValue(0);
  const originY = useSharedValue(0);
  const grabX = useSharedValue(0);
  const grabY = useSharedValue(0);
  const startX = useSharedValue(0);
  const startY = useSharedValue(0);
  const restTopY = useSharedValue(0);
  const heldW = useSharedValue(0);
  const heldH = useSharedValue(0);
  const ox = useSharedValue(0);
  const oy = useSharedValue(0);
  const lift = useSharedValue(0);
  /** A drop's flight, 0 to 1: what ends the drop (`ox` or `oy` may have nowhere to go, and would end it at once). */
  const flight = useSharedValue(0);
  const moved = useSharedValue(0);
  const boardX = useSharedValue(0);
  const boardContentW = useSharedValue(0);
  const scrollTick = useSharedValue(0);
  const geoTick = useSharedValue(0);
  const edgeVelSent = useSharedValue(0);
  const edgeYSent = useSharedValue(0);
  const edgeLSent = useSharedValue(-1);

  const geo = useSharedValue<(DragListGeo | null)[]>([]);
  const scrolls = useSharedValue<number[]>([]);
  const dims = useSharedValue<Dims>({
    step: o.step,
    width: o.width,
    height: o.height,
    boxHeight: o.boxHeight ?? o.height,
    droppable: o.droppable,
    orderable: o.orderable,
    lists0: o.lists0 ?? 0,
    listCount: o.listCount ?? 0,
    trashZone: o.trashZone ?? 0,
    reduced: o.reduced,
  });

  const droppableKey = o.droppable.join();
  // biome-ignore lint/correctness/useExhaustiveDependencies: the columns' flags change only with their joined key.
  useEffect(() => {
    dims.value = {
      step: o.step,
      width: o.width,
      height: o.height,
      boxHeight: o.boxHeight ?? o.height,
      droppable: o.droppable,
      orderable: o.orderable,
      lists0: o.lists0 ?? 0,
      listCount: o.listCount ?? 0,
      trashZone: o.trashZone ?? 0,
      reduced: o.reduced,
    };
  }, [
    o.step,
    o.width,
    o.height,
    o.boxHeight,
    droppableKey,
    o.orderable,
    o.lists0,
    o.listCount,
    o.trashZone,
    o.reduced,
    dims,
  ]);

  const [held, setHeld] = useState<HeldState>(null);
  /** Set from the lift until a moment after the drop: the press the drag ends on opens nothing. */
  const dragged = useRef(false);
  const boardXjs = useRef(0);
  const boardContentWjs = useRef(0);
  const lists = useRef(new Map<number, ListEntry>());
  const draggingRef = useRef(false);
  const geoDirty = useRef(false);
  const scrollDirty = useRef(false);

  const syncScrolls = useCallback(() => {
    let maxL = -1;
    for (const L of lists.current.keys()) if (L > maxL) maxL = L;
    const ys = new Array<number>(maxL + 1).fill(0);
    for (const [L, e] of lists.current) ys[L] = e.scroll;
    scrolls.value = ys;
    scrollDirty.current = false;
  }, [scrolls]);

  // The lists' layout goes to the UI thread in one write per frame at most, whatever number of cards reported.
  // Scroll-only updates during an active drag skip rebuilding/cloning the full card geometry array.
  const flushing = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flushNow = useCallback(() => {
    flushing.current = null;
    if (geoDirty.current) {
      geoDirty.current = false;
      scrollDirty.current = false;
      const out: (DragListGeo | null)[] = [];
      const ys: number[] = [];
      for (const [L, e] of lists.current) {
        const cards: DragListGeo["cards"] = [];
        let y = e.padTop;
        for (const [id, c] of [...e.cards.entries()].sort((a, b) => a[1].k - b[1].k)) {
          cards.push({ id, x: e.padX, y, h: c.h });
          y += c.h + DRAG_GAP;
        }
        out[L] = { top: e.top, left: e.left, height: e.height, padTop: e.padTop, cards };
        ys[L] = e.scroll;
      }
      for (let i = 0; i < out.length; i++) {
        if (out[i] === undefined) out[i] = null;
        if (ys[i] === undefined) ys[i] = 0;
      }
      geo.value = out;
      scrolls.value = ys;
      geoTick.value += 1;
      return;
    }
    if (scrollDirty.current) {
      syncScrolls();
      scrollTick.value += 1;
    }
  }, [geo, scrolls, geoTick, scrollTick, syncScrolls]);
  const flush = useCallback(() => {
    if (!flushing.current) flushing.current = setTimeout(flushNow, 16);
  }, [flushNow]);

  // ---- Smooth continuous edge auto-scroll & settle scroll via requestAnimationFrame.
  const dwellTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const horizActiveRef = useRef(false);
  const edgeVelRef = useRef(0);
  const edgeYRef = useRef(0);
  const edgeLRef = useRef(-1);
  const edgeRafRef = useRef<number | null>(null);
  const edgeLastTsRef = useRef(0);
  const settleRafRef = useRef<number | null>(null);
  const autoScrollingRef = useRef(false);
  const autoClearTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const draggedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const engageAutoScroll = useCallback(() => {
    if (autoClearTimer.current) {
      clearTimeout(autoClearTimer.current);
      autoClearTimer.current = null;
    }
    autoScrollingRef.current = true;
  }, []);

  const releaseAutoScrollLater = useCallback(() => {
    if (autoClearTimer.current) clearTimeout(autoClearTimer.current);
    autoClearTimer.current = setTimeout(() => {
      autoClearTimer.current = null;
      autoScrollingRef.current = false;
    }, AUTO_SCROLL_RELEASE_MS);
  }, []);

  const stopSettleScroll = useCallback(() => {
    if (settleRafRef.current !== null) {
      cancelAnimationFrame(settleRafRef.current);
      settleRafRef.current = null;
    }
  }, []);

  const stopEdges = useCallback(() => {
    if (dwellTimer.current) {
      clearTimeout(dwellTimer.current);
      dwellTimer.current = null;
    }
    if (edgeRafRef.current !== null) {
      cancelAnimationFrame(edgeRafRef.current);
      edgeRafRef.current = null;
    }
    edgeVelRef.current = 0;
    edgeYRef.current = 0;
    edgeLRef.current = -1;
    horizActiveRef.current = false;
    edgeLastTsRef.current = 0;
    if (settleRafRef.current === null && autoScrollingRef.current) {
      releaseAutoScrollLater();
    }
  }, [releaseAutoScrollLater]);

  const stepEdgeRaf = useCallback(
    (now: number) => {
      const dt = edgeLastTsRef.current > 0 ? Math.max(0, now - edgeLastTsRef.current) : 16.6667;
      edgeLastTsRef.current = now;
      let active = false;

      if (horizActiveRef.current && edgeVelRef.current !== 0) {
        const { droppable, step, width } = opts.current;
        const maxScroll = maxBoardScroll(droppable.length, step, width, boardContentWjs.current);
        const next = advanceScroll(boardXjs.current, edgeVelRef.current, dt, maxScroll);
        if (Math.abs(next - boardXjs.current) > 0.01) {
          engageAutoScroll();
          boardXjs.current = next;
          boardX.value = next;
          opts.current.pager.current?.scrollToOffset({ offset: next, animated: false });
        }
        active = true;
      }

      const ey = edgeYRef.current;
      const eL = edgeLRef.current;
      const entry = ey !== 0 ? lists.current.get(eL) : undefined;
      if (ey !== 0 && entry) {
        const stepDt = Math.min(dt, 50) / 16.6667;
        const delta = listEdgeSpeed(ey) * stepDt;
        const maxListScroll = Math.max(0, entry.content - entry.height);
        const nextY = Math.min(maxListScroll, Math.max(0, entry.scroll + delta));
        if (Math.abs(nextY - entry.scroll) > 0.01) {
          entry.scroll = nextY;
          entry.ref.current?.scrollTo({ y: nextY, animated: false });
          syncScrolls();
          scrollTick.value += 1;
        }
        active = true;
      }

      if (active) {
        edgeRafRef.current = requestAnimationFrame(stepEdgeRaf);
      } else {
        edgeRafRef.current = null;
        edgeLastTsRef.current = 0;
      }
    },
    [boardX, syncScrolls, scrollTick, engageAutoScroll],
  );

  const ensureEdgeRaf = useCallback(() => {
    if (edgeRafRef.current === null) {
      edgeLastTsRef.current = 0;
      edgeRafRef.current = requestAnimationFrame(stepEdgeRaf);
    }
  }, [stepEdgeRaf]);

  const onEdge = useCallback(
    (vx: number, ey: number, eL: number) => {
      if (vx === 0) {
        if (dwellTimer.current) {
          clearTimeout(dwellTimer.current);
          dwellTimer.current = null;
        }
        edgeVelRef.current = 0;
        horizActiveRef.current = false;
        if (ey === 0 && settleRafRef.current === null && autoScrollingRef.current) {
          releaseAutoScrollLater();
        }
      } else {
        const wasIdle = edgeVelRef.current === 0 && !horizActiveRef.current;
        edgeVelRef.current = vx;
        if (wasIdle && !dwellTimer.current) {
          dwellTimer.current = setTimeout(() => {
            dwellTimer.current = null;
            if (edgeVelRef.current !== 0) {
              horizActiveRef.current = true;
              ensureEdgeRaf();
            }
          }, BOARD_SCROLL.dwellMs);
        } else if (horizActiveRef.current) {
          ensureEdgeRaf();
        }
      }

      edgeYRef.current = ey;
      edgeLRef.current = eL;
      if (ey !== 0 && lists.current.has(eL)) {
        ensureEdgeRaf();
      }
    },
    [ensureEdgeRaf, releaseAutoScrollLater],
  );

  const onSettleScroll = useCallback(
    (from: number, to: number, duration: number) => {
      stopEdges();
      stopSettleScroll();
      engageAutoScroll();
      if (duration <= 0 || Math.abs(to - from) <= 0.5) {
        boardXjs.current = to;
        boardX.value = to;
        opts.current.pager.current?.scrollToOffset({ offset: to, animated: false });
        releaseAutoScrollLater();
        return;
      }
      let started: number | null = null;
      const step = (now: number) => {
        if (started === null) started = now;
        const t = Math.min(1, Math.max(0, (now - started) / duration));
        const eased = 1 - (1 - t) ** 3;
        const next = from + (to - from) * eased;
        boardXjs.current = next;
        boardX.value = next;
        opts.current.pager.current?.scrollToOffset({ offset: next, animated: false });
        if (t < 1) {
          settleRafRef.current = requestAnimationFrame(step);
        } else {
          settleRafRef.current = null;
          releaseAutoScrollLater();
        }
      };
      settleRafRef.current = requestAnimationFrame(step);
    },
    [stopEdges, stopSettleScroll, engageAutoScroll, releaseAutoScrollLater, boardX],
  );

  // ---- The JS side of a drag: what is drawn at the lift, what is saved at the drop.
  const settleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const finish = useCallback(() => {
    draggingRef.current = false;
    if (settleTimer.current) clearTimeout(settleTimer.current);
    settleTimer.current = null;
    stopEdges();
    cancelAnimation(lift);
    cancelAnimation(ox);
    cancelAnimation(oy);
    cancelAnimation(flight);
    cancelAnimation(trashScale);
    if (dims.value.reduced || Math.abs(boardZoom.value - 1) <= 0.001) {
      cancelAnimation(boardZoom);
      boardZoom.value = 1;
    }
    phase.value = IDLE;
    dragKind.value = CARD;
    heldId.value = "";
    fromL.value = -1;
    fromI.value = -1;
    toL.value = -1;
    toI.value = -1;
    heldStepH.value = 0;
    overTrash.value = 0;
    trashScale.value = 1;
    lift.value = 0;
    overlayShown.value = 0;
    ready.value = 0;
    edgeVelSent.value = 0;
    edgeYSent.value = 0;
    edgeLSent.value = -1;
    setHeld(null);
    if (draggedTimer.current) clearTimeout(draggedTimer.current);
    draggedTimer.current = setTimeout(() => {
      draggedTimer.current = null;
      dragged.current = false;
    }, 250);
  }, [
    stopEdges,
    lift,
    ox,
    oy,
    flight,
    trashScale,
    boardZoom,
    dims,
    phase,
    dragKind,
    heldId,
    fromL,
    fromI,
    toL,
    toI,
    heldStepH,
    overTrash,
    overlayShown,
    ready,
    edgeVelSent,
    edgeYSent,
    edgeLSent,
  ]);

  const onSlotTick = useCallback(() => haptics.selection(), []);
  const onOverTrash = useCallback(() => haptics.medium(), []);
  const onLift = useCallback(
    (h: Held) => {
      draggingRef.current = true;
      if (geoDirty.current || scrollDirty.current) {
        if (flushing.current) {
          clearTimeout(flushing.current);
          flushing.current = null;
        }
        flushNow();
      }
      stopSettleScroll();
      autoScrollingRef.current = false;
      if (draggedTimer.current) {
        clearTimeout(draggedTimer.current);
        draggedTimer.current = null;
      }
      dragged.current = true;
      haptics.medium();
      setHeld({ ...h, settling: false });
    },
    [flushNow, stopSettleScroll],
  );
  const onDrop = useCallback(
    (kind: number, id: string, sFromL: number, sFromI: number, sToL: number, sToI: number, flags: number) => {
      stopEdges();
      const commit = (flags & 1) === 1;
      const still = (flags & 2) === 2;
      const trash = (flags & 4) === 4;
      const cur = opts.current;
      let pending = false;
      if (commit && kind === CARD && (sToL !== sFromL || sToI !== sFromI)) {
        pending = cur.onCardDrop?.({ id, fromL: sFromL, fromI: sFromI, toL: sToL, toI: sToI }) ?? false;
      }
      if (commit && kind === LIST && (trash || sToI !== sFromI)) {
        pending = cur.onListDrop?.({ id, from: sFromI, slot: sToI, trash }) ?? false;
        if (trash) pending = false;
      }
      if (pending) {
        haptics.success();
        setHeld((h) => (h ? { ...h, settling: true } : h));
        settleTimer.current = setTimeout(finish, SETTLE_MS);
        return;
      }
      if (commit && !trash) haptics.light();
      finish();
      if (commit && still && kind === CARD) cur.onCardHold?.(id);
    },
    [finish, stopEdges],
  );

  // The drop's change reached the board: the card or list is drawn where it landed, so the slides and the overlay go.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the board's data changes during a drop.
  useLayoutEffect(() => {
    if (held?.settling) finish();
  }, [o.version]);

  useEffect(
    () => () => {
      stopEdges();
      stopSettleScroll();
      if (autoClearTimer.current) clearTimeout(autoClearTimer.current);
      if (draggedTimer.current) clearTimeout(draggedTimer.current);
      if (settleTimer.current) clearTimeout(settleTimer.current);
      if (flushing.current) clearTimeout(flushing.current);
    },
    [stopEdges, stopSettleScroll],
  );

  // ---- UI-thread target & edge computation (called directly from followDrag and scalar scroll reactions).
  const updateTarget = useCallback(() => {
    "worklet";
    if (phase.value !== HELD) return;
    const d = dims.value;
    const sKind = dragKind.value;
    const id = heldId.value;
    const bx = boardX.value;
    const fx = fingerX.value;
    const fy = fingerY.value;

    let vx = 0;
    let ey = 0;
    let eL = -1;

    if (sKind === CARD) {
      let L = columnAt(bx, fx, d.step, d.droppable);
      let I = fromI.value;
      if (L < 0) {
        L = fromL.value;
      } else {
        const g = geo.value[L];
        if (!d.orderable) {
          let others = 0;
          if (g) for (const c of g.cards) if (c.id !== id) others++;
          I = L === fromL.value ? fromI.value : others;
        } else if (g) {
          const center = fy - grabY.value + (heldStepH.value - DRAG_GAP) / 2 - g.top + (scrolls.value[L] ?? 0);
          I = cardSlotAt(g.cards, id, heldStepH.value, center, L === toL.value ? toI.value : -1);
          ey = listEdge(fy, g.top, g.height);
          eL = L;
        } else {
          I = 0;
        }
      }
      if (L !== toL.value || I !== toI.value) {
        toL.value = L;
        toI.value = I;
        scheduleOnRN(onSlotTick);
      }
      vx = boardEdgeVelocity(fx, d.width, 1);
    } else {
      const targetScale = d.reduced ? LIST_ZOOM : LIST_SCALE;
      const s = 1 + (targetScale - 1) * lift.value;
      const centerX = listCenterX(fx, grabX.value, heldW.value, s);
      const slot = listSlotAt(bx - d.lists0 * d.step, centerX, d.step, d.listCount, boardZoom.value, d.width);
      const trash = d.trashZone > 0 && fy > d.height - d.trashZone;
      const near = trash || (d.trashZone > 0 && fy > d.height * 0.55);
      const nextTrash = trash ? 2 : near ? 1 : 0;

      if (nextTrash !== overTrash.value) {
        if (nextTrash === 2) scheduleOnRN(onOverTrash);
        overTrash.value = nextTrash;
        trashScale.value = d.reduced
          ? nextTrash === 2
            ? 0.9
            : 1
          : withTiming(nextTrash === 2 ? 0.9 : 1, { duration: TRASH_SCALE_MS, easing: Easing.out(Easing.cubic) });
      }
      if (slot !== toI.value) {
        toI.value = slot;
        scheduleOnRN(onSlotTick);
      }
      vx = trash ? 0 : boardEdgeVelocity(fx, d.width, boardZoom.value);
    }

    const velChanged = Math.abs(vx - edgeVelSent.value) >= 25 || Math.sign(vx) !== Math.sign(edgeVelSent.value);
    if (velChanged || ey !== edgeYSent.value || eL !== edgeLSent.value) {
      edgeVelSent.value = vx;
      edgeYSent.value = ey;
      edgeLSent.value = eL;
      scheduleOnRN(onEdge, vx, ey, eL);
    }
  }, [
    phase,
    dims,
    dragKind,
    heldId,
    boardX,
    fingerX,
    fingerY,
    fromL,
    fromI,
    toL,
    toI,
    geo,
    scrolls,
    grabY,
    grabX,
    heldStepH,
    heldW,
    lift,
    boardZoom,
    overTrash,
    trashScale,
    edgeVelSent,
    edgeYSent,
    edgeLSent,
    onSlotTick,
    onOverTrash,
    onEdge,
  ]);

  useAnimatedReaction(
    () => (phase.value === HELD ? boardX.value + scrollTick.value * 100000 + geoTick.value : -1),
    (now, prev) => {
      if (now >= 0 && now !== prev && phase.value === HELD) {
        updateTarget();
      }
    },
  );

  const startDrag = useCallback(
    (
      kind: number,
      id: string,
      L: number,
      I: number,
      ref: AnimatedRef<Animated.View>,
      e: { absoluteX: number; absoluteY: number },
    ) => {
      "worklet";
      if (phase.value !== IDLE) return;
      const b = measure(boardRef);
      const m = measure(ref);
      if (!b || !m) return;

      cancelAnimation(boardZoom);
      cancelAnimation(lift);
      cancelAnimation(ox);
      cancelAnimation(oy);
      cancelAnimation(trashScale);
      boardZoom.value = 1;

      const d = dims.value;
      const startOx = m.pageX - b.pageX;
      const startOy = m.pageY - b.pageY;
      const fx = e.absoluteX - b.pageX;
      const fy = e.absoluteY - b.pageY;

      originX.value = b.pageX;
      originY.value = b.pageY;
      ox.value = startOx;
      oy.value = startOy;
      restTopY.value = startOy;
      grabX.value = fx - startOx;
      grabY.value = fy - startOy;
      startX.value = fx;
      startY.value = fy;
      heldW.value = m.width;
      heldH.value = m.height;
      moved.value = 0;
      overlayShown.value = 0;
      ready.value = 0;
      overTrash.value = 0;
      trashScale.value = 1;
      edgeVelSent.value = 0;
      edgeYSent.value = 0;
      edgeLSent.value = -1;

      dragKind.value = kind;
      heldId.value = id;
      fromL.value = L;
      fromI.value = I;
      toL.value = L;
      toI.value = I;
      heldStepH.value = m.height + DRAG_GAP;
      fingerX.value = fx;
      fingerY.value = fy;
      phase.value = HELD;

      lift.value = d.reduced ? 1 : withTiming(1, { duration: LIFT_MS, easing: Easing.out(Easing.cubic) });
      if (kind === LIST) {
        boardZoom.value = d.reduced
          ? LIST_ZOOM
          : withTiming(LIST_ZOOM, { duration: LIFT_LIST_MS, easing: Easing.out(Easing.cubic) });
      }
      scheduleOnRN(onLift, {
        kind: kind === CARD ? "card" : "list",
        id,
        from: L,
        index: I,
        width: m.width,
        height: m.height,
      } as Held);
    },
    [
      phase,
      boardRef,
      boardZoom,
      lift,
      ox,
      oy,
      trashScale,
      dims,
      originX,
      originY,
      restTopY,
      grabX,
      grabY,
      startX,
      startY,
      heldW,
      heldH,
      moved,
      overlayShown,
      ready,
      overTrash,
      edgeVelSent,
      edgeYSent,
      edgeLSent,
      dragKind,
      heldId,
      fromL,
      fromI,
      toL,
      toI,
      heldStepH,
      fingerX,
      fingerY,
      onLift,
    ],
  );

  const followDrag = useCallback(
    (id: string, e: { absoluteX: number; absoluteY: number }) => {
      "worklet";
      if (phase.value !== HELD || heldId.value !== id) return;
      const fx = e.absoluteX - originX.value;
      const fy = e.absoluteY - originY.value;
      ox.value = fx - grabX.value;
      oy.value = fy - grabY.value;
      const far = Math.hypot(fx - startX.value, fy - startY.value);
      if (far > moved.value) moved.value = far;
      fingerX.value = fx;
      fingerY.value = fy;
      updateTarget();
    },
    [phase, heldId, originX, originY, ox, oy, grabX, grabY, startX, startY, moved, fingerX, fingerY, updateTarget],
  );

  const endDrag = useCallback(
    (id: string, canceled: boolean) => {
      "worklet";
      if (phase.value !== HELD || heldId.value !== id) return;
      const d = dims.value;
      const sKind = dragKind.value;
      const sFromL = fromL.value;
      const sFromI = fromI.value;
      const commit = !canceled;
      const still = moved.value < DRAG_STILL;
      const trash = commit && sKind === LIST && overTrash.value === 2;
      let finalToL = commit ? toL.value : sFromL;
      let finalToI = commit ? toI.value : sFromI;
      const stepH = heldStepH.value;
      const h = stepH - DRAG_GAP;
      let tx = ox.value;
      let ty = oy.value;
      const maxScroll = maxBoardScroll(d.droppable.length, d.step, d.width, boardContentW.value);
      let targetScroll = boardX.value;

      if (sKind === CARD) {
        const g = geo.value[finalToL];
        const home = geo.value[sFromL];
        const me = home?.cards.find((c) => c.id === id);
        if (!g || !me) {
          finalToL = sFromL;
          finalToI = sFromI;
        }
        targetScroll = targetBoardScroll(finalToL, d.step, maxScroll);
        const target = geo.value[finalToL];
        if (target && me) {
          tx = BOARD.side + finalToL * d.step - targetScroll + target.left + me.x;
          const y = target.top + slotTop(target, id, stepH, finalToI) - (scrolls.value[finalToL] ?? 0);
          // A slot scrolled out of the list's box: the card flies to the box's edge it is behind.
          ty = Math.min(Math.max(y, target.top - h / 2), target.top + Math.max(0, target.height - h / 2));
        }
      } else if (!trash) {
        if (!commit) finalToI = sFromI;
        targetScroll = targetBoardScroll(finalToI + d.lists0, d.step, maxScroll);
        tx = BOARD.side + (finalToI + d.lists0) * d.step - targetScroll;
        // A list lands back on the lists' line, where it was lifted from.
        ty = restTopY.value;
      }

      toL.value = finalToL;
      toI.value = finalToI;
      phase.value = DROPPING;
      scheduleOnRN(stopEdges);

      const duration = trash || d.reduced ? 0 : sKind === LIST ? DROP_LIST_MS : DROP_MS;
      // Into the trash nothing flies back: the copy goes as it is, never springing to full size for a frame first.
      if (trash) overlayShown.value = 0;
      if (!trash && Math.abs(targetScroll - boardX.value) > 1) {
        scheduleOnRN(onSettleScroll, boardX.value, targetScroll, duration);
      }

      const flags = (commit ? 1 : 0) | (still ? 2 : 0) | (trash ? 4 : 0);
      if (sKind === LIST) {
        const zoomDuration = trash ? (d.reduced ? 0 : TRASH_ZOOM_BACK_MS) : duration;
        boardZoom.value =
          zoomDuration === 0 ? 1 : withTiming(1, { duration: zoomDuration, easing: Easing.out(Easing.cubic) });
      }
      trashScale.value = duration === 0 ? 1 : withTiming(1, { duration, easing: Easing.out(Easing.cubic) });
      lift.value = duration === 0 ? 0 : withTiming(0, { duration, easing: Easing.out(Easing.cubic) });
      ox.value = duration === 0 ? tx : withTiming(tx, { duration, easing: Easing.out(Easing.cubic) });
      oy.value = duration === 0 ? ty : withTiming(ty, { duration, easing: Easing.out(Easing.cubic) });
      // Always from 0 to 1: Reanimated ends at once an animation whose value is already at its target, and a list let
      // go with the finger level (`oy` at home) skipped the whole flight.
      flight.value = 0;
      flight.value = withTiming(1, { duration }, () => {
        scheduleOnRN(onDrop, sKind, id, sFromL, sFromI, finalToL, finalToI, flags);
      });
    },
    [
      phase,
      heldId,
      dims,
      dragKind,
      fromL,
      fromI,
      toL,
      toI,
      moved,
      overTrash,
      heldStepH,
      ox,
      oy,
      boardContentW,
      boardX,
      geo,
      scrolls,
      restTopY,
      stopEdges,
      onSettleScroll,
      boardZoom,
      trashScale,
      lift,
      flight,
      overlayShown,
      onDrop,
    ],
  );

  /**
   * Lets go of what is held as a cancel when its gesture can no longer end it: the card or list (`id`, null for any)
   * left the tree while held (a list paged out of the board's window, a refresh), or the app left the screen.
   */
  const cancelHeld = useCallback(
    (id: string | null) => {
      "worklet";
      if (phase.value === HELD && (id === null || heldId.value === id)) {
        endDrag(heldId.value, true);
      }
    },
    [phase, heldId, endDrag],
  );
  useEffect(() => {
    const sub = AppState.addEventListener("change", (now) => {
      if (now !== "active") scheduleOnUI(cancelHeld, null);
    });
    return () => sub.remove();
  }, [cancelHeld]);

  /** The board's own scroll, from its `onScroll`. */
  const boardScrolled = useCallback(
    (x: number) => {
      if (autoScrollingRef.current) return;
      boardXjs.current = x;
      boardX.value = x;
    },
    [boardX],
  );

  /** The board's total content width, from its `onContentSizeChange`. */
  const boardSized = useCallback(
    (contentWidth: number) => {
      boardContentWjs.current = contentWidth;
      boardContentW.value = contentWidth;
    },
    [boardContentW],
  );

  /** A list's scrolling box: where it sits on the board, how far it is scrolled, how much it holds. */
  const registerList = useCallback(
    (L: number, entry: Partial<ListEntry>) => {
      const e = lists.current.get(L);
      if (e) Object.assign(e, entry);
      else
        lists.current.set(L, {
          ref: { current: null },
          top: 0,
          left: 0,
          height: 0,
          padTop: 0,
          padX: 0,
          content: 0,
          scroll: 0,
          cards: new Map(),
          ...entry,
        });
      geoDirty.current = true;
      flush();
    },
    [flush],
  );
  const scrollList = useCallback(
    (L: number, y: number) => {
      const e = lists.current.get(L);
      if (!e || e.scroll === y) return;
      e.scroll = y;
      scrollDirty.current = true;
      if (draggingRef.current) flush();
    },
    [flush],
  );
  const forgetList = useCallback(
    (L: number) => {
      lists.current.delete(L);
      geoDirty.current = true;
      flush();
    },
    [flush],
  );
  const placeCard = useCallback(
    (L: number, id: string, at: { k: number; h: number } | null) => {
      let e = lists.current.get(L);
      if (!e && at) {
        registerList(L, {});
        e = lists.current.get(L);
      }
      if (!e) return;
      if (at) e.cards.set(id, at);
      else e.cards.delete(id);
      geoDirty.current = true;
      flush();
    },
    [flush, registerList],
  );

  const ctx = useMemo(
    () => ({
      boardRef,
      phase,
      dragKind,
      heldId,
      fromL,
      fromI,
      toL,
      toI,
      heldStepH,
      overTrash,
      trashScale,
      boardZoom,
      overlayShown,
      ready,
      ox,
      oy,
      lift,
      grabX,
      grabY,
      heldW,
      heldH,
      geo,
      dims,
      dragged,
      boardScrolled,
      boardSized,
      registerList,
      scrollList,
      forgetList,
      placeCard,
      startDrag,
      followDrag,
      endDrag,
      cancelHeld,
    }),
    [
      boardRef,
      phase,
      dragKind,
      heldId,
      fromL,
      fromI,
      toL,
      toI,
      heldStepH,
      overTrash,
      trashScale,
      boardZoom,
      overlayShown,
      ready,
      ox,
      oy,
      lift,
      grabX,
      grabY,
      heldW,
      heldH,
      geo,
      dims,
      boardScrolled,
      boardSized,
      registerList,
      scrollList,
      forgetList,
      placeCard,
      startDrag,
      followDrag,
      endDrag,
      cancelHeld,
    ],
  );

  return useMemo(() => ({ ...ctx, ctx, held }), [ctx, held]);
}

/**
 * Held by its own gesture: when the card or list leaves the tree, its gesture goes with it and never ends the drag,
 * so the drag is let go here (`cancelHeld`). Keyed on the id alone: a card that only changes place keeps its drag.
 */
function useLetGoOnUnmount(id: string, cancelHeld: (id: string | null) => void) {
  const cancel = useRef(cancelHeld);
  cancel.current = cancelHeld;
  useEffect(() => () => scheduleOnUI(cancel.current, id), [id]);
}

/**
 * A list's scrolling box of cards, told to the board's drag (`L` its column; `active` false: it takes no part): where
 * it sits on the board (`top`, below the list's head; `left`, inside the list's edge), where its cards start in it, how
 * tall it is, how far it is scrolled and how much it holds. Spread the result on the list's `ScrollView`.
 */
export function useDragListBox(
  L: number,
  active: boolean,
  ref: ListEntry["ref"],
  at: { top: number; left: number; padX: number; padTop: number },
): {
  onLayout: (e: LayoutChangeEvent) => void;
  onContentSizeChange: (w: number, h: number) => void;
  onScroll: (e: { nativeEvent: { contentOffset: { y: number } } }) => void;
} {
  const engine = use(Ctx);
  const register = engine?.registerList;
  const scroll = engine?.scrollList;
  const forget = engine?.forgetList;
  const place = useRef({ height: 0, content: 0, scroll: 0 });
  const { top, left, padX, padTop } = at;
  useEffect(() => {
    if (!active || !register || !forget) return;
    register(L, { ...place.current, ref });
    return () => forget(L);
  }, [active, register, forget, L, ref]);
  useEffect(() => {
    if (active) register?.(L, { top, left, padX, padTop });
  }, [active, register, L, top, left, padX, padTop]);
  return useMemo(() => {
    const report = (patch: Partial<typeof place.current>) => {
      Object.assign(place.current, patch);
      if (active) register?.(L, { ...patch, ref });
    };
    return {
      onLayout: (e: LayoutChangeEvent) => report({ height: e.nativeEvent.layout.height }),
      onContentSizeChange: (_w: number, h: number) => report({ content: h }),
      onScroll: (e: { nativeEvent: { contentOffset: { y: number } } }) => {
        const y = e.nativeEvent.contentOffset.y;
        place.current.scroll = y;
        if (active) scroll?.(L, y);
      },
    };
  }, [active, register, scroll, L, ref]);
}

/** The board's own box, the one every position of a drag is measured from. */
export function DragBoard({
  engine,
  style,
  onLayout,
  children,
}: {
  engine: BoardDrag;
  style?: ViewStyle | (ViewStyle | false | null | undefined)[];
  onLayout?: (e: LayoutChangeEvent) => void;
  children: ReactNode;
}) {
  return (
    <BoardDragProvider value={engine}>
      <Animated.View ref={engine.boardRef} style={style} onLayout={onLayout} collapsable={false}>
        {children}
      </Animated.View>
    </BoardDragProvider>
  );
}

/**
 * The scroll gestures a held card or list must win against: the board's and its own list's. They wait for the hold to
 * fail (a finger that moves before the hold scrolls as always) and never start under a held item.
 */
const useBlocks = (gestures: (NativeGesture | null | undefined)[]) => {
  const tags = gestures.map((g) => g?.handlerTag ?? 0).join();
  // biome-ignore lint/correctness/useExhaustiveDependencies: the gestures change only with their tags.
  return useMemo(() => {
    const out = gestures.filter((g): g is NativeGesture => Boolean(g));
    return out.length > 0 ? out : undefined;
  }, [tags]);
};

/**
 * A card that can be dragged: the whole card is the handle (whatever inside it the finger lands on, a button too).
 * A tap still reaches what it lands on; a hold of `DRAG_HOLD_MS` lifts the card and cancels that press.
 */
export function DragCard({
  id,
  L,
  k,
  enabled,
  scrollGestures,
  children,
}: {
  id: string;
  /** Its column on the board and its index in it. */
  L: number;
  k: number;
  enabled: boolean;
  scrollGestures: (NativeGesture | null | undefined)[];
  children: ReactNode;
}) {
  const engine = useEngine();
  const { phase, dragKind, heldId, fromL, fromI, toL, toI, heldStepH, ready, dims } = engine;
  const { startDrag, followDrag, endDrag, placeCard, cancelHeld } = engine;
  const ref = useAnimatedRef<Animated.View>();
  useLetGoOnUnmount(id, cancelHeld);
  const meta = useSharedValue({ L, k });
  useEffect(() => {
    meta.value = { L, k };
  }, [L, k, meta]);
  const height = useRef(0);
  useEffect(() => {
    if (height.current > 0) placeCard(L, id, { k, h: height.current });
    return () => placeCard(L, id, null);
  }, [L, k, id, placeCard]);
  const block = useBlocks(scrollGestures);
  const config = useMemo(
    () => ({
      enabled,
      activateAfterLongPress: DRAG_HOLD_MS,
      shouldCancelWhenOutside: false,
      ...(block ? { block } : {}),
      onActivate: (e: { absoluteX: number; absoluteY: number }) => {
        "worklet";
        startDrag(CARD, id, meta.value.L, meta.value.k, ref, e);
      },
      onUpdate: (e: { absoluteX: number; absoluteY: number }) => {
        "worklet";
        followDrag(id, e);
      },
      onDeactivate: (e: { canceled: boolean }) => {
        "worklet";
        endDrag(id, e.canceled);
      },
    }),
    [enabled, id, block, startDrag, followDrag, endDrag, meta, ref],
  );
  const pan = usePanGesture(config);
  const shiftY = useSharedValue(0);
  useAnimatedReaction(
    () => {
      if (phase.value === IDLE || dragKind.value !== CARD) return 0;
      const m = meta.value;
      return cardShift(m.L, m.k, {
        fromL: fromL.value,
        fromI: fromI.value,
        toL: toL.value,
        toI: toI.value,
        H: heldStepH.value,
      });
    },
    (next, prev) => {
      if (next === prev && phase.value !== IDLE) return;
      if (phase.value === IDLE || dims.value.reduced) {
        shiftY.value = next;
      } else {
        shiftY.value = withTiming(next, { duration: CARD_SHIFT_MS, easing: Easing.out(Easing.cubic) });
      }
    },
  );
  const slid = useAnimatedStyle(() => {
    const active = phase.value !== IDLE && dragKind.value === CARD;
    const hide = active && heldId.value === id && ready.value === 1;
    return {
      opacity: hide ? 0 : 1,
      transform: [{ translateY: active ? shiftY.value : 0 }],
    };
  });
  return (
    <GestureDetector gesture={pan}>
      <Animated.View
        ref={ref}
        collapsable={false}
        style={slid}
        onLayout={(e) => {
          height.current = e.nativeEvent.layout.height;
          placeCard(L, id, { k, h: height.current });
        }}
      >
        {children}
      </Animated.View>
    </GestureDetector>
  );
}

/**
 * The end of a list's cards, inside its scrolling content: the placeholder where a held card would land, and the room
 * the list gains (or gives back) while one is held over it.
 */
export function DragListEnd({
  L,
  color,
  radius = 12,
  edge,
}: {
  L: number;
  color: string;
  radius?: number;
  /** The slot's ring (the redesign's ghost, `.ghost`): where the held card lands, outlined. */
  edge?: string;
}) {
  const { phase, dragKind, heldId, fromL, fromI, toL, toI, heldStepH, heldW, heldH, geo, dims } = useEngine();
  const roomMargin = useSharedValue(-DRAG_GAP);
  const slotTopY = useSharedValue(0);
  const slotShown = useSharedValue(0);

  useAnimatedReaction(
    () => {
      if (phase.value === IDLE || dragKind.value !== CARD) return 0;
      return listGrowth(L, {
        fromL: fromL.value,
        fromI: fromI.value,
        toL: toL.value,
        toI: toI.value,
        H: heldStepH.value,
      });
    },
    (grow, prev) => {
      const target = -DRAG_GAP + grow;
      if (prev === null || phase.value === IDLE || dims.value.reduced) {
        roomMargin.value = target;
      } else if (grow !== prev) {
        roomMargin.value = withTiming(target, { duration: CARD_SHIFT_MS, easing: Easing.out(Easing.cubic) });
      }
    },
  );

  useAnimatedReaction(
    () => {
      if (phase.value === IDLE || dragKind.value !== CARD || toL.value !== L) return -1;
      const g = geo.value[L];
      if (!g) return -1;
      return slotTop(g, heldId.value, heldStepH.value, toI.value);
    },
    (nextTop, prevTop) => {
      if (nextTop < 0) {
        slotShown.value = 0;
        return;
      }
      const wasShown = prevTop !== null && prevTop >= 0;
      slotShown.value = 1;
      if (!wasShown || dims.value.reduced) {
        slotTopY.value = nextTop;
      } else if (nextTop !== prevTop) {
        slotTopY.value = withTiming(nextTop, { duration: CARD_SHIFT_MS, easing: Easing.out(Easing.cubic) });
      }
    },
  );

  const room = useAnimatedStyle(() => ({
    marginTop: phase.value === IDLE || dragKind.value !== CARD ? -DRAG_GAP : roomMargin.value,
  }));

  const slot = useAnimatedStyle(() => {
    if (slotShown.value === 0) {
      return { opacity: 0, width: 0, height: 0, transform: [{ translateX: 0 }, { translateY: 0 }] };
    }
    const home = geo.value[fromL.value];
    const me = home?.cards.find((c) => c.id === heldId.value);
    const left = me ? me.x : 8;
    return {
      opacity: 1,
      width: heldW.value,
      height: heldH.value,
      transform: [{ translateX: left }, { translateY: slotTopY.value }],
    };
  });

  return (
    <>
      <Animated.View
        pointerEvents="none"
        style={[
          styles.slot,
          { backgroundColor: color, borderRadius: radius },
          edge ? { borderWidth: 1.5, borderColor: edge } : null,
          slot,
        ]}
      />
      <Animated.View pointerEvents="none" style={[styles.room, room]} />
    </>
  );
}

/** A list's head as the handle that lifts the whole list (`listRef`); a tap still reaches its name and its "…". */
export function DragListHead({
  id,
  column,
  index,
  enabled,
  listRef,
  scrollGestures,
  children,
}: {
  id: string;
  column: number;
  /** Its place among the lists. */
  index: number;
  enabled: boolean;
  listRef: AnimatedRef<Animated.View>;
  scrollGestures: (NativeGesture | null | undefined)[];
  children: ReactNode;
}) {
  const { startDrag, followDrag, endDrag, cancelHeld } = useEngine();
  useLetGoOnUnmount(id, cancelHeld);
  const meta = useSharedValue({ column, index });
  useEffect(() => {
    meta.value = { column, index };
  }, [column, index, meta]);
  const block = useBlocks(scrollGestures);
  const config = useMemo(
    () => ({
      enabled,
      activateAfterLongPress: DRAG_HOLD_MS,
      shouldCancelWhenOutside: false,
      ...(block ? { block } : {}),
      onActivate: (e: { absoluteX: number; absoluteY: number }) => {
        "worklet";
        startDrag(LIST, id, meta.value.column, meta.value.index, listRef, e);
      },
      onUpdate: (e: { absoluteX: number; absoluteY: number }) => {
        "worklet";
        followDrag(id, e);
      },
      onDeactivate: (e: { canceled: boolean }) => {
        "worklet";
        endDrag(id, e.canceled);
      },
    }),
    [enabled, id, block, startDrag, followDrag, endDrag, meta, listRef],
  );
  const pan = usePanGesture(config);
  return <GestureDetector gesture={pan}>{children}</GestureDetector>;
}

/** A list's slide while another list is held over its place (the held one's to where it would land). */
export function useListSlide(index: number, step: number) {
  const { phase, dragKind, fromI, toI, dims } = useEngine();
  const slideX = useSharedValue(0);
  useAnimatedReaction(
    () => {
      if (phase.value === IDLE || dragKind.value !== LIST || index < 0) return 0;
      return listShift(index, fromI.value, toI.value) * step;
    },
    (next, prev) => {
      if (next === prev && phase.value !== IDLE) return;
      if (phase.value === IDLE || dims.value.reduced) {
        slideX.value = 0;
      } else {
        slideX.value = withSpring(next, LIST_SLIDE_SPRING);
      }
    },
  );
  return useAnimatedStyle(() => ({
    transform: [{ translateX: phase.value !== IDLE && dragKind.value === LIST ? slideX.value : 0 }],
  }));
}

/** Smooth zoomed-out board transform during list drag so 2-3 columns appear side by side like Trello iOS. */
export function useBoardZoomStyle() {
  const { boardZoom, dims } = useEngine();
  return useAnimatedStyle(() => {
    const z = boardZoom.value;
    if (z >= 0.9999) return { transform: [{ translateY: 0 }, { scale: 1 }] };
    const h = dims.value.boxHeight;
    const ty = -(1 - z) * Math.max(0, h / 2 - LIST_ZOOM_TOP);
    return { transform: [{ translateY: ty }, { scale: z }] };
  });
}

/**
 * UI-thread hole/content opacity for a held list column: hides ONLY the list's visual content and shows its
 * slot placeholder AFTER the overlay has painted (`ready === 1`), leaving `<DragListHead>`'s ancestor View visible
 * and interactive so iOS never cancels the active touch gesture.
 */
export function useListHoleStyles(id: string | null) {
  const { phase, dragKind, heldId, ready } = useEngine();
  const holeStyle = useAnimatedStyle(() => {
    const on =
      id !== null && phase.value !== IDLE && dragKind.value === LIST && heldId.value === id && ready.value === 1;
    return { opacity: on ? 1 : 0 };
  });
  const contentStyle = useAnimatedStyle(() => {
    const on =
      id !== null && phase.value !== IDLE && dragKind.value === LIST && heldId.value === id && ready.value === 1;
    return { opacity: on ? 0 : 1 };
  });
  return { holeStyle, contentStyle };
}

/** Whether a held card would land in column `L` now, for a column's ring: 1 over it, 0 not. */
export function useDropOver(L: number): SharedValue<number> {
  const { phase, dragKind, fromL, toL } = useEngine();
  const over = useSharedValue(0);
  useAnimatedReaction(
    () => (phase.value === HELD && dragKind.value === CARD && toL.value === L && fromL.value !== L ? 1 : 0),
    (v) => {
      over.value = v;
    },
  );
  return over;
}

/** Where the held list is from the trash, for the trash's look: 0 away (hidden), 1 come down near it, 2 over it. */
export function useOverTrash(): SharedValue<number> {
  return useEngine().overTrash;
}

/**
 * The list a held card would land in now (its column; -1 while no card is held), as state for what the lifted copy
 * says there (the day it would take in another week). Told only when the list changes, and kept through the flight
 * into place, so the card lands saying what it said.
 */
export function useHeldCardOver(): number {
  const { phase, dragKind, toL } = useEngine();
  const [over, setOver] = useState(-1);
  useAnimatedReaction(
    () => ((phase.value === HELD || phase.value === DROPPING) && dragKind.value === CARD ? toL.value : -1),
    (now, before) => {
      if (now !== before) scheduleOnRN(setOver, now);
    },
  );
  return over;
}

/**
 * The lifted card or list, drawn again over the board where the finger holds it: always mounted so the animated
 * node is warm at lift, revealed on layout (`overlayShown`), and hiding the source one frame later (`ready`) for a
 * zero-ms handoff. Uses a GPU-fast crisp rim instead of blurred offscreen shadows.
 */
export function DragOverlay({ rim, radius, children }: { rim: string; radius: number; children: ReactNode }) {
  const { phase, dragKind, ox, oy, lift, overlayShown, ready, dims, grabX, grabY, heldW, heldH, trashScale } =
    useEngine();
  const held = use(HeldCtx);
  const heldKey = held ? `${held.kind}:${held.id}` : null;
  const rafRef = useRef<number | null>(null);
  const genRef = useRef(0);

  useEffect(() => {
    genRef.current += 1;
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (!heldKey) {
      overlayShown.value = 0;
    }
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [heldKey, overlayShown]);

  const onContentLayout = useCallback(() => {
    const gen = genRef.current;
    overlayShown.value = 1;
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      if (genRef.current === gen && phase.value !== IDLE) {
        ready.value = 1;
      }
    });
  }, [overlayShown, ready, phase]);

  const style = useAnimatedStyle(() => {
    const on = phase.value !== IDLE && overlayShown.value === 1;
    const k = dims.value.reduced ? 0 : lift.value;
    const isList = dragKind.value === LIST;
    const targetScale = isList ? (dims.value.reduced ? LIST_ZOOM : LIST_SCALE) : DRAG_SCALE;
    const scaleAmount = isList ? lift.value : k;
    const s = (1 + (targetScale - 1) * scaleAmount) * (isList ? trashScale.value : 1);
    const compX = isList ? (grabX.value - heldW.value / 2) * (1 - s) : 0;
    const compY = isList ? (grabY.value - heldH.value / 2) * (1 - s) : 0;
    const deg = k * (isList ? LIST_TILT_DEG : DRAG_TILT_DEG);
    return {
      opacity: on ? 1 : 0,
      transform: [
        { translateX: ox.value + compX },
        { translateY: oy.value + compY },
        { rotate: `${deg}deg` },
        { scale: s },
      ],
    };
  });

  const rimStyle = useAnimatedStyle(() => ({
    opacity: phase.value !== IDLE && overlayShown.value === 1 ? lift.value : 0,
  }));

  return (
    <Animated.View
      pointerEvents="none"
      style={[
        styles.overlay,
        { width: held?.width ?? 0, borderRadius: radius },
        held && Platform.OS === "android" ? styles.elevated : null,
        style,
      ]}
    >
      {held && heldKey ? (
        <View key={heldKey} onLayout={onContentLayout}>
          {children}
          <Animated.View
            pointerEvents="none"
            style={[styles.rim, { borderRadius: radius, borderColor: rim }, rimStyle]}
          />
        </View>
      ) : null}
    </Animated.View>
  );
}

/** Whether a press is the end of a drag (it opens nothing). */
export function useDragged() {
  return use(Ctx)?.dragged ?? NOT_DRAGGED;
}

const styles = StyleSheet.create({
  overlay: { position: "absolute", top: 0, left: 0 },
  elevated: { elevation: 8 },
  rim: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0, borderWidth: 2 },
  slot: { position: "absolute", top: 0, left: 0 },
  room: { height: 0 },
});
