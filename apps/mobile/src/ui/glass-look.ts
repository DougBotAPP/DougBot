import type { ViewStyle } from "react-native";
import type { Scheme } from "./palette";

/**
 * The glass of the redesign (docs/adr/doug-0057-redesign-vidro-celular.md and docs/adr/doug-0045-simple-mode.md
 * addendum 2026-12-03), pure so it is unit-tested, flattened by docs/adr/doug-0070-native-chrome.md (§5): each piece
 * is one solid surface (`solid`) and directional per-side specular bevels (`borderTopColor` brighter than
 * bottom/right), drawn as a plain view with a border and never a box shadow. React Native draws a per-side border
 * with the corners blended for nothing, where a gradient border or an inset shadow costs an offscreen layer per card
 * on every frame (`surfaces.ts` tells how that stalled the phone once). Real blur stays on fixed layers: the tab bar,
 * the composer, the top bar and sheets (`Glass`).
 *
 * - `card`: a panel or a card (widgets, tiles, decision rows, menus).
 * - `clear`: a selected or secondary control (a chip, a secondary button, the selected tab, the composer pill): clear
 *   glass in light with a bright white top bevel, a faint white step in dark.
 * - `green`: the screen's main action: solid tactile lime in dark and light, with white top specular bevel.
 * - `own`: my message bubble: the glass itself in dark (the mockups' `.mine.g`), pale green glass in light.
 * - `plate`: a secondary button, a chip, a small control (`.b`, `.sbn`, `.chip`): a faint white step with its bevel in
 *   dark, cool clear glass in light.
 * - `well`: a recessed input, search pill or segmented track: darker/sunken fill with an inverted bottom specular rim.
 */
export type GlassKind = "card" | "clear" | "green" | "own" | "plate" | "well";

export interface GlassRim {
  borderTopColor: string;
  borderLeftColor: string;
  borderRightColor: string;
  borderBottomColor: string;
}

export interface GlassLook {
  /** The surface: one light, solid color (what the gradient below now holds at both ends). */
  solid: string;
  /** The fill, from the top left to the bottom right (`start`/`end` below), with `locations`: kept for callers. */
  fill: readonly [string, string, ...string[]];
  locations: readonly [number, number, ...number[]];
  rim: GlassRim;
  /** The rim's width: 1 in dark and light (zero-cost per-side specular bevel). */
  rimWidth: number;
  /** Words and icons on it. */
  ink: string;
}

/** The fill runs at about 160°: from the top left, a little past vertical. */
export const GLASS_START = { x: 0.2, y: 0 } as const;
export const GLASS_END = { x: 0.8, y: 1 } as const;

const rim = (top: string, left: string, right: string, bottom: string): GlassRim => ({
  borderTopColor: top,
  borderLeftColor: left,
  borderRightColor: right,
  borderBottomColor: bottom,
});

/** A flat surface with directional per-side specular bevels and no box shadow (docs/adr/doug-0070-native-chrome.md, §5). */
const specular = (solid: string, top: string, left: string, right: string, bottom: string, ink: string): GlassLook => ({
  solid,
  fill: [solid, solid],
  locations: [0, 1],
  rim: rim(top, left, right, bottom),
  rimWidth: 1,
  ink,
});

const DARK: Record<GlassKind, GlassLook> = {
  card: specular(
    "#141615",
    "rgba(255, 255, 255, 0.24)",
    "rgba(255, 255, 255, 0.14)",
    "rgba(255, 255, 255, 0.08)",
    "rgba(255, 255, 255, 0.05)",
    "#F2F3EF",
  ),
  clear: specular(
    "#1C1E1D",
    "rgba(255, 255, 255, 0.3)",
    "rgba(255, 255, 255, 0.16)",
    "rgba(255, 255, 255, 0.09)",
    "rgba(255, 255, 255, 0.06)",
    "#F2F3EF",
  ),
  green: specular(
    "#B8FF33",
    "rgba(255, 255, 255, 0.72)",
    "rgba(232, 255, 168, 0.48)",
    "rgba(132, 228, 7, 0.45)",
    "rgba(82, 160, 0, 0.55)",
    "#0C1C00",
  ),
  own: specular(
    "#232524",
    "rgba(255, 255, 255, 0.24)",
    "rgba(255, 255, 255, 0.14)",
    "rgba(255, 255, 255, 0.08)",
    "rgba(255, 255, 255, 0.05)",
    "#F2F3EF",
  ),
  plate: specular(
    "#181A19",
    "rgba(255, 255, 255, 0.2)",
    "rgba(255, 255, 255, 0.12)",
    "rgba(255, 255, 255, 0.07)",
    "rgba(255, 255, 255, 0.04)",
    "#F2F3EF",
  ),
  well: specular(
    "#0E100F",
    "rgba(0, 0, 0, 0.52)",
    "rgba(0, 0, 0, 0.34)",
    "rgba(255, 255, 255, 0.08)",
    "rgba(255, 255, 255, 0.16)",
    "#F2F3EF",
  ),
};

