import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bundleCss,
  compare,
  coverage,
  cssSheets,
  edgesOf,
  geometryShard,
  keyOf,
  lasting,
  playwrightChromes,
  SELF_TESTED,
} from "./check";

describe("geometry check", () => {
  test("a new offender is new at its width, and words or size never make one", () => {
    const f = { rule: "edge", el: "a.ac-btn", box: "li.home-row", px: 1, text: "Abrir" };
    expect(keyOf(f, 320)).toBe("edge@320 a.ac-btn in li.home-row");
    expect(keyOf({ ...f, px: 5, text: "Responder" }, 320)).toBe(keyOf(f, 320));
    expect(keyOf(f, 1280)).not.toBe(keyOf(f, 320));
  });

  test("a finding named only by the kit's classes is keyed by its place too, so one entry can't excuse every screen", () => {
    const f = { rule: "edge", el: "button.ac-btn.ac-btn--sm", box: "section.ac-card", px: -93 };
    expect(keyOf({ ...f, at: "div.ai-panel" }, 320)).toBe(
      "edge@320 button.ac-btn.ac-btn--sm in section.ac-card at div.ai-panel",
    );
    expect(keyOf({ ...f, at: "div.home-row" }, 320)).not.toBe(keyOf({ ...f, at: "div.ai-panel" }, 320));
  });

  test("a sliver gone in a taller window was content as long as the window, not the layout: only one that stays fails", () => {
    const sliver = (el: string, box?: string) => ({ rule: "sliver", el, ...(box ? { box } : {}), px: 2 });
    const edge = { rule: "edge", el: "a.ac-btn", box: "li.home-row", px: 1 };
    const found = [sliver("main.shell__main"), sliver("div", "div.ac-menu.ac-menu--select"), edge];
    expect(lasting(found, [sliver("div", "div.ac-menu.ac-menu--select")], 1280)).toEqual([found[1], edge]);
    // Named by the box around it, a nameless one excuses no other nameless box.
    expect(keyOf(found[1] as (typeof found)[number], 320)).toBe("sliver@320 div in div.ac-menu.ac-menu--select");
  });

  test("only what the baseline doesn't know fails; what got fixed is listed", () => {
    expect(compare(["a", "b", "b"], ["b", "c"])).toEqual({ fresh: ["a"], gone: ["c"] });
  });

  test("with no Chrome installed, Playwright's newest Chromium will do", () => {
    const home = mkdtempSync(join(tmpdir(), "geometry-home-"));
    for (const v of ["1200", "1248"]) {
      const dir = join(home, ".cache/ms-playwright", `chromium-${v}`, "chrome-linux");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "chrome"), "#!/bin/sh\n");
    }
    const was = process.env.HOME;
    process.env.HOME = home;
    try {
      expect(playwrightChromes()[0]).toBe(join(home, ".cache/ms-playwright/chromium-1248/chrome-linux/chrome"));
    } finally {
      process.env.HOME = was;
    }
  });

  test("a pair is a parent and a child with their classes, void tags closing themselves", () => {
    const edges = edgesOf('<ul class="list"><li><input class="x"><b>a</b></li></ul>');
    expect([...edges]).toEqual(["root>ul.list", "ul.list>li.", "li.>input.x", "li.>b."]);
  });

  test("a screen that adds no new pair isn't laid out again, whatever order they came in", () => {
    const html: Record<string, string> = {
      a: '<div class="a"><span class="c"></span></div>',
      b: '<div class="a"><span class="c"></span></div><div class="a"></div>',
      c: '<div class="a"><em></em></div>',
    };
    expect(coverage(["c", "b", "a"], (name) => html[name] as string)).toEqual(["a", "c"]);
  });

  test("CI's archive and all shards together measure the local selection exactly once", () => {
    const names = Array.from({ length: 19 }, (_, i) => `${i}.html`);
    const read = (file: string) => `<div class="page-${Number.parseInt(file, 10) % 13}"></div>`;
    const local = coverage(names, read);
    const unpacked = coverage([...local].reverse(), read);
    expect(unpacked).toEqual(local);
    const parts = [1, 2, 3, 4].map((n) => geometryShard(unpacked, `${n}/4`));
    expect(parts.map((part) => part.length)).toEqual([4, 3, 3, 3]);
    expect(parts.flat().sort()).toEqual(local);
    for (const bad of ["", "0/4", "1/0", "5/4", "1/14", "1/2x"]) {
      expect(() => geometryShard(unpacked, bad)).toThrow();
    }
  });

  test("selecting in each web shard and again over their union picks the whole suite's screens", () => {
    // Screens sharing pairs in many ways, dealt out to the shards in several orders.
    const html = (i: number) =>
      [i % 7, i % 11, (i * i) % 13, (i * 5) % 17].map((c, k) => `<p class="k${k}-${c}"></p>`).join("");
    const names = Array.from({ length: 400 }, (_, i) => `${Bun.hash(String(i)).toString(36)}.html`);
    const read = (name: string) => html(names.indexOf(name));
    const whole = coverage(names, read);
    for (const deal of [(i: number) => i % 6, (i: number) => Math.floor(i / 67), (i: number) => (i * i + 3) % 6]) {
      const shards = Array.from({ length: 6 }, (_, s) => names.filter((_, i) => deal(i) === s));
      const union = [...new Set(shards.flatMap((shard) => coverage(shard, read)))];
      expect(coverage(union, read)).toEqual(whole);
    }
  });

  test("every rule the run checks has an offender and a sound twin in the fixture, the floating panes, cards' sides, icon gaps and square icon buttons too", () => {
    const fixture = readFileSync(join(import.meta.dir, "fixture.html"), "utf8");
    const rules = readFileSync(join(import.meta.dir, "rules.js"), "utf8");
    const check = readFileSync(join(import.meta.dir, "check.ts"), "utf8");
    for (const rule of ["floating", "inset", "icongap", "square"]) expect(SELF_TESTED).toContain(rule);
    for (const rule of [
      "squarecol",
      "rim",
      "inlinebase",
      "iconmid",
      "fieldwidth",
      "corner",
      "nest",
      "clip",
      "cascadeorder",
    ])
      expect(SELF_TESTED).toContain(rule);
    for (const rule of ["pagetop", "groupedge", "menuitem", "rowpad", "emptyselect", "toolorder", "toolrow", "captop"])
      expect(SELF_TESTED).toContain(rule);
    for (const rule of ["timeedge", "panefill", "bleed", "stampout", "stampover"]) expect(SELF_TESTED).toContain(rule);
    // Words squeezed beside actions, a lone main button on a phone, buttons 8 apart and never split by words before
    // them, one height in a row, a fact on one line, Desfazer in its sentence, a count that calls on someone readable
    // on what's behind it.
    for (const rule of [
      "squeeze",
      "loneprimary",
      "btngap",
      "btnsplit",
      "toolheight",
      "factwrap",
      "undoinline",
      "countfill",
    ])
      expect(SELF_TESTED).toContain(rule);
    // A control's own absolute pseudo-element is held by the control, never stretched over its neighbours.
    expect(SELF_TESTED).toContain("loosehit");
    // A phone's tab bar covers no control that can't scroll out from under it.
    expect(SELF_TESTED).toContain("undertabs");
    // A calendar item never covers another: what meets sits beside it.
    expect(SELF_TESTED).toContain("calstack");
    // The working line's stop is at its end before its time comes, not beside its words.
    expect(SELF_TESTED).toContain("barend");
    // A task card's line of facts wraps between facts, never inside one.
    for (const twin of ["bad-factwrap--line", "good-factwrap--line"]) expect(fixture).toContain(twin);
    // A title in a row that wraps a word a line is squeezed; one long address wrapping its full lines is not.
    for (const twin of ["bad-wordwrap--row", "good-wordwrap--url"]) expect(fixture).toContain(twin);
    // A dialog's quiet line touches no bubble of the page behind it; on a bubble of its own dialog it does.
    for (const twin of ["good-quiet--layers", "bad-quiet--dialog"]) expect(fixture).toContain(twin);
    // A kit button's words sit in its label: cut by a box around it the button is named, ended by its own "…" nothing is.
    for (const twin of ["bad-clipped--label", "good-clipped--label"]) expect(fixture).toContain(twin);
    expect(rules).toContain('".ac-facts__value, .ac-factline__fact"');
    // A word broken at its syllables in a box that hyphenates (a narrow calendar item's title) is no midword.
    expect(fixture).toContain("good-midword--hyphens");
    // The face on a menu's top that changes the photo (`MenuFace`) is no row: neither its height nor its room.
    for (const twin of ["good-menuitem--face", "good-rim--face"]) expect(fixture).toContain(twin);
    // A chip field grown to a second line of tokens is still the stack's height on its first.
    expect(fixture).toContain("good-fieldwidth--grown");
    for (const rule of SELF_TESTED) {
      expect(fixture).toContain(`bad-${rule}`);
      expect(fixture).toContain(`good-${rule}`);
      expect(`${rules}${check}`).toContain(`rule: "${rule}"`);
    }
  });

  test("the reverse CSS order holds the same sheets: the page sheets backwards, then the app's entry last", () => {
    const app = cssSheets("app");
    const reverse = cssSheets("reverse");
    expect(app[0]).toBe("src/styles.css");
    expect(app).not.toContain("src/app-shell/shell.css");
    expect(app.filter((f) => f.startsWith("src/pages/widgets/"))).toEqual(["src/pages/widgets/widgets-page.css"]);
    expect(app).toContain("src/components/artifacts/delivery-kit.css");
    expect(reverse.at(-1)).toBe("src/styles.css");
    expect([...reverse].sort()).toEqual([...app].sort());
    expect(reverse.slice(0, -1)).toEqual(app.slice(1).reverse());
    expect(app.length).toBeGreaterThan(10);
  });

  test("the check's CSS keeps the kit and the app's base sheets in their layer, as the build does", async () => {
    const out = mkdtempSync(join(tmpdir(), "geometry-css-"));
    const css = readFileSync(join(out, await bundleCss(out)), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const blocks: [string, number, number][] = [];
    for (const m of css.matchAll(/@layer\s+([\w-]+)\s*\{/g)) {
      let depth = 0;
      let end = m.index + m[0].length - 1;
      for (; end < css.length; end++) {
        if (css[end] === "{") depth++;
        else if (css[end] === "}" && --depth === 0) break;
      }
      blocks.push([m[1] as string, m.index, end]);
    }
    const layerOf = (selector: RegExp) => {
      const at = css.search(selector);
      expect(at).toBeGreaterThanOrEqual(0);
      return blocks.find(([, start, end]) => at > start && at < end)?.[0];
    };
    expect(layerOf(/\n\s*\.ac-card\s*\{/)).toBe("base");
    expect(layerOf(/\n\s*\.page-title\s*\{/)).toBe("base");
    expect(layerOf(/\n\s*\.roles-list\s*\{/)).toBeUndefined();
  });
});
