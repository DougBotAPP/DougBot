import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { domWindow, setupDom } from "@dougbot/ui/testing/dom";

setupDom();

const device = domWindow().happyDOM.settings.device;
const motion = device.prefersReducedMotion;
beforeAll(() => {
  device.prefersReducedMotion = "no-preference";
});
afterAll(() => {
  device.prefersReducedMotion = motion;
});

import {
  attachPartDrag,
  carryAt,
  type PartDrag,
  type PartDragOptions,
  partAt,
  placeAt,
} from "@/components/lab/part-drag";
import { pointerEvent } from "./side-layout";

/*
 * A conversation moved to another part of the list by hand (docs/adr/doug-0045-simple-mode.md, addendum 2026-12-18,
 * "moved by hand"): the controller by itself, on a list laid out by hand (happy-dom lays nothing out).
 */

describe("where a held row is", () => {
  const boxes = [
    { top: 0, bottom: 100 },
    { top: 104, bottom: 204 },
    { top: 240, bottom: 300 },
  ];
  test("the part the pointer is in, else the nearest close by, else none", () => {
    expect(partAt(boxes, 50)).toBe(0);
    expect(partAt(boxes, 150)).toBe(1);
    // Between two parts: the nearer one, if it is close.
    expect(partAt(boxes, 101)).toBe(0);
    expect(partAt(boxes, 230)).toBe(2);
    expect(partAt(boxes, 222)).toBe(-1);
    expect(partAt(boxes, 400)).toBe(-1);
    expect(partAt([], 10)).toBe(-1);
  });

  test("its place among a part's rows: before the first whose middle is under the pointer", () => {
    const rows = [
      { top: 0, bottom: 60 },
      { top: 60, bottom: 120 },
    ];
    expect(placeAt(rows, 10)).toBe(0);
    expect(placeAt(rows, 40)).toBe(1);
    expect(placeAt(rows, 100)).toBe(2);
    expect(placeAt([], 100)).toBe(0);
  });
});

const ROW = 60;
const HEAD = 40;

/** A scroller with parts of rows, each laid out under the one before, a row moved by its own `translate3d`. */
function list(parts: { id: string; keys: string[]; open?: boolean }[]) {
  const scroller = document.createElement("div");
  scroller.className = "lab-side__scroll";
  for (const p of parts) {
    const section = document.createElement("section");
    section.dataset.part = p.id;
    if (p.open !== false) section.dataset.open = "";
    const head = document.createElement("button");
    head.className = "lab-side__part-toggle";
    section.append(head);
    const ul = document.createElement("ul");
    for (const key of p.keys) {
      const li = document.createElement("li");
      li.dataset.rowKey = key;
      const link = document.createElement("a");
      link.className = "lab-side__row";
      const more = document.createElement("button");
      more.className = "lab-side__row-more";
      li.append(link, more);
      ul.append(li);
    }
    section.append(ul);
    scroller.append(section);
  }
  document.body.append(scroller);
  const lay = () => {
    const boxes = new Map<Element, { top: number; bottom: number }>();
    boxes.set(scroller, { top: 0, bottom: 1000 });
    let y = 0;
    for (const section of scroller.querySelectorAll<HTMLElement>("section")) {
      const top = y;
      y += HEAD;
      if (section.dataset.open !== undefined)
        for (const li of section.querySelectorAll<HTMLElement>("li")) {
          const m = /translate3d\(0, (-?[\d.]+)px/.exec(li.style.transform);
          const at = m ? Number(m[1]) : 0;
          boxes.set(li, { top: y + at, bottom: y + ROW + at });
          y += ROW;
        }
      boxes.set(section, { top, bottom: y });
      y += 4;
    }
    return boxes;
  };
  const win = document.defaultView as unknown as typeof globalThis;
  const spy = spyOn(win.Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const box = lay().get(this) ?? { top: 0, bottom: 0 };
    return { left: 0, right: 268, width: 268, height: box.bottom - box.top, x: 0, y: box.top, ...box } as DOMRect;
  });
  const row = (key: string) => scroller.querySelector(`li[data-row-key="${key}"]`) as HTMLElement;
  const section = (id: string) => scroller.querySelector(`section[data-part="${id}"]`) as HTMLElement;
  return { scroller, row, section, restore: () => spy.mockRestore() };
}

let detach: (() => void) | null = null;
afterEach(() => {
  detach?.();
  detach = null;
  document.body.innerHTML = "";
});

