import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { setupDom } from "../testing/dom";

setupDom();

import { cleanup, render } from "@testing-library/react";
import { Diff, type DiffLine, diffBlocks } from "../src/components/Diff";

afterEach(cleanup);

test("7c19851b6a: every added or removed line and prose block gets a tint without an edge bar", () => {
  const css = readFileSync(new URL("../src/styles/components.css", import.meta.url), "utf8");
  const rules = Array.from(css.matchAll(/([^{}]+)\{([^{}]*)\}/g));
  for (const prose of [true, false]) {
    const mode = prose ? "block" : "line";
    for (const n of [1, 2, 4, 8]) {
      const lines: DiffLine[] = (["add", "same", "del", "add"] as const).flatMap((kind) =>
        Array.from({ length: n }, (_, i) => ({ kind, text: i ? "🙂" : "" })),
      );
      const { container, unmount } = render(
        <Diff
          addedLabel="added"
          removedLabel="removed"
          lines={lines}
          prose={prose ? { render: (text) => text, folded: String } : undefined}
        />,
      );
      const expected = prose ? diffBlocks(lines) : lines;
      for (const kind of ["add", "del"]) {
        const selector = `.ac-diff__${mode}--${kind}`;
        const nodes = container.querySelectorAll(selector);
        expect(nodes.length).toBe(expected.filter((x) => x.kind === kind).length);
        const style = rules
          .filter(([, selectors]) =>
            selectors?.split(",").some((s) => s.trim() === selector || s.trim() === `.ac-diff__${mode}`),
          )
          .map((r) => r[2])
          .join("\n");
        expect(style).toContain(kind === "add" ? "var(--ok)" : "var(--danger)");
        expect(style).not.toMatch(/box-shadow|border-(left|right|inline)/);
        for (const node of nodes)
          expect(node.querySelector(".ac-visually-hidden")?.textContent).toBe(kind === "add" ? "added" : "removed");
      }
      unmount();
    }
  }
});
