import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();

import { selectionRect } from "../src/selection-rect";

describe("selectionRect caching across scrolls", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  test("reuses cached relative offsets on scroll and invalidates on selection or layout change", () => {
    const realCreateElement = document.createElement.bind(document);
    const ta = realCreateElement("textarea");
    ta.value = "hello world from composer";
    document.body.append(ta);

    let boxTop = 100;
    let scrollTop = 0;
    let width = 300;
    let scrollHeight = 80;
    Object.defineProperties(ta, {
      clientWidth: { get: () => width, configurable: true },
      clientLeft: { get: () => 1, configurable: true },
      clientTop: { get: () => 1, configurable: true },
      scrollLeft: { get: () => 0, configurable: true },
      scrollTop: { get: () => scrollTop, configurable: true },
      scrollHeight: { get: () => scrollHeight, configurable: true },
    });
    ta.getBoundingClientRect = () =>
      ({
        left: 20,
        right: 320,
        top: boxTop,
        bottom: boxTop + 120,
        width: 300,
        height: 120,
        x: 20,
        y: boxTop,
        toJSON: () => ({}),
      }) as DOMRect;

    let mirrorCreations = 0;
    document.createElement = ((tag: string, opts?: ElementCreationOptions) => {
      const el = realCreateElement(tag, opts);
      if (tag === "div") mirrorCreations++;
      if (tag === "span") {
        el.getClientRects = () =>
          [
            {
              left: 60,
              right: 110,
              top: boxTop + 1 - scrollTop + 12,
              bottom: boxTop + 1 - scrollTop + 30,
              width: 50,
              height: 18,
              x: 60,
              y: boxTop + 1 - scrollTop + 12,
              toJSON: () => ({}),
            } as DOMRect,
          ] as unknown as DOMRectList;
      }
      return el;
    }) as typeof document.createElement;

    try {
      const first = selectionRect(ta, 6, 11);
      expect(mirrorCreations).toBe(1);
      expect(first).toEqual({ left: 60, right: 110, top: 113, bottom: 131 });

      // Scrolling the textarea or moving its viewport box hits cache without cloning the mirror div.
      scrollTop = 10;
      boxTop = 140;
      const scrolled = selectionRect(ta, 6, 11);
      expect(mirrorCreations).toBe(1);
      expect(scrolled).toEqual({ left: 60, right: 110, top: 143, bottom: 161 });

      // Changing selection invalidates cache.
      selectionRect(ta, 0, 5);
      expect(mirrorCreations).toBe(2);

      // Changing width or scrollHeight invalidates cache.
      width = 240;
      selectionRect(ta, 0, 5);
      expect(mirrorCreations).toBe(3);

      scrollHeight = 100;
      selectionRect(ta, 0, 5);
      expect(mirrorCreations).toBe(4);
    } finally {
      document.createElement = realCreateElement;
    }
  });
});
