import { afterEach, expect, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();

import { onSight, type Sight, sight, WINDOW_VISIBILITY_EVENT, watchSight } from "../src";

let stop: (() => void) | null = null;
afterEach(() => {
  stop?.();
  stop = null;
  delete document.documentElement.dataset.windowHidden;
  Object.defineProperty(document, "hidden", { value: false, configurable: true });
  document.hasFocus = () => true;
});

test("watchSight transitions between present, idle, away, and hidden and syncs <html data-sight>", async () => {
  let focused = true;
  Object.defineProperty(document, "hidden", { value: false, configurable: true });
  document.hasFocus = () => focused;

  const seen: Sight[] = [];
  const off = onSight((s) => seen.push(s));
  stop = watchSight(25);

  expect(sight()).toBe("present");
  expect(document.documentElement.dataset.sight).toBeUndefined();

  // Window blurs with pointer outside -> away.
  focused = false;
  window.dispatchEvent(new Event("blur"));
  expect(sight()).toBe("away");
  expect(document.documentElement.dataset.sight).toBe("away");

  // Pointer moving over window keeps an unfocused window present (second monitor).
  document.dispatchEvent(new Event("pointerover"));
  expect(sight()).toBe("present");
  expect(document.documentElement.dataset.sight).toBeUndefined();

  // Leaving window (`relatedTarget === null`) while unfocused returns to away.
  const out = new Event("pointerout") as PointerEvent;
  Object.defineProperty(out, "relatedTarget", { value: null });
  document.dispatchEvent(out);
  expect(sight()).toBe("away");

  // Returning focus restores present.
  focused = true;
  window.dispatchEvent(new Event("focus"));
  expect(sight()).toBe("present");

  // No input past idleMs transitions to idle; keydown wakes back to present.
  await new Promise((r) => setTimeout(r, 45));
  expect(sight()).toBe("idle");
  expect(document.documentElement.dataset.sight).toBe("idle");

  window.dispatchEvent(new Event("keydown"));
  expect(sight()).toBe("present");
  expect(document.documentElement.dataset.sight).toBeUndefined();

  // Page hidden overrides everything to hidden.
  Object.defineProperty(document, "hidden", { value: true, configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
  expect(sight()).toBe("hidden");
  expect(document.documentElement.dataset.sight).toBe("hidden");

  stop();
  stop = null;
  off();
  expect(sight()).toBe("present");
  expect(document.documentElement.dataset.sight).toBeUndefined();
  expect(seen).toContain("away");
  expect(seen).toContain("idle");
  expect(seen).toContain("hidden");
});

test("data-window-hidden forces sight to hidden even when document.hidden is false and pointer is inside", () => {
  Object.defineProperty(document, "hidden", { value: false, configurable: true });
  document.hasFocus = () => true;
  stop = watchSight(25);
  document.dispatchEvent(new Event("pointerover"));
  expect(sight()).toBe("present");

  document.documentElement.toggleAttribute("data-window-hidden", true);
  window.dispatchEvent(new Event(WINDOW_VISIBILITY_EVENT));
  expect(sight()).toBe("hidden");
  expect(document.documentElement.dataset.sight).toBe("hidden");

  document.documentElement.toggleAttribute("data-window-hidden", false);
  window.dispatchEvent(new Event(WINDOW_VISIBILITY_EVENT));
  expect(sight()).toBe("present");
  expect(document.documentElement.dataset.sight).toBeUndefined();
});
