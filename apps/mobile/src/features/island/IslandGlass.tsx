import { Canvas, Fill, Shader } from "@shopify/react-native-skia";
import { BlurView } from "expo-blur";
import { useEffect, useState } from "react";
import { AccessibilityInfo, Platform, StyleSheet, View } from "react-native";
import Animated, { type SharedValue, useAnimatedStyle, useDerivedValue } from "react-native-reanimated";
import { useTheme } from "@/ui";
import { ISLAND_BEVEL_SHADER } from "@/ui/motion/vidro-lima";
import { getVidroEffect } from "@/ui/motion/vidro-skia";

export interface IslandGlassProps {
  dim: SharedValue<number>;
  w?: SharedValue<number>;
  h?: SharedValue<number>;
  r?: SharedValue<number>;
  sweep?: SharedValue<number>;
  ripple?: SharedValue<number>;
  reduced?: boolean;
  active?: boolean;
}

/**
 * The island's frosted glass: dark in both themes, as the camera it grows out of, so the two read as one piece and
 * its white words stay readable over anything. At rest (the signature) it is thin, the screen showing through; with
 * a notice (`dim` 1) it darkens cleanly into velvety obsidian smoked glass with outer-bevel refraction sheen and
 * bioluminescent Vidro Lima edge sweeps. With Reduce Transparency on, solid black.
 */
export function IslandGlass({ dim, w, h, r, sweep, ripple, reduced = false, active = false }: IslandGlassProps) {
  const solid = useReducedTransparency();
  const { scheme } = useTheme();
  const bevelEffect = getVidroEffect("island-bevel", ISLAND_BEVEL_SHADER);
  const useBevelShader =
    active && !solid && !reduced && Boolean(bevelEffect) && Boolean(w && h && r && sweep && ripple);
  const darkFlag = scheme === "dark" ? 1 : 0;

  const deeper = useAnimatedStyle(() => ({ opacity: dim.value }));
  const uniforms = useDerivedValue(() => ({
    uSize: [Math.max(1, w ? w.value : 140), Math.max(1, h ? h.value : 40)] as [number, number],
    uCornerR: Math.max(1, r ? r.value : 20),
    uSweep: sweep ? sweep.value : 1,
    uRipple: ripple ? ripple.value : 1,
    uActive: dim.value,
    uDark: darkFlag,
    uGlow: active ? 1 : 0.4,
  }));

  if (solid) return <View style={[StyleSheet.absoluteFill, styles.solid]} />;
  return (
    <>
      {Platform.OS === "ios" ? (
        <BlurView intensity={40} tint="systemUltraThinMaterialDark" style={StyleSheet.absoluteFill} />
      ) : Platform.OS === "web" ? (
        <View style={[StyleSheet.absoluteFill, styles.webBlur]} />
      ) : null}
      <View
        style={[
          StyleSheet.absoluteFill,
          Platform.OS === "android" ? styles.androidRest : scheme === "dark" ? styles.rest : styles.restLight,
        ]}
      />
      <Animated.View style={[StyleSheet.absoluteFill, styles.notice, deeper]} />
      {useBevelShader && bevelEffect ? (
        <Canvas style={StyleSheet.absoluteFill} pointerEvents="none">
          <Fill>
            <Shader source={bevelEffect} uniforms={uniforms} />
          </Fill>
        </Canvas>
      ) : null}
    </>
  );
}

/** The glass's thin lit edge, so it holds its shape over a dark screen. */
export const ISLAND_RIM = "rgba(255,255,255,0.14)";

function useReducedTransparency() {
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (Platform.OS !== "ios") return;
    let alive = true;
    void AccessibilityInfo.isReduceTransparencyEnabled().then((v) => alive && setOn(v));
    const sub = AccessibilityInfo.addEventListener("reduceTransparencyChanged", setOn);
    return () => {
      alive = false;
      sub.remove();
    };
  }, []);
  return on;
}

const styles = StyleSheet.create({
  solid: { backgroundColor: "#000" },
  // `backdropFilter` is the browser's (react-native-web passes it through).
  webBlur: { backdropFilter: "blur(18px) saturate(160%)" } as object,
  // On the dark stage the screen shows through more; on light it takes 60%, so the signature's #EDEDED keeps 4.5:1
  // over a white screen.
  rest: { backgroundColor: "rgba(10,10,10,0.42)" },
  restLight: { backgroundColor: "rgba(10,10,10,0.6)" },
  androidRest: { backgroundColor: "rgba(10,10,10,0.86)" },
  // Over the rest's 42%: about 82% in all, the old solid island's legibility for a notice's words.
  notice: { backgroundColor: "rgba(0,0,0,0.68)" },
});
