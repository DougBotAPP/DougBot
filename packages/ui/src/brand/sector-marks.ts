import { AGENT_GRADIENTS, gradientOf, mixHex } from "../agent/engine.js";
import { BoundedMap } from "../bounded-map";

export interface SectorLook {
  color?: string;
  icon?: string;
}

const glass = (path: string) => `<path d="${path}" fill="url(#glass)" stroke="url(#rim)" stroke-width=".8"/>`;
const silver = (path: string) =>
  `<path d="${path}" fill="url(#silver)" stroke="#41485c" stroke-opacity=".35" stroke-width=".6"/>`;
const light = (path: string, width = 2) => `<path d="${path}" fill="none" stroke="white" stroke-width="${width}"/>`;
const facet = (path: string) => `<path d="${path}" fill="white" fill-opacity=".32"/>`;
const shade = (path: string) => `<path d="${path}" fill="#15132e" fill-opacity=".22"/>`;

const drawings = {
  bolt: [
    glass(
      "M18.8 1.8c1-1 2.5-.2 2.1 1.2l-3.1 9.1h8.1c1.4 0 1.9 1.5.9 2.5L12.1 30c-1 1-2.5.2-2-1.3l3.6-10H6c-1.4 0-2-1.5-1.1-2.5Z",
    ),
    facet("M19.5 2.5 14 14.9 5.3 17.4Z"),
    shade("M5.2 17.5 14 15l11.7-1.8-11.9 5.2H6Z"),
    facet("M14 18.6 25.7 13 11.4 29.2Z"),
  ],
  bulb: [
    silver("M11 21h10v3c0 3-2.2 5.8-5 5.8S11 27 11 24Z"),
    shade("M11 22h10v2l-10 1Zm.8 4 8.6-.9-.7 1.5-7.1.8Z"),
    glass(
      "M10.8 21.5C10 18.6 5.6 16.3 5.6 11a10.4 10.4 0 0 1 20.8 0c0 5.3-4.4 7.6-5.2 10.5q-.3 1-1.6 1h-7.2q-1.3 0-1.6-1Z",
    ),
    light("M9.3 10a6.6 6.6 0 0 1 5-5.6", 2.3),
    light("m12.4 12.3 3.6 3.4 3.6-3.4M16 15.7v6.2", 1.9),
  ],
  shield: [
    glass(
      "M14.4 2.1q1.6-.7 3.2 0L26 5.6q2 .8 2 3v5.1c0 7.8-4.4 13-11.1 16.1q-.9.4-1.8 0C8.4 26.7 4 21.5 4 13.7V8.6q0-2.2 2-3Z",
    ),
    facet("M16 4 6 8.1v5.6Q6 23 16 28Z"),
    light("m10.5 15 3.7 3.8 7.6-8", 3),
  ],
  code: [
    silver("M17.9 4.1a1.8 1.8 0 0 1 3.5.9l-7.3 22.9a1.8 1.8 0 0 1-3.5-.9Z"),
    glass(
      "M7.9 7.9a2.1 2.1 0 0 1 3 3L6 16l4.9 5.1a2.1 2.1 0 0 1-3 3l-6.3-6.5a2.3 2.3 0 0 1 0-3.2Zm16.2 0a2.1 2.1 0 0 0-3 3L26 16l-4.9 5.1a2.1 2.1 0 0 0 3 3l6.3-6.5a2.3 2.3 0 0 0 0-3.2Z",
    ),
  ],
  wallet: [
    glass("M2 12q0-4 4-5l15-3q4-.7 4 3v10H2Z"),
    silver("M5 11 24 7.6q3-.5 3 2.4v4H5Z"),
    glass("M2 10q.7 1.3 4 1.3h19q4.5 0 4.5 4.5v7q0 5-5 5H7q-5 0-5-5Z"),
    silver("M30 16v7h-7a3.5 3.5 0 0 1 0-7Z"),
    '<circle cx="23.5" cy="19.5" r="1.5" fill="url(#glass)"/>',
  ],
  mail: [
    glass("M7 5.5h18q5.5 0 5.5 5.5v10q0 5.5-5.5 5.5H7q-5.5 0-5.5-5.5V11q0-5.5 5.5-5.5Z"),
    shade("M2 10v2l11 8q3 2 6 0l11-8v-2Z"),
    facet("M2 9q.8-3 5-3h18q4.2 0 5 3l-11 8q-3 2-6 0Z"),
    light("m3 9.5 10 7.2q3 2.2 6 0l10-7.2"),
  ],
  flag: [
    silver("M4 4a1.8 1.8 0 0 1 3.6 0v24a1.8 1.8 0 0 1-3.6 0Z"),
    glass("M6 5q5-4 12-.6c4.2 2 6.6 2 9.2 1q1.4-.5 1.4.9V19c0 1.7-5.3 3.5-11.4.5Q11 16.6 6 20Z"),
    facet("M7 6q3-2.5 7-1.9v13q-4-.4-7 1.3Z"),
    shade("M18 5q3 1.6 6 1.6v13.8q-3 .3-6-1.1Z"),
  ],
  book: [
    glass("M1.5 8Q9 5 16 10q7-5 14.5-2v17q0 1.7-2 1.4Q22 25 16 28q-6-3-12.5-1.6-2 .3-2-1.4Z"),
    silver("M4 5q7-1.4 12 3.7Q21 3.6 28 5v17q-7-1.2-12 3-5-4.2-12-3Z"),
    '<path d="M16 8.8v16M7 10q3 0 5.5 1.5M7 15q3 0 5.5 1.5M25 10q-3 0-5.5 1.5M25 15q-3 0-5.5 1.5" fill="none" stroke="url(#glass)" stroke-width="1.8"/>',
  ],
  chart: [3, 12.5, 22].map((left, index) => {
    const top = 16 - 6 * index;
    return (
      glass(`M${left} ${top + 3}q0-3 3-3h1q3 0 3 3V25q0 3-3 3h-1q-3 0-3-3Z`) +
      facet(`M${left + 1} ${top + 3}a2.5 2.5 0 0 1 5 0v.5h-5Z`)
    );
  }),
  globe: [
    glass("M16 2a14 14 0 1 1 0 28 14 14 0 1 1 0-28Z"),
    light(
      "M2.8 16h26.4M16 2.9c-8.5 4-8.5 22.2 0 26.2 8.5-4 8.5-22.2 0-26.2ZM5 8.4q11 5.8 22 0M5 23.6q11-5.8 22 0",
      1.7,
    ),
  ],
  pullRequest: [
    '<path d="M8 6v20M8 10q0 6 8 6t8 6v4" fill="none" stroke="url(#glass)" stroke-width="4"/>',
    ...[
      [8, 6],
      [8, 26],
      [24, 26],
    ].map(
      ([left, top]) =>
        `<circle cx="${left}" cy="${top}" r="5" fill="url(#glass)" stroke="url(#rim)"/><circle cx="${left}" cy="${top}" r="1.9" fill="white"/>`,
    ),
  ],
  calendar: [
    glass("M9 5h14q6 0 6 6v12q0 6-6 6H9q-6 0-6-6V11q0-6 6-6Z"),
    silver(
      "M4 13h24v10q0 5-5 5H9q-5 0-5-5ZM8 4a1.6 1.6 0 0 1 3.2 0v4a1.6 1.6 0 0 1-3.2 0ZM21 4a1.6 1.6 0 0 1 3.2 0v4a1.6 1.6 0 0 1-3.2 0Z",
    ),
    '<path d="M10 18h.1m5.9 0h.1m5.9 0h.1M10 23h.1m5.9 0h.1" stroke="url(#glass)" stroke-width="3.5"/>',
  ],
  message: [
    glass(
      "M16 3C7.2 3 2 7.4 2 15c0 3.6 1.5 6.8 4.4 9l-1.1 4.1q-.4 1.6 1.3 1l6.1-2.6C22 28 30 23.6 30 15 30 7.4 24.7 3 16 3Z",
    ),
    facet("M4.6 12Q7 4 17 4.6q5.4 0 8.6 3.6Q15 6 4.6 12Z"),
    light("M9.8 15h.1m6.1 0h.1m6.1 0h.1", 3.5),
  ],
  eye: [
    silver("M1 16Q6 5.5 16 5.5T31 16q-5 10.5-15 10.5T1 16Z"),
    glass("M16 6.8a9.2 9.2 0 1 1 0 18.4 9.2 9.2 0 1 1 0-18.4Z"),
    '<circle cx="16" cy="16" r="4.6" fill="#172037"/><circle cx="13.5" cy="13.5" r="2.3" fill="white"/>',
  ],
  plug: [
    silver("M9 4a2 2 0 0 1 4 0v8H9ZM19 4a2 2 0 0 1 4 0v8h-4Z"),
    glass("M5 10h22v4q0 9-8.5 11v3a2.5 2.5 0 0 1-5 0v-3Q5 23 5 14Z"),
    glass("M5 9.5h22a2 2 0 0 1 0 4H5a2 2 0 0 1 0-4Z"),
    light("M9.5 16q.3 3 3 4.3"),
  ],
  person: [
    glass("M16 2a7 7 0 1 1 0 14 7 7 0 1 1 0-14Z"),
    glass("M16 17.5c-8.2 0-12 4.7-12 9.3 0 2.7 5.4 3.2 12 3.2s12-.5 12-3.2c0-4.6-3.8-9.3-12-9.3Z"),
    facet("M11 9q.4-5 6-5-3 4-6 5ZM7 26q1.2-6 10-6-6 1.5-10 6Z"),
  ],
};

