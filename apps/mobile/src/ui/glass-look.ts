import type { ViewStyle } from "react-native";
import type { Scheme } from "./palette";

/**
 * The glass of the redesign (docs/adr/doug-0057-redesign-vidro-celular.md), pure so it is unit-tested. Everything here is
 * static: a translucent gradient fill and a rim drawn as a plain border with one color per side (bright on the top and
 * the left, silver on the right and the bottom), never a blur and never a box shadow. React Native draws a per-side
 * border with the corners blended for nothing, where a gradient border or an inset shadow costs an offscreen layer per
 * card on every frame (`surfaces.ts` tells how that stalled the phone once). Real blur stays on four fixed layers: the
 * tab bar, the composer, the top bar and sheets (`Glass`).
 *
 * - `card`: a panel or a card (widgets, tiles, decision rows, menus).
 * - `clear`: a selected or secondary control (a chip, a secondary button, the selected tab): clear glass in light,
 *   a faint white step in dark.
 * - `green`: the screen's main action: solid lime in dark, green glass (translucent lime, dark green words) in light.
 * - `own`: my message bubble: the glass itself in dark (the mockups' `.mine.g`), pale green glass in light.
 * - `plate`: a secondary button, a chip, a small control (`.b`, `.sbn`, `.chip`): a faint white step with its rim in
 *   dark, clear glass in light.
 */
export type GlassKind = "card" | "clear" | "green" | "own" | "plate";

export interface GlassRim {
  borderTopColor: string;
  borderLeftColor: string;
  borderRightColor: string;
  borderBottomColor: string;
}

export interface GlassLook {
  /** The fill, from the top left to the bottom right (`start`/`end` below), with `locations`. */
  fill: readonly [string, string, ...string[]];
  locations: readonly [number, number, ...number[]];
  rim: GlassRim;
  /** The rim's width: 1 in dark, 1.5 in light (the mockups' brighter rim). */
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

const DARK: Record<GlassKind, GlassLook> = {
  card: {
    fill: [
      "rgba(232, 236, 240, 0.11)",
      "rgba(255, 255, 255, 0.025)",
      "rgba(255, 255, 255, 0.015)",
      "rgba(210, 216, 222, 0.07)",
    ],
    locations: [0, 0.4, 0.6, 1],
    rim: rim(
      "rgba(255, 255, 255, 0.34)",
      "rgba(255, 255, 255, 0.2)",
      "rgba(190, 196, 204, 0.12)",
      "rgba(200, 206, 212, 0.16)",
    ),
    rimWidth: 1,
    ink: "#F2F3EF",
  },
  clear: {
    fill: ["rgba(255, 255, 255, 0.14)", "rgba(255, 255, 255, 0.06)"],
    locations: [0, 1],
    rim: rim(
      "rgba(255, 255, 255, 0.22)",
      "rgba(255, 255, 255, 0.09)",
      "rgba(255, 255, 255, 0.07)",
      "rgba(255, 255, 255, 0.06)",
    ),
    rimWidth: 1,
    ink: "#F2F3EF",
  },
  green: {
    fill: ["#E2FF8F", "#C5FF52", "#9CFA05", "#84E407"],
    locations: [0, 0.35, 0.7, 1],
    rim: rim(
      "rgba(255, 255, 255, 0.55)",
      "rgba(226, 255, 143, 0.6)",
      "rgba(132, 228, 7, 0.7)",
      "rgba(110, 196, 0, 0.7)",
    ),
    rimWidth: 1,
    ink: "#0A0A0A",
  },
  own: {
    fill: [
      "rgba(232, 236, 240, 0.11)",
      "rgba(255, 255, 255, 0.025)",
      "rgba(255, 255, 255, 0.015)",
      "rgba(210, 216, 222, 0.07)",
    ],
    locations: [0, 0.4, 0.6, 1],
    rim: rim(
      "rgba(255, 255, 255, 0.36)",
      "rgba(255, 255, 255, 0.2)",
      "rgba(190, 196, 204, 0.12)",
      "rgba(200, 206, 212, 0.18)",
    ),
    rimWidth: 1,
    ink: "#F2F3EF",
  },
  plate: {
    fill: ["rgba(255, 255, 255, 0.07)", "rgba(255, 255, 255, 0.05)"],
    locations: [0, 1],
    rim: rim(
      "rgba(255, 255, 255, 0.16)",
      "rgba(255, 255, 255, 0.08)",
      "rgba(255, 255, 255, 0.07)",
      "rgba(255, 255, 255, 0.06)",
    ),
    rimWidth: 1,
    ink: "#F2F3EF",
  },
};

const LIGHT_CLEAR: GlassLook = {
  fill: ["rgba(255, 255, 255, 0.85)", "rgba(255, 255, 255, 0.45)", "rgba(255, 255, 255, 0.65)"],
  locations: [0, 0.55, 1],
  rim: rim("#FFFFFF", "rgba(255, 255, 255, 0.95)", "rgba(13, 14, 12, 0.1)", "rgba(13, 14, 12, 0.14)"),
  rimWidth: 1.5,
  ink: "#0D0E0C",
};

const LIGHT: Record<GlassKind, GlassLook> = {
  plate: LIGHT_CLEAR,
  card: {
    fill: ["rgba(255, 255, 255, 0.92)", "rgba(255, 255, 255, 0.62)", "rgba(246, 248, 250, 0.72)"],
    locations: [0, 0.45, 1],
    rim: rim("#FFFFFF", "rgba(255, 255, 255, 0.95)", "rgba(170, 178, 186, 0.75)", "rgba(178, 186, 194, 0.8)"),
    rimWidth: 1.5,
    ink: "#0D0E0C",
  },
  clear: {
    fill: ["rgba(255, 255, 255, 0.85)", "rgba(255, 255, 255, 0.45)", "rgba(255, 255, 255, 0.65)"],
    locations: [0, 0.55, 1],
    rim: rim("#FFFFFF", "rgba(255, 255, 255, 0.95)", "rgba(13, 14, 12, 0.1)", "rgba(13, 14, 12, 0.14)"),
    rimWidth: 1.5,
    ink: "#0D0E0C",
  },
  green: {
    fill: ["rgba(214, 255, 110, 0.85)", "rgba(156, 250, 5, 0.55)", "rgba(190, 255, 70, 0.75)"],
    locations: [0, 0.55, 1],
    rim: rim("#FFFFFF", "rgba(255, 255, 255, 0.85)", "rgba(80, 150, 0, 0.3)", "rgba(80, 150, 0, 0.38)"),
    rimWidth: 1.5,
    ink: "#173A00",
  },
  own: {
    fill: ["rgba(214, 255, 120, 0.45)", "rgba(156, 250, 5, 0.18)", "rgba(200, 255, 110, 0.35)"],
    locations: [0, 0.6, 1],
    rim: rim("#FFFFFF", "rgba(255, 255, 255, 0.9)", "rgba(80, 150, 0, 0.22)", "rgba(80, 150, 0, 0.28)"),
    rimWidth: 1.5,
    ink: "#0D0E0C",
  },
};

export const glassLook = (scheme: Scheme, kind: GlassKind): GlassLook => (scheme === "dark" ? DARK : LIGHT)[kind];

/** A glass piece's own box: its rim as a per-side border, its corner, its fill clipped to it. */
export const glassBox = (look: GlassLook, radius: number): ViewStyle => ({
  ...look.rim,
  borderWidth: look.rimWidth,
  borderRadius: radius,
  overflow: "hidden",
});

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
