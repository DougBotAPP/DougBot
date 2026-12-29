import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent } from "@testing-library/react";
import { WikiRichEditor } from "@/components/wiki/WikiRichEditor";
import { createFakeApi, seedState } from "./fake-api";
import { renderPage, screen } from "./render";

afterEach(() => cleanup());

test("the editor's block list (/) takes the room on its side of the caret, not a fixed height that scrolls with room left", async () => {
  await renderPage(<WikiRichEditor value="" onChange={() => {}} onSave={() => {}} pages={[]} label="Texto" />, {
    api: createFakeApi(seedState()),
  });
  const box = screen().getByRole("textbox", { name: "Texto" });
  const p = box.querySelector("p") ?? box.appendChild(document.createElement("p"));
  p.textContent = "/";
  const text = p.firstChild as Text;
  const range = document.createRange();
  range.setStart(text, text.length);
  range.collapse(true);
  act(() => {
    getSelection()?.removeAllRanges();
    getSelection()?.addRange(range);
  });
  await act(async () => fireEvent.input(box));
  const list = screen().getByRole("listbox");
  // happy-dom has no layout: the caret is at 0, so the whole window under it, less the gap and the edge's room.
  expect(list.style.maxHeight).toBe(`${window.innerHeight - 6 - 12}px`);
  expect(list.style.top).toBe("6px");
});

import { exhaust } from "@dougbot/ui/testing/property";

test("7c0ff9d591, 08c6e10ac2: block and link menus stay inside the viewport on the side with room", async () => {
  const undo: (() => void)[] = [];
  function patch(obj: object, key: string, descriptor: PropertyDescriptor) {
    const was = Object.getOwnPropertyDescriptor(obj, key);
    undo.push(() => {
      if (was) Object.defineProperty(obj, key, was);
      else Reflect.deleteProperty(obj, key);
    });
    Object.defineProperty(obj, key, { configurable: true, ...descriptor });
  }
  let width = 0,
    height = 0,
    x = 0,
    y = 0,
    content = 0;
  patch(window, "innerWidth", { get: () => width });
  patch(window, "innerHeight", { get: () => height });
  patch(window.Range.prototype, "getBoundingClientRect", { value: () => ({ left: x, top: y, bottom: y + 16 }) });
  for (const key of ["offsetWidth", "scrollHeight"]) {
    patch(window.HTMLElement.prototype, key, {
      get(this: HTMLElement) {
        return this.classList.contains("wiki-suggest--float") ? (key === "offsetWidth" ? 240 : content) : 0;
      },
    });
  }
  try {
    const page = {
      id: "p",
      slug: "p",
      title: "Page",
      folder: "",
      tags: [],
      updatedAt: "2026-01-01",
      updatedBy: { type: "person" as const, id: "u" },
    };
    width = 480;
    height = 640;
    await renderPage(<WikiRichEditor value="" onChange={() => {}} onSave={() => {}} pages={[page]} label="Texto" />, {
      api: createFakeApi(seedState()),
    });
    const box = screen().getByRole("textbox", { name: "Texto" });
    const p = box.querySelector("p") ?? box.appendChild(document.createElement("p"));
    for (const trigger of ["/", "[["]) {
      p.textContent = trigger;
      const range = document.createRange();
      range.setStart(p.firstChild as Text, trigger.length);
      range.collapse(true);
      act(() => {
        getSelection()?.removeAllRanges();
        getSelection()?.addRange(range);
      });
      exhaust(
        [
          [320, 360],
          [480, 640],
          [1024, 768],
        ] as const,
        ([w, h]) => {
          width = w;
          height = h;
          for (const [left, top, size] of [
            [2, 4, 80],
            [w - 1, h - 22, 1000],
            [130, h - 135, 80],
            [60, h / 2 - 8, 800],
          ] as const) {
            x = left;
            y = top;
            content = size;
            act(() => {
              fireEvent.input(box);
            });
            const list = screen().getByRole("listbox");
            expect(list.classList.contains("ac-menu")).toBe(true);
            expect(list.querySelector(".ac-menu__item")).not.toBeNull();
            const below = h - y - 34,
              above = y - 18;
            const up = size > below && above > below;
            expect(list.style.maxHeight).toBe(`${up ? above : below}px`);
            expect(list.style.top).toBe(`${up ? Math.max(12, y - 6 - size) : y + 22}px`);
            expect(list.style.left).toBe(`${Math.max(12, Math.min(x, w - 252))}px`);
          }
        },
      );
    }
  } finally {
    for (const restore of undo.reverse()) restore();
  }
});