function setup(options: Partial<PartDragOptions> = {}) {
  // Fixadas: a, b · Clientes: c · Outras: d, e (a closed part takes a row on its title).
  const l = list([
    { id: "lab:pinned", keys: ["a", "b"] },
    { id: "lab:folder:f1", keys: ["c"] },
    { id: "lab:rest", keys: ["d", "e"] },
  ]);
  const drops: [string, string, number][] = [];
  const holds: boolean[] = [];
  const opts: PartDragOptions = {
    accepts: (key, part) => part === "lab:pinned" || !l.row(key).closest(`section[data-part="${part}"]`),
    ordered: (part) => part === "lab:pinned",
    onDrop: (key, part, index) => drops.push([key, part, index]),
    onHold: (on) => holds.push(on),
    ...options,
  };
  const drag: PartDrag = attachPartDrag(l.scroller, () => opts);
  const win = document.defaultView as unknown as Window & typeof globalThis;
  let rafId = 0;
  const rafQueue = new Map<number, FrameRequestCallback>();
  const origRaf = win.requestAnimationFrame;
  const origCancel = win.cancelAnimationFrame;
  win.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    rafQueue.set(++rafId, cb);
    return rafId;
  }) as typeof origRaf;
  win.cancelAnimationFrame = ((id: number) => {
    rafQueue.delete(id);
  }) as typeof origCancel;
  const flushFrame = () => {
    const due = [...rafQueue.values()];
    rafQueue.clear();
    for (const cb of due) cb(performance.now());
  };
  detach = () => {
    drag.detach();
    win.requestAnimationFrame = origRaf;
    win.cancelAnimationFrame = origCancel;
    l.restore();
  };
  // Rows' middles: a 70, b 130 · c 234 · d 338, e 398; the parts 0–160, 164–264, 268–428.
  const press = (key: string, y: number, more: PointerEventInit = {}) =>
    l
      .row(key)
      .querySelector(".lab-side__row")
      ?.dispatchEvent(pointerEvent("pointerdown", 20, y, more));
  const moveTo = (y: number) => {
    document.dispatchEvent(pointerEvent("pointermove", 20, y));
    flushFrame();
  };
  const release = (y: number) => document.dispatchEvent(pointerEvent("pointerup", 20, y));
  return { ...l, drops, holds, press, moveTo, release, flushFrame };
}

