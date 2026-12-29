import { memo, useId, useMemo } from "react";
import { Platform, StyleSheet, View } from "react-native";
import Svg, { Defs, RadialGradient, Rect, Stop } from "react-native-svg";
import { IOSStageView } from "../../modules/android-stage/src";
import { NativeStageView } from "./android/NativeStageView";
import { stageLook } from "./glass-look";
import { stageRadialStops } from "./motion/vidro-lima";
import { usePane } from "./pane";
import { useSimpleMode } from "./simple-mode";
import { useTheme } from "./theme";

/**
 * The stage behind every screen of the redesign (rule 9, docs/adr/doug-0057-redesign-vidro-celular.md): OLED black
 * in dark (#070807), ice in light (#EEF0EC), with full-bleed elliptical radial ambient lights (top-left lime-green
 * behind header/decisions glass and bottom-right cool silver behind the floating tab bar/composer) feathering to
 * exact zero alpha so no rectangular box boundary ever clips across the screen.
 *
 * On Android and iOS no SVG is drawn when the native stage module (`modules/android-stage`) is linked: a full-screen
 * SVG gradient allocated an offscreen backing store per mounted screen, so both platforms draw the same radial lights
 * once into a tiny reusable 128x256 texture (`NativeStageView` / `IOSStageView`), falling back cleanly when absent.
 */
export const Stage = memo(function Stage() {
  const { scheme, colors } = useTheme();
  const simple = useSimpleMode();
  const look = stageLook(scheme);
  const rawId = useId();
  const uid = rawId.replace(/[^a-zA-Z0-9]/g, "");
  const { width, height, side } = usePane();
  // The ground goes under what the system keeps at the right, though the page doesn't.
  const fixed = side ? [styles.fixed, { right: -side }] : styles.fixed;

  const { topLeftStops, bottomRightStops, webBackground } = useMemo(() => {
    const tl = stageRadialStops(look.topLeftGreen.rgba);
    const br = stageRadialStops(look.bottomRightSilver.rgba);
    const tlW = Math.round(look.topLeftGreen.radii[0] * 100);
    const tlH = Math.round(look.topLeftGreen.radii[1] * 100);
    const brW = Math.round(look.bottomRightSilver.radii[0] * 100);
    const brH = Math.round(look.bottomRightSilver.radii[1] * 100);
    const tlCss = tl.map((s) => `${s.css} ${Math.round(s.offset * 100)}%`).join(", ");
    const brCss = br.map((s) => `${s.css} ${Math.round(s.offset * 100)}%`).join(", ");
    return {
      topLeftStops: tl,
      bottomRightStops: br,
      webBackground: `radial-gradient(${tlW}% ${tlH}% at 0% 0%, ${tlCss}), radial-gradient(${brW}% ${brH}% at 100% 100%, ${brCss})`,
    };
  }, [look]);

  if (simple || Platform.OS === "android") {
    if (!simple && NativeStageView) {
      const tl = look.topLeftGreen;
      const br = look.bottomRightSilver;
      return (
        <NativeStageView
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no"
          style={styles.fixed}
          baseColor={look.base}
          topLeftColor={rgbHex(tl.rgba)}
          topLeftAlpha={tl.rgba[3]}
          topLeftRx={tl.radii[0]}
          topLeftRy={tl.radii[1]}
          bottomRightColor={rgbHex(br.rgba)}
          bottomRightAlpha={br.rgba[3]}
          bottomRightRx={br.radii[0]}
          bottomRightRy={br.radii[1]}
        />
      );
    }
    return (
      <View
        pointerEvents="none"
        style={[fixed, { backgroundColor: simple ? colors.bg : look.base }]}
        accessibilityElementsHidden
        importantForAccessibility="no"
      />
    );
  }

  if (Platform.OS === "web") {
    return (
      <View
        pointerEvents="none"
        style={[fixed, { backgroundColor: simple ? colors.bg : look.base }]}
        accessibilityElementsHidden
        importantForAccessibility="no"
      >
        <View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundImage: webBackground } as object]} />
      </View>
    );
  }

  if (Platform.OS === "ios" && IOSStageView) {
    const tl = look.topLeftGreen;
    const br = look.bottomRightSilver;
    return (
      <IOSStageView
        pointerEvents="none"
        accessibilityElementsHidden
        importantForAccessibility="no"
        style={fixed}
        baseColor={look.base}
        topLeftColor={rgbHex(tl.rgba)}
        topLeftAlpha={tl.rgba[3]}
        topLeftRx={tl.radii[0]}
        topLeftRy={tl.radii[1]}
        bottomRightColor={rgbHex(br.rgba)}
        bottomRightAlpha={br.rgba[3]}
        bottomRightRx={br.radii[0]}
        bottomRightRy={br.radii[1]}
      />
    );
  }

  const tlId = `tl${uid}`;
  const brId = `br${uid}`;

  return (
    <View
      pointerEvents="none"
      style={[fixed, { backgroundColor: simple ? colors.bg : look.base }]}
      accessibilityElementsHidden
      importantForAccessibility="no"
    >
      {/* A new drawing for a new size: iOS keeps the old one's lights where they were when a phone unfolds or turns. */}
      <Svg
        key={`${width + side}x${height}`}
        width="100%"
        height="100%"
        style={StyleSheet.absoluteFill}
        pointerEvents="none"
      >
        <Defs>
          <RadialGradient
            id={tlId}
            cx="0%"
            cy="0%"
            fx="0%"
            fy="0%"
            rx={`${Math.round(look.topLeftGreen.radii[0] * 100)}%`}
            ry={`${Math.round(look.topLeftGreen.radii[1] * 100)}%`}
          >
            {topLeftStops.map((s) => (
              <Stop key={s.offset} offset={s.offset} stopColor={s.hex} stopOpacity={s.opacity} />
            ))}
          </RadialGradient>
          <RadialGradient
            id={brId}
            cx="100%"
            cy="100%"
            fx="100%"
            fy="100%"
            rx={`${Math.round(look.bottomRightSilver.radii[0] * 100)}%`}
            ry={`${Math.round(look.bottomRightSilver.radii[1] * 100)}%`}
          >
            {bottomRightStops.map((s) => (
              <Stop key={s.offset} offset={s.offset} stopColor={s.hex} stopOpacity={s.opacity} />
            ))}
          </RadialGradient>
        </Defs>
        <Rect x="0" y="0" width="100%" height="100%" fill={`url(#${tlId})`} />
        <Rect x="0" y="0" width="100%" height="100%" fill={`url(#${brId})`} />
      </Svg>
    </View>
  );
});

/** A light's color without its alpha (the peak goes apart), as the hex the stops of `stageRadialStops` use. */
function rgbHex(rgba: readonly [number, number, number, number]): string {
  return stageRadialStops(rgba)[0]?.hex ?? "#000000";
}

const styles = StyleSheet.create({
  fixed: { ...StyleSheet.absoluteFill },
});
