import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();

import { act, cleanup, render } from "@testing-library/react";
import { LIST_STAGGER_MS, List } from "../src";

afterEach(() => cleanup());

const css = () => Bun.file(new URL("../src/styles/components.css", import.meta.url).pathname).text();
const wait = (ms: number) => act(() => new Promise((r) => setTimeout(r, ms)));

describe("motion", () => {
  test("enters and exits are short and live only inside a no-preference block", async () => {
    const all = await css();
    // The motion block alone: from its heading to the next part of the sheet.
    const start = all.indexOf("Motion (docs/adr/doug-0078-motion-tokens.md)");
    const section = all.slice(start, all.indexOf("Design system 2026-10", start));
    expect(start).toBeGreaterThan(0);
    expect(section.length).toBeGreaterThan(100);
    const outside = section.replace(/@media \(prefers-reduced-motion: no-preference\) \{[\s\S]*?\n\}/g, "");
    expect(outside).not.toMatch(/\banimation(-name)?:/);
    // Durations are the motion tokens, never a number written here (docs/adr/doug-0078-motion-tokens.md), and opacity
    // and transform only (no layout properties in the keyframes).
    expect(section).not.toMatch(/animation: [\w-]+ \d/);
    for (const d of section.matchAll(/animation: [\w-]+ (var\([^)]+\))/g))
      expect(["var(--dur-fast)", "var(--dur-pop)", "var(--dur-base)", "var(--dur-msg)", "var(--dur-panel)"]).toContain(
        d[1] ?? "",
      );
    // Exits are faster than entrances; ⌘K, opened by keyboard many times a day, has none.
    expect(section).toContain('.ac-dialog[data-state="closed"]');
    expect(section).toContain('.ac-menu[data-state="closed"]');
    expect(section).toContain(".ac-toast[data-leaving]");
    expect(all).not.toMatch(/\.ac-palette(__scrim)?\[data-state="open"\] \{\s*animation/);
    for (const exit of section.matchAll(/\[data-state="closed"\][^{]*\{\s*animation: [\w-]+ ([^ ]+)/g))
      expect(["var(--dur-fast)", "var(--dur-base)"]).toContain(exit[1] ?? "");
    for (const block of all.matchAll(/@keyframes ([\w-]+) \{([\s\S]*?)\n\}/g)) {
      expect({ name: block[1], layout: /\b(width|height|top|left|margin|padding):/.test(block[2] ?? "") }).toEqual({
        name: block[1],
        layout: false,
      });
    }
  });

  test("a list staggers its rows only when it first appears", async () => {
    const { container } = render(
      <List>
        <div>Ada</div>
        <div>Atlas</div>
      </List>,
    );
    const list = container.querySelector(".ac-list") as HTMLElement;
    expect(list.classList.contains("ac-list--stagger")).toBe(true);
    await wait(LIST_STAGGER_MS + 30);
    expect(list.classList.contains("ac-list--stagger")).toBe(false);
  });
});