describe("a row moved to another part", () => {
  test("a press that hardly moves is a click: nothing held", () => {
    const s = setup();
    s.press("d", 338);
    s.moveTo(341);
    expect(s.row("d").dataset.moving).toBeUndefined();
    s.release(341);
    expect(s.drops).toEqual([]);
    expect(s.holds).toEqual([]);
  });

  test("held, the row follows the pointer and the part under it that takes it says so; let go, it goes there", () => {
    const s = setup();
    s.press("d", 338);
    s.moveTo(300);
    expect(s.row("d").dataset.moving).toBe("");
    expect(document.body.classList.contains("lab-side-dragging")).toBe(true);
    expect(s.holds).toEqual([true]);
    // Over its own part: nowhere to go.
    expect(s.section("lab:rest").dataset.drop).toBeUndefined();
    s.moveTo(214);
    expect(s.row("d").style.transform).toBe("translate3d(0, -124px, 0)");
    expect(s.section("lab:folder:f1").dataset.drop).toBe("");
    // A category's rows are in no order of the hand: no line.
    expect(s.section("lab:folder:f1").style.getPropertyValue("--drop-line")).toBe("");
    s.release(214);
    expect(s.drops).toEqual([["d", "lab:folder:f1", 0]]);
    // Everything as it was, for the list to show the change.
    expect(s.row("d").dataset.moving).toBeUndefined();
    expect(s.row("d").style.transform).toBe("");
    expect(s.section("lab:folder:f1").dataset.drop).toBeUndefined();
    expect(document.body.classList.contains("lab-side-dragging")).toBe(false);
    expect(s.holds).toEqual([true, false]);
  });

  test("among Fixadas a line says where it lands, between two rows or under the last", () => {
    const s = setup();
    s.press("c", 234);
    s.moveTo(110);
    const pinned = s.section("lab:pinned");
    expect(pinned.dataset.drop).toBe("line");
    // Over b's top half: before b, at b's top (100 from the part's top at 0).
    expect(pinned.style.getPropertyValue("--drop-line")).toBe("100px");
    s.moveTo(150);
    expect(pinned.style.getPropertyValue("--drop-line")).toBe("160px");
    s.release(150);
    expect(s.drops).toEqual([["c", "lab:pinned", 2]]);
    expect(pinned.style.getPropertyValue("--drop-line")).toBe("");
  });

  test("a pinned row moved among Fixadas counts its place without itself", () => {
    const s = setup();
    s.press("a", 70);
    s.moveTo(140);
    s.release(140);
    expect(s.drops).toEqual([["a", "lab:pinned", 1]]);
  });

  test("a part that doesn't take it shows nothing, and letting go there puts it back", () => {
    const s = setup({ accepts: (_key, part) => part === "lab:pinned" });
    s.press("d", 338);
    s.moveTo(214);
    expect(s.section("lab:folder:f1").dataset.drop).toBeUndefined();
    s.release(214);
    expect(s.drops).toEqual([]);
    expect(s.row("d").dataset.moving).toBeUndefined();
  });

  test("Esc puts it back, and the release that follows is no click", () => {
    const s = setup();
    let clicks = 0;
    s.row("d").addEventListener("click", () => clicks++);
    s.press("d", 338);
    s.moveTo(214);
    document.dispatchEvent(
      new (document.defaultView as unknown as typeof globalThis).KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
      }),
    );
    expect(s.row("d").dataset.moving).toBeUndefined();
    s.release(214);
    s.row("d").dispatchEvent(
      new (document.defaultView as unknown as typeof globalThis).MouseEvent("click", { bubbles: true }),
    );
    expect(clicks).toBe(0);
    expect(s.drops).toEqual([]);
  });

  test("the click that ends a drag doesn't open the row", () => {
    const s = setup();
    let clicks = 0;
    s.row("d").addEventListener("click", () => clicks++);
    s.press("d", 338);
    s.moveTo(214);
    s.release(214);
    s.row("d").dispatchEvent(
      new (document.defaultView as unknown as typeof globalThis).MouseEvent("click", { bubbles: true }),
    );
    expect(clicks).toBe(0);
  });

  test("a finger, a button other than the first and the row's … take nothing", () => {
    const s = setup();
    s.press("d", 338, { pointerType: "touch" });
    s.moveTo(214);
    s.press("d", 338, { button: 2 });
    s.moveTo(214);
    s.row("d")
      .querySelector(".lab-side__row-more")
      ?.dispatchEvent(pointerEvent("pointerdown", 250, 338));
    s.moveTo(214);
    s.release(214);
    expect(s.row("d").dataset.moving).toBeUndefined();
    expect(s.drops).toEqual([]);
  });

  test("a closed part takes a row on its title", () => {
    const s = setup();
    delete s.section("lab:folder:f1").dataset.open;
    // Closed, Clientes is its title alone (164–204) and Outras starts at 208: d's middle 278.
    s.press("d", 278);
    s.moveTo(180);
    expect(s.section("lab:folder:f1").dataset.drop).toBe("");
    s.release(180);
    expect(s.drops).toEqual([["d", "lab:folder:f1", 0]]);
  });

  test("detached, a press takes nothing", () => {
    const s = setup();
    detach?.();
    detach = null;
    s.press("d", 338);
    s.moveTo(214);
    expect(s.row("d").dataset.moving).toBeUndefined();
  });
});

