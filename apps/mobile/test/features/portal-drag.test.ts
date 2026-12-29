import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  advanceScroll,
  BOARD_SCROLL,
  boardEdgeVelocity,
  cardShift,
  cardSlotAt,
  columnAt,
  DRAG_GAP,
  type DragCardGeo,
  type DragListGeo,
  type DragSlot,
  heldIndex,
  LIST_SCALE,
  LIST_ZOOM,
  listCenterX,
  listEdge,
  listEdgeSpeed,
  listGrowth,
  maxBoardScroll,
  scrolledBy,
  slotTop,
  targetBoardScroll,
} from "@/features/portal/drag";
import { BOARD, boardListWidth, boardStep, listSlotAt, orderAfterDrop } from "@/features/portal/model";
import { forAll, int, tuple } from "../../../../packages/ui/testing/property";

/** Five cards of different heights, 8 apart, as a list lays them out. */
const heights = [60, 90, 40, 70, 50];
const cards: DragCardGeo[] = [];
for (let i = 0, y = 0; i < heights.length; y += (heights[i] ?? 0) + DRAG_GAP, i++) {
  cards.push({ id: `c${i}`, x: 8, y, h: heights[i] ?? 0 });
}
const list: DragListGeo = { top: 60, left: 0, height: 400, padTop: 0, cards };
const H = (id: string) => (cards.find((c) => c.id === id)?.h ?? 0) + DRAG_GAP;

/** What the list shows while `id` (at `fromI`) is held over slot `toI`: every other card's top after its shift. */
const shown = (s: DragSlot, id: string) =>
  cards
    .map((c, k) => ({ id: c.id, top: c.y + cardShift(0, k, s) }))
    .filter((c) => c.id !== id)
    .sort((a, b) => a.top - b.top);

describe("a card dragged inside its list", () => {
  test("the others close the hole it left and open one where it would land, never overlapping", () => {
    for (let from = 0; from < cards.length; from++) {
      const id = `c${from}`;
      for (let to = 0; to < cards.length; to++) {
        const s: DragSlot = { fromL: 0, fromI: from, toL: 0, toI: to, H: H(id) };
        const tops = shown(s, id);
        const gapTop = slotTop(list, id, s.H, to);
        // The placeholder sits exactly where the order after the drop puts the card.
        const order = orderAfterDrop(
          cards.map((c) => c.id),
          id,
          to,
        );
        expect(order.indexOf(id)).toBe(to);
        let y = 0;
        for (const cid of order) {
          if (cid === id) expect(gapTop).toBe(y);
          else expect(tops.find((t) => t.id === cid)?.top).toBe(y);
          y += (cards.find((c) => c.id === cid)?.h ?? 0) + DRAG_GAP;
        }
      }
    }
  });

  test("held where it was, nothing moves", () => {
    const s: DragSlot = { fromL: 0, fromI: 2, toL: 0, toI: 2, H: H("c2") };
    cards.forEach((_, k) => {
      if (k !== 2) expect(cardShift(0, k, s)).toBe(0);
    });
    expect(slotTop(list, "c2", s.H, 2)).toBe(cards[2]?.y ?? -1);
    expect(listGrowth(0, s)).toBe(0);
  });

  test("held and let go in place, it lands in place, whatever the heights", () => {
    for (let from = 0; from < cards.length; from++) {
      const me = cards[from] as DragCardGeo;
      expect(cardSlotAt(cards, me.id, H(me.id), me.y + me.h / 2, from)).toBe(from);
    }
  });

  test("the slot moves once the held card is past a neighbour's middle as the screen shows it", () => {
    const s = H("c1");
    expect(heldIndex(cards, "c1", 0)).toBe(1);
    expect(heldIndex(cards, "c1", 1)).toBe(1);
    // Shown with the placeholder at 1: c2 sits under it, its middle at 68 + 98 + 20 = 186.
    expect(cardSlotAt(cards, "c1", s, 185, 1)).toBe(1);
    expect(cardSlotAt(cards, "c1", s, 187, 1)).toBe(2);
    // Once at 2, c2 is drawn up at 68 (middle 88): the card stays at 2 until it is back above that.
    expect(cardSlotAt(cards, "c1", s, 120, 2)).toBe(2);
    expect(cardSlotAt(cards, "c1", s, 87, 2)).toBe(1);
    // Up past c0's middle (30).
    expect(cardSlotAt(cards, "c1", s, 29, 1)).toBe(0);
    expect(cardSlotAt(cards, "c1", s, -20, 0)).toBe(0);
    expect(cardSlotAt(cards, "c1", s, 9999, 4)).toBe(4);
  });

  test("over another list (no placeholder there yet) the cards are read where they lie", () => {
    expect(cardSlotAt(cards, "x", 50, 31, -1)).toBe(1);
    expect(cardSlotAt(cards, "x", 50, 29, -1)).toBe(0);
  });
});