const LIGHT_CLEAR = specular(
  "#F8F9F7",
  "#FFFFFF",
  "rgba(255, 255, 255, 0.9)",
  "rgba(164, 170, 176, 0.34)",
  "rgba(150, 156, 162, 0.42)",
  "#0D0E0C",
);

const LIGHT: Record<GlassKind, GlassLook> = {
  plate: specular(
    "#F3F5F2",
    "#FFFFFF",
    "rgba(255, 255, 255, 0.88)",
    "rgba(156, 162, 168, 0.32)",
    "rgba(142, 148, 154, 0.4)",
    "#0D0E0C",
  ),
  card: specular(
    "#FFFFFF",
    "#FFFFFF",
    "rgba(255, 255, 255, 0.92)",
    "rgba(164, 170, 176, 0.42)",
    "rgba(150, 156, 162, 0.48)",
    "#0D0E0C",
  ),
  clear: LIGHT_CLEAR,
  green: specular(
    "#B8F74A",
    "#FFFFFF",
    "rgba(255, 255, 255, 0.8)",
    "rgba(80, 150, 0, 0.32)",
    "rgba(56, 110, 0, 0.4)",
    "#173A00",
  ),
  own: specular(
    "#E6F5CB",
    "#FFFFFF",
    "rgba(255, 255, 255, 0.8)",
    "rgba(80, 150, 0, 0.24)",
    "rgba(68, 130, 0, 0.28)",
    "#0D0E0C",
  ),
  well: specular(
    "#E6E9E4",
    "rgba(13, 14, 12, 0.11)",
    "rgba(13, 14, 12, 0.06)",
    "rgba(255, 255, 255, 0.85)",
    "#FFFFFF",
    "#0D0E0C",
  ),
};

export const glassLook = (scheme: Scheme, kind: GlassKind): GlassLook => (scheme === "dark" ? DARK : LIGHT)[kind];

/** Directional lime focus rim for recessed input wells (`SearchField`, `TabScreen` inline search). */
export const focusRim = (scheme: Scheme): GlassRim =>
  scheme === "dark"
    ? rim(
        "rgba(184, 255, 51, 0.62)",
        "rgba(184, 255, 51, 0.42)",
        "rgba(184, 255, 51, 0.32)",
        "rgba(184, 255, 51, 0.48)",
      )
    : rim("rgba(62, 107, 0, 0.42)", "rgba(62, 107, 0, 0.32)", "rgba(62, 107, 0, 0.28)", "rgba(62, 107, 0, 0.36)");

/** A glass piece's own box: its rim as a per-side border, its corner, its fill clipped to it. */
export const glassBox = (look: GlassLook, radius: number): ViewStyle => ({
  ...look.rim,
  borderWidth: look.rimWidth,
  borderRadius: radius,
  overflow: "hidden",
});

/**
 * Directional specular bevel glass surface (docs/adr/doug-0045-simple-mode.md, Addendum 2026-12-03): composes
 * `glassLook` / `glassBox` with a brighter top catchlight and restrained bottom lip, never a `boxShadow` or blur.
 */
export function specularGlassBox(scheme: Scheme, kind: GlassKind, radius: number): ViewStyle {
  const look = glassLook(scheme, kind);
  return {
    ...glassBox(look, radius),
    backgroundColor: look.solid,
  };
}

/** The lit corner of a card that leads the screen (`.g.lit`): white in dark, a touch of lime in light. */
export const litCorner = (scheme: Scheme): readonly [string, string] =>
  scheme === "dark"
    ? ["rgba(225, 230, 236, 0.14)", "rgba(225, 230, 236, 0)"]
    : ["rgba(156, 250, 5, 0.16)", "rgba(156, 250, 5, 0)"];

/**
 * The stage behind every screen (rule 9): near black with a faint silver light from the top in dark, ice and silver
 * in light, with only a faint touch of green. One static gradient, never blurred shapes.
 */
export interface StageLook {
  base: string;
  /** From the top left down: the silver light. */
  light: readonly [string, string, string];
  /** From the top right: the faint green touch. */
  touch: readonly [string, string];
}

export const stageLook = (scheme: Scheme): StageLook =>
  scheme === "dark"
    ? {
        base: "#070807",
        light: ["rgba(205, 212, 220, 0.11)", "rgba(205, 212, 220, 0.03)", "rgba(205, 212, 220, 0)"],
        touch: ["rgba(156, 250, 5, 0.05)", "rgba(156, 250, 5, 0)"],
      }
    : {
        base: "#EEF0EC",
        light: ["rgba(255, 255, 255, 0.9)", "rgba(226, 230, 234, 0.45)", "rgba(226, 230, 234, 0)"],
        touch: ["rgba(156, 250, 5, 0.07)", "rgba(156, 250, 5, 0)"],
      };

