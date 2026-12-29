import { type Accent, accentColors, type Palette, paletteColors } from "@dougbot/client/lib/appearance";
import { type ShadowLayer, type ShadowName, type ThemeColors, shadows as tokenShadows } from "@dougbot/tokens";
import { CORES_BOTS, dbTokens } from "../brand/tokens";
import { SIMPLE_ACCENT, SIMPLE_SURFACES } from "./glass-look";

/**
 * The phone app's colors (pure: no React Native import, so it is unit-tested). The design system's tokens,
 * with the light theme made native like iOS: white lists and
 * chat, the grouped gray only where iOS groups (profile, Atividade, sheets) with white cards on it, lighter
 * fills, darker secondary text and lighter hairlines. The dark theme stays the tokens'.
 */
export type Scheme = "light" | "dark";

export interface AppColors extends ThemeColors {
  /** Explicit workspace overrides. Absent keeps the default glass and simple treatments. */
  accent?: string;
  palette?: NonNullable<ReturnType<typeof paletteColors>>;
  /** The grouped background (Settings-like screens, Atividade, sheets); white cards sit on it. */
  grouped: string;
  /** My own message bubble: the lime's wash over the glass (the site's own bubble, `--own-bubble`). */
  bubble: string;
  /** Someone else's bubble: the glass's own step (the site's `.ac-msg__text`). */
  bubbleTheirs: string;
  /**
   * A bubble's 1 px rim as a plain border color (mine in the lime, theirs in white), never a box shadow: a box shadow
   * on every row is an offscreen layer redrawn each frame on iOS (`surfaces.ts`).
   */
  bubbleEdge: string;
  bubbleTheirsEdge: string;
  /** The only color for "waits on you" (requests, questions, what expires). */
  amber: string;
  /** Words in amber on an amber-tinted fill (a "Needs you" chip): darker in light, so they keep 4.5:1. */
  amberInk: string;
  /** A small tag's fill (chips, states). */
  chip: string;
  /** Unread: the row's dot, the same red as the tab bar's badge (the system red). */
  badge: string;
  /** A sheet's grabber where we draw it (Android; iOS draws its own), the system's tone for it. */
  grabber: string;
  /** DougBot's green (#9CFA05): only the Doug and the screen's main action. */
  green: string;
  /** Ink on the green. */
  greenInk: string;
  /** The green as words, an icon or a thin edge: the dark variant in light, for AA. */
  greenText: string;
  /** A chosen item's fill: the green at 12% (`--db-verde-suave`). */
  chosen: string;
  /** An active field's edge: the green at 35% (`--db-verde-luz`). */
  greenGlow: string;
  /** The glass's 1 px edge (`--db-vidro-borda`). */
  glassEdge: string;
  /** The glass's lit top line (`--db-vidro-brilho`). */
  glassTop: string;
  /** A small glass piece's fill, top to bottom (`--db-vidro-cartao`). */
  glassCard: readonly [string, string];
}

/**
 * DougBot (identidade/dougbot-identidade, `src/brand/tokens.ts`): the app's colors are the identity's palco, vidro,
 * texto and lines in both themes. Green (#9CFA05) is never a theme color here: only the Doug and the screen's main
 * action (Button primary, the composer's send) paint it, and a chosen item uses the soft green (`chosen`). The
 * "agent" accent of the old theme (links, work in progress) is the ink: color comes from the bots.
 */