describe("a card dragged to another list", () => {
  const s: DragSlot = { fromL: 0, fromI: 1, toL: 1, toI: 2, H: H("c1") };
  test("its list closes up and shrinks, the other opens at the slot and grows", () => {
    // The held card itself (1) stays put, hidden under the one in the air.
    expect(cards.map((_, k) => cardShift(0, k, s))).toEqual([0, 0, -s.H, -s.H, -s.H]);
    expect([0, 1, 2, 3].map((k) => cardShift(1, k, s))).toEqual([0, 0, s.H, s.H]);
    expect(listGrowth(0, s)).toBe(-s.H);
    expect(listGrowth(1, s)).toBe(s.H);
    expect(listGrowth(2, s)).toBe(0);
  });
  test("an empty list takes it at its top", () => {
    const empty: DragListGeo = { top: 60, left: 0, height: 0, padTop: 4, cards: [] };
    expect(cardSlotAt(empty.cards, "c1", s.H, 500, -1)).toBe(0);
    expect(slotTop(empty, "c1", s.H, 0)).toBe(4);
  });
  test("past the last card the placeholder opens under it", () => {
    const last = cards[4] as DragCardGeo;
    expect(slotTop(list, "x", 50, 5)).toBe(last.y + last.h + DRAG_GAP);
  });
});

describe("the list under the finger", () => {
  const step = 300;
  test("by the board's scroll and the finger's x", () => {
    const all = [true, true, true, true];
    expect(columnAt(0, BOARD.side + 10, step, all)).toBe(0);
    expect(columnAt(0, BOARD.side + step + 10, step, all)).toBe(1);
    expect(columnAt(step * 2, BOARD.side + 10, step, all)).toBe(2);
    expect(columnAt(step * 9, 10, step, all)).toBe(3);
    expect(columnAt(0, -100, step, all)).toBe(0);
  });
  test("a column that takes no cards hands the drop to the nearest one that does", () => {
    // "New list" first, two lists, "Add list" last.
    const cols = [false, true, true, false];
    expect(columnAt(0, BOARD.side + 10, step, cols)).toBe(1);
    expect(columnAt(step * 3, BOARD.side + 10, step, cols)).toBe(2);
    // The Quadro: the portal's columns between and after the team's two.
    expect(columnAt(step * 4, BOARD.side + 10, step, [true, true, false, false, false])).toBe(1);
    expect(columnAt(0, 0, step, [false, false])).toBe(-1);
    expect(columnAt(0, 0, step, [])).toBe(-1);
  });
});

describe("edges", () => {
  test("the board scrolls near its sides only", () => {
    for (const [x, width, dir] of [
      [10, 390, -1],
      [195, 390, 0],
      [380, 390, 1],
      [10, 0, 0],
    ] as const)
      expect(Math.sign(boardEdgeVelocity(x, width))).toBe(dir);
  });
  test("a drop settles on the column's snap within board bounds", () => {
    for (const [column, expected] of [
      [1, 300],
      [2, 600],
      [4, 900],
      [-1, 0],
      [0, 0],
      [3, 900],
    ] as const)
      expect(targetBoardScroll(column, 300, 900)).toBe(expected);
  });
  test("a list scrolls toward the edge the finger is near, faster deep in it, held to its content", () => {
    expect(listEdge(300, 100, 400)).toBe(0);
    expect(listEdge(130, 100, 400)).toBe(-1);
    expect(listEdge(105, 100, 400)).toBe(-2);
    expect(listEdge(470, 100, 400)).toBe(1);
    expect(listEdge(495, 100, 400)).toBe(2);
    expect(listEdge(900, 100, 400)).toBe(2);
    expect(listEdgeSpeed(0)).toBe(0);
    expect(listEdgeSpeed(1)).toBeLessThan(listEdgeSpeed(2));
    expect(listEdgeSpeed(-2)).toBe(-listEdgeSpeed(2));
    expect(scrolledBy(0, -2, 1000, 400)).toBe(0);
    expect(scrolledBy(595, 2, 1000, 400)).toBe(600);
    expect(scrolledBy(100, 1, 1000, 400)).toBe(106);
    expect(scrolledBy(0, 2, 300, 400)).toBe(0);
  });
});

