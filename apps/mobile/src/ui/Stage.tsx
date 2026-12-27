import { memo, useId } from "react";
import { Platform, StyleSheet, View } from "react-native";
import Svg, { Defs, RadialGradient, Rect, Stop } from "react-native-svg";
import { NativeStageView } from "./android/NativeStageView";
import { type StageLook, stageLook } from "./glass-look";
import { type StageRadialStop, stageRadialStops } from "./motion/vidro-lima";
import type { Scheme } from "./palette";
import { usePane } from "./pane";
import { useSimpleMode } from "./simple-mode";
import { useTheme } from "./theme";

interface StageStopsEntry {
  readonly topLeftStops: readonly StageRadialStop[];
  readonly bottomRightStops: readonly StageRadialStop[];
  readonly topLeftColor: string;
  readonly bottomRightColor: string;
  readonly tlRx: string;
  readonly tlRy: string;
  readonly brRx: string;
  readonly brRy: string;
}

function buildStageStops(scheme: Scheme): StageStopsEntry {
  const look = stageLook(scheme);
  const topLeftStops = Object.freeze(stageRadialStops(look.topLeftGreen.rgba));
  const bottomRightStops = Object.freeze(stageRadialStops(look.bottomRightSilver.rgba));
  return Object.freeze({
    topLeftStops,
    bottomRightStops,
    topLeftColor: topLeftStops[0]?.hex ?? "#000000",
    bottomRightColor: bottomRightStops[0]?.hex ?? "#000000",
    tlRx: `${Math.round(look.topLeftGreen.radii[0] * 100)}%`,
    tlRy: `${Math.round(look.topLeftGreen.radii[1] * 100)}%`,
    brRx: `${Math.round(look.bottomRightSilver.radii[0] * 100)}%`,
    brRy: `${Math.round(look.bottomRightSilver.radii[1] * 100)}%`,
  });
}

/** Precomputed frozen radial gradient stops and peak colors per color scheme (computed once at module load). */
export const STAGE_STOPS: Readonly<Record<Scheme, StageStopsEntry>> = Object.freeze({
  dark: buildStageStops("dark"),
  light: buildStageStops("light"),
});

const webBackgroundCache: Partial<Record<Scheme, string>> = {};

/** Lazily builds and caches the CSS `radial-gradient(...)` string on web only (never allocated on iOS/Android). */
export function stageWebBackground(scheme: Scheme): string {
  let bg = webBackgroundCache[scheme];
  if (bg === undefined) {
    const look = stageLook(scheme);
    const stops = STAGE_STOPS[scheme];
    const tlW = Math.round(look.topLeftGreen.radii[0] * 100);
    const tlH = Math.round(look.topLeftGreen.radii[1] * 100);
    const brW = Math.round(look.bottomRightSilver.radii[0] * 100);
    const brH = Math.round(look.bottomRightSilver.radii[1] * 100);
    const tlCss = stops.topLeftStops.map((s) => `${s.css} ${Math.round(s.offset * 100)}%`).join(", ");
    const brCss = stops.bottomRightStops.map((s) => `${s.css} ${Math.round(s.offset * 100)}%`).join(", ");
    bg = `radial-gradient(${tlW}% ${tlH}% at 0% 0%, ${tlCss}), radial-gradient(${brW}% ${brH}% at 100% 100%, ${brCss})`;
    webBackgroundCache[scheme] = bg;
  }
  return bg;
}

const StageSolid = memo(function StageSolid({ bgStyle }: { bgStyle: { backgroundColor: string } }) {
  const { side } = usePane();
  // The ground goes under what the system keeps at the right, though the page doesn't.
  const fixed = side ? [styles.fixed, { right: -side }] : styles.fixed;
  return (
    <View pointerEvents="none" style={[fixed, bgStyle]} accessibilityElementsHidden importantForAccessibility="no" />
  );
});

const StageWeb = memo(function StageWeb({ scheme, baseColor }: { scheme: Scheme; baseColor: string }) {
  const { side } = usePane();
  const fixed = side ? [styles.fixed, { right: -side }] : styles.fixed;
  const webBackground = stageWebBackground(scheme);
  return (
    <View
      pointerEvents="none"
      style={[fixed, { backgroundColor: baseColor }]}
      accessibilityElementsHidden
      importantForAccessibility="no"
    >
      <View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundImage: webBackground } as object]} />
    </View>
  );
});

const StageSvg = memo(function StageSvg({ scheme, look }: { scheme: Scheme; look: StageLook }) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, "");
  const { width, height, side } = usePane();
  const fixed = side ? [styles.fixed, { right: -side }] : styles.fixed;
  const stops = STAGE_STOPS[scheme];
  const tlId = `tl${uid}`;
  const brId = `br${uid}`;

  return (
    <View
      pointerEvents="none"
      style={[fixed, { backgroundColor: look.base }]}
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
          <RadialGradient id={tlId} cx="0%" cy="0%" fx="0%" fy="0%" rx={stops.tlRx} ry={stops.tlRy}>
            {stops.topLeftStops.map((s) => (
              <Stop key={s.offset} offset={s.offset} stopColor={s.hex} stopOpacity={s.opacity} />
            ))}
          </RadialGradient>
          <RadialGradient id={brId} cx="100%" cy="100%" fx="100%" fy="100%" rx={stops.brRx} ry={stops.brRy}>
            {stops.bottomRightStops.map((s) => (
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

/**
 * The stage behind every screen of the redesign (rule 9, docs/adr/doug-0057-redesign-vidro-celular.md): OLED black
 * in dark (#070807), ice in light (#EEF0EC), with full-bleed elliptical radial ambient lights (top-left lime-green
 * behind header/decisions glass and bottom-right cool silver behind the floating tab bar/composer) feathering to
 * exact zero alpha so no rectangular box boundary ever clips across the screen.
 *
 * On Android no SVG is drawn: a full-screen gradient there cost an offscreen layer and its overdraw on every frame, so
 * the canvas draws the same lights natively (`NativeStageView`, modules/android-stage), or the base color alone in a
 * build without that module.
 */
export const Stage = memo(function Stage() {
  const { scheme, colors } = useTheme();
  const simple = useSimpleMode();
  const look = stageLook(scheme);

  if (simple || Platform.OS === "android") {
    if (!simple && NativeStageView) {
      const tl = look.topLeftGreen;
      const br = look.bottomRightSilver;
      const stops = STAGE_STOPS[scheme];
      return (
        <NativeStageView
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no"
          style={styles.fixed}
          baseColor={look.base}
          topLeftColor={stops.topLeftColor}
          topLeftAlpha={tl.rgba[3]}
          topLeftRx={tl.radii[0]}
          topLeftRy={tl.radii[1]}
          bottomRightColor={stops.bottomRightColor}
          bottomRightAlpha={br.rgba[3]}
          bottomRightRx={br.radii[0]}
          bottomRightRy={br.radii[1]}
        />
      );
    }
    return <StageSolid bgStyle={{ backgroundColor: simple ? colors.bg : look.base }} />;
  }

  if (Platform.OS === "web") {
    return <StageWeb scheme={scheme} baseColor={look.base} />;
  }

  return <StageSvg scheme={scheme} look={look} />;
});

const styles = StyleSheet.create({
  fixed: { ...StyleSheet.absoluteFill },
});
