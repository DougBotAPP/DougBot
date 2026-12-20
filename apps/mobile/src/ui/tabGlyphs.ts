/**
 * The tab bar's own glyphs on Android (the redesign's five places: Conversas, Portal, Decisões, Revisão, Ferramentas;
 * iOS draws SF Symbols, docs/adr/doug-0070-native-chrome.md) as SVG documents, in two states: outline (unselected)
 * and filled or bolder (selected). They are template images: one opaque color, and the native tab bar tints them by
 * state. 24×24 viewBox, stroke 1.7 with round caps. Pure: `tabIcons.ts` rasterizes them with Skia.
 */

export const TAB_GLYPHS = ["chat", "portal", "decisions", "review", "tools", "bell"] as const;
export type TabGlyph = (typeof TAB_GLYPHS)[number];

/** A glyph and its state, as one name (the icon "family" of the tab bar takes a single name). */
export type TabGlyphKey = TabGlyph | `${TabGlyph}.selected`;

export function tabGlyphKey(glyph: TabGlyph, selected: boolean): TabGlyphKey {
  return selected ? `${glyph}.selected` : glyph;
}

export function parseTabGlyphKey(key: string): { glyph: TabGlyph; selected: boolean } | null {
  const selected = key.endsWith(".selected");
  const glyph = (selected ? key.slice(0, -".selected".length) : key) as TabGlyph;
  return TAB_GLYPHS.includes(glyph) ? { glyph, selected } : null;
}

export const TAB_GLYPH_STROKE = 1.7;
export const TAB_GLYPH_WEB_SCALE = 1.2;
export const TAB_GLYPH_BOLD = 2.3;

const f = (n: number) => Number(n.toFixed(3));

/** Shared vector geometry for each tab glyph so Android's Skia templates and web's SVG icons never drift. */
export const TAB_GLYPH_GEOMETRY = {
  chat: { bubble: "M4 5h16v11H9l-5 4z" },
  portal: {
    roof: "M3.5 9 10 3.5 16.5 9",
    outlineBody: "M5 7.8v6.7A1.5 1.5 0 0 0 6.5 16h2v-4h3v4h2a1.5 1.5 0 0 0 1.5-1.5V7.8",
    selectedBody: "M5 7.8 10 3.6l5 4.2v6.7a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 5 14.5ZM8.5 16v-4h3v4Z",
  },
  decisions: {
    circle: { cx: 12, cy: 12, r: 9 },
    check: "M8 12l3 3 5-6",
  },
  review: {
    outlineRect: { x: 3, y: 4.5, width: 14, height: 11, rx: 2.5 },
    outlinePlay: "m8.5 7.8 3.7 2.2-3.7 2.2z",
    selectedBody:
      "M5.5 4.5h9A2.5 2.5 0 0 1 17 7v6a2.5 2.5 0 0 1-2.5 2.5h-9A2.5 2.5 0 0 1 3 13V7a2.5 2.5 0 0 1 2.5-2.5ZM8.5 7.8v4.4l3.7-2.2Z",
  },
  tools: {
    tiles: [
      [4, 4],
      [13, 4],
      [4, 13],
      [13, 13],
    ] as readonly (readonly [number, number])[],
    size: 7,
    rx: 2,
  },
  bell: {
    body: "M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15z",
    clapper: "M10 20.5a2 2 0 0 0 4 0",
  },
} as const;

/**
 * The web sidebar's icons (`packages/ui` line icons, a 20 grid) drawn on the bar's 24 grid: scaled by 1.2, the stroke
 * narrowed by as much so it lands at the bar's 1.7. The bar draws them as templates (only alpha counts), so a
 * selected glyph either fills with its inner mark cut out by the even-odd rule, or, where the mark is a line, draws
 * bolder (as the system's search tab).
 */
const webGroup = (inner: string, color: string, width = TAB_GLYPH_STROKE) =>
  `<g transform="scale(${TAB_GLYPH_WEB_SCALE})" fill="none" stroke="${color}" stroke-width="${f(width / TAB_GLYPH_WEB_SCALE)}" stroke-linecap="round" stroke-linejoin="round">${inner}</g>`;

