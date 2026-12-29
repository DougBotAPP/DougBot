import { Canvas, type CanvasRef, Fill, Shader } from "@shopify/react-native-skia";
import { BlurView } from "expo-blur";
import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo, Platform, StyleSheet, View } from "react-native";
import Animated, { type SharedValue, useAnimatedStyle, useDerivedValue, useSharedValue } from "react-native-reanimated";
import { useTheme } from "@/ui";
import { CALM } from "@/ui/calm";
import { ISLAND_BEVEL_SHADER } from "@/ui/motion/vidro-lima";
import { getVidroEffect } from "@/ui/motion/vidro-skia";
import { useSimpleMode } from "@/ui/simple-mode";

export interface IslandGlassProps {
  dim: SharedValue<number>;
  w?: SharedValue<number>;
  h?: SharedValue<number>;
  r?: SharedValue<number>;
  sweep?: SharedValue<number>;
  ripple?: SharedValue<number>;
  reduced?: boolean;
  active?: boolean;
  /** Mounts the Skia bevel shader only while sweeping, rippling, dragging, or expanded (0 MB idle VRAM at rest). */
  bevelActive?: boolean;
}

/**
 * The island's frosted glass: dark in both themes, as the camera it grows out of, so the two read as one piece and
 * its white words stay readable over anything. At rest (the signature) it is thin, the screen showing through; with
 * a notice (`dim` 1) it darkens cleanly into velvety obsidian smoked glass with outer-bevel refraction sheen and
 * bioluminescent Vidro Lima edge sweeps. With Reduce Transparency on, solid black.
 */
export function IslandGlass({
  dim,
  w,
  h,
  r,
  sweep,
  ripple,
  reduced = false,
  active = false,
  bevelActive = active,
}: IslandGlassProps) {
  const simple = useSimpleMode();
  const solid = useReducedTransparency() || simple;
  const { scheme } = useTheme();
  const wantsBevel = bevelActive && active && !solid && !reduced && Boolean(w && h && r && sweep && ripple);
  const bevelEffect = wantsBevel ? getVidroEffect("island-bevel", ISLAND_BEVEL_SHADER) : null;
  const useBevelShader = wantsBevel && Boolean(bevelEffect);
  const canvasRef = useRef<CanvasRef>(null);
  const darkFlag = scheme === "dark" ? 1 : 0;
  const darkSv = useSharedValue(darkFlag);

  useEffect(() => {
    darkSv.value = darkFlag;
    if (!useBevelShader) return;
    let raf1 = 0;
    let raf2 = 0;
    raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        canvasRef.current?.redraw();
      });
    });
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
    };
  }, [useBevelShader, darkFlag, darkSv]);

  const deeper = useAnimatedStyle(() => ({ opacity: dim.value }));
  const uniforms = useDerivedValue(() => ({
    uSize: [Math.max(1, w ? w.value : 140), Math.max(1, h ? h.value : 40)] as [number, number],
    uCornerR: Math.max(1, r ? r.value : 20),
    uSweep: sweep ? sweep.value : 1,
    uRipple: ripple ? ripple.value : 1,
    uActive: dim.value,
    uDark: darkSv.value,
    uGlow: active ? 1 : 0.4,
  }));

  if (solid) return <View style={[StyleSheet.absoluteFill, styles.solid]} />;
  return (
    <>
      {Platform.OS === "ios" ? (
        <BlurView intensity={50} tint="systemUltraThinMaterialDark" style={StyleSheet.absoluteFill} />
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
        <Canvas ref={canvasRef} style={StyleSheet.absoluteFill} pointerEvents="none">
          <Fill>
            <Shader source={bevelEffect} uniforms={uniforms} />
          </Fill>
        </Canvas>
      ) : (
        <View style={[StyleSheet.absoluteFill, styles.restSheen]} pointerEvents="none" />
      )}
    </>
  );
}

/** The glass's thin lit edge, so it holds its shape over a dark screen. */
export const ISLAND_RIM = "rgba(255,255,255,0.14)";

function useReducedTransparency() {
  const [on, setOn] = useState(CALM);
  useEffect(() => {
    if (CALM || Platform.OS !== "ios") return;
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
  // Translucent obsidian smoked layers over BlurView so background bokeh breathes through while white copy keeps >7:1.
  rest: { backgroundColor: "rgba(10,14,10,0.24)" },
  restLight: { backgroundColor: "rgba(10,14,10,0.42)" },
  androidRest: { backgroundColor: "rgba(10,14,10,0.86)" },
  // Smoked tint darkening just enough for notice legibility without sealing off outer bevel glow or bokeh.
  notice: { backgroundColor: "rgba(6,10,6,0.34)" },
  // Crisp native top specular highlight for the resting signature pill (zero Skia VRAM).
  restSheen: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: "rgba(255,255,255,0.22)" },
});
