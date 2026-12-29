import { memo, useId, useMemo } from "react";
import { Platform, StyleSheet, View } from "react-native";
import { SvgXml } from "react-native-svg";
import { DOUG_LOGO_XML, scopeSvgIds } from "./doug-logo-svg";

export { DOUG_LOGO_XML, scopeSvgIds } from "./doug-logo-svg";

function DougLogoFrame({ size, xml }: { size: number; xml: string }) {
  return (
    <View
      style={[styles.box, { width: size, height: size, borderRadius: Math.round(size * 0.28) }]}
      accessibilityElementsHidden
      importantForAccessibility="no"
    >
      <SvgXml xml={xml} width={size} height={size} />
    </View>
  );
}

const DougLogoWeb = memo(function DougLogoWeb({ size }: { size: number }) {
  const scope = useId().replace(/[^a-zA-Z0-9]/g, "");
  const xml = useMemo(() => scopeSvgIds(DOUG_LOGO_XML, scope), [scope]);
  return <DougLogoFrame size={size} xml={xml} />;
});

const DougLogoNative = memo(function DougLogoNative({ size }: { size: number }) {
  return <DougLogoFrame size={size} xml={DOUG_LOGO_XML} />;
});

/** The logo at `size`, its corner as the app icon's (24% of the side). */
export const DougLogo = Platform.OS === "web" ? DougLogoWeb : DougLogoNative;

const styles = StyleSheet.create({ box: { overflow: "hidden" } });
