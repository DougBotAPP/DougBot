import { Canvas, Fill, Shader, Skia } from "@shopify/react-native-skia";
import { LinearGradient } from "expo-linear-gradient";
import { memo, useMemo } from "react";
import { StyleSheet, useWindowDimensions, View } from "react-native";
import { headerCarbonLook } from "./glass-look";
import { CARBON_HEADER_SHADER, carbonHeaderUniforms, HEADER_OVERSCROLL } from "./motion/header-polish";
import { useTheme } from "./theme";

/** Compiled once per process; null if Skia declines the runtime shader (falls back to a static gradient). */
let carbonEffect: ReturnType<typeof Skia.RuntimeEffect.Make> | undefined;
function getCarbonEffect() {
  if (carbonEffect === undefined) {
    try {
      carbonEffect = Skia.RuntimeEffect.Make(CARBON_HEADER_SHADER);
    } catch {
      carbonEffect = null;
    }
  }
  return carbonEffect;
}

export interface HeaderCarbonBackdropProps {
  /** Visible height from the top of the screen down to where the backdrop fades into the stage (pt). */
  height: number;
}

/**
 * Static carbon-fiber + top-left green glow backdrop for tab headers.
 *
 * Drawn once via a static Skia RuntimeEffect (zero animations, zero shared values, zero per-frame redraws). Sits
 * inside the tab scroll view at `top: -HEADER_OVERSCROLL` so it covers behind the status bar, header row and daily
 * card, scrolls away with the header content naturally, and never shows a seam during pull-to-refresh overscroll.
 */
export const HeaderCarbonBackdrop = memo(function HeaderCarbonBackdrop({ height }: HeaderCarbonBackdropProps) {
  const { scheme } = useTheme();
  const { width } = useWindowDimensions();
  const safeW = Number.isFinite(width) && width > 0 ? Math.ceil(width) : 0;
  const safeH = Number.isFinite(height) && height > 0 ? Math.ceil(height) : 0;
  const totalH = safeH + HEADER_OVERSCROLL;
  const effect = getCarbonEffect();
  const uniforms = useMemo(
    () => (safeW > 0 && safeH > 0 ? carbonHeaderUniforms(scheme, safeW, safeH, HEADER_OVERSCROLL) : null),
    [scheme, safeW, safeH],
  );

  if (safeW <= 0 || safeH <= 0 || !uniforms) return null;

  const look = headerCarbonLook(scheme);
  return (
    <View pointerEvents="none" style={[styles.host, { top: -HEADER_OVERSCROLL, height: totalH }]}>
      {effect ? (
        <Canvas pointerEvents="none" style={{ width: safeW, height: totalH }}>
          <Fill>
            <Shader source={effect} uniforms={uniforms} />
          </Fill>
        </Canvas>
      ) : (
        <LinearGradient
          pointerEvents="none"
          colors={look.fallbackGlow}
          locations={[0, 0.55, 1]}
          start={{ x: 0, y: 0 }}
          end={{ x: 0.35, y: 1 }}
          style={StyleSheet.absoluteFill}
        />
      )}
    </View>
  );
});

const styles = StyleSheet.create({
  host: { position: "absolute", left: 0, right: 0 },
});
