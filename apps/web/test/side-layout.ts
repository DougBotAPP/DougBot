/**
 * The lab sidebar's strip of faces and its list given boxes by hand, for tests of what is dragged there (happy-dom
 * lays nothing out): the scroller, the strip's faces on their grid and the list's rows under it, read from the page as
 * it is when a box is asked for, each moved by the element's own `translate3d` as a browser would have it. The numbers
 * are lab.css's (`.lab-side__pins`, `.lab-side__row`).
 */
export const SIDE = {
  left: 0,
  top: 60,
  width: 268,
  height: 640,
  /** Where the strip starts, under the Doug. */
  stripTop: 120,
  pad: 12,
  padTop: 8,
  padFoot: 4,
  face: 44,
  cols: 5,
  stepX: 50,
  stepY: 56,
  rowGap: 12,
  /** The hairline under the strip, with its margins. */
  sep: 9,
  row: 60,
  listGap: 2,
} as const;

const rect = (left: number, top: number, width: number, height: number) =>
  ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top }) as DOMRect;

/** An element's own move, as `side-drag.ts` and lab.css write it. */
const moved = (el: Element) => {
  const m = /translate3d\(\s*(-?[\d.]+)px,\s*(-?[\d.]+)px/.exec((el as HTMLElement).style?.transform ?? "");
  return m ? { x: Number(m[1]), y: Number(m[2]) } : { x: 0, y: 0 };
};

const faces = (strip: Element) => [...strip.children].filter((el) => el.matches("li[data-pin-key]"));

/** The strip's height: the hand's while a face is held (`style.height`), else what its faces take. */
function stripHeight(strip: HTMLElement) {
  if (strip.style.height) return Number.parseFloat(strip.style.height);
  const lines = Math.ceil(faces(strip).length / SIDE.cols);
  return lines ? SIDE.padTop + lines * SIDE.stepY - SIDE.rowGap + SIDE.padFoot : 0;
}

function listTop(scroller: Element) {
  const strip = scroller.querySelector<HTMLElement>(".lab-side__pins");
  const height = strip ? stripHeight(strip) : 0;
  return SIDE.stripTop + height + (height ? SIDE.sep : 0);
}

function rowTop(row: Element, scroller: Element) {
  const rows = [...(row.parentElement?.children ?? [])].filter((el) => el.matches("li[data-row-key]"));
  return listTop(scroller) + rows.indexOf(row) * (SIDE.row + SIDE.listGap);
}

/** The box of something of the sidebar's scroller, or null for anything else. */
function sideBox(el: Element): DOMRect | null {
  const scroller = el.closest(".lab-side__scroll");
  if (!scroller) return null;
  const at = moved(el);
  if (el === scroller) return rect(SIDE.left, SIDE.top, SIDE.width, SIDE.height);
  if (el.matches(".lab-side__pins")) return rect(SIDE.left, SIDE.stripTop, SIDE.width, stripHeight(el as HTMLElement));
  if (el.matches("li[data-pin-key]")) {
    const i = faces(el.parentElement as Element).indexOf(el);
    return rect(
      SIDE.pad + (i % SIDE.cols) * SIDE.stepX + at.x,
      SIDE.stripTop + SIDE.padTop + Math.floor(i / SIDE.cols) * SIDE.stepY + at.y,
      SIDE.face,
      SIDE.face,
    );
  }
  if (el.matches("li[data-row-key]")) return rect(SIDE.left, rowTop(el, scroller) + at.y, SIDE.width, SIDE.row);
  const row = el.closest("li[data-row-key]");
  if (row && el.matches(".lab-side__face")) {
    return rect(SIDE.pad + at.x, rowTop(row, scroller) + 8 + at.y, SIDE.face, SIDE.face);
  }
  if (el.matches(".lab-side__list")) {
    const rows = el.querySelectorAll("li[data-row-key]").length;
    return rect(SIDE.left, listTop(scroller), SIDE.width, Math.max(0, rows * (SIDE.row + SIDE.listGap) - SIDE.listGap));
  }
  return null;
}

/** The middle of the strip's place `index`, and of a row's face, on the screen. */
export const placeMiddle = (index: number) => ({
  x: SIDE.pad + (index % SIDE.cols) * SIDE.stepX + SIDE.face / 2,
  y: SIDE.stripTop + SIDE.padTop + Math.floor(index / SIDE.cols) * SIDE.stepY + SIDE.face / 2,
});

/**
 * Lays the sidebar out for as long as the returned function isn't called: every element under `.lab-side__scroll`
 * answers `getBoundingClientRect` with its box here, anything else as before.
 */
export function laySide(): () => void {
  const proto = (document.defaultView as unknown as { Element: typeof Element }).Element.prototype;
  const real = proto.getBoundingClientRect;
  proto.getBoundingClientRect = function (this: Element) {
    return sideBox(this) ?? real.call(this);
  };
  return () => {
    proto.getBoundingClientRect = real;
  };
}

/** A mouse's pointer event as a browser sends one. */
export function pointerEvent(type: string, x: number, y: number, more: PointerEventInit = {}) {
  const win = document.defaultView as unknown as { PointerEvent: typeof PointerEvent };
  return new win.PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: x,
    clientY: y,
    button: 0,
    pointerId: 1,
    pointerType: "mouse",
    ...more,
  });
}
