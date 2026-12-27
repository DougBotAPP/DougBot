import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();

import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { useRef } from "react";
import { FoldRow, useDragScroll } from "../src";

afterEach(cleanup);

function detached() {
  return document.createElement("div");
}

describe("FoldRow lazy child mounting", () => {
  test("with lazy=true, does not mount children while closed, mounts on first open, and keeps them mounted after close", async () => {
    let childRenders = 0;
    function HeavyBody() {
      childRenders += 1;
      return <span data-testid="heavy">Loaded details</span>;
    }

    const container = detached();
    const view = render(
      <FoldRow title="Gmail" lazy>
        <HeavyBody />
      </FoldRow>,
      { container },
    );

    expect(childRenders).toBe(0);
    expect(container.querySelector('[data-testid="heavy"]')).toBeNull();

    const head = within(container).getByRole("button", { name: "Gmail" });
    await act(async () => fireEvent.click(head));
    expect(childRenders).toBe(1);
    expect(container.querySelector('[data-testid="heavy"]')?.textContent).toBe("Loaded details");

    // Closing keeps children mounted (under inert/aria-hidden) so the CSS grid-template-rows collapse stays smooth.
    await act(async () => fireEvent.click(head));
    expect(container.querySelector('[data-testid="heavy"]')).not.toBeNull();
    expect(container.querySelector(".ac-foldrow__fold")?.getAttribute("aria-hidden")).toBe("true");
    view.unmount();
  });

  test("with lazy=true and controlled open, latches on first open; default lazy=false keeps closed DOM compatible", () => {
    let lazyRenders = 0;
    function LazyBody() {
      lazyRenders += 1;
      return <span>Details</span>;
    }

    const container = detached();
    const view = render(
      <FoldRow title="Slack" open={false} lazy>
        <LazyBody />
      </FoldRow>,
      { container },
    );
    expect(lazyRenders).toBe(0);

    view.rerender(
      <FoldRow title="Slack" open={true} lazy>
        <LazyBody />
      </FoldRow>,
    );
    expect(lazyRenders).toBe(1);
    view.unmount();

    const eagerContainer = detached();
    const eagerView = render(
      <FoldRow title="Default">
        <span data-testid="eager">Always present under inert</span>
      </FoldRow>,
      { container: eagerContainer },
    );
    expect(eagerContainer.querySelector('[data-testid="eager"]')?.textContent).toBe("Always present under inert");
    eagerView.unmount();
  });
});

