import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { domWindow, setupDom } from "../testing/dom";

setupDom();

import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { useState } from "react";
import { nativeFieldSizing, Textarea } from "../src/components/Field";
import { installHoverPill } from "../src/motion/hover-pill";

afterEach(() => cleanup());

const body = () => within(document.body);

/** CSS.supports as a real engine answers it: yes to `field-sizing: content`, no to a made-up value. */
function validatingSupports() {
  // happy-dom's `CSS` is a getter handing out a new object each time: the method is on its prototype.
  const proto = Object.getPrototypeOf(globalThis.CSS) as { supports: (...a: string[]) => boolean };
  const own = proto.supports;
  proto.supports = (prop: string, value?: string) =>
    value === undefined ? false : prop === "field-sizing" && value === "content";
  return () => {
    proto.supports = own;
  };
}

/** Counts every read of the layout a box's measured height takes. */
function countLayoutReads() {
  const proto = HTMLTextAreaElement.prototype;
  let reads = 0;
  for (const key of ["scrollHeight", "clientHeight", "offsetHeight"]) {
    Object.defineProperty(proto, key, {
      configurable: true,
      get() {
        reads += 1;
        return 60;
      },
    });
  }
  return {
    reads: () => reads,
    undo: () => {
      for (const key of ["scrollHeight", "clientHeight", "offsetHeight"]) Reflect.deleteProperty(proto, key);
    },
  };
}

describe("a box as tall as its text, sized by the engine where it can", () => {
  test("the engine's own sizing is taken only from an engine that refuses a made-up value", () => {
    // happy-dom says yes to anything, a made-up value too: it lays nothing out, so the measured way runs here.
    expect(CSS.supports("field-sizing", "not-a-sizing")).toBe(true);
    expect(nativeFieldSizing()).toBe(false);
    const undo = validatingSupports();
    try {
      expect(nativeFieldSizing()).toBe(true);
    } finally {
      undo();
    }
    const css = Object.getOwnPropertyDescriptor(globalThis, "CSS") as PropertyDescriptor;
    try {
      Object.defineProperty(globalThis, "CSS", { configurable: true, get: () => undefined });
      expect(nativeFieldSizing()).toBe(false);
    } finally {
      Object.defineProperty(globalThis, "CSS", css);
    }
  });

  test("with field-sizing: content, typing reads no layout and sets no height; its rows stay its floor; off cleans up", async () => {
    const undo = validatingSupports();
    const layout = countLayoutReads();
    try {
      function Box() {
        const [value, setValue] = useState("uma linha");
        const [grow, setGrow] = useState(true);
        return (
          <>
            <Textarea
              autoGrow={grow}
              rows={4}
              aria-label="Cresce"
              value={value}
              onChange={(e) => setValue(e.target.value)}
            />
            <button type="button" onClick={() => setGrow(false)}>
              Fixa
            </button>
          </>
        );
      }
      render(<Box />);
      const box = body().getByRole("textbox", { name: "Cresce" }) as HTMLTextAreaElement;
      expect(box.style.getPropertyValue("field-sizing")).toBe("content");
      expect(box.style.minHeight).toContain("4lh");
      for (const text of ["um", "um\ndois", "um\ndois\ntrês\nquatro\ncinco", "", "de novo uma linha bem comprida"])
        await act(async () => fireEvent.change(box, { target: { value: text } }));
      expect(layout.reads()).toBe(0);
      expect(box.style.height).toBe("");
      await act(async () => fireEvent.click(body().getByRole("button", { name: "Fixa" })));
      expect(box.style.getPropertyValue("field-sizing")).toBe("");
      expect(box.style.minHeight).toBe("");
      expect(box.style.height).toBe("");
    } finally {
      layout.undo();
      undo();
    }
  });

  test("a stylesheet's own min-height is kept when it asks for more than the rows", () => {
    const undo = validatingSupports();
    const sheet = document.createElement("style");
    sheet.textContent = "textarea.tall { min-height: 120px; }";
    document.head.append(sheet);
    try {
      render(<Textarea autoGrow rows={2} className="tall" aria-label="Alta" value="x" onChange={() => {}} />);
      const box = body().getByRole("textbox", { name: "Alta" }) as HTMLTextAreaElement;
      expect(box.style.minHeight).toContain("120px");
      expect(box.style.minHeight).toContain("2lh");
    } finally {
      sheet.remove();
      undo();
    }
  });
});

