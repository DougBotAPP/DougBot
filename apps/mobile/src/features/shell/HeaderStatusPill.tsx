import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text as RNText, StyleSheet, View } from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withTiming,
} from "react-native-reanimated";
import Svg, { Circle } from "react-native-svg";
import { DB_FONTES } from "@/brand/tokens";
import { useAppActive } from "@/lib/useAppActive";
import { useRealtime } from "@/providers/realtime";
import { useTheme } from "@/ui";
import { Glass } from "@/ui/Glass";
import { glassBox, glassInk, glassLook } from "@/ui/glass-look";
import { useStillMotion } from "@/ui/motion/still";
import { CHROME_MAX_SCALE } from "@/ui/type-scale";
import { formatReconnectElapsed, headerStatusWords, shouldShowReconnectPill } from "./header-status";

/**
 * Compact header pill shown only when the realtime socket is actively reconnecting (`Reconectando · 0:01`).
 * Stops all timers and spinner animation immediately when connected, off-screen, backgrounded, or reduced-motion.
 */
export function HeaderStatusPill({ paused = false }: { paused?: boolean }) {
  const { i18n } = useTranslation();
  const { scheme, colors: c } = useTheme();
  const { status } = useRealtime();
  const appActive = useAppActive();
  const still = useStillMotion(paused || !appActive);
  const ink = glassInk(scheme);
  const clear = glassLook(scheme, "clear");
  const w = headerStatusWords(i18n.language);

  const everOpened = useRef(false);
  if (status === "open") everOpened.current = true;
  const visible = shouldShowReconnectPill(status, everOpened.current);

  const [elapsed, setElapsed] = useState(1);
  useEffect(() => {
    if (!visible) {
      setElapsed(1);
      return;
    }
    setElapsed(1);
    if (!appActive) return;
    const timer = setInterval(() => setElapsed((s) => s + 1), 1000);
    return () => clearInterval(timer);
  }, [visible, appActive]);

  const spin = useSharedValue(0);
  useEffect(() => {
    if (!visible || still) {
      cancelAnimation(spin);
      spin.value = 0;
      return;
    }
    spin.value = 0;
    spin.value = withRepeat(withTiming(360, { duration: 900, easing: Easing.linear }), -1, false);
    return () => cancelAnimation(spin);
  }, [visible, still, spin]);

  const spinStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${spin.value}deg` }],
  }));

  if (!visible) return null;

  const text = `${w.reconnecting} · ${formatReconnectElapsed(elapsed)}`;
  const tone = c.amber;

  return (
    <View accessible accessibilityRole="text" accessibilityLiveRegion="polite" accessibilityLabel={text}>
      <Glass liquid interactive={false} intensity={40} opaque={clear.solid} style={[styles.pill, glassBox(clear, 999)]}>
        {still ? (
          <View style={[styles.dot, { backgroundColor: tone }]} />
        ) : (
          <Animated.View style={[styles.spinner, spinStyle]}>
            <Svg width={12} height={12} viewBox="0 0 12 12">
              <Circle cx={6} cy={6} r={4.5} stroke={ink.hair} strokeWidth={1.6} fill="none" />
              <Circle
                cx={6}
                cy={6}
                r={4.5}
                stroke={tone}
                strokeWidth={1.6}
                strokeDasharray="16 28.3"
                strokeLinecap="round"
                fill="none"
              />
            </Svg>
          </Animated.View>
        )}
        <RNText numberOfLines={1} maxFontSizeMultiplier={CHROME_MAX_SCALE} style={[styles.label, { color: ink.ink2 }]}>
          {text}
        </RNText>
      </Glass>
    </View>
  );
}

const styles = StyleSheet.create({
  pill: {
    height: 28,
    paddingHorizontal: 9,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    maxWidth: 168,
  },
  spinner: {
    width: 12,
    height: 12,
    alignItems: "center",
    justifyContent: "center",
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  label: {
    fontFamily: DB_FONTES.texto600,
    fontSize: 11,
    lineHeight: 14,
    fontVariant: ["tabular-nums"],
    flexShrink: 1,
  },
});