describe("useDragScroll layout hygiene & cleanup", () => {
  function Board() {
    const ref = useRef<HTMLDivElement>(null);
    useDragScroll(ref, ".wrap, .col");
    return (
      <div ref={ref} className="wrap" data-testid="wrap">
        <div className="col" data-testid="col">
          <span>Column</span>
        </div>
      </div>
    );
  }

  const mouse = { pointerType: "mouse", pointerId: 1, button: 0 };

  test("glide RAF performs zero scrollLeft reads inside glide frames and clamps to maxScroll", () => {
    const media = spyOn(window, "matchMedia").mockImplementation(
      (q: string) => ({ matches: false, media: q }) as MediaQueryList,
    );
    const rafQueue: FrameRequestCallback[] = [];
    const origRaf = globalThis.requestAnimationFrame;
    const origCancel = globalThis.cancelAnimationFrame;
    let nextRafId = 1;
    globalThis.requestAnimationFrame = (cb) => {
      rafQueue.push(cb);
      return nextRafId++;
    };
    globalThis.cancelAnimationFrame = () => {};

    try {
      const container = detached();
      const view = render(<Board />, { container });
      const wrap = view.getByTestId("wrap");
      Object.defineProperty(wrap, "scrollWidth", { value: 2000, configurable: true });
      Object.defineProperty(wrap, "clientWidth", { value: 800, configurable: true });

      let scrollPos = 300;
      let scrollReads = 0;
      let scrollWrites = 0;
      Object.defineProperty(wrap, "scrollLeft", {
        configurable: true,
        get() {
          scrollReads += 1;
          return scrollPos;
        },
        set(v: number) {
          scrollWrites += 1;
          scrollPos = Math.max(0, Math.min(1200, v));
        },
      });

      const now0 = performance.now();
      fireEvent.pointerDown(view.getByTestId("col"), { ...mouse, clientX: 600 });
      const m1 = new PointerEvent("pointermove", { ...mouse, clientX: 520, bubbles: true });
      Object.defineProperty(m1, "timeStamp", { value: now0 });
      document.dispatchEvent(m1);
      const m2 = new PointerEvent("pointermove", { ...mouse, clientX: 400, bubbles: true });
      Object.defineProperty(m2, "timeStamp", { value: now0 + 16 });
      document.dispatchEvent(m2);
      const up = new PointerEvent("pointerup", { ...mouse, clientX: 400, bubbles: true });
      Object.defineProperty(up, "timeStamp", { value: now0 + 20 });
      document.dispatchEvent(up);

      // Reset counters before stepping glide RAF callbacks.
      scrollReads = 0;
      scrollWrites = 0;
      let t = performance.now() + 16;
      for (let i = 0; i < 5 && rafQueue.length > 0; i++) {
        const cb = rafQueue.shift()!;
        cb(t);
        t += 16;
      }

      expect(scrollWrites).toBeGreaterThan(0);
      expect(scrollReads).toBe(0);
      expect(scrollPos).toBeGreaterThan(500);
      expect(scrollPos).toBeLessThanOrEqual(1200);
      view.unmount();
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancel;
      media.mockRestore();
    }
  });

  test("unmounting mid-drag removes document pointer listeners and resets cursor", () => {
    const container = detached();
    const view = render(<Board />, { container });
    const wrap = view.getByTestId("wrap");
    Object.defineProperty(wrap, "scrollWidth", { value: 2000, configurable: true });
    Object.defineProperty(wrap, "clientWidth", { value: 800, configurable: true });
    wrap.scrollLeft = 200;

    fireEvent.pointerDown(view.getByTestId("col"), { ...mouse, clientX: 500 });
    fireEvent.pointerMove(document, { ...mouse, clientX: 450 });
    expect(wrap.style.cursor).toBe("grabbing");
    expect(wrap.scrollLeft).toBe(250);

    // Unmount mid-drag without pointerup.
    view.unmount();
    expect(wrap.style.cursor).toBe("");

    // Subsequent pointermove on document must not mutate scrollLeft.
    fireEvent.pointerMove(document, { ...mouse, clientX: 100 });
    expect(wrap.scrollLeft).toBe(250);
  });

  test("coalesces multiple same-frame pointermove writes via RAF and flushes final position on pointerup", () => {
    const rafQueue: FrameRequestCallback[] = [];
    const origRaf = globalThis.requestAnimationFrame;
    const origCancel = globalThis.cancelAnimationFrame;
    let nextId = 1;
    globalThis.requestAnimationFrame = (cb) => {
      rafQueue.push(cb);
      return nextId++;
    };
    globalThis.cancelAnimationFrame = () => {};

    try {
      const container = detached();
      const view = render(<Board />, { container });
      const wrap = view.getByTestId("wrap");
      Object.defineProperty(wrap, "scrollWidth", { value: 2000, configurable: true });
      Object.defineProperty(wrap, "clientWidth", { value: 800, configurable: true });
      let pos = 300;
      let writes = 0;
      Object.defineProperty(wrap, "scrollLeft", {
        configurable: true,
        get: () => pos,
        set: (v: number) => {
          writes += 1;
          pos = v;
        },
      });

      fireEvent.pointerDown(view.getByTestId("col"), { ...mouse, clientX: 500 });
      fireEvent.pointerMove(document, { ...mouse, clientX: 480 });
      fireEvent.pointerMove(document, { ...mouse, clientX: 460 });
      fireEvent.pointerMove(document, { ...mouse, clientX: 440 });
      fireEvent.pointerMove(document, { ...mouse, clientX: 420 });
      // Leading-edge write happened once; 3 subsequent same-frame moves coalesced into pendingScroll.
      expect(writes).toBe(1);
      expect(pos).toBe(320);

      // Flush RAF frame -> applies latest coalesced scrollLeft in 1 write.
      rafQueue.shift()?.(performance.now());
      expect(writes).toBe(2);
      expect(pos).toBe(380);
      view.unmount();
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancel;
    }
  });
});