describe("zoomed-out list reordering", () => {
  const width = 390;
  const listWidth = boardListWidth(width);
  const step = boardStep(width);

  test("listSlotAt unprojects screen X around viewport center during zoomed-out overview", () => {
    // At scroll=0, center of screen (195) is list 0; right edge (360) unprojects to ~479 -> list 1.
    expect(listSlotAt(0, 195, step, 5, LIST_ZOOM, width)).toBe(0);
    expect(listSlotAt(0, 360, step, 5, LIST_ZOOM, width)).toBe(1);
    // Scrolled to list 2: left edge unprojects behind list 2 -> slot 1; center -> slot 2; right edge -> slot 3.
    expect(listSlotAt(step * 2, 25, step, 5, LIST_ZOOM, width)).toBe(1);
    expect(listSlotAt(step * 2, 195, step, 5, LIST_ZOOM, width)).toBe(2);
    expect(listSlotAt(step * 2, 365, step, 5, LIST_ZOOM, width)).toBe(3);
    // Boundary clamping and safe fallbacks for invalid zoom/width/count.
    expect(listSlotAt(0, -500, step, 5, LIST_ZOOM, width)).toBe(0);
    expect(listSlotAt(step * 10, 500, step, 5, LIST_ZOOM, width)).toBe(4);
    expect(listSlotAt(0, 195, step, 0, LIST_ZOOM, width)).toBe(0);
    expect(listSlotAt(0, 195, step, 4, 0, width)).toBe(0);
    expect(listSlotAt(0, 195, step, 4, Number.NaN, 0)).toBe(0);
  });

  test("listCenterX + listSlotAt keeps any header grab point in its own slot at lift and advances past sibling midpoints", () => {
    for (const w of [320, 390, 430]) {
      const lw = boardListWidth(w);
      const st = boardStep(w);
      const count = 4;
      const maxS = maxBoardScroll(count, st, w);
      for (let fromI = 0; fromI < count; fromI++) {
        const scroll = targetBoardScroll(fromI, st, maxS);
        for (const grabX of [0, lw / 2, lw]) {
          const fx = BOARD.side + fromI * st - scroll + grabX;
          const cx = listCenterX(fx, grabX, lw, LIST_SCALE);
          expect(listSlotAt(scroll, cx, st, count, LIST_ZOOM, w)).toBe(fromI);
        }
      }
    }
    // Dragging list 1 (centered at scroll=step) past list 2's midpoint advances slot from 1 to 2.
    const scroll1 = step;
    const grabMid = listWidth / 2;
    const list2CenterScreen = width / 2 + (BOARD.side + 2 * step - scroll1 + listWidth / 2 - width / 2) * LIST_ZOOM;
    const fxPastMid = list2CenterScreen + 10;
    expect(listSlotAt(scroll1, listCenterX(fxPastMid, grabMid, listWidth, LIST_SCALE), step, 4, LIST_ZOOM, width)).toBe(
      2,
    );
  });

  test("continuous board edge scroll velocity ramps cleanly and compensates for zoom", () => {
    expect(boardEdgeVelocity(195, width, 1)).toBe(0);
    expect(boardEdgeVelocity(195, width, LIST_ZOOM)).toBe(0);
    expect(boardEdgeVelocity(10, 0, 1)).toBe(0);
    expect(boardEdgeVelocity(Number.NaN, width, 1)).toBe(0);

    // Symmetric left vs right edges.
    const left = boardEdgeVelocity(12, width, 1);
    const right = boardEdgeVelocity(width - 12, width, 1);
    expect(left).toBeLessThan(0);
    expect(right).toBeCloseTo(-left, 6);

    // Deeper inside edge zone scrolls faster, capped within [minSpeed, maxSpeed].
    const shallow = boardEdgeVelocity(width - BOARD_SCROLL.zone + 8, width, 1);
    const deep = boardEdgeVelocity(width - 2, width, 1);
    expect(shallow).toBeGreaterThanOrEqual(BOARD_SCROLL.minSpeed);
    expect(deep).toBeGreaterThan(shallow);
    expect(deep).toBeLessThanOrEqual(BOARD_SCROLL.maxSpeed);

    // Zoomed-out board scales content velocity by 1 / LIST_ZOOM so screen motion matches 1x.
    expect(boardEdgeVelocity(12, width, LIST_ZOOM)).toBeCloseTo(left / LIST_ZOOM, 6);
  });

  test("advanceScroll, maxBoardScroll, and targetBoardScroll stay bounded", () => {
    const maxS = maxBoardScroll(5, step, width);
    expect(maxS).toBe(2 * BOARD.side + 5 * listWidth + 4 * BOARD.gap - width);
    expect(maxBoardScroll(5, step, width, 2000)).toBe(2000 - width);
    expect(maxBoardScroll(0, step, 0)).toBe(0);

    expect(advanceScroll(100, 300, 20, maxS)).toBeCloseTo(106, 6);
    // dt capped at 50ms.
    expect(advanceScroll(100, 300, 200, maxS)).toBeCloseTo(115, 6);
    // Clamped to [0, maxS].
    expect(advanceScroll(10, -500, 50, maxS)).toBe(0);
    expect(advanceScroll(maxS - 2, 500, 50, maxS)).toBe(maxS);
    expect(advanceScroll(Number.NaN, 100, 16, maxS)).toBe(0);

    expect(targetBoardScroll(0, step, maxS)).toBe(0);
    expect(targetBoardScroll(2, step, maxS)).toBe(2 * step);
    expect(targetBoardScroll(10, step, maxS)).toBe(maxS);
    expect(targetBoardScroll(-1, step, maxS)).toBe(0);
  });
});

