import { SEND_POP_MS, sendPop } from "@dougbot/ui/motion/micro";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Platform, StyleSheet, View } from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withTiming,
} from "react-native-reanimated";
import { useTheme } from "../theme";
import { shockwaveEnvelope } from "./vidro-lima";

/**
 * After a send the button stays a moment where it is, so its pop is seen (docs/adr/doug-0060-animations.md), then
 * gives way as before. `count` changes on every send (the button pops when it does); `popping` keeps it shown.
 */
export function useSendPop(): { count: number; popping: boolean; pop: () => void } {
  const [count, setCount] = useState(0);
  const [popping, setPopping] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  return {
    count,
    popping,
    pop: () => {
      setCount((n) => n + 1);
      setPopping(true);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setPopping(false), SEND_POP_MS);
    },
  };
}

/**
 * The send button's pop around its content: it scales 1 -> 1.12 -> 1 in place (the arrow never moves) with a soft lime
 * glow swelling behind it plus an optical Vidro Lima shockwave ring (or staggered double-wave when `turbo`
 * increments from Hold-to-Send-Now). Runs purely on the UI thread; zero idle GPU cost at rest.
 */
export function SendPop({
  count,
  turbo = 0,
  size,
  radius,
  reduced,
  children,
}: {
  count: number;
  turbo?: number;
  size: number;
  radius: number;
  reduced: boolean;
  children: ReactNode;
}) {
  const { scheme } = useTheme();
  const dark = scheme === "dark";
  const t = useSharedValue<number>(SEND_POP_MS);
  const wave1 = useSharedValue(1);
  const wave2 = useSharedValue(1);
  const seen = useRef(count);
  const seenTurbo = useRef(turbo);

  useEffect(() => {
    if (count === seen.current) return;
    seen.current = count;
    t.value = 0;
    t.value = withTiming(SEND_POP_MS, { duration: SEND_POP_MS, easing: Easing.linear });
    if (!reduced) {
      wave1.value = 0.001;
      wave1.value = withTiming(1, { duration: 360, easing: Easing.out(Easing.cubic) });
    }
  }, [count, reduced, t, wave1]);

  useEffect(() => {
    if (turbo === seenTurbo.current) return;
    seenTurbo.current = turbo;
    if (reduced) return;
    t.value = 0;
    t.value = withTiming(SEND_POP_MS, { duration: SEND_POP_MS, easing: Easing.linear });
    wave1.value = 0.001;
    wave1.value = withTiming(1, { duration: 360, easing: Easing.out(Easing.cubic) });
    wave2.value = 0;
    wave2.value = withDelay(75, withTiming(1, { duration: 420, easing: Easing.out(Easing.cubic) }));
  }, [turbo, reduced, t, wave1, wave2]);

  useEffect(
    () => () => {
      cancelAnimation(t);
      cancelAnimation(wave1);
      cancelAnimation(wave2);
    },
    [t, wave1, wave2],
  );

  const pop = useAnimatedStyle(() => ({ transform: [{ scale: sendPop(t.value, reduced).scale }] }));
  const glow = useAnimatedStyle(() => {
    const p = sendPop(t.value, reduced);
    return { opacity: p.glow, transform: [{ scale: p.glowScale }] };
  });
  const wave1Style = useAnimatedStyle(() => {
    const env = shockwaveEnvelope(wave1.value);
    return {
      opacity: reduced ? 0 : env.opacity * (dark ? 0.78 : 0.68),
      transform: [{ scale: 0.92 + 0.52 * (env.scale - 1) }],
    };
  });
  const wave2Style = useAnimatedStyle(() => {
    const env = shockwaveEnvelope(wave2.value);
    return {
      opacity: reduced ? 0 : env.opacity * (dark ? 0.56 : 0.48),
      transform: [{ scale: 0.92 + 0.68 * (env.scale - 1) }],
    };
  });

  const ringColor = dark ? "#CEFF63" : "#5DBE00";

  return (
    <View style={{ width: size, height: size }}>
      <Animated.View
        pointerEvents="none"
        style={[
          styles.glow,
          { left: -GLOW, top: -GLOW, width: size + GLOW * 2, height: size + GLOW * 2, borderRadius: radius + GLOW },
          glow,
        ]}
      />
      <Animated.View
        pointerEvents="none"
        style={[styles.ring, { width: size, height: size, borderRadius: radius, borderColor: ringColor }, wave1Style]}
      />
      <Animated.View
        pointerEvents="none"
        style={[styles.ring, { width: size, height: size, borderRadius: radius, borderColor: "#9CFA05" }, wave2Style]}
      />
      <Animated.View style={pop}>{children}</Animated.View>
    </View>
  );
}

/** How far the glow reaches past the button. */
const GLOW = 6;

const styles = StyleSheet.create({
  // Lime only (the brand), soft: a translucent disc, with the light around it on iOS (a static shadow; only its
  // opacity and size move).
  glow: {
    position: "absolute",
    backgroundColor: "rgba(156, 250, 5, 0.28)",
    ...(Platform.OS === "ios"
      ? { shadowColor: "#9CFA05", shadowOpacity: 0.8, shadowRadius: 10, shadowOffset: { width: 0, height: 0 } }
      : {}),
  },
  ring: {
    position: "absolute",
    top: 0,
    left: 0,
    borderWidth: 1.75,
  },
});
