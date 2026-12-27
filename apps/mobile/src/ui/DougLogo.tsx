import { memo, useId, useMemo } from "react";
import { Platform, StyleSheet, View } from "react-native";
import { SvgXml } from "react-native-svg";
import { iconSvg } from "@/brand/doug-icons.js";

/**
 * DougBot's official logo, also Doug's own face everywhere (rule 6 of the redesign): the lime piece with the Doug
 * peeking from the corner, drawn once by the identity's code.
 */
export const DOUG_LOGO_XML = iconSvg({ ground: "day", color: "green", face: "normal", pose: "peek" });

/**
 * An SVG's ids made its own (`fp` → `fp-r3`, and every `url(#…)`/`href="#…"` with them): a page that draws the logo
 * several times (a browser) resolves each gradient and clip to the first copy's otherwise, and later copies lose them.
 * On native iOS/Android `SvgXml` scopes its own SVG DOM, so callers skip this there.
 */
export function scopeSvgIds(xml: string, scope: string): string {
  return xml.replace(/\b(id="|url\(#|href="#)([^")]+)("|(?=\)))/g, `$1$2-${scope}$3`);
}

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
