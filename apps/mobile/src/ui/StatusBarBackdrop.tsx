import { LinearGradient } from "expo-linear-gradient";
import { StyleSheet, View } from "react-native";
import Animated, { type SharedValue, useAnimatedStyle } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { withAlpha } from "./palette";
import { BACKDROP_FADE, backdropOpacity } from "./status-backdrop";
import { useTheme } from "./theme";

export interface StatusBarBackdropProps {
  /**
   * The page's scroll offset: the backdrop comes in as the page moves, so what stands under the clock at rest (a sky,
   * the Doug's logo) stays seen. Without it, always there (a page whose top is plain ground anyway).
   */
  scrolled?: SharedValue<number>;
  /** The ground's color (`#rrggbb`); the theme's page color by default. */
  color?: string;
}

/**
 * The ground behind the status bar on a full screen that scrolls with no bar of its own (status-backdrop.ts): the
 * page's color over the status bar's height, fading into the page, over the scroll and under nothing a person taps.
 * Laid last over the page (after the scroll), before a back button that stands at the top.
 */
export function StatusBarBackdrop({ scrolled, color }: StatusBarBackdropProps) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const ground = color ?? colors.bg;
  const style = useAnimatedStyle(() => ({ opacity: scrolled ? backdropOpacity(scrolled.value) : 1 }));
  if (insets.top <= 0) return null;
  return (
    <Animated.View pointerEvents="none" style={[styles.edge, { height: insets.top + BACKDROP_FADE }, style]}>
      <View style={{ height: insets.top, backgroundColor: ground }} />
      <LinearGradient colors={[ground, withAlpha(ground, 0)]} style={{ height: BACKDROP_FADE }} />
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  edge: { position: "absolute", top: 0, left: 0, right: 0, zIndex: 10 },
});