function fromDoug(scheme: Scheme): AppColors {
  const t = dbTokens(scheme);
  const dark = scheme === "dark";
  return {
    bg: t.palco,
    raised: t.palco2,
    raised2: t.palco3,
    sunken: t.palco3,
    side: t.palco,
    pane: t.palco2,
    glass: t.vidro,
    glassSolid: t.palco2,
    line: t.linha,
    line2: t.linha2,
    lineStrong: t.linha3,
    ink: t.texto,
    ink2: dark ? "#D4D4D4" : "#1F211C",
    muted: t.texto2,
    // The quiet words at 4.6:1 on the dark stage (the site's `--db-texto-leve`); the identity's #6B6B6B stays for marks.
    faint: dark ? "#8A8A8A" : t.texto3,
    focusColor: t.verdeTexto,
    agent: t.texto,
    agent2: t.texto2,
    agentSoft: dark ? "#1A1A1A" : "#ECEFE8",
    onAgent: t.palco,
    ok: dark ? "#D4D4D4" : "#1F211C",
    warn: t.atencao,
    warnSoft: dark ? "#33270F" : "#FBEED5",
    onWarn: t.verdeTinta,
    danger: t.erro,
    info: CORES_BOTS.azul,
    plate: dark ? "rgba(255, 255, 255, 0.06)" : "rgba(10, 10, 10, 0.05)",
    plateSoft: dark ? "rgba(255, 255, 255, 0.04)" : "rgba(10, 10, 10, 0.03)",
    scrim: dark ? "rgba(0, 0, 0, 0.6)" : "rgba(10, 10, 10, 0.32)",
    surface: t.palco,
    surfaceRaised: t.palco2,
    surfaceSunken: t.palco3,
    inkMuted: t.texto2,
    action: t.texto,
    onAction: t.palco,
    attention: t.atencao,
    onAttention: t.verdeTinta,
    attentionSoft: dark ? "#33270F" : "#FBEED5",
    success: t.texto,
    grouped: t.palco,
    // The person's own message: 14% of the lime over the glass's step, with a lime rim (dougbot.app's bubbles).
    bubble: dark ? "#2C3917" : "#E4F3C8",
    // Someone else's bubble: on the dark stage well past the glass's step (#1A1A1A read as the textured backdrop
    // itself, the conversation ran together). Its words, time and quiet words in it (`muted`) stay AA.
    bubbleTheirs: dark ? "#2A2A2A" : t.palco3,
    bubbleEdge: dark ? "rgba(156, 250, 5, 0.22)" : "rgba(62, 107, 0, 0.2)",
    bubbleTheirsEdge: dark ? "rgba(255, 255, 255, 0.11)" : "rgba(10, 10, 10, 0.07)",
    amber: t.atencao,
    amberInk: dark ? t.atencao : "#7A4700",
    chip: t.palco3,
    badge: t.erro,
    grabber: dark ? "rgba(237, 237, 237, 0.3)" : "rgba(10, 10, 10, 0.25)",
    green: t.verde,
    greenInk: t.verdeTinta,
    greenText: t.verdeTexto,
    chosen: t.verdeSuave,
    greenGlow: t.verdeLuz,
    glassEdge: t.vidroBorda,
    glassTop: t.vidroBrilho,
    glassCard: t.vidroCartao,
  };
}

/**
 * The redesign's stage, inks and lines (docs/adr/doug-0057-redesign-vidro-celular.md), the mockups' own: the near-black
 * (dark) and ice (light) stage, `--t` for words, `--t2` for quiet words, `--t3` for the quietest (taken to about 4.5:1,
 * so a time or a fact still reads), and the hairlines at 6–8%. Every screen that reads the theme takes them.
 */
