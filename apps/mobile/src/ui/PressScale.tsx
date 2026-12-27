import { memo, type ReactNode, useCallback, useMemo, useRef } from "react";
import {
  type GestureResponderEvent,
  Pressable,
  type PressableProps,
  type StyleProp,
  StyleSheet,
  type ViewStyle,
} from "react-native";
import Animated, {
  type AnimatedStyle,
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { haptics } from "./haptics";
import { useLightMotion } from "./motion/light";
import { PressDepth } from "./motion/press";
import { useTheme } from "./theme";

export interface PressScaleProps extends Omit<PressableProps, "style" | "children"> {
  /** Scale while pressed (default 0.97). */
  to?: number;
  /** Also sink half a point (buttons). */
  sink?: boolean;
  /** A light haptic on press in (default true). */
  haptic?: boolean;
  /**
   * Share press depth via `PressDepth` context so descendant `GlassCard`s brighten their rim while pressed (default
   * true). Controls that never wrap a `GlassCard` (`Button`, `IconButton`) pass `false` to skip the provider.
   */
  depth?: boolean;
  /**
   * The press area fills the view (default true: a sized circle or tile centers its content). Off for
   * content-sized controls: a growing press area takes whatever height Yoga offers when it measures a row
   * to fit, so a button stood as tall as the screen.
   */
  fill?: boolean;
  /**
   * How the content sits in the press area. `style` is the button from the outside (size, color, shadow): alignment
   * set there moves the press area, not what is inside it, so a sized circle's icon stayed in its top corner.
   */
  contentStyle?: StyleProp<ViewStyle>;
  style?: StyleProp<AnimatedStyle<ViewStyle>>;
  children?: ReactNode;
}

const INSTANT = { duration: 0 } as const;

/**
 * The design system's tactile press: a spring down on press in and back on release (no spring with the system's
 * Reduce Motion), with a light haptic. It is light motion (docs/adr/doug-0147-mobile-stability-first.md, addendum
 * 2026-12-09): one-shot, a transform on the UI thread, started by the finger, so it runs while the app keeps still. Everything pressable in src/ui uses it. A glass card inside brightens its rim
 * as it goes down (`PressDepth`, docs/adr/doug-0060-animations.md).
 */
export const PressScale = memo(function PressScale({
  to = 0.97,
  sink = false,
  haptic = true,
  depth = true,
  fill = true,
  contentStyle,
  style,
  children,
  onPressIn,
  onPressOut,
  disabled,
  ...rest
}: PressScaleProps) {
  const { motion } = useTheme();
  const light = useLightMotion();
  const spring = useMemo(() => ({ ...motion.press, reduceMotion: ReduceMotion.Never }), [motion.press]);
  const k = useSharedValue(0);
  const animated = useAnimatedStyle(() => ({
    transform: [{ scale: 1 - (1 - to) * k.value }, { translateY: sink ? 0.5 * k.value : 0 }],
  }));
  const pressInRef = useRef(onPressIn);
  pressInRef.current = onPressIn;
  const pressOutRef = useRef(onPressOut);
  pressOutRef.current = onPressOut;
  const handlePressIn = useCallback(
    (e: GestureResponderEvent) => {
      k.value = light ? withSpring(1, spring) : withTiming(1, INSTANT);
      if (haptic && !disabled) haptics.light();
      pressInRef.current?.(e);
    },
    [k, light, spring, haptic, disabled],
  );
  const handlePressOut = useCallback(
    (e: GestureResponderEvent) => {
      k.value = light ? withSpring(0, spring) : withTiming(0, INSTANT);
      pressOutRef.current?.(e);
    },
    [k, light, spring],
  );
  const pressableStyle = fill ? (contentStyle ? [styles.fill, contentStyle] : styles.fill) : contentStyle;
  const body = (
    <Animated.View style={[style, animated]}>
      <Pressable
        {...rest}
        disabled={disabled}
        style={pressableStyle}
        onPressIn={handlePressIn}
        onPressOut={handlePressOut}
      >
        {children}
      </Pressable>
    </Animated.View>
  );
  return depth ? <PressDepth.Provider value={k}>{body}</PressDepth.Provider> : body;
});

const styles = StyleSheet.create({ fill: { flexGrow: 1 } });