/** One of the stage's soft lights: an ellipse of a color fading out from its heart. */
export interface StageBlob {
  key: string;
  cx: number;
  cy: number;
  rx: number;
  ry: number;
  color: string;
  opacity: number;
}

/**
 * The mockups' four lights (`.b1`–`.b4`: a faint lime at the top left, silver on the right and at the bottom left, a
 * silver sheen across the top), placed for a screen `w` × `h` (they were drawn for 390 × 844). Each grows past its box
 * by about twice its blur, as the mockups' `filter: blur()` spreads it.
 */
export function stageBlobs(scheme: Scheme, w: number, h: number): StageBlob[] {
  const dark = scheme === "dark";
  const sx = w / 390;
  const sy = h / 844;
  const blob = (
    key: string,
    left: number,
    top: number,
    width: number,
    height: number,
    color: string,
    opacity: number,
    blur = 60,
  ): StageBlob => ({
    key,
    cx: (left + width / 2) * sx,
    cy: (top + height / 2) * sy,
    rx: (width / 2 + blur * 1.8) * sx,
    ry: (height / 2 + blur * 1.8) * sy,
    color,
    opacity,
  });
  return [
    blob("lime", -120, -90, 340, 300, "#9CFA05", dark ? 0.04 : 0.08),
    blob("right", 250, 200, 260, 260, dark ? "#C8CED6" : "#CDD2D8", dark ? 0.16 : 0.5),
    blob("low", -60, 644, 300, 260, dark ? "#AAB0B8" : "#D7DCE0", dark ? 0.1 : 0.5),
    blob("sheen", -40, -60, 420, 160, dark ? "#EBF0F5" : "#FFFFFF", dark ? 0.1 : 0.9, 30),
  ];
}

/** The bars' tint over the blur (iOS), and their opaque stand-in where there is no blur (Android, reduced transparency). */
export const barTint = (scheme: Scheme, blurred: boolean): string =>
  scheme === "dark"
    ? blurred
      ? "rgba(22, 24, 24, 0.42)"
      : "rgba(24, 26, 26, 0.96)"
    : blurred
      ? "rgba(255, 255, 255, 0.5)"
      : "rgba(250, 251, 249, 0.97)";

/** Translucent bar surface on Android, where native header blur is unavailable over scroll-under content. */
export const androidGlassBarTint = (scheme: Scheme): string =>
  scheme === "dark" ? "rgba(18, 20, 20, 0.88)" : "rgba(244, 246, 242, 0.9)";

/** A sheet's fill, top to bottom (`.sheet`): over the blur on iOS, nearly opaque elsewhere. */
export const sheetFill = (scheme: Scheme): readonly [string, string] =>
  scheme === "dark"
    ? ["rgba(44, 46, 48, 0.9)", "rgba(14, 15, 14, 0.97)"]
    : ["rgba(255, 255, 255, 0.97)", "rgba(244, 246, 242, 0.98)"];

/** A small count or dot that says something waits (`.n`, the tab's dot). */
export const pendingDot = (scheme: Scheme) =>
  scheme === "dark" ? { color: "#9CFA05", edge: "rgba(156, 250, 5, 0.45)" } : { color: "#7FD800", edge: "#FFFFFF" };

/**
 * The quiet words' colors of the redesign (`--t2`, `--t3`), and the green that reads as words (`--accT`). On the light
 * stage a step darker than the mockups' tokens, so small words keep 4.5:1 (AA) on the stage and on white glass.
 * `label`: a small caps name on glass (a widget's, a card field's). On the dark stage the faint tone keeps 4.8:1, but
 * on a card where its sheen is brightest it fell to 4.1:1, so there it reads at the quiet one (5.1:1).
 */
export const glassInk = (scheme: Scheme) =>
  scheme === "dark"
    ? {
        ink: "#F2F3EF",
        ink2: "rgba(242, 243, 239, 0.62)",
        ink3: "rgba(242, 243, 239, 0.5)",
        label: "rgba(242, 243, 239, 0.62)",
        green: "#BFF36A",
        hair: "rgba(255, 255, 255, 0.07)",
      }
    : {
        ink: "#0D0E0C",
        ink2: "rgba(13, 14, 12, 0.64)",
        ink3: "rgba(13, 14, 12, 0.62)",
        label: "rgba(13, 14, 12, 0.62)",
        green: "#336B00",
        hair: "rgba(13, 14, 12, 0.08)",
      };

