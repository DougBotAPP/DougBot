import { expect, test } from "bun:test";
import type { PlanCard, PortalBoardCard, PortalPlan } from "@dougbot/client";
import { array, bool, forAll, int, pick, tuple } from "@dougbot/ui/testing/property";
import {
  advanceScroll,
  boardEdgeVelocity,
  cardSlotAt,
  DRAG_GAP,
  LIST_SCALE,
  LIST_ZOOM,
  listCenterX,
  slotTop,
} from "../../src/features/portal/drag";
import { BOARD, boardCards, boardStep, listSlotAt } from "../../src/features/portal/model";

test("the board reads the first matching card or post in each new plan, including duplicate ids", () => {
  const id = pick(["missing", "A", "B", "__proto__", "constructor"]);
  forAll(array(tuple(id, id, bool), { max: 100 }), (values) => {
    const cards = values.map(([id, item, linked], i) => ({
      id,
      item: linked ? item : null,
      postOn: String(i),
      link: `link${i}`,
    })) as PlanCard[];
    for (const ordered of [cards, [...cards].reverse()]) {
      const index = boardCards({ lists: [{ cards: ordered.slice(0, 5) }], unlisted: ordered.slice(5) } as PortalPlan);
      for (const key of ["missing", "A", "B", "__proto__", "constructor", "unknown"]) {
        expect(index.forItem(key)).toBe(ordered.find((c) => c.item === key) ?? null);
        const team = { id: key, stage: "approval", state: "doing", date: "fallback" } as PortalBoardCard;
        const known = ordered.find((c) => c.id === key);
        expect(index.forCard(team)).toEqual({ ...team, postOn: known?.postOn ?? team.date, link: known?.link ?? null });
      }
    }
  });
});

// d248c04da3. Project a point inside the target column into the zoomed viewport, then reconstruct the finger position.
test("dragging from any point of a header selects its projected column and scrolls at the same visual speed", () => {
  forAll(
    tuple(int(300, 1200), int(1, 30), int(0, 5000), int(0, 100), int(1, 99), int(0, 100)),
    ([width, count, scroll, grab, fraction, edge]) => {
      const step = boardStep(width),
        listWidth = step - BOARD.gap;
      const zoom = LIST_ZOOM,
        grabX = (grab * listWidth) / 100;
      for (let i = 0; i < count; i++) {
        const x = BOARD.side - BOARD.gap / 2 + (i + fraction / 100) * step - scroll;
        const center = width / 2 + (x - width / 2) * zoom;
        const finger = center - (listWidth / 2 - grabX) * LIST_SCALE;
        expect(listSlotAt(scroll, listCenterX(finger, grabX, listWidth, LIST_SCALE), step, count, zoom, width)).toBe(i);
      }
      const velocity = boardEdgeVelocity(edge, width, zoom);
      expect(velocity * zoom).toBeCloseTo(boardEdgeVelocity(edge, width), 8);
      expect(advanceScroll(scroll, velocity, 100, 5000)).toBe(advanceScroll(scroll, velocity, 50, 5000));
    },
  );
});

test("slot lookup matches every shown midpoint after a measurement change or a stale lift index", () => {
  forAll(
    tuple(array(int(1, 600), { max: 70 }), int(0, 100), int(-1, 100), int(0, 1000), int(0, 20)),
    ([heights, from, to, lift, padTop]) => {
      let y = padTop;
      const cards = heights.map((height, i) => {
        const h = height / 2,
          card = { id: String(i), x: 8, y, h };
        y += h + DRAG_GAP;
        return card;
      });
      const list = { cards, top: 60, left: 0, height: 400, padTop };
      const held = from % (cards.length + 1),
        id = cards[held]?.id ?? null;
      const H = lift + DRAG_GAP;
      const others = cards.flatMap((c, i) => (i === held ? [] : [{ ...c, y: c.y - (i > held ? H : 0) }]));
      const centers = others.map((c, i) => c.y + (to >= 0 && i >= to ? H : 0) + c.h / 2);
      for (const center of [-1, 0, y, ...centers, ...centers.map((c) => c + 0.125)]) {
        const passed = centers.filter((x) => x < center).length;
        for (const hint of [held, held - 1]) expect(cardSlotAt(cards, id, H, center, to, hint)).toBe(passed);
      }
      const last = others.at(-1);
      for (let i = 0; i <= others.length; i++)
        expect(slotTop(list, id, H, i, held)).toBe(others[i]?.y ?? (last ? last.y + last.h + DRAG_GAP : padTop));
    },
    { maxSize: 70 },
  );
});
