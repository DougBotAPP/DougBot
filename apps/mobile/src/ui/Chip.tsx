import { memo, type ReactNode } from "react";
import { Text as RNText, StyleSheet, View } from "react-native";
import { glassLook } from "./glass-look";
import { Icon, type IconName } from "./Icon";
import { SIMPLE_LAYOUT, useSimpleMode } from "./simple-mode";
import { systemText } from "./Text";
import { useSystemFontScale } from "./text-scale";
import { useTheme } from "./theme";
import { CHROME_MAX_SCALE, weights } from "./type-scale";

export interface ChipProps {
  /** Chips carry an icon, never a colored dot. */
  icon?: IconName;
  label: string;
  /** Anything before the label instead of an icon (a small avatar). */
  leading?: ReactNode;
  /** Words after the label that never shrink (a state): a long label wraps first. */
  trailing?: string;
  /** `wait`: it waits on a person (the brand's lime: lime words on a lime tint in dark, green glass in light). */
  tone?: "neutral" | "wait";
}

const LABEL = systemText("caption", weights.semibold);
const TRAILING_LABEL = systemText("caption", weights.regular);
const LINE = LABEL.lineHeight ?? 16;
const HEIGHT = 24;

const WAIT_RIM_DARK = {
  borderTopColor: "rgba(216, 255, 132, 0.45)",
  borderLeftColor: "rgba(156, 250, 5, 0.28)",
  borderRightColor: "rgba(156, 250, 5, 0.2)",
  borderBottomColor: "rgba(156, 250, 5, 0.14)",
} as const;

const WAIT_RIM_LIGHT = {
  borderTopColor: "#FFFFFF",
  borderLeftColor: "rgba(255, 255, 255, 0.85)",
  borderRightColor: "rgba(80, 150, 0, 0.24)",
  borderBottomColor: "rgba(62, 107, 0, 0.3)",
} as const;

/**
 * A small tag (the mockups' `.stg`): a round pill, a faint plate and quiet words, or the brand's lime for what waits on
 * a person (never amber: only the brand's colors), each with a directional per-side specular rim. A label wider than
 * its row wraps inside the chip instead of ending in "…", its icon staying on the first line; on one line it is the 24 pill.
 */
export const Chip = memo(function Chip({ icon, label, leading, trailing, tone = "neutral" }: ChipProps) {
  const simple = useSimpleMode();
  const { colors, scheme } = useTheme();
  // The label's line as the system's text size draws it (chrome stops growing at CHROME_MAX_SCALE).
  const line = LINE * Math.min(useSystemFontScale(), CHROME_MAX_SCALE);
  const wait = tone === "wait";
  const ink = wait && simple ? colors.amberInk : wait ? (scheme === "dark" ? "#C5FF52" : "#1F4A00") : colors.muted;
  const rim =
    wait && !simple ? (scheme === "dark" ? WAIT_RIM_DARK : WAIT_RIM_LIGHT) : glassLook(scheme, "plate", simple).rim;
  return (
    <View
      style={[
        styles.chip,
        rim,
        {
          // A pill, as the redesign's tags; its rim a directional per-side border.
          borderRadius: simple ? SIMPLE_LAYOUT.buttonRadius : HEIGHT / 2,
          backgroundColor:
            simple && wait
              ? colors.attentionSoft
              : wait
                ? scheme === "dark"
                  ? "rgba(156, 250, 5, 0.14)"
                  : "rgba(156, 250, 5, 0.38)"
                : colors.chip,
        },
      ]}
    >
      {leading || icon ? (
        <View style={{ height: line, justifyContent: "center" }}>
          {leading ?? (icon ? <Icon name={icon} size={12} color={ink} /> : null)}
        </View>
      ) : null}
      <RNText maxFontSizeMultiplier={CHROME_MAX_SCALE} style={[LABEL, styles.label, { color: ink }]}>
        {label}
      </RNText>
      {trailing ? (
        <RNText
          numberOfLines={1}
          maxFontSizeMultiplier={CHROME_MAX_SCALE}
          style={[TRAILING_LABEL, styles.trailing, { color: ink }]}
        >
          {trailing}
        </RNText>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  chip: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 5,
    minHeight: HEIGHT,
    paddingHorizontal: 11,
    paddingVertical: (HEIGHT - LINE) / 2,
    borderWidth: 1,
    alignSelf: "flex-start",
    maxWidth: "100%",
  },
  label: { flexShrink: 1 },
  trailing: { flexShrink: 0 },
});
