import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { Avatar } from "../src/components/Avatar";
import { BREATH_S, breathPhase, resetAvatarMotion, watchAvatarMotion } from "../src/components/avatar-motion";
import { setupDom } from "../testing/dom";

setupDom();

const css = (f: string) => readFileSync(new URL(`../src/styles/${f}`, import.meta.url), "utf8");

describe("avatar motion (doug-0084)", () => {
  test("a photo keeps its initials under it while it loads, in the same cell", () => {
    const html = renderToStaticMarkup(<Avatar name="Ada Lovelace" imageUrl="https://example.com/a.png" />);
    expect(html).toContain('class="ac-avatar__initials"');
    expect(html).toContain("<img");
    expect(html.indexOf("ac-avatar__initials")).toBeLessThan(html.indexOf("<img"));
  });

  test("a bot gets its own place in the breath, within one breath", () => {
    const html = renderToStaticMarkup(<Avatar kind="agent" name="Rosa" />);
    expect(html).toMatch(/--bot-fase:-?\d/);
    for (const seed of [0, 1.5, 9.99]) {
      const s = Number.parseFloat(breathPhase(seed));
      expect(s).toBeLessThanOrEqual(0);
      expect(s).toBeGreaterThan(-BREATH_S);
    }
  });

  test("every loop and entry lives under no-preference, and only moves transform and opacity", () => {
    for (const f of ["components.css", "doug.css"]) {
      const sheet = css(f);
      for (const name of ["ac-avatar-in", "db-respira", "db-pronto"]) {
        const at = sheet.indexOf(`@keyframes ${name}`);
        if (at < 0) continue;
        const body = sheet.slice(at, sheet.indexOf("\n}\n", at));
        const props = [...body.matchAll(/^\s+([a-z-]+):/gm)].map((m) => m[1]);
        for (const p of props) expect(p ?? "").toMatch(/^(transform|opacity)$/);
      }
    }
    const doug = css("doug.css");
    const breath = doug.indexOf("animation: db-respira");
    expect(doug.lastIndexOf("@media (prefers-reduced-motion: no-preference)", breath)).toBeGreaterThan(
      doug.lastIndexOf("}\n}\n", breath),
    );
  });

  test("one observer for every face marks the ones out of sight, and lets go", () => {
    const made: { cb: (e: { target: Element; isIntersecting: boolean }[]) => void; seen: Set<Element> }[] = [];
    const was = globalThis.IntersectionObserver;
    globalThis.IntersectionObserver = class {
      seen = new Set<Element>();
      constructor(public cb: (e: { target: Element; isIntersecting: boolean }[]) => void) {
        made.push(this);
      }
      observe(el: Element) {
        this.seen.add(el);
      }
      unobserve(el: Element) {
        this.seen.delete(el);
      }
      disconnect() {}
    } as unknown as typeof IntersectionObserver;
    // Another file in the same run may have made the shared observer already: start from none.
    resetAvatarMotion();
    try {
      const a = document.createElement("span");
      const b = document.createElement("span");
      const stopA = watchAvatarMotion(a);
      const stopB = watchAvatarMotion(b);
      expect(made.length).toBe(1);
      made[0]?.cb([
        { target: a, isIntersecting: false },
        { target: b, isIntersecting: true },
      ]);
      expect(a.hasAttribute("data-offscreen")).toBe(true);
      expect(b.hasAttribute("data-offscreen")).toBe(false);
      stopA();
      stopB();
      expect(a.hasAttribute("data-offscreen")).toBe(false);
      expect(made[0]?.seen.size).toBe(0);
    } finally {
      globalThis.IntersectionObserver = was;
      resetAvatarMotion();
    }
  });
});