const GLASS_INKS: Record<Scheme, Partial<AppColors>> = {
  dark: {
    bg: "#070807",
    side: "#070807",
    surface: "#070807",
    grouped: "#070807",
    ink: "#F2F3EF",
    ink2: "#DADBD7",
    muted: "#949592",
    inkMuted: "#949592",
    faint: "#898A87",
    line: "rgba(255, 255, 255, 0.07)",
    line2: "rgba(255, 255, 255, 0.1)",
    lineStrong: "rgba(255, 255, 255, 0.16)",
    raised: "#121312",
    pane: "#121312",
    glassSolid: "#121312",
    surfaceRaised: "#121312",
    raised2: "#191A19",
    sunken: "#0C0D0C",
    surfaceSunken: "#0C0D0C",
    agentSoft: "#161716",
    plate: "rgba(255, 255, 255, 0.06)",
    plateSoft: "rgba(255, 255, 255, 0.04)",
    chip: "rgba(255, 255, 255, 0.05)",
    // What waits on you: the brand's lime as words (`--accT`), never amber (only the brand's colors, rule 7).
    amber: "#BFF36A",
    amberInk: "#BFF36A",
    warn: "#BFF36A",
    attention: "#BFF36A",
    warnSoft: "rgba(156, 250, 5, 0.12)",
    attentionSoft: "rgba(156, 250, 5, 0.12)",
    // No blue: a found word's mark and the few words that point somewhere are the lime too (rule 7).
    info: "#BFF36A",
    // My bubble in dark is the glass itself (the mockups' `.mine.g`); theirs carry no bubble.
    bubble: "#1B1C1B",
    bubbleEdge: "rgba(255, 255, 255, 0.16)",
    bubbleTheirs: "#1C1D1C",
  },
  light: {
    bg: "#EEF0EC",
    side: "#EEF0EC",
    surface: "#EEF0EC",
    grouped: "#EEF0EC",
    ink: "#0D0E0C",
    ink2: "#1A1B19",
    muted: "#5E605C",
    inkMuted: "#5E605C",
    // Times and the quietest words: 4.5:1 on the light stage's gray too (AA), a step under the mockups' token.
    faint: "#626360",
    line: "rgba(13, 14, 12, 0.08)",
    line2: "rgba(13, 14, 12, 0.12)",
    lineStrong: "rgba(13, 14, 12, 0.2)",
    raised: "#FFFFFF",
    pane: "#FFFFFF",
    glassSolid: "#FAFBF9",
    surfaceRaised: "#FFFFFF",
    raised2: "#F7F8F6",
    sunken: "#E5E7E3",
    surfaceSunken: "#E5E7E3",
    agentSoft: "#F1F3EF",
    plate: "rgba(13, 14, 12, 0.05)",
    plateSoft: "rgba(13, 14, 12, 0.03)",
    chip: "rgba(255, 255, 255, 0.7)",
    // What waits on you: the lime's deep tone as words, 5.6:1 on the ice stage (#3F8500 was 4.0:1).
    amber: "#336B00",
    amberInk: "#2E6100",
    warn: "#336B00",
    onWarn: "#FFFFFF",
    attention: "#336B00",
    onAttention: "#FFFFFF",
    warnSoft: "rgba(156, 250, 5, 0.2)",
    attentionSoft: "rgba(156, 250, 5, 0.2)",
    info: "#336B00",
    // My bubble in light: pale green glass (the mockups' `.mine` in light).
    bubble: "#E6F6CC",
    bubbleEdge: "rgba(255, 255, 255, 0.9)",
    bubbleTheirs: "#F7F8F6",
  },
};

export function appColors(scheme: Scheme): AppColors {
  return { ...fromDoug(scheme), ...GLASS_INKS[scheme] };
}

/** The workspace's flat palette. Keep status and attention separate from the primary action. */
export function simpleColors(base: AppColors, scheme: Scheme): AppColors {
  const dark = scheme === "dark";
  const { card, own, clear, plate, well, green } = SIMPLE_SURFACES[scheme];
  const bg = dark ? "#151618" : "#FFFFFF";
  const accent = SIMPLE_ACCENT[scheme];
  const alert = dark ? "#EFBD77" : "#86520F";
  const alertFill = dark ? "#3A3025" : "#FBF1E2";
  const edge = card.rim.borderTopColor;
  return {
    ...base,
    bg,
    side: bg,
    surface: bg,
    grouped: bg,
    pane: bg,
    raised: card.solid,
    surfaceRaised: card.solid,
    raised2: clear.solid,
    sunken: well.solid,
    surfaceSunken: well.solid,
    glass: clear.solid,
    glassSolid: clear.solid,
    glassCard: [card.solid, card.solid],
    glassEdge: edge,
    glassTop: edge,
    bubble: own.solid,
    bubbleTheirs: card.solid,
    bubbleEdge: edge,
    bubbleTheirsEdge: edge,
    plate: plate.solid,
    plateSoft: well.solid,
    chip: clear.solid,
    action: green.solid,
    onAction: green.ink,
    green: green.solid,
    greenInk: green.ink,
    focusColor: accent,
    greenText: accent,
    greenGlow: accent,
    chosen: plate.solid,
    info: accent,
    amber: alert,
    amberInk: alert,
    attention: alert,
    attentionSoft: alertFill,
    warn: alert,
    warnSoft: alertFill,
    ok: dark ? "#8BC8AC" : "#317256",
  };
}