const drawingMarkup: Record<keyof typeof drawings, string> = Object.fromEntries(
  Object.entries(drawings).map(([k, parts]) => [k, parts.join("")]),
) as Record<keyof typeof drawings, string>;

const svgCache = new BoundedMap<string, string>(256);

export function sectorMarkSvg({ color = "graphite", icon = "person" }: SectorLook) {
  const safeColor = Object.hasOwn(AGENT_GRADIENTS, color) ? color : "graphite";
  const safeIcon = Object.hasOwn(drawingMarkup, icon) ? (icon as keyof typeof drawingMarkup) : "person";
  const key = `${safeColor}\0${safeIcon}`;
  const hit = svgCache.get(key);
  if (hit) return hit;
  const [top, bottom] = gradientOf(safeColor);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" stroke-linecap="round" stroke-linejoin="round">
    <defs>
      <linearGradient id="glass" x1="30%" y1="0%" x2="65%" y2="100%">
        <stop stop-color="${mixHex(top, "#ffffff", 0.55)}"/><stop offset=".28" stop-color="${top}"/>
        <stop offset=".78" stop-color="${bottom}"/><stop offset="1" stop-color="${mixHex(bottom, "#131428", 0.3)}"/>
      </linearGradient>
      <linearGradient id="rim" x2="0%" y2="100%">
        <stop stop-color="white" stop-opacity=".75"/><stop offset="1" stop-color="${bottom}"/>
      </linearGradient>
      <linearGradient id="silver" x2="0%" y2="100%">
        <stop stop-color="white"/><stop offset=".55" stop-color="#e4ebf3"/><stop offset="1" stop-color="#909db3"/>
      </linearGradient>
    </defs>${drawingMarkup[safeIcon]}</svg>`;
  svgCache.set(key, svg);
  return svg;
}
