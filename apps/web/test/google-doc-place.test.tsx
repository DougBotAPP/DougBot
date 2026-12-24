import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { useRef } from "react";
import { carryKeys } from "../src/components/google-doc/paragraph-keys";
import { useHeldPlace } from "../src/components/google-doc/useHeldPlace";

afterEach(() => cleanup());

const p = (...texts: string[]) =>
  texts.map((text) => ({ heading: "NORMAL_TEXT", bullet: false, segments: [{ text }] }));

describe("a paragraph's key across readings", () => {
  test("only what is new gets a new key; what moved or is being typed in keeps its own", () => {
    const first = carryKeys(null, p("Título", "Um", "Dois", "Três"));
    expect(first.keys).toEqual(["p0", "p1", "p2", "p3"]);
    // Someone writes above: everything under it keeps its element.
    const above = carryKeys(first, p("Título", "Novo", "Um", "Dois", "Três"));
    expect(above.keys).toEqual(["p0", "p4", "p1", "p2", "p3"]);
    // Typing in one paragraph while another goes away.
    const typed = carryKeys(above, p("Título", "Novo", "Um e meio", "Três"));
    expect(typed.keys[0]).toBe("p0");
    expect(typed.keys[2]).toBe("p1");
    expect(typed.keys[3]).toBe("p3");
    // Two changes far apart, what stands between them recognized.
    const both = carryKeys(first, p("Aviso", "Título", "Um", "Dois!", "Três", "Fim"));
    expect(both.keys[1]).toBe("p0");
    expect(both.keys[2]).toBe("p1");
    expect(both.keys[3]).toBe("p2");
    expect(both.keys[4]).toBe("p3");
    for (const k of [above, typed, both]) expect(new Set(k.keys).size).toBe(k.keys.length);
  });

  test("a mark coming or going, and equal paragraphs, don't mix keys", () => {
    const first = carryKeys(null, p("", "Igual", "", "Igual"));
    const marked = p("", "Igual", "", "Igual");
    marked[1] = {
      heading: "NORMAL_TEXT",
      bullet: false,
      segments: [{ text: "Ig" }, { text: "velho", mark: "removed" }, { text: "ual", mark: "changed" }] as never,
    };
    expect(carryKeys(first, marked).keys).toEqual(first.keys);
  });
});

/** Each paragraph 100 px tall in a box whose top is at 0, scrolled by `scrollTop`: what a browser would lay out. */
function Page({ keys }: { keys: string[] }) {
  const box = useRef<HTMLDivElement>(null);
  useHeldPlace(box, keys);
  return (
    <div ref={box} data-testid="box">
      {keys.map((k) => (
        <p key={k} data-k={k}>
          {k}
        </p>
      ))}
    </div>
  );
}

test("text coming in or going out above keeps the reader where they were; at the top nothing moves", async () => {
  const rect = HTMLElement.prototype.getBoundingClientRect;
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    const parent = this.parentElement;
    if (this.dataset.k === undefined || !parent) return { top: 0, bottom: 300 } as DOMRect;
    const top = [...parent.children].indexOf(this) * 100 - parent.scrollTop;
    return { top, bottom: top + 100 } as DOMRect;
  };
  try {
    const view = render(<Page keys={["a", "b", "c", "d", "e"]} />);
    const box = view.getByTestId("box");
    // At the very top: what comes in there shows.
    view.rerender(<Page keys={["z", "a", "b", "c", "d", "e"]} />);
    expect(box.scrollTop).toBe(0);
    // Reading "c", 50 px into it: two paragraphs come in above, then one goes.
    box.scrollTop = 350;
    await act(async () => fireEvent.scroll(box));
    view.rerender(<Page keys={["z", "a", "n1", "n2", "b", "c", "d", "e"]} />);
    expect(box.scrollTop).toBe(550);
    view.rerender(<Page keys={["z", "n1", "n2", "b", "c", "d", "e"]} />);
    expect(box.scrollTop).toBe(450);
    // A change under it, or in it, moves nothing; the very paragraph read going away holds the next one.
    view.rerender(<Page keys={["z", "n1", "n2", "b", "c", "d", "x", "e"]} />);
    expect(box.scrollTop).toBe(450);
    view.rerender(<Page keys={["z", "n1", "n2", "b", "d", "x", "e"]} />);
    expect(box.scrollTop).toBe(350);
  } finally {
    HTMLElement.prototype.getBoundingClientRect = rect;
  }
});
