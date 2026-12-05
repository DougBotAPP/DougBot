import { Canvas, Fill, Shader, Skia } from "@shopify/react-native-skia";
import { LinearGradient } from "expo-linear-gradient";
import { memo, useMemo } from "react";
import { StyleSheet, useWindowDimensions, View } from "react-native";
import { STAGE_AMBIENT_SHADER, stageAmbientUniforms, stageLook } from "./glass-look";
import { useTheme } from "./theme";

/** Compiled once per process; null if Skia declines the runtime shader (falls back to static gradients). */
let stageEffect: ReturnType<typeof Skia.RuntimeEffect.Make> | undefined;
function getStageEffect() {
  if (stageEffect === undefined) {
    try {
      stageEffect = Skia.RuntimeEffect.Make(STAGE_AMBIENT_SHADER);
    } catch {
      stageEffect = null;
    }
  }
  return stageEffect;
}

/**
 * The stage behind every screen of the redesign (rule 9, docs/adr/doug-0057-redesign-vidro-celular.md): OLED black
 * in dark (#070807), ice in light (#EEF0EC), with a subtle ambient lime-green focal glow at the top-left behind header
 * and decisions glass and a subtle, non-invasive cool silver glow at the bottom-right behind the floating tab bar and
 * search glass. Drawn once via a static Skia RuntimeEffect (zero animations, zero shared values, zero per-frame
 * redraws).
 */
export const Stage = memo(function Stage() {
  const { scheme } = useTheme();
  const { width, height } = useWindowDimensions();
  const look = stageLook(scheme);
  const safeW = Number.isFinite(width) && width > 0 ? Math.ceil(width) : 0;
  const safeH = Number.isFinite(height) && height > 0 ? Math.ceil(height) : 0;
  const effect = getStageEffect();
  const uniforms = useMemo(
    () => (safeW > 0 && safeH > 0 ? stageAmbientUniforms(scheme, safeW, safeH) : null),
    [scheme, safeW, safeH],
  );
  return (
    <View
      pointerEvents="none"
      style={[styles.fixed, { backgroundColor: look.base }]}
      accessibilityElementsHidden
      importantForAccessibility="no"
    >
      {effect && uniforms ? (
        <Canvas pointerEvents="none" style={{ width: safeW, height: safeH }}>
          <Fill>
            <Shader source={effect} uniforms={uniforms} />
          </Fill>
        </Canvas>
      ) : safeW > 0 && safeH > 0 ? (
        <>
          <LinearGradient
            pointerEvents="none"
            colors={look.topLeftGreen.fallback}
            locations={[0, 0.45, 1]}
            start={{ x: 0, y: 0 }}
            end={{ x: 0.72, y: 0.34 }}
            style={StyleSheet.absoluteFill}
          />
          <LinearGradient
            pointerEvents="none"
            colors={look.bottomRightSilver.fallback}
            locations={[0, 0.45, 1]}
            start={{ x: 1, y: 1 }}
            end={{ x: 0.42, y: 0.6 }}
            style={StyleSheet.absoluteFill}
          />
        </>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  fixed: { ...StyleSheet.absoluteFill },
});
