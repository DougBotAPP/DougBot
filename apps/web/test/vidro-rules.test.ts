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

  test("words on an ink block read --on-ink: --bg is see-through inside the glass panels and the words vanished", () => {
    const found = sheets.flatMap(({ path, css }) =>
      [...css.matchAll(/(?<![-\w])color:\s*var\(--bg\)/g)].map((m) => `${path}: ${m[0]}`),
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

  test("attaching files leaves the microphone available until text is typed or Send is stopping an agent", () => {
    const vidro = sheets.find((s) => s.path.endsWith("styles/vidro.css"))?.css ?? "";
    expect(vidro).not.toMatch(/\.ac-composer:has\(\.ac-composer__send\[data-ready\]\)\s*\.ac-composer__mic/);
    expect(vidro).toMatch(
      /\.ac-composer:is\(\[data-typed\],\s*:has\(\.ac-composer__send\[data-mode="stop"\]\)\)\s*\.ac-composer__mic/,
    );
  });

  test("what floats over a panel's words never keeps its see-through fills: the two texts read as one", () => {
    const vidro = sheets.find((s) => s.path.endsWith("styles/vidro.css"))?.css ?? "";
    const rules = rulesOf(vidro);
    const seeThrough = rules.filter(({ body }) => /--pane:\s*transparent/.test(body));
    expect(seeThrough.length).toBeGreaterThan(0);
    // A DM's side floating over the conversation is outside the glass.
    for (const { selector } of seeThrough)
      expect(selector).not.toMatch(/\.dm-side(?!:where\(:not\(\.dm-side--float\)\)|[\w-])/);
    // Floating from inside a panel, these bring the opaque ground back.
    for (const name of [".wiki-nav", ".lf-versions", ".wiki-top::before", ".thread-panel--wide[data-scrolled]::before"])
      expect(
        rules.some(({ selector, body }) => selector.includes(name) && /--(pane|bg):\s*var\(--vd-base\)/.test(body)),
      ).toBe(true);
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
});
