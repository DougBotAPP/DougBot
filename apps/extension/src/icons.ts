/*
 * The panel's icons: drawn lines on a 24 grid, in the words' color (`currentColor`), never type glyphs, which every
 * system draws its own way (docs/adr/doug-0079-person-browser.md, addendum 2026-12-08).
 */

const PATHS = {
  send: ["M12 19V5", "M5.5 11.5 12 5l6.5 6.5"],
  stop: [],
  qa: ["M9.5 3.5h5", "M10.5 3.5v5.2L5.6 17.6a2 2 0 0 0 1.8 2.9h9.2a2 2 0 0 0 1.8-2.9l-4.9-8.9V3.5", "M7.6 14.5h8.8"],
  auto: ["M5 6.5 10.5 12 5 17.5", "M12.5 6.5 18 12l-5.5 5.5"],
  approve: ["M12 3.5 19 6.5v5c0 4.3-2.9 7.6-7 9-4.1-1.4-7-4.7-7-9v-5l7-3Z", "M9 12l2.2 2.2L15 10.4"],
  mark: ["M12 21s-6.5-5.6-6.5-11a6.5 6.5 0 0 1 13 0c0 5.4-6.5 11-6.5 11Z"],
  open: [
    "M14 4h6v6",
    "M20 4l-8.5 8.5",
    "M18 14v4.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 4 18.5v-11A1.5 1.5 0 0 1 5.5 6H10",
  ],
  down: ["M7 10l5 5 5-5"],
  right: ["M10 7l5 5-5 5"],
  check: ["M5 12.5l4.5 4.5L19 7.5"],
  summary: ["M5 7h14", "M5 12h14", "M5 17h9"],
  fill: ["M4 20h4L19 9l-4-4L4 16v4Z", "M13.5 6.5l4 4"],
  table: ["M4 9.5h16", "M10 9.5V19", "M6 5h12a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z"],
  settings: ["M4 7h9", "M17 7h3", "M4 17h3", "M11 17h9", "M15 5v4", "M9 15v4"],
  attach: ["M20 11.5 12.2 19.3a5 5 0 0 1-7.1-7.1l8.1-8.1a3.3 3.3 0 0 1 4.7 4.7l-8.1 8.1a1.7 1.7 0 0 1-2.4-2.4L15 7"],
  file: ["M14 3.5H7a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8.5Z", "M14 3.5v5h5"],
  download: ["M12 4.5v10", "M7.5 10.5 12 15l4.5-4.5", "M5 19.5h14"],
  latest: ["M12 5v14", "M5.5 12.5 12 19l6.5-6.5"],
  mic: ["M12 15a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3Z", "M6 11a6 6 0 0 0 12 0", "M12 17v3.5"],
  close: ["M7 7l10 10", "M17 7 7 17"],
  more: ["M6 12h.01", "M12 12h.01", "M18 12h.01"],
  back: ["M14 7l-5 5 5 5"],
  sun: [
    "M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z",
    "M12 3v1.5",
    "M12 19.5V21",
    "M3 12h1.5",
    "M19.5 12H21",
    "M5.6 5.6l1.1 1.1",
    "M17.3 17.3l1.1 1.1",
    "M5.6 18.4l1.1-1.1",
    "M17.3 6.7l1.1-1.1",
  ],
  // "Nova sessão": the app's pencil on a page.
  compose: [
    "M12 5H6.5A1.5 1.5 0 0 0 5 6.5v11A1.5 1.5 0 0 0 6.5 19h11a1.5 1.5 0 0 0 1.5-1.5V12",
    "M17.5 4.5l2 2L13 13h-2v-2l6.5-6.5Z",
  ],
  // "Sessões anteriores": a clock going back.
  history: ["M4.5 12a7.5 7.5 0 1 0 2.2-5.3", "M4.5 4.5v3.2h3.2", "M12 8.5V12l2.5 1.5"],
  // "Nova sessão em outra aba": a tab with a plus.
  tabPlus: [
    "M4 7.5A1.5 1.5 0 0 1 5.5 6H10l1.5 2h7A1.5 1.5 0 0 1 20 9.5v8a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17.5Z",
    "M12 11v5",
    "M9.5 13.5h5",
  ],
  globe: [
    "M12 20a8 8 0 1 0 0-16 8 8 0 0 0 0 16Z",
    "M4 12h16",
    "M12 4c2.2 2.2 3.3 4.9 3.3 8s-1.1 5.8-3.3 8c-2.2-2.2-3.3-4.9-3.3-8S9.8 6.2 12 4Z",
  ],
} as const;

export type IconName = keyof typeof PATHS;

const NS = "http://www.w3.org/2000/svg";
const DEFAULT_ICON_SIZE = 16;
const TEMPLATE_CACHE = new WeakMap<Document, Map<IconName, SVGSVGElement>>();

function buildIconTemplate(doc: Document, name: IconName): SVGSVGElement {
  const svg = doc.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(DEFAULT_ICON_SIZE));
  svg.setAttribute("height", String(DEFAULT_ICON_SIZE));
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", `icon icon--${name}`);
  if (name === "stop") {
    const r = doc.createElementNS(NS, "rect");
    r.setAttribute("x", "7");
    r.setAttribute("y", "7");
    r.setAttribute("width", "10");
    r.setAttribute("height", "10");
    r.setAttribute("rx", "2");
    r.setAttribute("fill", "currentColor");
    svg.append(r);
    return svg;
  }
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  // The "···" dots are round caps of a zero-length line: drawn thicker so they read as dots.
  svg.setAttribute("stroke-width", name === "more" ? "3" : "1.8");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  for (const d of PATHS[name]) {
    const p = doc.createElementNS(NS, "path");
    p.setAttribute("d", d);
    svg.append(p);
  }
  if (name === "mark") {
    const c = doc.createElementNS(NS, "circle");
    c.setAttribute("cx", "12");
    c.setAttribute("cy", "10");
    c.setAttribute("r", "2.4");
    svg.append(c);
  }
  return svg;
}

export function icon(name: IconName, size = DEFAULT_ICON_SIZE): SVGSVGElement {
  let byDoc = TEMPLATE_CACHE.get(document);
  if (!byDoc) {
    byDoc = new Map<IconName, SVGSVGElement>();
    TEMPLATE_CACHE.set(document, byDoc);
  }
  let template = byDoc.get(name);
  if (!template) {
    template = buildIconTemplate(document, name);
    byDoc.set(name, template);
  }
  const svg = template.cloneNode(true) as SVGSVGElement;
  if (size !== DEFAULT_ICON_SIZE) {
    const px = String(size);
    svg.setAttribute("width", px);
    svg.setAttribute("height", px);
  }
  return svg;
}
