import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();

import { act, cleanup, render } from "@testing-library/react";
import { MenuAt, MenuItem } from "../src";

/**
 * A right click's menu opens under the line pointed at; where the room under it is too short it opens at the pointer's
 * right, moved up only as far as it must, never turned over the line onto what is above it (the system's menus).
 */

const tall = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
afterEach(() => {
  cleanup();
  if (tall) Object.defineProperty(HTMLElement.prototype, "offsetHeight", tall);
});

async function open(at: { x: number; y: number; height?: number }, menuHeight: number) {
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => menuHeight });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 900 });
  await act(async () => {
    render(
      <MenuAt at={at} onClose={() => {}} label="Ações">
        <MenuItem>Responder</MenuItem>
      </MenuAt>,
    );
  });
  await act(async () => {});
  return document.querySelector(".ac-menu--at") as HTMLElement;
}

describe("MenuAt beside the pointer", () => {
  test("room under the line: under it", async () => {
    expect((await open({ x: 640, y: 300, height: 20 }, 290)).dataset.side).toBe("bottom");
  });

  test("a line low in the window: at the pointer's right, not turned over the line", async () => {
    expect((await open({ x: 640, y: 640, height: 20 }, 290)).dataset.side).toBe("right");
  });

  test("a point with no line: under the pointer as before", async () => {
    expect((await open({ x: 640, y: 640 }, 290)).dataset.side).toBe("bottom");
  });
});
