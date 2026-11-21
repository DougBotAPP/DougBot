import {
  Canvas,
  Circle,
  Group,
  LinearGradient,
  Oval,
  Path,
  RadialGradient,
  rect,
  rrect,
  usePathValue,
  vec,
} from "@shopify/react-native-skia";
import { type ReactNode, useEffect } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import Animated, {
  type SharedValue,
  useAnimatedStyle,
  useDerivedValue,
  useFrameCallback,
  useSharedValue,
} from "react-native-reanimated";
import { haptics } from "@/ui";
import { useReducedMotion, useTheme } from "@/ui/theme";
import { barHeight, easeLevel, type OrbLook, WAVE_BARS, WAVE_MAX } from "./voice-look";

/**
 * The voice's clock on the UI thread: the time and the level made smooth, both advanced every frame by Reanimated with
 * no React render (the call reads the level four times a second). With reduced motion the time stands still and the
 * level jumps to its value.
 */
export function useVoiceClock(level: number) {
  const reduced = useReducedMotion();
  const target = useSharedValue(level);
  const lv = useSharedValue(level);
  const t = useSharedValue(0);
  useEffect(() => {
    target.value = level;
    if (reduced) lv.value = level;
  }, [level, reduced, target, lv]);
  useFrameCallback((frame) => {
    const dt = frame.timeSincePreviousFrame ?? 16;
    t.value += dt;
    lv.value = easeLevel(lv.value, target.value, dt);
  }, !reduced);
  return { lv, t, reduced };
}

/** 0 → 1 → 0 over one breath of `ms` (a soft cosine). */
function useBreath(t: SharedValue<number>, ms: number) {
  return useDerivedValue(() => 0.5 - 0.5 * Math.cos((2 * Math.PI * t.value) / ms));
}

/**
 * The live voice's orb, drawn as a rendered object (Skia), never boxes: a glow that fades to nothing inside its own
 * canvas (so no edge ever shows), a glass sphere with its rim and a specular highlight, the agent's face inside, all
 * breathing with the state and swelling with the voice. The glow is one gradient circle; the sphere moves as one view.
 */
export function VoiceOrb({
  size,
  orb,
  look,
  lv,
  t,
  face,
}: {
  /** The canvas' side: the glow's reach. */
  size: number;
  /** The sphere's diameter. */
  orb: number;
  look: OrbLook;
  lv: SharedValue<number>;
  t: SharedValue<number>;
  face: ReactNode;
}) {
  const { scheme } = useTheme();
  const dark = scheme === "dark";
  const breath = useBreath(t, look.breathMs);
  const [a0, a1] = look.glowAlpha;
  const glowOpacity = useDerivedValue(() => {
    const k = Math.min(1, Math.max(breath.value * 0.55, lv.value * 1.6));
    return (a0 + (a1 - a0) * k) / a1;
  });
  const swell = useAnimatedStyle(() => ({
    transform: [{ scale: 1 + look.swell * Math.min(1, lv.value * 1.4) + 0.012 * breath.value }],
  }));
  const c = size / 2;
  const box = orb + 8;
  const r = orb / 2;
  const m = box / 2;
  return (
    <View style={{ width: size, height: size }} pointerEvents="none">
      <Canvas style={StyleSheet.absoluteFill}>
        <Group opacity={glowOpacity}>
          <Circle cx={c} cy={c} r={c - 1}>
            <RadialGradient
              c={vec(c, c)}
              r={c - 1}
              colors={[`rgba(${look.glow}, ${a1})`, `rgba(${look.glow}, ${a1 * 0.5})`, `rgba(${look.glow}, 0)`]}
              positions={[orb / size, 0.62, 1]}
            />
          </Circle>
        </Group>
      </Canvas>
      <Animated.View style={[styles.sphere, { width: box, height: box, left: c - m, top: c - m }, swell]}>
        <Canvas style={StyleSheet.absoluteFill}>
          {/* The glass body: lit from the top left, darker at its far edge. */}
          <Circle cx={m} cy={m} r={r}>
            <RadialGradient
              c={vec(m - r * 0.35, m - r * 0.45)}
              r={r * 1.55}
              colors={
                dark
                  ? ["rgba(255, 255, 255, 0.17)", "rgba(255, 255, 255, 0.05)", "rgba(0, 0, 0, 0.32)"]
                  : ["rgba(255, 255, 255, 0.96)", "rgba(255, 255, 255, 0.6)", "rgba(178, 186, 194, 0.55)"]
              }
              positions={[0, 0.5, 1]}
            />
          </Circle>
        </Canvas>
        <View style={styles.face}>{face}</View>
        <Canvas style={StyleSheet.absoluteFill}>
          {/* The specular highlight over the face and the rim, so the face sits inside the glass. */}
          <Oval rect={rect(m - r * 0.62, m - r * 0.86, r * 0.95, r * 0.5)}>
            <RadialGradient
              c={vec(m - r * 0.15, m - r * 0.62)}
              r={r * 0.55}
              colors={["rgba(255, 255, 255, 0.34)", "rgba(255, 255, 255, 0)"]}
            />
          </Oval>
          <Circle cx={m} cy={m} r={r - 0.75} style="stroke" strokeWidth={1.5}>
            <LinearGradient
              start={vec(m - r, m - r)}
              end={vec(m + r, m + r)}
              colors={[
                "rgba(255, 255, 255, 0.8)",
                `${look.ring}66`,
                "rgba(255, 255, 255, 0.12)",
                "rgba(255, 255, 255, 0.45)",
              ]}
              positions={[0, 0.35, 0.65, 1]}
            />
          </Circle>
        </Canvas>
      </Animated.View>
    </View>
  );
}

