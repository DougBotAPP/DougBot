import { afterEach, expect, spyOn, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { Composer, ComposerFile, linkQuery } from "../src/components/Composer";

afterEach(cleanup);

function setup(empty = "", count = 1) {
  const calls: string[] = [];
  const sent: string[] = [];
  const events: string[] = [];
  const provider = (listLabel: string) => ({
    listLabel,
    search: (q: string) => {
      calls.push(listLabel + q);
      return Array.from({ length: empty === listLabel ? 0 : count }, (_, i) => ({
        key: String(i),
        label: `Name ${i}`,
        insert: `name${i}`,
      }));
    },
  });
  function Box() {
    const [value, setValue] = useState("");
    return (
      <fieldset className="ac-locked" onKeyDown={(event) => events.push(event.key)}>
        <Composer
          value={value}
          onChange={setValue}
          onSend={(text) => {
            sent.push(text);
            setValue("");
          }}
          label="Text"
          sendLabel="Send"
          working={{ stopLabel: "Stop", onStop: () => events.push("stop") }}
          commands={{ listLabel: "/", list: [{ key: "skill", label: "/skill", insert: "/skill:", keepOpen: true }] }}
          mentions={provider("@")}
          channels={provider("#")}
          links={provider("[[")}
          skills={provider("$")}
        />
      </fieldset>
    );
  }
  render(<Box />);
  const box = screen.getByLabelText("Text") as HTMLTextAreaElement;
  const type = (prefix: string, tail = "") =>
    fireEvent.change(box, {
      target: { value: prefix + tail, selectionStart: prefix.length, selectionEnd: prefix.length },
    });
  const press = (key: string) => fireEvent.keyDown(box, { key });
  return { box, calls, sent, events, type, press };
}

test("9811a99a49 confirmation picks a complete name before sending and clearing never leaves a list", () => {
  for (const marker of ["@", "#", "[[", "$"])
    for (const key of ["Enter", "Tab"]) {
      const { box, type, press, sent } = setup();
      const before = `hello ${marker}name0`;
      type(before);
      press(key);
      const full = before + (marker === "[[" ? "]]" : "");
      expect(sent).toEqual([]);
      expect(box.value).toBe(`${full} `);
      expect(screen.queryByRole("listbox")).toBeNull();
      press("Enter");
      expect(sent).toEqual([full]);
      type(before);
      fireEvent.click(screen.getByLabelText("Send"));
      expect(box.value).toBe("");
      expect(screen.queryByRole("listbox")).toBeNull();
      cleanup();
    }
});

test("d85c8557f8 an already handled Escape never propagates or stops work", () => {
  const { box, type, events } = setup();
  for (const text of ["x", "", "@n", "#n", "[[n", "$n", "/skill:"]) {
    type(text);
    const spent = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    spent.preventDefault();
    fireEvent(box, spent);
    expect(events).toEqual([]);
  }
  cleanup();
});

test("4008e7f78b every arrow reaches and scrolls the active option without repeating the search", () => {
  const old = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
  let scrolled = "";
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value(this: HTMLElement) {
      scrolled = this.id;
    },
  });
  try {
    for (const n of [9, 17, 100]) {
      const { box, calls, type, press } = setup("", n);
      type("@");
      const rows = screen.getAllByRole("option");
      expect(rows).toHaveLength(n);
      const initial = calls.length;
      let i = 0;
      for (const step of [-1, 1, 1, -1, -1]) {
        press(step < 0 ? "ArrowUp" : "ArrowDown");
        i = (n + i + step) % n;
        expect(box.getAttribute("aria-activedescendant")).toBe(rows[i]?.id ?? null);
        expect(scrolled).toBe(rows[i]?.id ?? "");
      }
      expect(calls).toHaveLength(initial);
      cleanup();
    }
  } finally {
    if (old) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", old);
    else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  }
});

test("overlapping providers fall back only after an empty result and replace one token", () => {
  for (const [text, empty, chosen, expected] of [
    ["[[note @a", "", "[[", "[[name0]] "],
    ["[[note @a", "[[", "@", "[[note @name0 "],
    ["[[$x", "", "$", "[[$name0 "],
    ["[[$x", "$", "[[", "[[name0]] "],
    ["$a$b", "", "$", "$name0 "],
  ] as const) {
    const { box, type, press, calls } = setup(empty);
    type(text, " tail");
    expect(screen.getByRole("listbox").getAttribute("aria-label")).toBe(chosen);
    expect(calls.every((call) => call.startsWith(chosen) || (!!empty && call.startsWith(empty)))).toBe(true);
    press("Tab");
    expect(box.value).toBe(expected + (chosen === "[[" ? " tail" : "tail"));
    expect(box.selectionStart).toBe(expected.length);
    expect(screen.queryByRole("listbox")).toBeNull();
    cleanup();
  }
  for (const len of [0, 1, 79, 80, 81]) {
    const prefix = "x".repeat(150);
    const query = "x".repeat(len);
    expect(linkQuery(`${prefix}[[${query}]]`, prefix.length + 2 + len)).toEqual(
      len > 80 ? null : { start: prefix.length, query },
    );
  }
});

test("dismissal lasts for a token and a slash command can hand off to skills", () => {
  const { box, type, press } = setup();
  for (const marker of ["@", "#", "[[", "$", "/skill:"]) {
    type(marker);
    press("Escape");
    type(`${marker}x`);
    expect(screen.queryByRole("listbox")).toBeNull();
    type("");
    type(marker);
    expect(screen.queryByRole("listbox")).toBeTruthy();
    type("");
  }
  type("/sk");
  press("Enter");
  expect(box.value).toBe("/skill:");
  press("Enter");
  expect(box.value).toBe("/skill:name0 ");
});

test("e184d5c277 only local object previews render, with URI encoding", () => {
  for (const scheme of ["blob:", "", "file:", "about:"])
    for (const name of ["sample", "my file", "café"]) {
      const preview = scheme + name;
      const { container, unmount } = render(
        <ComposerFile name={name} preview={preview} status="done" removeLabel="Remove" onRemove={() => {}} />,
      );
      expect(container.querySelector("img")?.getAttribute("src")).toBe(
        scheme === "blob:" ? encodeURI(preview) : undefined,
      );
      unmount();
    }
});

test("0c1ad769bc and c830503a1c placeholder fits exactly with missing or fractional padding", () => {
  let width = 0;
  const pen = spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    () => ({ measureText: () => ({ width: 200 }) }) as never,
  );
  const style = globalThis.getComputedStyle;
  const old = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => width });
  try {
    for (const padding of ["", "2.5px"])
      for (const delta of [-1, 0, 1]) {
        globalThis.getComputedStyle = (el) =>
          new Proxy(style(el), {
            get: (s, k) => (k === "paddingLeft" || k === "paddingRight" ? padding : Reflect.get(s, k)),
          });
        width = 202 + (padding ? 5 : 0) + delta;
        const { unmount } = render(
          <Composer
            value=""
            onChange={() => {}}
            onSend={() => {}}
            label="Text"
            placeholder="Write · tip"
            sendLabel="Send"
          />,
        );
        expect(screen.getByLabelText("Text").getAttribute("placeholder")).toBe(delta < 0 ? "Write" : "Write · tip");
        unmount();
      }
  } finally {
    globalThis.getComputedStyle = style;
    pen.mockRestore();
    if (old) Object.defineProperty(HTMLElement.prototype, "clientWidth", old);
    else Reflect.deleteProperty(HTMLElement.prototype, "clientWidth");
  }
});