describe("board drag structural invariants", () => {
  const planBoard = readFileSync(new URL("../../src/features/portal/PlanBoard.tsx", import.meta.url), "utf8");
  const boardDrag = readFileSync(new URL("../../src/features/portal/BoardDrag.tsx", import.meta.url), "utf8");
  const stageBoard = readFileSync(new URL("../../src/features/portal/StageBoard.tsx", import.meta.url), "utf8");

  test("PlanBoard keeps DragListHead ancestors visible, interactive, and memoized", () => {
    expect(planBoard).not.toContain("styles.hidden");
    expect(planBoard).not.toContain("scrollEnabled={!held}");
    expect(planBoard).toContain("const ListColumn = memo(function ListColumn");
    expect(planBoard).toContain("useBoardZoomStyle");
    expect(planBoard).toContain("useListHoleStyles");
  });

  test("BoardDrag splits HeldCtx from Ctx and avoids blurred boxShadow on DragOverlay", () => {
    expect(boardDrag).not.toMatch(/\bboxShadow\s*:/);
    expect(boardDrag).toContain("HeldCtx");
    expect(boardDrag).toContain("export function useBoardZoomStyle");
    expect(boardDrag).toContain("export function useListHoleStyles");
  });

  test("a drop ends with its own flight, never with an axis that had nowhere to go", () => {
    // Reanimated ends at once an animation already at its target: a list let go with the finger level kept `oy`, and
    // the drop was over before it flew.
    const end = boardDrag.slice(
      boardDrag.indexOf("const endDrag = useCallback("),
      boardDrag.indexOf("const cancelHeld"),
    );
    expect(end).toMatch(
      /flight\.value = 0;\s*flight\.value = withTiming\(1, \{ duration \}, \(\) => \{\s*scheduleOnRN\(onDrop,/,
    );
    expect(end.match(/scheduleOnRN\(onDrop,/g)).toHaveLength(1);
    expect(boardDrag).toContain("cancelAnimation(flight);");
  });

  test("a list dropped on the trash leaves as it is, never back at full size for a frame", () => {
    expect(boardDrag).toContain("if (trash) overlayShown.value = 0;");
  });

  test("StageBoard stays compatible without scrollEnabled mutations or shadow prop", () => {
    expect(stageBoard).not.toContain("scrollEnabled={!held}");
    expect(stageBoard).not.toContain("GHOST_SHADOW");
    expect(stageBoard).toContain("<DragOverlay rim=");
  });
});

test("d248c04da3: overview and normal scale pick the same slot at the center of every list", () => {
  forAll(tuple(int(280, 1600), int(1, 40), int(0, 2000)), ([width, count, scroll]) => {
    const step = boardStep(width);
    const ids = Array.from({ length: count }, (_, i) => String(i));
    for (let i = 0; i < count; i++) {
      const x = BOARD.side + i * step + boardListWidth(width) / 2 - scroll;
      const projected = width / 2 + (x - width / 2) * LIST_ZOOM;
      const slot = listSlotAt(scroll, projected, step, count, LIST_ZOOM, width);
      expect(slot).toBe(i);
      expect(slot).toBe(listSlotAt(scroll, x, step, count));
      const order = orderAfterDrop(ids, "0", slot);
      expect(order[i]).toBe("0");
      expect(order.filter((x) => x !== "0")).toEqual(ids.slice(1));
    }
  });
});