/** Apply member preferences without mutating the device theme or changing status colors. */
export function workspaceColors(
  base: AppColors,
  scheme: Scheme,
  simple: boolean,
  accent?: Accent,
  palette?: Palette,
): AppColors {
  const colors = simple ? simpleColors(base, scheme) : base;
  const surfaces = simple && paletteColors(palette, scheme);
  if (surfaces) {
    const { pane, card, own } = surfaces;
    Object.assign(colors, {
      palette: surfaces,
      faint: scheme === "dark" ? colors.muted : colors.faint,
      bg: pane,
      side: pane,
      surface: pane,
      grouped: pane,
      pane,
      raised: card,
      surfaceRaised: card,
      glassSolid: card,
      glassCard: [card, card],
      bubble: own,
      bubbleTheirs: card,
    });
  }
  const highlight = accentColors(accent, scheme);
  if (!highlight) return colors;
  const { fill, ink } = highlight;
  return {
    ...colors,
    accent: fill,
    chosen: withAlpha(fill, scheme === "dark" ? 0.16 : 0.12),
    action: fill,
    onAction: ink,
    green: fill,
    greenInk: ink,
    greenText: fill,
    focusColor: fill,
    greenGlow: fill,
  };
}

/** A card inside a dark sheet: one step above the sheet, as the sheet is one above the screen. */
const DARK_SHEET_CARD = "#262626";

/**
 * The colors inside a form sheet. In dark the sheet is lifted one step above the screen behind it (the dark
 * page's own color made the two read as one) and its cards one more, as the system's own sheets do. Light
 * keeps the grouped gray with white cards on it, which already stands apart from the dimmed white screen.
 */
export function sheetColors(colors: AppColors, scheme: Scheme): AppColors {
  if (scheme !== "dark") return colors;
  return {
    ...colors,
    // The sheet on the glass's own step (`--db-palco-3`), its cards one more: each step told apart.
    bg: colors.raised2,
    grouped: colors.raised2,
    surface: colors.raised2,
    raised: DARK_SHEET_CARD,
    raised2: DARK_SHEET_CARD,
    surfaceRaised: DARK_SHEET_CARD,
    // Android's "glass" plates (round buttons) are opaque: a card's tone, so they don't vanish into the sheet.
    glassSolid: DARK_SHEET_CARD,
  };
}

/** Light elevations are softer (a hairline and a short shadow, like iOS); dark keeps the tokens'. */
const NATIVE_LIGHT_SHADOWS: Partial<Record<ShadowName, ShadowLayer[]>> = {
  e1: [
    { x: 0, y: 1, blur: 2, spread: 0, color: "rgba(0, 0, 0, 0.04)" },
    { x: 0, y: 0, blur: 0, spread: 0.5, color: "rgba(60, 60, 67, 0.12)" },
  ],
  e2: [
    { x: 0, y: 4, blur: 14, spread: -6, color: "rgba(0, 0, 0, 0.12)" },
    { x: 0, y: 0, blur: 0, spread: 0.5, color: "rgba(60, 60, 67, 0.14)" },
  ],
};

const LIGHT_SHADOWS: Record<ShadowName, ShadowLayer[]> = { ...tokenShadows.light, ...NATIVE_LIGHT_SHADOWS };

export function appShadows(scheme: Scheme): Record<ShadowName, ShadowLayer[]> {
  return scheme === "dark" ? tokenShadows.dark : LIGHT_SHADOWS;
}

/** A `#rrggbb` color at `alpha` (0–1), as `#rrggbbaa`. */
export const withAlpha = (hex: string, alpha: number) =>
  `${hex.slice(0, 7)}${Math.round(alpha * 255)
    .toString(16)
    .padStart(2, "0")}`;