/**
 * Tokens for the static carbon-fiber + top-left green glow header backdrop on tab screens, in both themes.
 * Dark uses a deep neutral carbon (#141614) with a soft brand lime glow from the Doug logo corner; light uses a
 * very soft cool-neutral carbon (#E5E8E2) with a restrained darker brand green glow so all header text keeps AA.
 */
export interface HeaderCarbonLook {
  /** Base carbon tone behind the weave (`#rrggbb`). */
  base: string;
  /** RGB tuple 0..1 for the Skia shader's base fill. */
  baseRgb: readonly [number, number, number];
  /** +45° diagonal weave highlight (RGBA 0..1). */
  weaveLight: readonly [number, number, number, number];
  /** -45° diagonal weave shadow (RGBA 0..1). */
  weaveDark: readonly [number, number, number, number];
  /** Top-left corner radial glow (RGBA 0..1 at the origin). */
  glow: readonly [number, number, number, number];
  /** Fallback linear gradient colors when Skia RuntimeEffect is unavailable. */
  fallbackGlow: readonly [string, string, string];
  /** Stage color the backdrop fades into before the list (`#rrggbb` + RGB 0..1). */
  stage: string;
  stageRgb: readonly [number, number, number];
  /** Translucent fill for the daily card so the carbon weave reads subtly behind it while keeping AA text contrast. */
  dailyCardFill: string;
}

const HEADER_CARBON: Record<Scheme, HeaderCarbonLook> = {
  dark: {
    base: "#141614",
    baseRgb: [20 / 255, 22 / 255, 20 / 255],
    weaveLight: [1, 1, 1, 0.038],
    weaveDark: [0, 0, 0, 0.55],
    glow: [182 / 255, 242 / 255, 62 / 255, 0.26],
    fallbackGlow: ["rgba(182, 242, 62, 0.22)", "rgba(20, 22, 20, 0.9)", "#070807"],
    stage: "#070807",
    stageRgb: [7 / 255, 8 / 255, 7 / 255],
    dailyCardFill: "rgba(255, 255, 255, 0.055)",
  },
  light: {
    base: "#E5E8E2",
    baseRgb: [229 / 255, 232 / 255, 226 / 255],
    weaveLight: [1, 1, 1, 0.48],
    weaveDark: [13 / 255, 14 / 255, 12 / 255, 0.048],
    glow: [62 / 255, 107 / 255, 0, 0.11],
    fallbackGlow: ["rgba(62, 107, 0, 0.10)", "rgba(229, 232, 226, 0.85)", "#EEF0EC"],
    stage: "#EEF0EC",
    stageRgb: [238 / 255, 240 / 255, 236 / 255],
    dailyCardFill: "rgba(255, 255, 255, 0.84)",
  },
};

export const headerCarbonLook = (scheme: Scheme): HeaderCarbonLook => HEADER_CARBON[scheme];

/**
 * Tokens for the travelling thin green gradient line + faint halo along the bottom edge of the daily card and
 * the bottom tab bar. Dark uses bright brand lime; light uses the darker brand green for clear definition.
 */
export interface BottomEdgeGlowLook {
  /** Horizontal 5-stop gradient for the 1.5 pt edge line: transparent at both ends, bright in the middle. */
  line: readonly [string, string, string, string, string];
  /** Three stacked halo tiers right below the line (near, mid, far) — no `boxShadow` offscreen layers. */
  haloNear: readonly [string, string, string, string, string];
  haloMid: readonly [string, string, string, string, string];
  haloFar: readonly [string, string, string, string, string];
}

const glowBand = (rgb: string, peak: number): readonly [string, string, string, string, string] => [
  `rgba(${rgb}, 0)`,
  `rgba(${rgb}, ${(peak * 0.42).toFixed(3)})`,
  `rgba(${rgb}, ${peak.toFixed(3)})`,
  `rgba(${rgb}, ${(peak * 0.42).toFixed(3)})`,
  `rgba(${rgb}, 0)`,
];

const BOTTOM_EDGE_GLOW: Record<Scheme, BottomEdgeGlowLook> = {
  dark: {
    line: glowBand("182, 242, 62", 0.95),
    haloNear: glowBand("182, 242, 62", 0.3),
    haloMid: glowBand("182, 242, 62", 0.15),
    haloFar: glowBand("182, 242, 62", 0.07),
  },
  light: {
    line: glowBand("62, 107, 0", 0.85),
    haloNear: glowBand("62, 107, 0", 0.2),
    haloMid: glowBand("62, 107, 0", 0.1),
    haloFar: glowBand("62, 107, 0", 0.045),
  },
};

export const bottomEdgeGlowLook = (scheme: Scheme): BottomEdgeGlowLook => BOTTOM_EDGE_GLOW[scheme];
