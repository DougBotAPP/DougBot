import { memo } from "react";
import { StyleSheet, View } from "react-native";
import { SvgXml } from "react-native-svg";
import { iconSvg } from "@/brand/doug-icons.js";

/**
 * DougBot's official logo, also Doug's own face everywhere (rule 6 of the redesign): the lime piece with the Doug
 * peeking from the corner, drawn once by the identity's code.
 */
export const DOUG_LOGO_XML = iconSvg({ ground: "day", color: "green", face: "normal", pose: "peek" });

/** The logo at `size`, its corner as the app icon's (24% of the side). */
export const DougLogo = memo(function DougLogo({ size }: { size: number }) {
  return (
    <View
      style={[styles.box, { width: size, height: size, borderRadius: Math.round(size * 0.28) }]}
      accessibilityElementsHidden
      importantForAccessibility="no"
    >
      <SvgXml xml={DOUG_LOGO_XML} width={size} height={size} />
    </View>
  );
});

const styles = StyleSheet.create({ box: { overflow: "hidden" } });
