import { describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { appDrawn, holdBootCover, onBootCoverRemoved } from "../src/lib/boot-cover";

/** A page as index.html leaves it: `#root` empty and the boot screen beside it, already on screen. */
function page() {
  document.body.innerHTML =
    '<div id="root"></div><div class="boot" aria-hidden="true"><div class="boot__ghost"></div></div>';
  const root = document.getElementById("root") as HTMLElement;
  const cover = document.querySelector(".boot") as HTMLElement;
  const frame = (run: () => void) => run();
  return { root, cover, frame };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe("the boot screen over the app", () => {
  test("stays while the app shows nothing, or only the workspace's opening", async () => {
    const { root, cover, frame } = page();
    holdBootCover(root, frame);
    root.innerHTML = '<div class="sky-boot vd-boot"></div>';
    await settle();
    expect(cover.isConnected).toBe(true);
  });

  test("the first real screen replaces the placeholder in one frame, including a burst of mutations", async () => {
    const { root, cover } = page();
    const frames: (() => void)[] = [];
    let removed = 0;
    onBootCoverRemoved(() => removed++);
    const lift = holdBootCover(root, (run) => void frames.push(run));
    root.innerHTML = '<div class="sky-boot"></div>';
    await settle();
    root.innerHTML = '<div class="shell"><aside class="sidebar"></aside></div>';
    await settle();
    expect(frames).toHaveLength(1);
    expect(removed).toBe(0);
    frames[0]?.();
    expect(cover.isConnected).toBe(false);
    expect(removed).toBe(1);
    lift();
    expect(removed).toBe(1);
  });

  test("keeps covering a transient screen that disappears before paint", async () => {
    const { root, cover } = page();
    const frames: (() => void)[] = [];
    holdBootCover(root, (run) => void frames.push(run));
    root.innerHTML = "<main></main>";
    await settle();
    root.replaceChildren();
    frames.shift()?.();
    expect(cover.isConnected).toBe(true);
    root.innerHTML = "<main></main>";
    await settle();
    frames.shift()?.();
    expect(cover.isConnected).toBe(false);
  });

  test("a boot that failed keeps its box: it says what happened", () => {
    const { root, cover, frame } = page();
    cover.innerHTML = '<div class="boot__box" role="alert"></div>';
    holdBootCover(root, frame)();
    expect(cover.isConnected).toBe(true);
  });

  test("what counts as drawn", () => {
    const root = document.createElement("div");
    expect(appDrawn(root)).toBe(false);
    root.innerHTML = '<div class="sky-boot"></div>';
    expect(appDrawn(root)).toBe(false);
    root.innerHTML = "<main></main>";
    expect(appDrawn(root)).toBe(true);
  });
});
