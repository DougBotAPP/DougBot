import { memo, type ReactNode } from "react";
import { PixelRatio, StyleSheet, View } from "react-native";
import Svg, { Circle } from "react-native-svg";
import type { AppColors } from "./palette";
import { type BadgePresence, badgeCell, badgePlace, badgeRing } from "./presence-badge";
import { useTheme } from "./theme";

export interface PresenceBadgeProps {
  presence: BadgePresence;
  /** Points per cell of the old grid (`badgeCell` for an avatar's size): the dot is 9 cells wide, 11 with the ring. */
  cell?: number;
  /** The surface behind it, drawn as a ring one cell wide (default the page's color); null: no ring. */
  ring?: string | null;
}

/**
 * "Available" in the brand's lime (the redesign's rule 7: no teal, no blue): the lime itself on the dark stage, a
 * deeper lime on the light one so the dot still stands out against white (3:1).
 */
const AVAILABLE = { dark: "#9CFA05", light: "#5AA800" } as const;

/**
 * How each presence is drawn (DougBot):
 * - online (available, active): a lime dot;
 * - busy: a red dot (`colors.danger`);
 * - away: an amber dot (`colors.amber`);
 * - out (out of office): a gray dot (`colors.muted`);
 * - offline: an empty ring in the faint tone (`colors.faint`);
 * - hidden: the same ring, dashed.
 */
function look(
  presence: BadgePresence,
  colors: AppColors,
  scheme: "dark" | "light",
): { fill?: string; stroke?: string; dashed?: boolean } {
  switch (presence) {
    case "online":
    case "working":
      return { fill: AVAILABLE[scheme] };
    case "busy":
      return { fill: colors.danger };
    case "waiting":
    case "away":
      return { fill: colors.amber };
    case "out":
      return { fill: colors.muted };
    case "offline":
      return { stroke: colors.faint };
    case "hidden":
      return { stroke: colors.faint, dashed: true };
  }
}

/**
 * Presence as a round dot (ADR 0084, redrawn for DougBot: a dot is round by nature), ringed in the surface behind
 * it so it cuts cleanly into the avatar's edge. Same outer size as the old pixel badge. Decorative: the row or the
 * face around it says the presence in words.
 */
export const PresenceBadge = memo(function PresenceBadge({ presence, cell = 1.1, ring }: PresenceBadgeProps) {
  const { colors, scheme } = useTheme();
  const ringColor = ring === undefined ? colors.bg : ring;
  const k = PixelRatio.roundToNearestPixel(cell);
  const side = sideOf(cell, ringColor !== null);
  const c = side / 2;
  const dot = k * 4.5;
  const { fill, stroke, dashed } = look(presence, colors, scheme);
  const width = Math.max(1.25, k * 1.4);
  if (fill) {
    return (
      <View
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={[
          styles.badgeBase,
          {
            width: side,
            height: side,
            borderRadius: c,
            backgroundColor: ringColor ?? "transparent",
          },
        ]}
      >
        <View style={{ width: dot * 2, height: dot * 2, borderRadius: dot, backgroundColor: fill }} />
      </View>
    );
  }
  if (!dashed) {
    const innerSize = Math.max(1, (dot - width) * 2);
    return (
      <View
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={[
          styles.badgeBase,
          {
            width: side,
            height: side,
            borderRadius: c,
            backgroundColor: ringColor ?? "transparent",
          },
        ]}
      >
        <View
          style={[styles.badgeBase, { width: dot * 2, height: dot * 2, borderRadius: dot, backgroundColor: stroke }]}
        >
          <View
            style={{
              width: innerSize,
              height: innerSize,
              borderRadius: innerSize / 2,
              backgroundColor: ringColor ?? colors.bg,
            }}
          />
        </View>
      </View>
    );
  }
  return (
    <Svg width={side} height={side} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      {ringColor !== null ? <Circle cx={c} cy={c} r={c} fill={ringColor} /> : null}
      <Circle
        cx={c}
        cy={c}
        r={dot - width / 2}
        fill="none"
        stroke={stroke}
        strokeWidth={width}
        strokeDasharray={`${width * 1.2} ${width * 1.3}`}
      />
    </Svg>
  );
});

/** The badge's side on this screen: the dot (9 cells, on whole pixels) and its ring on each side (`badgeRing`). */
function sideOf(cell: number, ringed: boolean): number {
  const k = PixelRatio.roundToNearestPixel(cell);
  return k * 9 + (ringed ? 2 * PixelRatio.roundToNearestPixel(badgeRing(k)) : 0);
}

/**
 * An avatar of `size` points with its presence as a small round dot outside its corner: the dot's center on the
 * corner, ringed in the surface's color so it reads apart, never over the face. `corner="top"`: the corner above.
 * `dot={false}`: no badge at all (e.g. a conversation header whose subtitle already states the presence). No square
 * outline is ever drawn around the face tile — the live avatar kit 0.3 states convey working/asking directly.
 */
export const WithPresence = memo(function WithPresence({
  size,
  presence,
  ring,
  cell,
  inset = 0,
  corner = "bottom",
  dot = true,
  children,
}: {
  size: number;
  presence: BadgePresence | null | undefined;
  ring?: string | null;
  /** Default by the avatar's size (`badgeCell`). */
  cell?: number;
  /** Points between the box's right and bottom edges and the avatar's (an agent standing on its own, narrower than its box). */
  inset?: number;
  corner?: "bottom" | "top";
  dot?: boolean;
  children: ReactNode;
}) {
  const { colors } = useTheme();
  if (!presence || !dot) return <>{children}</>;
  const c = cell ?? badgeCell(size);
  const ringColor = ring === undefined ? colors.bg : ring;
  const place = badgePlace(sideOf(c, ringColor !== null), inset, corner);
  return (
    <View style={{ width: size, height: size }}>
      {children}
      <View style={[styles.corner, place]} pointerEvents="none">
        <PresenceBadge presence={presence} cell={c} ring={ringColor} />
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  corner: { position: "absolute" },
  badgeBase: { alignItems: "center", justifyContent: "center" },
});
