import { DOUG_LOGO_SVG } from "./doug-logo.gen";
import { DOUG_LOGO_SLOTS, DOUG_LOGO_SWAPS } from "./doug-logos.gen";

/**
 * The Doug's colors in Doug Central (docs/adr/doug-0212-doug-central.md): each workspace's Doug is the official logo in
 * one of the app icons' glass colors (docs/adr/doug-0010-doug-app-icons.md), so a person who runs several workspaces
 * tells them apart at a glance. The hex values are the icon drawer's own (`ICON_HEX` in
 * apps/mobile/src/brand/doug-icons.js, held equal by apps/mobile/test/doug-colors.test.ts). Pure: the engine assigns
 * the defaults with the same rule the apps draw them.
 */
export const DOUG_COLORS = ["green", "pink", "orange", "violet", "cyan", "blue", "yellow", "white"] as const;
export type DougColor = (typeof DOUG_COLORS)[number];

export const DOUG_COLOR_HEX: Readonly<Record<DougColor, string>> = {
  green: "#9CFA05",
  pink: "#EC4899",
  orange: "#FB923C",
  violet: "#A78BFA",
  cyan: "#22D3EE",
  blue: "#60A5FA",
  yellow: "#FACC15",
  white: "#F4F6F2",
};

export const isDougColor = (value: unknown): value is DougColor => DOUG_COLORS.includes(value as DougColor);

/** FNV-1a of the id: the same spot in the palette for the same workspace, on every device and the server. */
function stableIndex(id: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h % DOUG_COLORS.length;
}

/**
 * The color a workspace's Doug takes when its person chose none: the palette's `index`-th (the person's workspaces in
 * the order they joined them), and past the palette's eight, one picked by the workspace's id.
 */
export function defaultDougColorForOrg(orgId: string, index: number): DougColor {
  if (Number.isInteger(index) && index >= 0 && index < DOUG_COLORS.length) return DOUG_COLORS[index] as DougColor;
  return DOUG_COLORS[stableIndex(orgId)] as DougColor;
}

/**
 * Every workspace's color, in the person's order: a color they chose (`chatPrefs.dougColor`) is theirs, and each of the
 * rest takes its default when nobody has it yet, else the palette's first color nobody has, so no two Dougs share one
 * while there are at most eight; past that, the workspace's id picks one.
 */
export function assignDougColors(
  list: readonly { orgId: string; chosen?: string | null }[],
): Map<string, { color: DougColor; chosen: boolean }> {
  const out = new Map<string, { color: DougColor; chosen: boolean }>();
  const taken = new Set<DougColor>();
  for (const item of list) {
    if (isDougColor(item.chosen)) {
      out.set(item.orgId, { color: item.chosen, chosen: true });
      taken.add(item.chosen);
    }
  }
  list.forEach((item, index) => {
    if (out.has(item.orgId)) return;
    const preferred = defaultDougColorForOrg(item.orgId, index);
    const color = !taken.has(preferred) ? preferred : (DOUG_COLORS.find((c) => !taken.has(c)) ?? preferred);
    out.set(item.orgId, { color, chosen: false });
    taken.add(color);
  });
  return out;
}

const svgs = new Map<DougColor, string>([["green", DOUG_LOGO_SVG]]);

/** The official logo (the Doug peeking from the piece's corner) in `color`, as an SVG document. */
export function dougLogoSvg(color: DougColor): string {
  const key: DougColor = isDougColor(color) ? color : "green";
  const cached = svgs.get(key);
  if (cached) return cached;
  const swaps = DOUG_LOGO_SWAPS[key as Exclude<DougColor, "green">];
  let out = "";
  let pos = 0;
  for (let i = 0; i < DOUG_LOGO_SLOTS.length; i++) {
    const slot = DOUG_LOGO_SLOTS[i];
    const swap = swaps[i];
    if (!slot || swap === undefined) continue;
    out += DOUG_LOGO_SVG.slice(pos, slot[0]) + swap;
    pos = slot[1];
  }
  out += DOUG_LOGO_SVG.slice(pos);
  svgs.set(key, out);
  return out;
}

const urls = new Map<DougColor, string>();

/** The same, as an image's address (made once per color: every tile of that color decodes one picture). */
export function dougLogoUrl(color: DougColor): string {
  const key = isDougColor(color) ? color : "green";
  let url = urls.get(key);
  if (!url) {
    url = `data:image/svg+xml;utf8,${encodeURIComponent(dougLogoSvg(key))}`;
    urls.set(key, url);
  }
  return url;
}
