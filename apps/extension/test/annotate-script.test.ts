import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "../../../packages/ui/testing/dom";
import { installAnnotator } from "../src/annotate-script";

setupDom();

const labels = {
  banner: "Annotate",
  done: "Done",
  clear: "Clear",
  exit: "Exit",
  notePlaceholder: "Add note",
  save: "Save",
  remove: "Remove",
  limitReached: "Limit reached",
};

describe("annotate-script", () => {
  afterEach(() => {
    const win = window as unknown as { __dougbotAnnotator?: { destroy: () => void } };
    win.__dougbotAnnotator?.destroy();
    document.body.innerHTML = "";
  });

  test("installAnnotator stays self-contained for chrome.scripting serialization and uses translate positioning", () => {
    const src = installAnnotator.toString();
    expect(src).toContain("left: 0;");
    expect(src).toContain("top: 0;");
    expect(src).toContain("style.translate");
    expect(src).toContain("cancelAnimationFrame(hoverRafId)");
    // Must deserialize in isolation without referencing outer module bindings.
    const parsed = new Function(`return (${src});`);
    expect(typeof parsed()).toBe("function");
  });

  test("coalesces mousemove bursts into one rAF and cancels pending rAF on destroy", () => {
    const globals = globalThis as { chrome?: unknown };
    const prevChrome = globals.chrome;
    const prevRaf = globalThis.requestAnimationFrame;
    const prevCancel = globalThis.cancelAnimationFrame;
    const queued = new Map<number, FrameRequestCallback>();
    let nextId = 1;
    const canceled: number[] = [];

    globals.chrome = {
      runtime: {
        sendMessage: () => Promise.resolve(),
        onMessage: { addListener: () => {}, removeListener: () => {} },
      },
    };
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      const id = nextId++;
      queued.set(id, cb);
      return id;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = ((id: number) => {
      canceled.push(id);
      queued.delete(id);
    }) as typeof cancelAnimationFrame;

    try {
      installAnnotator({ maxPins: 10, labels });
      for (let i = 0; i < 20; i++) {
        document.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 10 + i, clientY: 20 + i }));
      }
      // 20 mousemove events coalesce into a single scheduled rAF.
      expect(queued.size).toBe(1);
      const pendingId = queued.keys().next().value as number;

      const win = window as unknown as { __dougbotAnnotator?: { destroy: () => void } };
      win.__dougbotAnnotator?.destroy();
      expect(canceled).toContain(pendingId);
      expect(queued.size).toBe(0);
    } finally {
      globalThis.requestAnimationFrame = prevRaf;
      globalThis.cancelAnimationFrame = prevCancel;
      if (prevChrome === undefined) delete globals.chrome;
      else globals.chrome = prevChrome;
    }
  });
});
