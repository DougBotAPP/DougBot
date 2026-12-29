import { LinearGradient } from "expo-linear-gradient";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { type LayoutChangeEvent, Text as RNText, StyleSheet, View } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, {
  Easing,
  interpolate,
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { BUTTON_LABEL, BUTTON_SIZES, type ButtonSize, primaryLook, slopOf } from "./Button";
import { haptics } from "./haptics";
import { Icon } from "./Icon";
import { SIMPLE_LAYOUT, useSimpleMode } from "./simple-mode";
import { systemText } from "./Text";
import { useTheme } from "./theme";
import { weights } from "./type-scale";

export type SlideTone = "approve" | "danger";

export interface SlideButtonProps {
  /** What it does once slid ("Deslize para aprovar"), inside the track beside the thumb. */
  label: string;
  /** Slid to the end (or activated by a screen reader): once, then the thumb stays at the end while it runs. */
  onConfirm: () => void;
  /** The decision is on its way: the thumb stays at the end and the track says so ("Aprovando…"). */
  pending?: boolean;
  /** Not yet: dimmed, and sliding does nothing (as `Button`'s). */
  disabled?: boolean;
  /** The lime of the main action for approvals, the danger red for what deletes. */
  tone?: SlideTone;
  /** The track's height and type (default `md`); a request card's footer uses `card`. */
  size?: ButtonSize;
  /** What a screen reader hears after the label (default: slide to the end, a tap alone is not enough). */
  hint?: string;
}

/** Past this share of the way, letting go confirms (the web's `CONFIRM_THRESHOLD`). */
const CONFIRM_AT = 0.84;
/** Moved less than this and let go: a tap, which only nudges the thumb (a tap alone never approves). */
const TAP = 6;
/** Docked with nothing on its way: the thumb goes back after this (a refused decision can be slid again). */
const UNDOCK_MS = 900;
const EASE_OUT = Easing.bezier(0.23, 1, 0.32, 1);

/**
 * Slide to confirm (high-risk approvals, as the web's `SlideToApprove`): a track with the thumb at its left; the thumb
 * follows the finger on the UI thread, its arrow turns into a check past `CONFIRM_AT`, and letting go there confirms
 * with a success haptic; earlier, it springs back. A tap only nudges it. A vertical move fails the gesture at once, so
 * the conversation keeps its scroll. A screen reader's activation confirms, as Enter does on the web.
 */
export function SlideButton({
  label,
  onConfirm,
  pending = false,
  disabled = false,
  tone = "approve",
  size = "md",
  hint,
}: SlideButtonProps) {
  const theme = useTheme();
  const { t } = useTranslation();
  const c = theme.colors;
  const simple = useSimpleMode();
  const look = primaryLook(theme, simple);
  const s = BUTTON_SIZES[size];
  const inset = size === "md" ? 4 : 3;
  const thumbH = s.height - inset * 2;
  const thumbW = thumbH + 10;
  const reduced = theme.reducedMotion;

  const x = useSharedValue(0);
  const travel = useSharedValue(0);
  const armed = useSharedValue(false);
  const moved = useSharedValue(false);
  const startX = useSharedValue(0);
  const startY = useSharedValue(0);
  const [docked, setDocked] = useState(false);
  const confirmRef = useRef(onConfirm);
  confirmRef.current = onConfirm;
  const off = disabled || docked || pending;

  const confirm = () => {
    haptics.success();
    setDocked(true);
    confirmRef.current();
  };
  const nudge = () => {
    haptics.light();
    if (reduced) return;
    x.value = withSequence(withTiming(10, { duration: 120, easing: EASE_OUT }), withSpring(0, theme.motion.press));
  };
  const tick = () => haptics.selection();

  // Docked, it waits for the decision; with none on its way it goes back, so a refused one can be slid again.
  useEffect(() => {
    if (!docked || pending) return;
    const timer = setTimeout(() => {
      setDocked(false);
      armed.value = false;
      x.value = reduced ? withTiming(0, { duration: 150, easing: EASE_OUT }) : withSpring(0, theme.motion.press);
    }, UNDOCK_MS);
    return () => clearTimeout(timer);
  }, [docked, pending, armed, x, reduced, theme.motion.press]);

  const pan = usePanGesture({
    enabled: !off,
    // Horizontal only: a move up or down before 10 belongs to the list around it.
    activeOffsetX: [-TAP, TAP],
    failOffsetY: [-10, 10],
    hitSlop: slopOf(s.height),
    onBegin: (e) => {
      "worklet";
      moved.value = false;
      startX.value = e.absoluteX;
      startY.value = e.absoluteY;
    },
    onActivate: () => {
      "worklet";
      moved.value = true;
    },
    onUpdate: (e) => {
      "worklet";
      const max = travel.value;
      x.value = Math.min(max, Math.max(0, e.translationX));
      const past = max > 0 && x.value >= max * CONFIRM_AT;
      // One tick on the frame it crosses the line, either way.
      if (past !== armed.value) {
        armed.value = past;
        scheduleOnRN(tick);
      }
    },
    onDeactivate: (e) => {
      "worklet";
      const max = travel.value;
      if (max > 0 && x.value >= max * CONFIRM_AT) {
        x.value = withTiming(max, { duration: 140, easing: EASE_OUT });
        scheduleOnRN(confirm);
        return;
      }
      armed.value = false;
      x.value = reduced
        ? withTiming(0, { duration: 150, easing: EASE_OUT })
        : withSpring(0, { duration: 400, dampingRatio: 0.8, velocity: e.velocityX });
    },
    onFinalize: (e) => {
      "worklet";
      // Only a tap: a finger that went up or down was the list's scroll.
      const still = Math.abs(e.absoluteX - startX.value) < TAP && Math.abs(e.absoluteY - startY.value) < TAP;
      if (!moved.value && still) scheduleOnRN(nudge);
    },
  });

  const onLayout = (e: LayoutChangeEvent) => {
    const w = e.nativeEvent.layout.width;
    travel.value = Math.max(0, w - thumbW - inset * 2);
  };

  const thumbStyle = useAnimatedStyle(() => ({ transform: [{ translateX: x.value }] }));
  const fillStyle = useAnimatedStyle(() => {
    const max = travel.value;
    const p = max > 0 ? x.value / max : 0;
    return {
      opacity: max > 0 ? 0.12 + p * 0.2 : 0,
      transform: [{ translateX: x.value - max }],
    };
  });
  const labelStyle = useAnimatedStyle(() => {
    const p = travel.value > 0 ? x.value / travel.value : 0;
    return { opacity: Math.max(0, 1 - p * 2.4) };
  });
  const arrowStyle = useAnimatedStyle(() => ({ opacity: armed.value ? 0 : 1 }));
  const checkStyle = useAnimatedStyle(() => ({
    opacity: armed.value ? 1 : 0,
    transform: [{ scale: armed.value ? 1 : interpolate(x.value, [0, travel.value || 1], [0.6, 0.9], "clamp") }],
  }));

  const danger = tone === "danger";
  const tint = danger ? c.danger : c.green;
  const ink = danger ? "#FFFFFF" : look.text;

  return (
    <GestureDetector gesture={pan}>
      <View
        onLayout={onLayout}
        accessible
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityHint={hint ?? t("approvals.slideHint")}
        accessibilityState={{ disabled: off, busy: docked && pending }}
        accessibilityActions={[{ name: "activate" }]}
        onAccessibilityAction={(e) => {
          if (e.nativeEvent.actionName === "activate" && !off) confirm();
        }}
        style={[
          styles.track,
          {
            minHeight: s.height,
            borderRadius: simple ? SIMPLE_LAYOUT.fieldRadius : s.radius,
            backgroundColor: c.sunken,
            borderColor: c.line2,
            opacity: disabled ? 0.5 : 1,
          },
        ]}
      >
        <Animated.View
          pointerEvents="none"
          style={[
            styles.fill,
            { borderRadius: simple ? SIMPLE_LAYOUT.fieldRadius : s.radius, backgroundColor: tint },
            fillStyle,
          ]}
        />
        {docked ? (
          // At the end, the words move to the thumb's left: what is happening now.
          <RNText
            {...BUTTON_LABEL}
            style={[
              systemText(s.text, weights.semibold),
              styles.label,
              { color: c.ink, paddingLeft: 14, paddingRight: thumbW + inset + 8 },
            ]}
          >
            {pending ? t("approvals.sliding") : label}
          </RNText>
        ) : (
          <Animated.Text
            {...BUTTON_LABEL}
            style={[
              systemText(s.text, weights.semibold),
              styles.label,
              { color: c.ink, paddingLeft: thumbW + inset + 8, paddingRight: 14 },
              labelStyle,
            ]}
          >
            {label}
          </Animated.Text>
        )}
        <Animated.View
          pointerEvents="none"
          style={[
            styles.thumb,
            {
              left: inset,
              width: thumbW,
              height: thumbH,
              marginTop: -thumbH / 2,
              borderRadius: simple ? SIMPLE_LAYOUT.buttonRadius : thumbH / 2,
              backgroundColor: danger ? c.danger : undefined,
            },
            thumbStyle,
          ]}
        >
          {danger ? null : (
            <LinearGradient colors={look.gradient} locations={look.locations} style={StyleSheet.absoluteFill} />
          )}
          <Animated.View style={[styles.glyph, arrowStyle]}>
            <Icon name="right" size={size === "md" ? 18 : 16} color={ink} />
          </Animated.View>
          <Animated.View style={[styles.glyph, checkStyle]}>
            <Icon name="check" size={size === "md" ? 18 : 16} color={ink} />
          </Animated.View>
        </Animated.View>
      </View>
    </GestureDetector>
  );
}

const styles = StyleSheet.create({
  track: {
    flexGrow: 1,
    alignSelf: "stretch",
    justifyContent: "center",
    borderWidth: 1,
    overflow: "hidden",
  },
  // The tone's color as a faint wash under the thumb's path (GPU translateX clipped by track, no layout passes).
  fill: { position: "absolute", left: 0, right: 0, top: 0, bottom: 0 },
  label: { flexShrink: 1, textAlign: "center", paddingVertical: 6 },
  thumb: {
    position: "absolute",
    top: "50%",
    overflow: "hidden",
    alignItems: "center",
    justifyContent: "center",
  },
  glyph: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0, alignItems: "center", justifyContent: "center" },
});