describe("the hover pill watches only its lists and never forces a layout", () => {
  let frames: FrameRequestCallback[] = [];
  const own = { win: domWindow().requestAnimationFrame, global: globalThis.requestAnimationFrame };
  const ownCancel = { win: domWindow().cancelAnimationFrame, global: globalThis.cancelAnimationFrame };
  let offsetReads = 0;
  let stop: () => void = () => {};

  beforeEach(() => {
    frames = [];
    const raf = (cb: FrameRequestCallback) => {
      frames.push(cb);
      return frames.length;
    };
    const cancel = (id: number) => {
      frames[id - 1] = () => {};
    };
    for (const target of [domWindow() as unknown as typeof globalThis, globalThis]) {
      target.requestAnimationFrame = raf;
      target.cancelAnimationFrame = cancel;
    }
    offsetReads = 0;
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
      configurable: true,
      get() {
        offsetReads += 1;
        return 0;
      },
    });
  });

  afterEach(() => {
    stop();
    stop = () => {};
    Reflect.deleteProperty(HTMLElement.prototype, "offsetWidth");
    domWindow().requestAnimationFrame = own.win;
    domWindow().cancelAnimationFrame = ownCancel.win;
    globalThis.requestAnimationFrame = own.global;
    globalThis.cancelAnimationFrame = ownCancel.global;
    document.body.innerHTML = "";
  });

  /** Runs the frames asked for so far (not the ones they ask for). */
  const frame = () => {
    const now = frames.splice(0, frames.length);
    for (const cb of now) cb(0);
  };
  /** Lets mutation records reach their observers. */
  const records = () => new Promise((r) => setTimeout(r, 0));

  const sidebar = () => {
    const nav = document.createElement("nav");
    nav.className = "sidebar";
    nav.innerHTML = `<div class="places"><a class="places__item" href="#a">A</a><a class="places__item" href="#b" aria-current="page">B</a></div>`;
    return nav;
  };

  test("a pill's first landing jumps, then slides from the frame after next: no layout read on the way", async () => {
    const shell = document.createElement("div");
    shell.append(sidebar());
    document.body.append(shell);
    stop = installHoverPill(document);
    frame();
    const a = document.querySelector(".places__item") as HTMLElement;
    fireEvent.pointerOver(a, { pointerType: "mouse" });
    const pill = document.querySelector(".vd-hover-pill") as HTMLElement;
    expect(pill.dataset.shown).toBe("true");
    expect(pill.style.transition).toBe("none");
    frame();
    // One frame isn't enough: its callbacks run before its styles, the jump not yet drawn.
    expect(pill.style.transition).toBe("none");
    frame();
    expect(pill.style.transition).toBe("");
    // The chosen pill on B landed the same way.
    expect(document.querySelector(".vd-chosen-pill")).not.toBeNull();
    fireEvent.pointerDown(a, { button: 0 });
    expect(pill.dataset.shown).toBe("false");
    expect(pill.style.transition).toBe("none");
    frame();
    frame();
    expect(pill.style.transition).toBe("");
    expect(offsetReads).toBe(0);
  });

  test("a conversation's changes (classes, rows) reach none of its observers; its lists' changes do", async () => {
    // Every record handed to an observer made while it installs: watching the whole document handed it every change.
    const Native = globalThis.MutationObserver;
    let delivered = 0;
    const Counting = class extends Native {
      constructor(callback: MutationCallback) {
        super((records, observer) => {
          delivered += records.length;
          callback(records, observer);
        });
      }
    };
    globalThis.MutationObserver = Counting;
    const shell = document.createElement("div");
    const nav = sidebar();
    const chat = document.createElement("main");
    chat.innerHTML = `<div class="row">oi</div>`;
    shell.append(nav, chat);
    document.body.append(shell);
    try {
      stop = installHoverPill(document);
    } finally {
      globalThis.MutationObserver = Native;
    }
    // What installing asks for (the first look, the lists' sizes) is done before the conversation changes.
    for (let i = 0; i < 3; i++) {
      await records();
      frame();
    }
    expect(frames).toHaveLength(0);
    // Its own pills going into the lists were records of their own.
    delivered = 0;
    const row = chat.querySelector(".row") as HTMLElement;
    for (let i = 0; i < 20; i++) {
      row.classList.toggle("is-streaming");
      row.setAttribute("aria-current", i % 2 ? "true" : "false");
      chat.append(document.createElement("p"));
    }
    await records();
    expect(delivered).toBe(0);
    expect(frames).toHaveLength(0);
    (nav.querySelector(".places__item") as HTMLElement).setAttribute("aria-current", "page");
    await records();
    expect(frames.length).toBeGreaterThan(0);
  });

  test("the lab's sidebar has no list: the shell's own children are watched, never the conversation", async () => {
    const Native = globalThis.MutationObserver;
    let delivered = 0;
    globalThis.MutationObserver = class extends Native {
      constructor(callback: MutationCallback) {
        super((records, observer) => {
          delivered += records.length;
          callback(records, observer);
        });
      }
    };
    const shell = document.createElement("div");
    shell.className = "shell";
    const lab = document.createElement("nav");
    lab.className = "sidebar lab-side";
    const work = document.createElement("div");
    work.className = "shell__pages";
    work.innerHTML = `<main><div class="row">oi</div></main>`;
    shell.append(lab, work);
    document.body.append(shell);
    try {
      stop = installHoverPill(document);
    } finally {
      globalThis.MutationObserver = Native;
    }
    for (let i = 0; i < 3; i++) {
      await records();
      frame();
    }
    delivered = 0;
    const row = work.querySelector(".row") as HTMLElement;
    for (let i = 0; i < 20; i++) {
      row.classList.toggle("is-streaming");
      row.append(document.createElement("span"));
      work.querySelector("main")?.append(document.createElement("p"));
    }
    await records();
    expect(delivered).toBe(0);
    expect(frames).toHaveLength(0);
    // Modo Dev: the classic sidebar takes the lab's place, and its lists are watched.
    const classic = sidebar();
    lab.replaceWith(classic);
    await records();
    frame();
    frame();
    frames = [];
    classic.querySelector(".places__item")?.setAttribute("aria-current", "page");
    await records();
    expect(frames.length).toBeGreaterThan(0);
  });

  test("lists that come later, or come back in a new shell, are found and watched", async () => {
    stop = installHoverPill(document);
    frame();
    const shell = document.createElement("div");
    document.body.append(shell);
    await records();
    frame();
    const first = sidebar();
    shell.append(first);
    await records();
    frame();
    frame();
    first.querySelector(".places__item")?.setAttribute("aria-current", "page");
    await records();
    expect(frames.length).toBeGreaterThan(0);
    frame();
    frame();
    // The whole shell made again: the old lists go with it, the new ones are watched.
    shell.remove();
    const again = document.createElement("div");
    const second = sidebar();
    again.append(second);
    document.body.append(again);
    await records();
    frame();
    frame();
    frames = [];
    second.querySelector(".places__item")?.setAttribute("aria-current", "page");
    await records();
    expect(frames.length).toBeGreaterThan(0);
  });
});
