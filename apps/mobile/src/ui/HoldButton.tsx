import { mixHex } from "@dougbot/ui/agent/engine";
import { Canvas, Fill, Shader } from "@shopify/react-native-skia";
import { LinearGradient } from "expo-linear-gradient";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { type LayoutChangeEvent, Pressable, Text as RNText, StyleSheet } from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useDerivedValue,
  useFrameCallback,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { BUTTON_LABEL, BUTTON_SIZES, type ButtonSize, primaryLook, slopOf } from "./Button";
import { glassLook } from "./glass-look";
import { haptics } from "./haptics";
import { HOLD_LIQUID_SHADER } from "./motion/vidro-lima";
import { getVidroEffect } from "./motion/vidro-skia";
import { systemText } from "./Text";
import { useTheme } from "./theme";
import { weights } from "./type-scale";

export interface HoldButtonProps {
  /** "Segure para aprovar". One label: a shorter one while held would shrink the button under the finger. */
  label: string;
  onConfirm: () => void;
  /** How long to hold (default 700 ms). */
  durationMs?: number;
  /** Not yet: dimmed, and holding does nothing (as `Button`'s). */
  disabled?: boolean;
  /** The button's height and type (default `md`); a request card's footer uses `card`. */
  size?: ButtonSize;
}

/**
 * Hold to confirm (high-risk approvals): the button rests a shade lighter and fills with a rising liquid
 * Vidro Lima meniscus while held, linearly (it shows time passing), with a light tap at the start and a
 * confirmation optical burst + success haptic when full. Released early it drains smoothly back on ease-out.
 */
export function HoldButton({ label, onConfirm, durationMs = 700, disabled = false, size = "md" }: HoldButtonProps) {
  const theme = useTheme();
  const { t } = useTranslation();
  const look = primaryLook(theme);
  const greenLook = glassLook(theme.scheme, "green");
  const s = BUTTON_SIZES[size];
  const [box, setBox] = useState({ w: 0, h: 0 });
  const [clockOn, setClockOn] = useState(false);

  const fill = useSharedValue(0);
  const press = useSharedValue(0);
  const burst = useSharedValue(0);
  const waveTime = useSharedValue(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const idleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const confirmRef = useRef(onConfirm);
  confirmRef.current = onConfirm;

  const holdEffect = getVidroEffect("hold-liquid", HOLD_LIQUID_SHADER);
  const useShaderFill = Boolean(holdEffect) && !theme.reducedMotion && box.w > 0 && box.h > 0;
  const darkFlag = theme.scheme === "dark" ? 1 : 0;

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
      if (idleTimer.current) clearTimeout(idleTimer.current);
      cancelAnimation(fill);
      cancelAnimation(press);
      cancelAnimation(burst);
    },
    [fill, press, burst],
  );

  // Wave clock runs strictly while holding, draining, or bursting (zero idle cost).
  useFrameCallback((frame) => {
    waveTime.value += (frame.timeSincePreviousFrame ?? 16) / 1000;
  }, useShaderFill && clockOn);

  const scheduleClockOff = (ms: number) => {
    if (idleTimer.current) clearTimeout(idleTimer.current);
    idleTimer.current = setTimeout(() => {
      idleTimer.current = null;
      setClockOn(false);
    }, ms);
  };

  const start = () => {
    if (idleTimer.current) {
      clearTimeout(idleTimer.current);
      idleTimer.current = null;
    }
    setClockOn(true);
    cancelAnimation(burst);
    burst.value = 0;
    haptics.light();
    fill.value = withTiming(1, { duration: durationMs, easing: Easing.linear });
    press.value = theme.reducedMotion ? 1 : withSpring(1, theme.motion.press);
    timer.current = setTimeout(() => {
      timer.current = null;
      press.value = withTiming(0, { duration: 120 });
      fill.value = withTiming(0, { duration: 250 });
      if (!theme.reducedMotion) {
        burst.value = 0.001;
        burst.value = withTiming(1, { duration: 380, easing: Easing.out(Easing.cubic) });
      }
      scheduleClockOff(400);
      haptics.success();
      confirmRef.current();
    }, durationMs);
  };
  const stop = () => {
    if (!timer.current) return;
    clearTimeout(timer.current);
    timer.current = null;
    cancelAnimation(fill);
    fill.value = withTiming(0, { duration: 200, easing: Easing.bezier(0.23, 1, 0.32, 1) });
    press.value = theme.reducedMotion ? 0 : withSpring(0, theme.motion.press);
    scheduleClockOff(220);
  };

  const onLayout = (e: LayoutChangeEvent) => {
    const w = Math.round(e.nativeEvent.layout.width);
    const h = Math.round(e.nativeEvent.layout.height);
    if (w > 0 && h > 0 && (w !== box.w || h !== box.h)) setBox({ w, h });
  };

  const holdUniforms = useDerivedValue(() => ({
    uSize: [box.w, box.h] as [number, number],
    uRadius: s.radius,
    uFill: fill.value,
    uTime: waveTime.value,
    uBurst: burst.value,
    uDark: darkFlag,
  }));

  const fillStyle = useAnimatedStyle(() => ({ transform: [{ scaleX: fill.value }] }));
  const pressStyle = useAnimatedStyle(() => ({ transform: [{ scale: 1 - 0.03 * press.value }] }));
  const { bg } = theme.colors;

  return (
    <Animated.View
      style={[
        {
          minHeight: s.height,
          borderRadius: s.radius,
          alignSelf: "stretch",
          opacity: disabled ? 0.5 : 1,
        },
        pressStyle,
      ]}
    >
      <Pressable
        onLayout={onLayout}
        onPressIn={start}
        onPressOut={stop}
        disabled={disabled}
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityHint={t("mobile.a11y.hold")}
        accessibilityState={{ disabled }}
        hitSlop={slopOf(s.height)}
        style={[
          styles.face,
          { borderRadius: s.radius, paddingHorizontal: s.padding, ...greenLook.rim, borderWidth: greenLook.rimWidth },
        ]}
      >
        {useShaderFill && holdEffect ? (
          <Canvas style={StyleSheet.absoluteFill} pointerEvents="none">
            <Fill>
              <Shader source={holdEffect} uniforms={holdUniforms} />
            </Fill>
          </Canvas>
        ) : (
          <>
            <LinearGradient
              colors={[mixHex(look.gradient[0], bg, 0.3), mixHex(look.gradient[1], bg, 0.3)] as const}
              style={StyleSheet.absoluteFill}
            />
            <Animated.View
              style={[StyleSheet.absoluteFill, { transformOrigin: "left" }, fillStyle]}
              pointerEvents="none"
            >
              <LinearGradient colors={look.gradient} style={StyleSheet.absoluteFill} />
            </Animated.View>
          </>
        )}
        {/* At the person's text size as any button's words (`BUTTON_LABEL`): beside Recusar at a large size,
            "Segure para aprovar" wraps and the button grows rather than losing its end to "…". */}
        <RNText
          {...BUTTON_LABEL}
          style={[systemText(s.text, weights.semibold), { color: look.text, flexShrink: 1, textAlign: "center" }]}
        >
          {label}
        </RNText>
      </Pressable>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  face: {
    flexGrow: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    overflow: "hidden",
  },
});