/**
 * The waveform: rounded bars drawn every frame on the UI thread from the voice's smooth level (`barHeight`), tallest in
 * the middle, each swaying on its own phase while there is voice; still and low when there is none.
 */
export function VoiceWave({ look, lv, t }: { look: OrbLook; lv: SharedValue<number>; t: SharedValue<number> }) {
  const bar = 4;
  const gap = 4;
  const width = WAVE_BARS * (bar + gap) - gap;
  const height = WAVE_MAX + 4;
  const { floor, react } = look;
  const path = usePathValue((b) => {
    "worklet";
    for (let i = 0; i < WAVE_BARS; i++) {
      const h = barHeight(i, WAVE_BARS, lv.value, t.value, floor, react);
      b.addRRect(rrect(rect(i * (bar + gap), (height - h) / 2, bar, h), bar / 2, bar / 2));
    }
  });
  return (
    <Canvas style={{ width, height }} accessibilityElementsHidden importantForAccessibility="no">
      <Path path={path}>
        <LinearGradient start={vec(0, 0)} end={vec(0, height)} colors={[look.wave[0], look.wave[1]]} />
      </Path>
    </Canvas>
  );
}

/**
 * A round glass button drawn whole (Skia: the fill, a full gradient rim, nothing clipped at any edge), with its icon on
 * top. `chrome`: the silver end button; `on`: a held state (the microphone off) in brighter glass.
 */
export function GlassDisc({
  size,
  chrome = false,
  on = false,
  label,
  selected,
  onPress,
  children,
}: {
  size: number;
  chrome?: boolean;
  on?: boolean;
  label: string;
  selected?: boolean;
  onPress: () => void;
  children: ReactNode;
}) {
  const { scheme } = useTheme();
  const dark = scheme === "dark";
  const m = size / 2;
  const r = m - 1.5;
  const fill = chrome
    ? ["#F7F9FA", "#D2D7DC", "#9AA1A9"]
    : on
      ? dark
        ? ["rgba(255, 255, 255, 0.3)", "rgba(255, 255, 255, 0.14)", "rgba(255, 255, 255, 0.2)"]
        : ["rgba(255, 255, 255, 1)", "rgba(255, 255, 255, 0.8)", "rgba(238, 241, 244, 0.95)"]
      : dark
        ? ["rgba(255, 255, 255, 0.14)", "rgba(255, 255, 255, 0.04)", "rgba(255, 255, 255, 0.08)"]
        : ["rgba(255, 255, 255, 0.92)", "rgba(255, 255, 255, 0.55)", "rgba(240, 242, 244, 0.75)"];
  const rim = chrome
    ? ["#FFFFFF", "#B9C0C7", "#7E858C"]
    : dark
      ? ["rgba(255, 255, 255, 0.7)", "rgba(255, 255, 255, 0.1)", "rgba(255, 255, 255, 0.35)"]
      : ["#FFFFFF", "rgba(13, 14, 12, 0.1)", "rgba(13, 14, 12, 0.18)"];
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      {...(selected !== undefined ? { accessibilityState: { selected } } : {})}
      onPress={() => {
        haptics.light();
        onPress();
      }}
      style={({ pressed }) => [{ width: size, height: size }, pressed ? styles.pressed : null]}
    >
      <Canvas style={StyleSheet.absoluteFill} pointerEvents="none">
        <Circle cx={m} cy={m} r={r}>
          <LinearGradient start={vec(m * 0.4, 0)} end={vec(m * 1.6, size)} colors={fill} positions={[0, 0.55, 1]} />
        </Circle>
        <Circle cx={m} cy={m} r={r} style="stroke" strokeWidth={1.25}>
          <LinearGradient start={vec(0, 0)} end={vec(size, size)} colors={rim} positions={[0, 0.55, 1]} />
        </Circle>
      </Canvas>
      <View style={styles.discIcon} pointerEvents="none">
        {children}
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  sphere: { position: "absolute", alignItems: "center", justifyContent: "center" },
  face: { borderRadius: 30, overflow: "hidden" },
  discIcon: {
    position: "absolute",
    left: 0,
    top: 0,
    right: 0,
    bottom: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  pressed: { opacity: 0.8, transform: [{ scale: 0.96 }] },
});
