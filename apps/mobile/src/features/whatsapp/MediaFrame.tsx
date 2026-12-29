import { StatusBar } from "expo-status-bar";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, Text as RNText, StyleSheet, View } from "react-native";
import Animated, { type SharedValue, useAnimatedStyle } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAndroidBackDismiss } from "@/ui/android/useAndroidBackDismiss";
import { goBack } from "@/ui/navigation";
import { WA_FONT, WaGlyph } from "./look";

const WHITE = "#FFFFFF";
export const closeMedia = () => goBack();

/** Shared full-screen presentation for a single photo link and the conversation pager. */
export function MediaFrame({
  title,
  sub,
  chrome,
  drag,
  height,
  single,
  children,
  caption,
}: {
  title: string;
  sub: string;
  chrome: boolean;
  drag: SharedValue<number>;
  height: number;
  single?: boolean;
  children: ReactNode;
  caption?: string | null;
}) {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  useAndroidBackDismiss(closeMedia);
  const backdrop = useAnimatedStyle(() => ({ opacity: 1 - Math.min(Math.abs(drag.value) / (height * 0.6), 0.85) }));
  const bar = useAnimatedStyle(() => ({ opacity: (chrome ? 1 : 0) * (1 - Math.min(Math.abs(drag.value) / 80, 1)) }));

  return (
    <View style={styles.screen}>
      <StatusBar style="light" hidden={!chrome} animated />
      <Animated.View style={[StyleSheet.absoluteFill, styles.black, backdrop]} />
      {children}
      <Animated.View
        pointerEvents={chrome ? "box-none" : "none"}
        style={[styles.top, { paddingTop: insets.top + 6 }, bar]}
      >
        <Pressable
          onPress={closeMedia}
          accessibilityRole="button"
          accessibilityLabel={t("mobile.common.close")}
          hitSlop={8}
          style={styles.close}
        >
          <WaGlyph name="close" size={22} color={WHITE} weight={2} />
        </Pressable>
        <View style={styles.titles}>
          <RNText numberOfLines={1} style={styles.title}>
            {title}
          </RNText>
          {sub ? (
            <RNText numberOfLines={1} style={[styles.sub, single && styles.single]}>
              {sub}
            </RNText>
          ) : null}
        </View>
      </Animated.View>
      {caption && chrome ? (
        <View pointerEvents="none" style={[styles.caption, { paddingBottom: insets.bottom + 16 }]}>
          <RNText numberOfLines={4} style={styles.captionText}>
            {caption}
          </RNText>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: "transparent" },
  black: { backgroundColor: "#000" },
  top: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 8,
    paddingBottom: 10,
    backgroundColor: "rgba(0,0,0,0.35)",
  },
  close: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  titles: { flex: 1, minWidth: 0 },
  title: { fontFamily: WA_FONT.s, fontSize: 16, color: WHITE },
  sub: { fontFamily: WA_FONT.r, fontSize: 12.5, color: "rgba(255,255,255,0.72)" },
  caption: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    paddingHorizontal: 16,
    paddingTop: 12,
    backgroundColor: "rgba(0,0,0,0.45)",
  },
  captionText: { fontFamily: WA_FONT.r, fontSize: 15, lineHeight: 21, color: WHITE },
  single: { color: "rgba(255,255,255,0.7)" },
});
