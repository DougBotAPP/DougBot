import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { array, forAll, pick, tuple } from "@dougbot/ui/testing/property";
import { cleanup, fireEvent, render, renderHook } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { useRoving } from "@/components/live/roving";
import { LinkButton, toolButton, toolKeys } from "@/components/live/toolbar";
import { dropKeylessKeyEvents } from "@/lib/dom-guard";
import { createI18n } from "./i18n";

afterEach(cleanup);

test("4b2a440a3a: only events with string keys reach either shortcut listener, in order", () => {
  forAll(
    array(tuple(pick(["keydown", "keyup"]), pick([undefined, null, 12, false, {}, "", "A", "Enter", "Escape", "漢"])), {
      max: 40,
    }),
    (events) => {
      const target = new EventTarget() as Window;
      dropKeylessKeyEvents(target);
      const seen: string[] = [];
      for (const type of ["keydown", "keyup"])
        target.addEventListener(type, (e) => seen.push(e.type + (e as KeyboardEvent).key.toLowerCase()));
      for (const [type, key] of events) target.dispatchEvent(Object.assign(new Event(type), { key }));
      expect(seen).toEqual(
        events.flatMap(([type, key]) => (typeof key === "string" ? [type + key.toLowerCase()] : [])),
      );
    },
  );
});

function mount() {
  const el = document.body.appendChild(document.createElement("div"));
  el.setAttribute("role", "toolbar");
  const add = () => el.appendChild(document.createElement("button"));
  const rows = Array.from({ length: 5 }, add);
  const nested = el.appendChild(document.createElement("div"));
  nested.setAttribute("role", "toolbar");
  const inner = nested.appendChild(document.createElement("button"));
  inner.tabIndex = 0;
  const ref = { current: el };
  const hook = renderHook(() => useRoving(ref));
  return {
    el,
    rows,
    inner,
    dispose: () => {
      hook.unmount();
      el.remove();
    },
  };
}

test("all enabled subsets wrap in both directions, including synchronous changes before observer delivery", () => {
  const { el, rows, inner, dispose } = mount();
  try {
    for (let mask = 0; mask < 1 << rows.length; mask++) {
      const enabled = rows.filter((row, i) => {
        row.disabled = !!(mask & (1 << i));
        return !row.disabled;
      });
      for (const [i, row] of enabled.entries()) {
        for (const [key, target] of [
          ["ArrowRight", enabled[i + 1] ?? enabled[0]],
          ["ArrowLeft", enabled.at(i - 1)],
          ["Home", enabled[0]],
          ["End", enabled.at(-1)],
          ["Tab", row],
        ] as const) {
          row.focus();
          expect(fireEvent.keyDown(row, { key })).toBe(key === "Tab");
          expect(document.activeElement === target).toBe(true);
          expect(enabled.filter((b) => b.tabIndex === 0).map((b) => rows.indexOf(b))).toEqual([
            rows.indexOf(target as HTMLButtonElement),
          ]);
        }
      }
      inner.focus();
      expect(fireEvent.keyDown(inner, { key: "Home" })).toBe(true);
      expect(document.activeElement === inner).toBe(true);
      expect(inner.tabIndex).toBe(0);
      expect(el.contains(inner)).toBe(true);
    }
  } finally {
    dispose();
  }
});

test("insertion, removal and disabling leave the last usable stop or the first available one", async () => {
  const { el, rows, inner, dispose } = mount();
  const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
  try {
    const last = rows.at(-1) as HTMLButtonElement;
    last.focus();
    inner.focus();
    const added = el.appendChild(document.createElement("button"));
    await tick();
    expect(last.tabIndex).toBe(0);
    expect(added.tabIndex).toBe(-1);
    last.remove();
    await tick();
    expect(rows[0]?.tabIndex).toBe(0);
    for (const b of rows) b.disabled = true;
    await tick();
    expect(added.tabIndex).toBe(0);
    added.disabled = true;
    await tick();
    added.disabled = false;
    el.prepend(last);
    last.disabled = false;
    last.focus();
    fireEvent.keyDown(last, { key: "ArrowRight" });
    expect(document.activeElement === added).toBe(true);
    expect(last.tabIndex).toBe(-1);
    expect(added.tabIndex).toBe(0);
  } finally {
    dispose();
  }
});

test("commands run before restoring focus, and disabled commands never run", () => {
  for (const done of [false, true])
    for (const disabled of [false, true])
      for (const shift of [false, true]) {
        const log: string[] = [];
        const tool = toolButton(done ? () => log.push("done") : undefined);
        const shortcut = toolKeys("Z", { shift });
        const view = render(tool("undo", "Undo", () => log.push("run"), { disabled, shortcut }));
        const button = view.getByRole("button");
        expect(button.getAttribute("aria-keyshortcuts")).toMatch(
          shift ? /^(Control|Meta)\+Shift\+Z$/ : /^(Control|Meta)\+Z$/,
        );
        expect(button.title).toBe(`Undo (${shortcut.shown})`);
        fireEvent.click(button);
        expect(log).toEqual(disabled ? [] : done ? ["run", "done"] : ["run"]);
        view.unmount();
      }
});

test("both link menus reset on reopen, trim addresses and support explicit removal", () => {
  const i18n = createI18n("pt-BR");
  for (const editor of ["slides", "doc"] as const) {
    const log: (string | null | boolean)[] = [];
    const menu = (open: boolean, current: string | null) => (
      <I18nextProvider i18n={i18n}>
        <LinkButton
          editor={editor}
          open={open}
          current={current}
          onOpenChange={(v) => log.push(v)}
          onLink={(v) => log.push(v)}
          onDone={() => log.push("done")}
          shortcut={toolKeys("K")}
        />
      </I18nextProvider>
    );
    const view = render(menu(true, "first"));
    const field = () => view.getByRole("textbox") as HTMLInputElement;
    expect(field().value).toBe("first");
    fireEvent.change(field(), { target: { value: "  different  " } });
    fireEvent.submit(field().closest("form") as HTMLFormElement);
    expect(log).toEqual([false, "different"]);
    view.rerender(menu(false, null));
    view.rerender(menu(true, "second"));
    expect(field().value).toBe("second");
    fireEvent.click(
      view.getByRole("button", { name: i18n.t(editor === "doc" ? "live.doc.link.remove" : "live.slides.link.remove") }),
    );
    expect(log).toEqual([false, "different", false, null]);
    view.unmount();
  }
});
