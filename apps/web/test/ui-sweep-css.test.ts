import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** What the sweep of every screen on 19 December 2026 found, held where each was fixed. */
const read = (path: string) => readFileSync(join(import.meta.dir, "../../..", path), "utf8");
const rule = (css: string, selector: string) => {
  const from = css.indexOf(`${selector} {`);
  expect(from).toBeGreaterThan(-1);
  return css.slice(from, css.indexOf("}", from));
};

test("a button that is off is never painted lit", () => {
  const lit =
    /html\[data-shape="lab"\]\s*:is\(([\s\S]*?)\):not\(:focus-visible\) \{\s*background: var\(--lab-lime-bg\)/;
  const group = lit.exec(read("apps/web/src/lab.css"))?.[1];
  expect(group).toContain('.ac-btn--primary:not(:where(:disabled, [aria-disabled="true"])');
});

test("a request's head lies on the glass with no plate, and its bar floats only where the request has its own column", () => {
  const css = read("apps/web/src/pages/approvals.css");
  const head = rule(css, "\n.ap-review__head");
  expect(head).not.toContain("sticky");
  expect(head).not.toContain("background");
  expect(read("packages/ui/src/styles/vidro.css")).not.toContain(".ap-review__head");
  const stacked = css.slice(css.indexOf("@media (max-width: 940px), (max-height: 559px)"));
  expect(rule(stacked, "  .ap-review > .ap-bar--float")).toContain("position: relative");
  expect(rule(stacked, "  .ap-review")).toContain("min-height: 0");
});

test("a decision's button gives way inside its card, and takes the line under the words when it is long", () => {
  const css = read("apps/web/src/pages/decisions.css");
  expect(rule(css, "\n.dc-row")).toContain("flex-wrap: wrap");
  for (const acts of ["\n.dc-row__act", "\n.dc-row__acts"]) {
    expect(rule(css, acts)).toContain("flex: 0 1 auto");
    expect(rule(css, acts)).toContain("max-width: 100%");
  }
  expect(rule(css, "\n.dc-row :is(.dc-row__act .ac-btn, .ac-btn.dc-row__act)")).toContain("white-space: normal");
});

test("a client's row on a phone gives its words the width: the badge goes under them", () => {
  const css = read("apps/web/src/pages/lab/lab-pages.css");
  expect(rule(css, "\n.lab-rows__title")).toContain("overflow-wrap: break-word");
  expect(rule(css, "  .lab-rows__row > .lab-rows__badge")).toContain("grid-column: 2");
});

test("the phone's tab bar takes its room once: where a page scrolls in its own box, only there", () => {
  const css = read("packages/ui/src/styles/vidro.css");
  expect(css).toMatch(
    /\[data-theme\] \.shell\[data-vd-tabbar\] \.shell__main\[data-own-scroll-pad\] \{\s*padding-bottom: 0;/,
  );
  expect(read("apps/web/src/routes/org.$orgId.home.tsx")).toContain("ownScrollPad=");
  expect(read("apps/web/src/routes/org.$orgId.portal.tsx")).toContain("ownScrollPad=");
});

test("words on a solid accent read in both themes: never the lime's dark ink on the light stage's deep green", () => {
  const sheets = [...new Bun.Glob("{apps/web,packages/ui}/src/**/*.css").scanSync(join(import.meta.dir, "../../.."))];
  const wrong: string[] = [];
  for (const path of sheets) {
    const css = read(path).replace(/\/\*[\s\S]*?\*\//g, "");
    for (const [, selector = "", body = ""] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (!/background(-color)?: var\(--(vd-accent|agent)[,)]/.test(body)) continue;
      const ink = /(?<![-\w])color: ([^;]+)/.exec(body)?.[1];
      if (ink && !/^var\(--(on-agent|vd-on-accent)\b/.test(ink)) wrong.push(`${path} ${selector.trim()}: ${ink}`);
    }
  }
  expect(wrong).toEqual([]);
  const vidro = read("packages/ui/src/styles/vidro.css");
  expect(vidro).toContain("--vd-accent: #367300;\n  --vd-on-accent: #fff;");
  expect(vidro).toContain("--on-agent: var(--vd-on-accent);");
});

test("the board's foot fades at the page's edge on a phone, past the tab bar's room", () => {
  const css = read("apps/web/src/pages/portal.css");
  expect(css).toMatch(/\.portal-edge \{\s*position: sticky;[^}]*bottom: calc\(-1 \* var\(--vd-tabbar-room, 0px\)\)/);
});

test("what floats at the foot of a page stands over the phone's tab bar, and the toast over both", () => {
  const room = "bottom: calc(12px + var(--vd-tabbar-room, 0px))";
  expect(read("apps/web/src/layout.css")).toContain(room);
  expect(read("apps/web/src/pages/drive.css")).toContain(room);
  const glass = read("packages/ui/src/styles/vidro.css");
  expect(glass).toContain("[data-theme] body[data-drive-selbar] .ac-toasts {");
  expect(glass).toContain("[data-theme] body[data-vd-tabbar] .ac-toasts {");
});

test("the decisions stand two across only while each keeps room for its words", () => {
  expect(rule(read("apps/web/src/pages/decisions.css"), "\n.dc-grid")).toContain("max(340px, 50% - 6px)");
});

test("in the list of notices the Doug never stands over the words above a card", () => {
  expect(rule(read("apps/web/src/pages/notifications.css"), ".nt-wait__cards .rq__peek")).toContain("display: none");
});

test("a floating layer with its blur off is solid", () => {
  expect(read("packages/ui/src/styles/vidro.css")).toContain("var(--vd-float-solid, 94%)");
  expect(read("apps/web/src/lab.css")).toContain("--vd-float-solid: 100%");
});

test("the agent's pane keeps its own edges when it floats, and its profile stacks by the room it has", () => {
  expect(rule(read("packages/ui/src/styles/vidro.css"), "\n.dm-side--float .vd-runpane")).toContain("padding:");
  expect(read("apps/web/src/layout.css")).toContain("@container agp-over (max-width: 800px)");
});

test("the × of a request over the composer never falls on a row of its own", () => {
  expect(rule(read("apps/web/src/components/ask-dock.css"), "\n.ask-dock__close")).toContain("position: absolute");
});

test("a contact's CRM covers the conversation where there is no room beside it", () => {
  const css = read("apps/web/src/pages/whatsapp.css");
  const narrow = css.slice(css.indexOf("@media (max-width: 1120px)"));
  expect(narrow).toMatch(/\.wa-dossier,\s*\.wa-crm \{\s*position: absolute/);
});

test("an empty place is a quiet plate, never dashed", () => {
  expect(rule(read("packages/ui/src/styles/components.css"), "\n.ac-empty")).not.toMatch(/border[^;]*dashed/);
});

// The second half of a language lands after the first draw: a `<Trans>` with no `t` is kept as it was drawn and shows
// the key ("settings.about.license") until the page is left.
test("every <Trans> takes the reader's t, so it draws again when its words arrive", () => {
  const files = [...new Bun.Glob("apps/web/src/**/*.tsx").scanSync(join(import.meta.dir, "../../.."))];
  const without = files.filter((path) => /<Trans(?!\s+t=\{t\})\s/.test(read(path)));
  expect(without).toEqual([]);
});

test("nothing stands on the window's own buttons in the Mac and Windows apps", () => {
  const css = read("apps/web/src/desktop.css");
  // The Mac's room stays at a narrow width: only where no button floats over the left end it goes.
  expect(css).toMatch(
    /html:is\(\[data-desktop="windows"\], \[data-desktop="linux"\], \[data-fullscreen\]\) \.titlebar \{\s*--titlebar-lights: 8px/,
  );
  expect(css).not.toMatch(/\n {2}\.titlebar \{[^}]*--titlebar-lights/);
  expect(css).toMatch(/\.thread-panel__scrim, \.lv-stage\) \{\s*top: var\(--titlebar-h\)/);
  expect(css).toMatch(/\.sidebar\.lab-side \{\s*padding-top: calc\(var\(--titlebar-h\) \+ 8px\)/);
  for (const [path, bar] of [
    ["apps/web/src/pages/legal.css", ".legal__bar"],
    ["apps/web/src/components/install/install.css", ".dlp__bar"],
  ] as const)
    expect(rule(read(path), `\n${bar}`)).toContain("--desktop-strip-h");
});