describe("a category moved among the others", () => {
  // A long one (0-700) over two short ones (708-908, 916-1016).
  const boxes = [
    { top: 0, bottom: 700 },
    { top: 708, bottom: 908 },
    { top: 916, bottom: 1016 },
  ];
  test("it passes another once its leading edge is past that one's middle, and never leaves the parts", () => {
    expect(carryAt(boxes, 0, 50)).toEqual({ by: 50, index: 0, land: 0 });
    // Its foot past the middle of the next one: a long part need not go all its length.
    expect(carryAt(boxes, 0, 110)).toEqual({ by: 110, index: 1, land: 208 });
    expect(carryAt(boxes, 0, 5000)).toEqual({ by: 316, index: 2, land: 316 });
    expect(carryAt(boxes, 1, -300)).toEqual({ by: -300, index: 1, land: 0 });
    expect(carryAt(boxes, 1, -400)).toEqual({ by: -400, index: 0, land: -708 });
    expect(carryAt(boxes, 2, -5000)).toEqual({ by: -916, index: 0, land: -916 });
  });

  /** The parts' own places on the page (`offsetTop`), which no transform moves: each 100 high, 8 apart. */
  function ordering(options: Partial<PartDragOptions> = {}) {
    const orders: [string, number][] = [];
    const s = setup({ onOrder: (part, index) => orders.push([part, index]), ...options });
    const sections = () => [...s.scroller.querySelectorAll<HTMLElement>("section")];
    for (const id of ["lab:pinned", "lab:folder:f1"]) s.section(id).dataset.order = "";
    for (const el of sections()) {
      Object.defineProperty(el, "offsetTop", { get: () => sections().indexOf(el) * 108 });
      Object.defineProperty(el, "offsetHeight", { get: () => 100 });
    }
    const title = (id: string) => s.section(id).querySelector(".lab-side__part-toggle") as HTMLElement;
    const pressTitle = (id: string, y: number, more: PointerEventInit = {}) =>
      title(id).dispatchEvent(pointerEvent("pointerdown", 20, y, more));
    return { ...s, orders, title, pressTitle };
  }
  const landed = () => new Promise((done) => setTimeout(done, 420));

  test("its title takes the whole part, the others make room, and let go it lands before the list is told", async () => {
    const s = ordering();
    const f1 = s.section("lab:folder:f1");
    s.pressTitle("lab:folder:f1", 120);
    s.moveTo(118);
    expect(f1.dataset.carried).toBeUndefined();
    s.moveTo(40);
    expect(f1.dataset.carried).toBe("");
    expect(f1.style.transform).toBe("translate3d(0, -80px, 0)");
    expect(s.section("lab:pinned").style.transform).toBe("translate3d(0, 108px, 0)");
    expect(s.scroller.style.getPropertyValue("--order-top")).toBe("0px");
    // No row is held: nothing hidden comes to take it.
    expect(s.holds).toEqual([]);
    s.release(40);
    expect(f1.dataset.carried).toBe("landing");
    expect(f1.style.transform).toBe("translate3d(0, -108px, 0)");
    expect(s.orders).toEqual([]);
    await landed();
    expect(s.orders).toEqual([["lab:folder:f1", 0]]);
    expect(s.drops).toEqual([]);
  });

  test("a click is still a click, and one let go where it was glides back and changes nothing", async () => {
    const s = ordering();
    let clicks = 0;
    s.title("lab:folder:f1").addEventListener("click", () => clicks++);
    s.pressTitle("lab:folder:f1", 120);
    s.release(121);
    s.title("lab:folder:f1").click();
    expect(clicks).toBe(1);
    s.pressTitle("lab:folder:f1", 120);
    s.moveTo(110);
    s.release(110);
    s.title("lab:folder:f1").click();
    expect(clicks).toBe(1);
    expect(s.section("lab:folder:f1").dataset.carried).toBe("landing");
    await landed();
    expect(s.section("lab:folder:f1").style.transform).toBe("");
    expect(s.orders).toEqual([]);
  });

  test("Esc puts every part back", () => {
    const s = ordering();
    s.pressTitle("lab:folder:f1", 120);
    s.moveTo(40);
    const { KeyboardEvent } = document.defaultView as unknown as typeof globalThis;
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    for (const id of ["lab:folder:f1", "lab:pinned"]) expect(s.section(id).style.transform).toBe("");
    s.release(40);
    expect(s.orders).toEqual([]);
  });

  test("a part that doesn't move and a finger take nothing; with the strip shown a title moves and a row doesn't", () => {
    const s = ordering({ rows: () => false });
    s.pressTitle("lab:rest", 280);
    s.moveTo(40);
    s.pressTitle("lab:folder:f1", 120, { pointerType: "touch" });
    s.moveTo(40);
    s.press("d", 338);
    s.moveTo(40);
    expect(document.body.classList.contains("lab-side-dragging")).toBe(false);
    s.pressTitle("lab:folder:f1", 120);
    s.moveTo(40);
    expect(s.section("lab:folder:f1").dataset.carried).toBe("");
  });

  test("the list closed while a part lands keeps its place", () => {
    const s = ordering();
    s.pressTitle("lab:folder:f1", 120);
    s.moveTo(40);
    s.release(40);
    detach?.();
    detach = null;
    expect(s.orders).toEqual([["lab:folder:f1", 0]]);
    expect(s.section("lab:folder:f1").style.transform).toBe("");
  });
});