function parseHexRgb(hex: string): [number, number, number] | null {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return null;
  return [
    Number.parseInt(hex.slice(1, 3), 16),
    Number.parseInt(hex.slice(3, 5), 16),
    Number.parseInt(hex.slice(5, 7), 16),
  ];
}

function srgbChannelLuminance(v: number): number {
  const s = v / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(r: number, g: number, b: number): number {
  return 0.2126 * srgbChannelLuminance(r) + 0.7152 * srgbChannelLuminance(g) + 0.0722 * srgbChannelLuminance(b);
}

const LIGHT_STAGE_LUM = relativeLuminance(0xee, 0xf0, 0xec);
const ACCENT_INK_CACHE_LIMIT = 256;
const accentInkLightCache = new Map<string, string>();

const toHex2 = (n: number) => n.toString(16).padStart(2, "0");

/**
 * A bright bot/accent color made readable as text on the current theme: in dark it stays as-is; in light the brand
 * lime maps to `#336B00` and any other bright hex is deepened until it holds at least 4.5:1 on the light stage.
 */
export function accentInk(hex: string, scheme: Scheme): string {
  if (scheme === "dark") return hex;
  const cached = accentInkLightCache.get(hex);
  if (cached !== undefined) return cached;
  let resolved: string;
  if (hex.toLowerCase() === "#9cfa05") {
    resolved = "#336B00";
  } else {
    const rgb = parseHexRgb(hex);
    if (!rgb) {
      resolved = "#336B00";
    } else {
      const [r, g, b] = rgb;
      const ratio = (cr: number, cg: number, cb: number) => {
        const l = relativeLuminance(cr, cg, cb);
        return (Math.max(l, LIGHT_STAGE_LUM) + 0.05) / (Math.min(l, LIGHT_STAGE_LUM) + 0.05);
      };
      if (ratio(r, g, b) >= 4.5) {
        resolved = hex;
      } else {
        resolved = "#1F211C";
        for (let step = 1; step <= 16; step++) {
          const f = 1 - step * 0.055;
          const nr = Math.max(10, Math.round(r * f));
          const ng = Math.max(10, Math.round(g * f));
          const nb = Math.max(10, Math.round(b * f));
          if (ratio(nr, ng, nb) >= 4.5) {
            resolved = `#${toHex2(nr)}${toHex2(ng)}${toHex2(nb)}`;
            break;
          }
        }
      }
    }
  }
  if (accentInkLightCache.size >= ACCENT_INK_CACHE_LIMIT) {
    const oldest = accentInkLightCache.keys().next().value;
    if (oldest !== undefined) accentInkLightCache.delete(oldest);
  }
  accentInkLightCache.set(hex, resolved);
  return resolved;
}

export type ToastTone = "success" | "info" | "warning" | "danger" | "neutral";

/**
 * A toast's tone: a failure (`x`, `alert`) is danger, a done check (or no icon) success, any other icon neutral.
 * The web's toasts glow the same way per tone (`.ac-toast--*`).
 */
export const toastToneOf = (icon: string | undefined): ToastTone =>
  icon === "x" || icon === "alert" ? "danger" : icon === undefined || icon === "check" ? "success" : "neutral";

/** A tone's color: its icon's, and its glow's (neutral's glow is fainter than its icon). */
export const toneColor = (colors: AppColors, tone: ToastTone) =>
  ({ success: colors.ok, info: colors.agent, warning: colors.warn, danger: colors.danger, neutral: colors.ink2 })[tone];

/**
 * The tone's soft glow from the toast's right edge, as the web's (24% of the tone in light, 30% in dark, fading out
 * over the last 45%): the gradient's colors and stops, left to right.
 */
export function toastGlow(colors: AppColors, tone: ToastTone, scheme: Scheme) {
  const color = tone === "neutral" ? colors.faint : toneColor(colors, tone);
  return {
    colors: [withAlpha(color, 0), withAlpha(color, 0), withAlpha(color, scheme === "dark" ? 0.3 : 0.24)] as const,
    locations: [0, 0.55, 1] as const,
  };
}
