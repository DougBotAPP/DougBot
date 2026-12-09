import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();

import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { useState } from "react";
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

/**
 * Opened by the keys (a thing's menu key, a button), a menu gives them back to what it was opened on when it closes:
 * it had taken them, and left alone they are on nothing. Never over what was chosen, a click elsewhere or a thing
 * that is gone, and a right click (no `opener`) leaves the page as it is (ui-polish rule 75).
 */
describe("MenuAt opened by the keys", () => {
  /** A page as the app's host has it: the menu is there while open, gone once closed. */
  function Page({ withOpener = true, onPick }: { withOpener?: boolean; onPick?: () => void }) {
    const [open, setOpen] = useState<HTMLElement | null>(null);
    const [gone, setGone] = useState(false);
    return (
      <>
        {!gone && (
          <button type="button" data-testid="thing" onClick={(e) => setOpen(e.currentTarget)}>
            Sony
          </button>
        )}
        <button type="button" data-testid="other">
          Rosa
        </button>
        <p data-testid="page">A conversa</p>
        {open && (
          <MenuAt at={{ x: 40, y: 40 }} onClose={() => setOpen(null)} label="Ações" opener={withOpener ? open : null}>
            <MenuItem
              onSelect={() => {
                setOpen(null);
                onPick?.();
              }}
            >
              Mover para a direita
            </MenuItem>
            <MenuItem
              onSelect={() => {
                setOpen(null);
                setGone(true);
              }}
            >
              Tirar do topo
            </MenuItem>
          </MenuAt>
        )}
      </>
    );
  }
  const el = (id: string) => document.querySelector(`[data-testid="${id}"]`) as HTMLElement;
  const item = (name: string) =>
    [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((i) => i.textContent === name) as HTMLElement;
  /** Past the timers a closing menu gives the keys back on. */
  const settled = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))));
  async function opened(props: { withOpener?: boolean; onPick?: () => void } = {}) {
    await act(async () => void render(<Page {...props} />));
    el("thing").focus();
    await act(async () => void fireEvent.click(el("thing")));
    await settled();
    // The menu took the keys, as every open menu does.
    expect(document.querySelector(".ac-menu--at")).not.toBeNull();
    expect(document.activeElement).not.toBe(el("thing"));
  }

  test("closed with Esc: the keys are back on what it was opened on", async () => {
    await opened();
    await act(async () => void fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" }));
    await settled();
    expect(document.querySelector(".ac-menu--at")).toBeNull();
    expect(document.activeElement).toBe(el("thing"));
  });

  test("an item chosen: back on it too", async () => {
    await opened();
    await act(async () => void fireEvent.click(item("Mover para a direita")));
    await settled();
    expect(document.activeElement).toBe(el("thing"));
  });

  test("what was chosen took the keys elsewhere: they stay there", async () => {
    await opened({ onPick: () => el("other").focus() });
    await act(async () => void fireEvent.click(item("Mover para a direita")));
    await settled();
    expect(document.activeElement).toBe(el("other"));
  });

  test("so do the keys something opened by the choice takes once the menu is gone (a dialog's first field)", async () => {
    await opened({ onPick: () => setTimeout(() => el("other").focus(), 0) });
    await act(async () => void fireEvent.click(item("Mover para a direita")));
    await settled();
    expect(document.activeElement).toBe(el("other"));
  });

  test("what it was opened on is gone: nothing is given the keys", async () => {
    await opened();
    await act(async () => void fireEvent.click(item("Tirar do topo")));
    await settled();
    expect(el("thing")).toBeNull();
    expect(document.activeElement).toBe(document.body);
  });

  test("closed by a click elsewhere: the keys go where the click went, never back", async () => {
    await opened();
    await act(async () => void fireEvent.pointerDown(el("page")));
    await settled();
    expect(document.querySelector(".ac-menu--at")).toBeNull();
    expect(document.activeElement).not.toBe(el("thing"));
  });

  test("a right click names no opener: the page is left as it is", async () => {
    await opened({ withOpener: false });
    await act(async () => void fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" }));
    await settled();
    expect(document.querySelector(".ac-menu--at")).toBeNull();
    expect(document.activeElement).not.toBe(el("thing"));
  });
});
