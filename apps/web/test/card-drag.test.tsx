import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import { box, place } from "@dougbot/ui/testing";
import { domWindow, setupDom } from "@dougbot/ui/testing/dom";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { withDropSpot } from "@/lib/card-drag";
import { useGridDrag } from "@/lib/grid-drag";
import { useIssueDrag } from "@/pages/issue-drag";

setupDom();
const device = domWindow().happyDOM.settings.device;
const motion = device.prefersReducedMotion;
beforeAll(() => {
  device.prefersReducedMotion = "reduce";
});
afterAll(() => {
  device.prefersReducedMotion = motion;
});
afterEach(cleanup);

const words = { picked: () => "", moved: () => "", dropped: () => "", canceled: () => "" };
const item = { id: "a", w: 1, h: 1 } as const;

function Board() {
  const d = useIssueDrag({
    groups: [{ id: "g", items: [item] }],
    layout: "board",
    words,
    onDrop: () => ({ changed: false }),
  });
  return (
    <div className="page issues">
      <div className="issues__main">
        <div ref={d.root} className="issues-body">
          <div className="issues-boardframe page-split">
            <div className="issues-boardwrap">
              <div className="issues-board">
                <section className="issues-col">
                  <div className="issues-col__cards" data-drop="g">
                    <div className="issues-col__slot" data-slot="a">
                      <div data-card="" {...d.card(item, "g")}>
                        task
                      </div>
                    </div>
                  </div>
                </section>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function Grid() {
  const d = useGridDrag({ items: [item], enabled: true, words, onDrop: () => false });
  return (
    <div ref={d.root}>
      <div data-slot="a" {...d.cell(item)}>
        <div data-card="">
          <button type="button" {...d.grip(item)}>
            widget
          </button>
        </div>
      </div>
    </div>
  );
}

function lift(target: HTMLElement, pointerType = "mouse") {
  fireEvent.pointerDown(target, { button: 0, pointerType, clientX: 0, clientY: 0 });
  fireEvent.pointerMove(document, { clientX: 3, clientY: 4 });
  expect(document.querySelector(".issue-ghost, .wb-ghost")).toBeNull();
  fireEvent.pointerMove(document, { clientX: 4, clientY: 4 });
}

test("70aa075982: only the first click after a drag can be consumed, and Undo outside always works", () => {
  for (const board of [true, false]) {
    const view = render(
      <>
        {board ? <Board /> : <Grid />}
        <button type="button">Undo</button>
      </>,
    );
    const card = view.getByText(board ? "task" : "widget");
    const undo = view.getByText("Undo");
    for (const first of [undo, card]) {
      lift(card);
      fireEvent.pointerUp(document);
      expect(fireEvent.click(first)).toBe(first === undo);
      expect(fireEvent.click(card)).toBe(true);
    }
    view.unmount();
  }
});

test("161998067d: every short column keeps its middle third still while a card is over it", () => {
  let tick: FrameRequestCallback = () => {};
  const frames = spyOn(globalThis, "requestAnimationFrame").mockImplementation((f) => {
    tick = f;
    return 1;
  });
  try {
    const view = render(<Board />);
    const list = view.container.querySelector(".issues-col__cards") as HTMLElement;
    Object.defineProperty(list, "scrollHeight", { value: 1000 });
    lift(view.getByText("task"));
    for (let height = 30; height <= 180; height += 15) {
      place(list, box(0, 0, 100, height));
      for (const y of [height / 3, height / 2, (2 * height) / 3, height - 1]) {
        list.scrollTop = 100;
        fireEvent.pointerMove(document, { clientX: 50, clientY: y });
        tick(0);
        expect(list.scrollTop).toBe(y === height - 1 ? 112 : 100);
      }
    }
  } finally {
    frames.mockRestore();
  }
});

test("eaab3ac105 and 1ddaf33b24: a touch on the grip lifts directly, a swipe on a task does not", () => {
  const view = render(
    <>
      <Board />
      <Grid />
    </>,
  );
  lift(view.getByText("task"), "touch");
  fireEvent.pointerMove(document, { clientX: 9, clientY: 0 });
  expect(document.querySelector(".issue-ghost")).toBeNull();
  expect(fireEvent.contextMenu(document)).toBe(true);
  lift(view.getByText("widget"), "touch");
  expect(document.querySelector(".wb-ghost")).toBeTruthy();
  view.unmount();
  expect(document.querySelector(".wb-ghost")).toBeNull();
});

test("a689a49523: only the source copy hides, and the spot counts visible cards in the destination", () => {
  for (let size = 0; size <= 10; size++) {
    const ids = Array.from({ length: size }, (_, i) => i);
    for (let from = -1; from < size; from++) {
      const cards = ids.map((id) => (id === from ? "hidden" : id));
      for (const index of [null, ...ids, size, size + 1]) {
        const entries = withDropSpot<number, number | string>(
          ids,
          (id) => id === from,
          (id, state) => state ?? id,
          "spot",
          index,
        );
        expect(entries.filter((e) => e !== "spot")).toEqual(cards);
        const visible: (string | number)[] = ids.filter((id) => id !== from);
        if (index !== null) visible.splice(index, 0, "spot");
        expect(entries.filter((e) => e !== "hidden")).toEqual(visible);
      }
    }
  }
});

test("vertical keyboard movement visits the grid a bounded number of times, independent of its length", () => {
  for (const size of [4, 40, 120]) {
    const items = Array.from({ length: size }, (_, i) => ({ ...item, id: String(i) }));
    const moves: string[][] = [];
    function Cards() {
      const d = useGridDrag({
        items,
        enabled: true,
        words,
        onDrop: (move) => {
          moves.push(move.order);
          return true;
        },
      });
      return (
        <div ref={d.root}>
          {d.entries.map(
            (e) =>
              e.kind === "item" && (
                <div key={e.item.id} data-slot={e.item.id} {...d.cell(e.item)}>
                  <button type="button" {...d.grip(e.item)}>
                    {e.item.id}
                  </button>
                </div>
              ),
          )}
        </div>
      );
    }
    const v = render(<Cards />);
    const grid = v.container.firstElementChild as HTMLElement;
    Array.from(grid.children).forEach((el, i) => {
      place(el as HTMLElement, box(100 * (i % 2), 100 * Math.floor(i / 2), 90, 90));
    });
    const grip = v.getByText("0");
    const scans = spyOn(grid, "querySelectorAll");
    try {
      fireEvent.keyDown(grip, { key: "ArrowDown" });
      expect(moves).toEqual([["1", "2", "0", ...items.slice(3).map((x) => x.id)]]);
      expect(scans.mock.calls.length).toBeLessThanOrEqual(6);
    } finally {
      scans.mockRestore();
      v.unmount();
    }
  }
});
