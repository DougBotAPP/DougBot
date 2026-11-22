import {
  Canvas,
  Circle,
  Group,
  LinearGradient,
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
 * The live voice's orb, drawn as a rendered object (Skia), never boxes, as the redesign's `.orbbig`: a glow from the
 * sphere's middle that fades to nothing inside its own canvas (so no edge ever shows), a thin ring of the state's color
 * around it, a glass sphere lit from the top left with a hairline rim, the agent's face inside on its own shadow, all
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
  // The glow's stops from the sphere's size (the mock's: full in the middle, a third of it just past the sphere's edge,
  // nothing at 1.7 of its radius), held inside the canvas.
  const reach = (k: number) => Math.min(0.99, (r * k) / c);
  return (
    <View style={{ width: size, height: size }} pointerEvents="none">
      <Canvas style={StyleSheet.absoluteFill}>
        <Group opacity={glowOpacity}>
          <Circle cx={c} cy={c} r={c - 1}>
            <RadialGradient
              c={vec(c, c)}
              r={c - 1}
              colors={[
                `rgba(${look.glow}, ${a1})`,
                `rgba(${look.glow}, ${a1 * 0.29})`,
                `rgba(${look.glow}, 0)`,
                `rgba(${look.glow}, 0)`,
              ]}
              positions={[0, reach(1.1), reach(1.72), 1]}
            />
          </Circle>
        </Group>
        {/* The ring a little out from the sphere (`.orbbig:after`), in the state's color, faint. */}
        <Circle cx={c} cy={c} r={r + 16} style="stroke" strokeWidth={1} color={`${look.ring}2E`} />
      </Canvas>
      <Animated.View style={[styles.sphere, { width: box, height: box, left: c - m, top: c - m }, swell]}>
        <Canvas style={StyleSheet.absoluteFill}>
          {/* The glass body, lit from the top left (35%, 30%) and clear past the middle: the glow shows through. */}
          <Circle cx={m} cy={m} r={r}>
            <RadialGradient
              c={vec(m - r * 0.3, m - r * 0.4)}
              r={r * 1.91}
              colors={dark ? ["rgba(255, 255, 255, 0.18)", "rgba(255, 255, 255, 0.02)"] : ["#FFFFFF", "#E8EBEE"]}
              positions={[0, 0.6]}
            />
          </Circle>
        </Canvas>
        <View style={[styles.faceShadow, { boxShadow: dark ? FACE_SHADOW_DARK : FACE_SHADOW_LIGHT }]}>
          <View style={styles.face}>{face}</View>
        </View>
        <Canvas style={StyleSheet.absoluteFill}>
          {/* The rim: a hairline all round, brighter along the top where the light falls. */}
          <Circle cx={m} cy={m} r={r - 0.5} style="stroke" strokeWidth={1}>
            <LinearGradient
              start={vec(m, m - r)}
              end={vec(m, m + r)}
              colors={
                dark
                  ? ["rgba(255, 255, 255, 0.32)", "rgba(255, 255, 255, 0.1)", "rgba(255, 255, 255, 0.08)"]
                  : ["rgba(255, 255, 255, 1)", "rgba(13, 14, 12, 0.08)", "rgba(13, 14, 12, 0.1)"]
              }
              positions={[0, 0.3, 1]}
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
  const bar = 5;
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
  // The end button: chrome on the dark stage, the light theme's white glass on the light one (the mock's `.end`).
  const fill = chrome
    ? dark
      ? ["#F7F9FA", "#D2D7DC", "#9AA1A9"]
      : ["#FFFFFF", "#E3E7EB", "#D3D8DD"]
    : on
      ? dark
        ? ["rgba(255, 255, 255, 0.3)", "rgba(255, 255, 255, 0.14)", "rgba(255, 255, 255, 0.2)"]
        : ["rgba(255, 255, 255, 1)", "rgba(255, 255, 255, 0.8)", "rgba(238, 241, 244, 0.95)"]
      : dark
        ? ["rgba(255, 255, 255, 0.14)", "rgba(255, 255, 255, 0.04)", "rgba(255, 255, 255, 0.08)"]
        : ["rgba(255, 255, 255, 0.92)", "rgba(255, 255, 255, 0.55)", "rgba(240, 242, 244, 0.75)"];
  const rim = chrome
    ? dark
      ? ["#FFFFFF", "#B9C0C7", "#7E858C"]
      : ["#FFFFFF", "rgba(13, 14, 12, 0.1)", "rgba(13, 14, 12, 0.18)"]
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

/** The face's own shadow in the sphere (`.orbbig img`): it floats on the glass. */
const FACE_SHADOW_DARK = "0px 20px 40px -14px rgba(0, 0, 0, 0.9)";
const FACE_SHADOW_LIGHT = "0px 20px 40px -14px rgba(13, 14, 12, 0.35)";

const styles = StyleSheet.create({
  sphere: { position: "absolute", alignItems: "center", justifyContent: "center" },
  faceShadow: { borderRadius: 34 },
  face: { borderRadius: 34, overflow: "hidden" },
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
