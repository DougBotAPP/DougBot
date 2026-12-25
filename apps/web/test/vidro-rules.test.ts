import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * Rules of the glass (docs/adr/doug-0055-redesign-vidro.md) a stylesheet can break without any screen test seeing it,
 * read from the CSS itself. Each one came from a defect on a real screen (the owner's QA, 24 November 2026).
 */

const ROOT = join(import.meta.dir, "../../..");
const DIRS = ["apps/web/src", "packages/ui/src"];

function cssFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...cssFiles(path));
    else if (name.endsWith(".css")) out.push(path);
  }
  return out;
}

const sheets = DIRS.flatMap((d) => cssFiles(join(ROOT, d))).map((path) => ({
  path: relative(ROOT, path),
  css: readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\//g, ""),
}));

/** Every `selector { body }` of a sheet, innermost blocks (inside @media too). */
const rulesOf = (css: string) =>
  [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selector: (m[1] ?? "").trim(), body: m[2] ?? "" }));

describe("the glass's rules in every stylesheet", () => {
  test("an ⓘ's note keeps its ink plate: a rule that repaints every glass leaves it out, or its words vanish", () => {
    // The simple interface put its dark plate under the note's dark words (21 December 2026).
    const found = sheets.flatMap(({ path, css }) =>
      path.endsWith("simple-mode.css")
        ? rulesOf(css)
            .filter(({ body }) => /(^|[;\s])background(-color)?\s*:/.test(body))
            .flatMap(({ selector }) => [...selector.matchAll(/\.ac-glass(?![-\w])(?!:not\(\.ac-hint__bubble\))/g)])
            .map(() => path)
        : [],
    );
    expect(found).toEqual([]);
  });

  test("a button over the conversation is opaque: the words under it read through its label", () => {
    const vidro = sheets.find((s) => s.path.endsWith("styles/vidro.css"))?.css ?? "";
    for (const name of [".ac-new-messages", ".channel__latest-btn"]) {
      const bodies = rulesOf(vidro)
        .filter(({ selector, body }) => selector.includes(name) && /(^|[;\s])background\s*:/.test(body))
        .map(({ body }) => body);
      expect(bodies).toHaveLength(2);
      for (const body of bodies) expect(body).toContain("var(--vd-base)");
    }
  });

  test("words on an ink block read --on-ink: the ground's tokens turn see-through inside the glass panels and the words vanished", () => {
    // A picked option's letter (A, B, C) read --raised: an answered question card showed an empty white square.
    const seeThrough = "bg|surface|pane|raised|raised-2|surface-raised";
    const inked = new RegExp(`(?<![-\\w])(?:color|stroke):\\s*["']?var\\(--(?:${seeThrough})(?=[,)\\s])`, "g");
    const icons = ["extra.ts"].map((name) => {
      const path = `packages/ui/src/icons/${name}`;
      return { path, css: readFileSync(join(ROOT, path), "utf8") };
    });
    const found = [...sheets, ...icons].flatMap(({ path, css }) =>
      [...css.matchAll(inked)].map((m) => `${path}: ${m[0]}`),
    );
    expect(found).toEqual([]);
  });

  test("a segmented control is sized by --seg-h, never a bare height on its track: its options kept the default size", () => {
    const found = sheets.flatMap(({ path, css }) =>
      path.endsWith("packages/ui/src/styles/components.css")
        ? []
        : rulesOf(css)
            .filter(
              ({ selector, body }) =>
                selector.split(",").some((s) => /\.ac-seg(?![\w-])[^\s>+~()]*$/.test(s.trim())) &&
                /(^|[;\s])(height|min-height)\s*:/.test(body),
            )
            .map(({ selector }) => `${path}: ${selector.slice(-80)}`),
    );
    expect(found).toEqual([]);
  });

  test("a menu keeps the kit's 4 around its rows: no padding of its own outside the kit and the glass", () => {
    const OWNERS = [
      "packages/ui/src/styles/components.css",
      "packages/ui/src/styles/doug.css",
      "packages/ui/src/styles/vidro.css",
    ];
    const found = sheets.flatMap(({ path, css }) =>
      OWNERS.some((o) => path.endsWith(o))
        ? []
        : rulesOf(css)
            .filter(
              ({ selector, body }) =>
                selector.split(",").some((s) => /\.ac-menu(?![\w-])(--dropdown|--select|--at)?\s*$/.test(s.trim())) &&
                /(^|[;\s])padding(-inline|-block)?\s*:/.test(body),
            )
            .map(({ selector }) => `${path}: ${selector.slice(-80)}`),
    );
    expect(found).toEqual([]);
  });

  test("only typed text takes the microphone away: not files, not an agent at work (its stop stands beside it)", () => {
    const hides = sheets.flatMap(({ path, css }) =>
      rulesOf(css)
        .filter(({ selector, body }) => selector.includes(".ac-composer__mic") && /display\s*:\s*none/.test(body))
        .map(({ selector }) => `${path.split("/").at(-1)}: ${selector.trim().replace(/\s+/g, " ")}`),
    );
    expect(hides).toEqual([
      'vidro.css: .ac-composer[data-typed] .ac-composer__mic:not([data-on], [aria-pressed="true"], [data-state="working"])',
    ]);
  });

  test("floating overlay panels and dropzones inside glass panels restore --vd-base", () => {
    const vidro = sheets.find((s) => s.path.endsWith("styles/vidro.css"))?.css ?? "";
    const vidroRules = rulesOf(vidro);
    for (const panel of [
      ".thread-panel.thread-panel--docked",
      ".wa-dossier",
      ".wiki-nav",
      ".search-sheet",
      ".dr-loading",
      ".vr-pop",
      ".thread-panel.dm-side--float",
      ".lf-versions",
    ]) {
      const matching = vidroRules.filter(
        ({ selector, body }) => selector.includes(panel) && /(^|[;\s])background\s*:/.test(body),
      );
      expect(matching.length).toBeGreaterThan(0);
      for (const { body } of matching) expect(body).toContain("var(--vd-base)");
    }
    for (const dropzone of [".wa-conv__drop", "drive-dropzone", "wiki-dropzone"]) {
      const matching = vidroRules.filter(
        ({ selector, body }) => selector.includes(dropzone) && /(^|[;\s])background\s*:/.test(body),
      );
      expect(matching.length).toBeGreaterThan(0);
      for (const { body } of matching) expect(body).toContain("var(--vd-base)");
    }
    // The bands over a scrolled page paint from the tokens their own sheet reads.
    for (const band of [".wiki-top::before", ".thread-panel--wide[data-scrolled]::before"])
      expect(
        vidroRules.some(
          ({ selector, body }) => selector.includes(band) && /--(pane|bg):\s*var\(--vd-base\)/.test(body),
        ),
      ).toBe(true);
    expect(vidro).toMatch(/\.channel__acts\s*>\s*:not\([^)]*\.search-sheet/);
  });

  test("narrow-phone auth header collapses the logo wordmark and fixed widget headers wrap without clipping", () => {
    const authCss = sheets.find((s) => s.path.endsWith("components/auth.css"))?.css ?? "";
    expect(authCss).toMatch(
      /@media\s*\(max-width:\s*384px\)[\s\S]*\.auth__logo\s+\.ac-logo\s*>\s*:not\(\.ac-logo__mark\)\s*\{[^}]*display:\s*none/,
    );

    const widgetsCss = sheets.find((s) => s.path.endsWith("packages/ui/src/styles/widgets.css"))?.css ?? "";
    const widgetRules = rulesOf(widgetsCss);
    const fixedHead = widgetRules.find(({ selector }) => selector.trim() === ".wg--fixed .wg__head");
    expect(fixedHead?.body).toMatch(/flex-wrap:\s*wrap/);
    const fixedTitle = widgetRules.find(({ selector }) => selector.trim() === ".wg--fixed .wg__title");
    expect(fixedTitle?.body).toMatch(/overflow:\s*visible/);
    expect(fixedTitle?.body).toMatch(/white-space:\s*normal/);
  });

  test("a bubble whose name is left to screen readers keeps no empty line over its words", () => {
    const looks = sheets.find((s) => s.path.endsWith("chat/looks.css"))?.css ?? "";
    const head = rulesOf(looks).find(
      ({ selector }) =>
        selector === '.ac-msg[data-names="false"] .ac-msg__bubble-head:not(:has(.ac-msg__note, .ac-msg__status))',
    );
    expect(head?.body).toContain("position: absolute");
    expect(head?.body).toContain("clip-path: inset(50%)");
  });

  test("the body's text asks for no tabular figures: Inter's take the hyphen, and 'E-mail' read 'E - mail'", () => {
    const doug = sheets.find((s) => s.path.endsWith("styles/doug.css"))?.css ?? "";
    const body = rulesOf(doug).find(({ selector }) => selector === "html:root body");
    expect(body?.body).toMatch(/font-feature-settings\s*:/);
    expect(body?.body).not.toContain("tnum");
  });

  test("a code's boxes are never pills: a one-line field's round ends draw a box as tall as wide as an oval", () => {
    // ADR 0273 addendum 2026-12-08: the glass rounds one-line fields fully, and `CodeInput`'s boxes are fields.
    const pills = sheets.flatMap(({ path, css }) =>
      rulesOf(css)
        .filter(
          ({ selector, body }) => /\.ac-input(?![\w-])/.test(selector) && /border-radius\s*:\s*(999|9999)px/.test(body),
        )
        .map(({ selector }) => ({ path, selector })),
    );
    expect(pills.length).toBeGreaterThan(0);
    for (const pill of pills)
      expect(pill).toEqual({ path: pill.path, selector: expect.stringContaining(".ac-code__box") });
  });
  test("the closed search's magnifier sits in its circle's middle: a skin moves the glyph by --search-glyph-x, never left", () => {
    // The kit is in the base layer and the skins are not: Doug's `left: 12px` beat the kit's centring of the closed
    // search (8 in its 32 circle), and the magnifier stood 4 px right of the middle on Tarefas (8 December 2026). Only
    // Portal's and Decisões' phone pills, which never close, place their own glyph.
    const found = sheets.flatMap(({ path, css }) =>
      path.endsWith("packages/ui/src/styles/components.css")
        ? []
        : rulesOf(css)
            .filter(
              ({ selector, body }) =>
                selector.includes("ac-searchfield__icon") &&
                !/dc-search|ph-search/.test(selector) &&
                /(^|[;\s])(left|inset-inline-start|inset)\s*:/.test(body),
            )
            .map(({ selector }) => `${path}: ${selector}`),
    );
    expect(found).toEqual([]);
  });
  test("an event pill's action keeps a plate: without one, 'Trocar' under 'Respondi com…' read as loose bold words", () => {
    // The Doug's pill dropped the action's border and fill for a 999 corner and nothing under it (13 December 2026).
    const vidro = sheets.find((s) => s.path.endsWith("styles/vidro.css"))?.css ?? "";
    const plated = rulesOf(vidro).filter(
      ({ selector, body }) =>
        selector.startsWith("[data-theme] .ac-eventpill__action") &&
        !selector.includes(":hover") &&
        /(^|[;\s])background\s*:\s*var\(--vd-pill\)/.test(body),
    );
    expect(plated).toHaveLength(1);
    // No skin takes it away again outside the compact look, whose actions are words in the line (the kit's own
    // segments after a hairline are the frame without a skin).
    const bare = sheets.flatMap(({ path, css }) =>
      path.endsWith("packages/ui/src/styles/components.css")
        ? []
        : rulesOf(css)
            .filter(
              ({ selector, body }) =>
                /\.ac-eventpill__action(?![\w-])/.test(selector) &&
                !/compact|:hover/.test(selector) &&
                /(^|[;\s])background\s*:\s*(none|transparent)/.test(body),
            )
            .map(({ selector }) => `${path}: ${selector}`),
    );
    expect(bare).toEqual([]);
  });
});
