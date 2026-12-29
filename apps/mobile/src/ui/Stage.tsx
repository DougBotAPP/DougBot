import { memo, useId, useMemo } from "react";
import { Platform, StyleSheet, View } from "react-native";
import Svg, { Defs, RadialGradient, Rect, Stop } from "react-native-svg";
import { NativeStageView } from "./android/NativeStageView";
import { type StageLook, stageLook } from "./glass-look";
import { type StageRadialStop, stageRadialStops } from "./motion/vidro-lima";
import type { Scheme } from "./palette";
import { usePane } from "./pane";
import { useSimpleMode } from "./simple-mode";
import { useTheme } from "./theme";

export interface StageAmbientData {
  readonly topLeftStops: readonly StageRadialStop[];
  readonly bottomRightStops: readonly StageRadialStop[];
  readonly topLeftHex: string;
  readonly bottomRightHex: string;
  readonly topLeftRxPct: string;
  readonly topLeftRyPct: string;
  readonly bottomRightRxPct: string;
  readonly bottomRightRyPct: string;
  readonly webBackground: string;
}

const STAGE_DATA_CACHE: Partial<Record<Scheme, StageAmbientData>> = {};

/** Precomputed radial stops, hex peaks and CSS background per scheme, cached once for the app lifetime. */
export function stageAmbientData(scheme: Scheme, look: StageLook = stageLook(scheme)): StageAmbientData {
  const cached = STAGE_DATA_CACHE[scheme];
  if (cached) return cached;
  const tl = stageRadialStops(look.topLeftGreen.rgba);
  const br = stageRadialStops(look.bottomRightSilver.rgba);
  const tlW = Math.round(look.topLeftGreen.radii[0] * 100);
  const tlH = Math.round(look.topLeftGreen.radii[1] * 100);
  const brW = Math.round(look.bottomRightSilver.radii[0] * 100);
  const brH = Math.round(look.bottomRightSilver.radii[1] * 100);
  const tlCss = tl.map((s) => `${s.css} ${Math.round(s.offset * 100)}%`).join(", ");
  const brCss = br.map((s) => `${s.css} ${Math.round(s.offset * 100)}%`).join(", ");
  const data: StageAmbientData = Object.freeze({
    topLeftStops: tl,
    bottomRightStops: br,
    topLeftHex: tl[0]?.hex ?? "#000000",
    bottomRightHex: br[0]?.hex ?? "#000000",
    topLeftRxPct: `${tlW}%`,
    topLeftRyPct: `${tlH}%`,
    bottomRightRxPct: `${brW}%`,
    bottomRightRyPct: `${brH}%`,
    webBackground: `radial-gradient(${tlW}% ${tlH}% at 0% 0%, ${tlCss}), radial-gradient(${brW}% ${brH}% at 100% 100%, ${brCss})`,
  });
  STAGE_DATA_CACHE[scheme] = data;
  return data;
}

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
  const data = useMemo(() => stageAmbientData(scheme, look), [scheme, look]);
  const { width, height, side } = usePane();
  // The ground goes under what the system keeps at the right, though the page doesn't.
  const fixed = useMemo(() => (side ? [styles.fixed, { right: -side }] : styles.fixed), [side]);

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
          topLeftColor={data.topLeftHex}
          topLeftAlpha={tl.rgba[3]}
          topLeftRx={tl.radii[0]}
          topLeftRy={tl.radii[1]}
          bottomRightColor={data.bottomRightHex}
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
        <View
          pointerEvents="none"
          style={[StyleSheet.absoluteFill, { backgroundImage: data.webBackground } as object]}
        />
      </View>
    );
  }

  return (
    <View
      pointerEvents="none"
      style={[fixed, { backgroundColor: look.base }]}
      accessibilityElementsHidden
      importantForAccessibility="no"
    >
      <StageIosBackdrop data={data} sizeKey={`${width + side}x${height}`} />
    </View>
  );
});

const StageIosBackdrop = memo(function StageIosBackdrop({
  data,
  sizeKey,
}: {
  data: StageAmbientData;
  sizeKey: string;
}) {
  const rawId = useId();
  const uid = useMemo(() => rawId.replace(/[^a-zA-Z0-9]/g, ""), [rawId]);
  const tlId = `tl${uid}`;
  const brId = `br${uid}`;

  const gradients = useMemo(
    () => (
      <Defs>
        <RadialGradient id={tlId} cx="0%" cy="0%" fx="0%" fy="0%" rx={data.topLeftRxPct} ry={data.topLeftRyPct}>
          {data.topLeftStops.map((s) => (
            <Stop key={s.offset} offset={s.offset} stopColor={s.hex} stopOpacity={s.opacity} />
          ))}
        </RadialGradient>
        <RadialGradient
          id={brId}
          cx="100%"
          cy="100%"
          fx="100%"
          fy="100%"
          rx={data.bottomRightRxPct}
          ry={data.bottomRightRyPct}
        >
          {data.bottomRightStops.map((s) => (
            <Stop key={s.offset} offset={s.offset} stopColor={s.hex} stopOpacity={s.opacity} />
          ))}
        </RadialGradient>
      </Defs>
    ),
    [data, tlId, brId],
  );

  return (
    // A new drawing for a new size: iOS keeps the old one's lights where they were when a phone unfolds or turns.
    <Svg key={sizeKey} width="100%" height="100%" style={StyleSheet.absoluteFill} pointerEvents="none">
      {gradients}
      <Rect x="0" y="0" width="100%" height="100%" fill={`url(#${tlId})`} />
      <Rect x="0" y="0" width="100%" height="100%" fill={`url(#${brId})`} />
    </Svg>
  );
});

const styles = StyleSheet.create({
  fixed: { ...StyleSheet.absoluteFill },
});
