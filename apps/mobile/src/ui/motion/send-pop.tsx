import { SEND_POP_MS, sendPop } from "@dougbot/ui/motion/micro";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Platform, StyleSheet, View } from "react-native";
import Animated, { Easing, useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";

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
 * The send button's pop around its content: it scales 1 → 1.12 → 1 in place (the arrow never moves) with a soft lime
 * glow swelling behind it and fading. On the UI thread (one timing, the shared `sendPop`). Reduced motion: the glow's
 * fade alone.
 */
export function SendPop({
  count,
  size,
  radius,
  reduced,
  children,
}: {
  count: number;
  size: number;
  radius: number;
  reduced: boolean;
  children: ReactNode;
}) {
  const t = useSharedValue<number>(SEND_POP_MS);
  const seen = useRef(count);
  useEffect(() => {
    if (count === seen.current) return;
    seen.current = count;
    t.value = 0;
    t.value = withTiming(SEND_POP_MS, { duration: SEND_POP_MS, easing: Easing.linear });
  }, [count, t]);
  const pop = useAnimatedStyle(() => ({ transform: [{ scale: sendPop(t.value, reduced).scale }] }));
  const glow = useAnimatedStyle(() => {
    const p = sendPop(t.value, reduced);
    return { opacity: p.glow, transform: [{ scale: p.glowScale }] };
  });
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
});