/** Portal: the redesign's house; selected, its body fills with the door cut out. */
function portalGlyph(selected: boolean, color: string): string {
  const roof = `<path d="${TAB_GLYPH_GEOMETRY.portal.roof}"/>`;
  if (!selected) return webGroup(`${roof}<path d="${TAB_GLYPH_GEOMETRY.portal.outlineBody}"/>`, color);
  return webGroup(
    `${roof}<path d="${TAB_GLYPH_GEOMETRY.portal.selectedBody}" fill="${color}" fill-rule="evenodd" stroke="none"/>`,
    color,
  );
}

/** Revisão: the sidebar's video frame with its play; selected, the frame fills with the play cut out. */
function reviewGlyph(selected: boolean, color: string): string {
  if (!selected) {
    const { x, y, width, height, rx } = TAB_GLYPH_GEOMETRY.review.outlineRect;
    return webGroup(
      `<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="${rx}"/><path d="${TAB_GLYPH_GEOMETRY.review.outlinePlay}"/>`,
      color,
    );
  }
  return webGroup(
    `<path d="${TAB_GLYPH_GEOMETRY.review.selectedBody}" fill="${color}" fill-rule="evenodd" stroke="none"/>`,
    color,
  );
}

/** The redesign's own lines, on the bar's 24 grid (no scale). */
const group = (inner: string, color: string, width = TAB_GLYPH_STROKE) =>
  `<g fill="none" stroke="${color}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round">${inner}</g>`;

/** Conversas: a speech bubble; selected, it fills. */
function chatGlyph(selected: boolean, color: string): string {
  const bubble = TAB_GLYPH_GEOMETRY.chat.bubble;
  return selected ? group(`<path d="${bubble}" fill="${color}"/>`, color) : group(`<path d="${bubble}"/>`, color);
}

/** Decisões: a check in a circle, bolder when selected. */
function decisionsGlyph(selected: boolean, color: string): string {
  const { cx, cy, r } = TAB_GLYPH_GEOMETRY.decisions.circle;
  return group(
    `<circle cx="${cx}" cy="${cy}" r="${r}"/><path d="${TAB_GLYPH_GEOMETRY.decisions.check}"/>`,
    color,
    selected ? TAB_GLYPH_BOLD : TAB_GLYPH_STROKE,
  );
}

/** Ferramentas: four tiles; selected, they fill. */
function toolsGlyph(selected: boolean, color: string): string {
  const fill = selected ? ` fill="${color}"` : "";
  const { tiles, size, rx } = TAB_GLYPH_GEOMETRY.tools;
  return group(
    tiles.map(([x, y]) => `<rect x="${x}" y="${y}" width="${size}" height="${size}" rx="${rx}"${fill}/>`).join(""),
    color,
  );
}

/** Notificações (the lab's shape, in Decisões' place): a bell; selected, it fills. */
function bellGlyph(selected: boolean, color: string): string {
  const { body, clapper } = TAB_GLYPH_GEOMETRY.bell;
  return group(`<path d="${body}"${selected ? ` fill="${color}"` : ""}/><path d="${clapper}"/>`, color);
}

/** The SVG document of a tab glyph in a state, drawn in `color` (any opaque color: it is a template). */
export function tabGlyphSvg(glyph: TabGlyph, selected: boolean, color = "#000000"): string {
  let body: string;
  switch (glyph) {
    case "chat":
      body = chatGlyph(selected, color);
      break;
    case "portal":
      body = portalGlyph(selected, color);
      break;
    case "decisions":
      body = decisionsGlyph(selected, color);
      break;
    case "review":
      body = reviewGlyph(selected, color);
      break;
    case "tools":
      body = toolsGlyph(selected, color);
      break;
    case "bell":
      body = bellGlyph(selected, color);
      break;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24">${body}</svg>`;
}
