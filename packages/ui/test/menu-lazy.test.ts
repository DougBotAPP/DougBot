import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();

import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { type ComponentType, createElement, createRef, type Key, type ReactElement, type ReactNode } from "react";
import { Menu, MenuItem } from "../src";

afterEach(() => cleanup());

const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))));

function el<P>(
  component: ComponentType<P>,
  props: (Omit<P, "children"> & { key?: Key }) | null,
  ...children: ReactNode[]
): ReactElement {
  return createElement(component as ComponentType<Record<string, unknown>>, props, ...children);
}

describe("uncontrolled Menu defers Radix root until first interaction", () => {
  test("closed menus attach zero document keydown listeners and trigger zero addEventListener calls while typing", () => {
    const origAdd = document.addEventListener.bind(document);
    let docKeydownAdds = 0;
    let totalDocAdds = 0;
    document.addEventListener = ((...args: Parameters<typeof document.addEventListener>) => {
      totalDocAdds++;
      if (args[0] === "keydown") docKeydownAdds++;
      return origAdd(...args);
    }) as typeof document.addEventListener;

    try {
      const ref = createRef<HTMLButtonElement>();
      render(
        createElement(
          "div",
          null,
          Array.from({ length: 20 }, (_, i) =>
            el(
              Menu,
              {
                key: i,
                label: `Row ${i}`,
                trigger: createElement(
                  "button",
                  { type: "button", ref: i === 0 ? ref : undefined, "data-testid": `t-${i}` },
                  `More ${i}`,
                ),
              },
              el(MenuItem, null, "Action"),
            ),
          ),
        ),
      );

      expect(docKeydownAdds).toBe(0);
      expect(ref.current).not.toBeNull();
      expect(ref.current?.getAttribute("aria-haspopup")).toBe("menu");
      expect(ref.current?.getAttribute("aria-expanded")).toBe("false");
      expect(ref.current?.getAttribute("data-state")).toBe("closed");

      totalDocAdds = 0;
      for (const key of ["a", "b", "c", "d", "e"]) {
        fireEvent.keyDown(document.body, { key });
      }
      expect(totalDocAdds).toBe(0);
    } finally {
      document.addEventListener = origAdd;
    }
  });

  test("keyboard open preserves trigger DOM identity, calls onOpenChange, focuses first item, and returns focus on Esc", async () => {
    const states: boolean[] = [];
    let selected = 0;
    render(
      el(
        Menu,
        {
          label: "Options",
          onOpenChange: (open: boolean) => states.push(open),
          trigger: createElement("button", { type: "button", "data-testid": "trigger" }, "Options"),
        },
        el(MenuItem, { key: "first", onSelect: () => void selected++ }, "First"),
        el(MenuItem, { key: "second" }, "Second"),
      ),
    );
    const trigger = document.querySelector('[data-testid="trigger"]') as HTMLButtonElement;
    trigger.focus();
    await act(async () => void fireEvent.keyDown(trigger, { key: "Enter" }));
    await settle();

    expect(document.querySelector('[data-testid="trigger"]')).toBe(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(states).toEqual([true]);
    expect(document.activeElement?.textContent).toBe("First");

    await act(async () => void fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" }));
    await settle();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
    expect(states).toEqual([true, false]);
  });

  test("pointerDown opens menu and right-click does not open menu", async () => {
    render(
      el(
        Menu,
        {
          label: "Row menu",
          trigger: createElement("button", { type: "button", "data-testid": "ptr" }, "More"),
        },
        el(MenuItem, null, "Copy"),
      ),
    );
    const trigger = document.querySelector('[data-testid="ptr"]') as HTMLButtonElement;
    await act(async () => void fireEvent.pointerDown(trigger, { button: 2, ctrlKey: false }));
    await settle();
    expect(document.querySelector('[role="menu"]')).toBeNull();

    await act(async () => void fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false }));
    await settle();
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
  });
});
