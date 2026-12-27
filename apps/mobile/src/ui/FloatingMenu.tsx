import { type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { BackHandler, Modal, Platform, Pressable, Text as RNText, StyleSheet, View } from "react-native";
import Animated, {
  Easing,
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { DB_FONTES } from "../brand/tokens";
import { Glass } from "./Glass";
import { glassInk, glassLook } from "./glass-look";
import { haptics } from "./haptics";
import { hintBackOr } from "./hints";
import { Icon, type IconName } from "./Icon";
import { useLightMotion } from "./motion/light";
import { usePane } from "./pane";
import { useSimpleMode } from "./simple-mode";
import { useReducedMotion, useTheme } from "./theme";
import { CHROME_MAX_SCALE } from "./type-scale";

export type FloatingMenuAnchor = "top-center" | "top-right" | "bottom-left";

export interface FloatingMenuItem {
  key: string;
  label: string;
  sub?: string | undefined;
  icon?: IconName | undefined;
  badge?: string | undefined;
  checked?: boolean | undefined;
  danger?: boolean | undefined;
  disabled?: boolean | undefined;
  onPress: () => void;
}

export interface FloatingMenuGroup {
  key: string;
  items: readonly FloatingMenuItem[];
}

export interface FloatingMenuProps {
  open: boolean;
  onClose: () => void;
  anchor: FloatingMenuAnchor;
  topOffset?: number;
  bottomOffset?: number;
  groups: readonly FloatingMenuGroup[];
}

const GONE_MS = 80;
const EASE_OUT = Easing.bezier(0.23, 1, 0.32, 1);

/**
 * Compact Liquid Glass contextual popover menu for chat chrome (header agent pill, header options, composer "+").
 * Runs any chosen navigation/picker action after the modal dismisses + `GONE_MS` so native iOS pickers and sheets
 * never get dismissed alongside the popover.
 */
export function FloatingMenu(props: FloatingMenuProps) {
  const [active, setActive] = useState(props.open);
  const startOpen = useRef(props.open);
  if (props.open && !active) setActive(true);
  if (!active) return null;
  return (
    <FloatingMenuModal
      {...props}
      startOpen={startOpen.current}
      onInactive={() => {
        startOpen.current = false;
        setActive(false);
      }}
    />
  );
}

function FloatingMenuModal({
  open,
  onClose,
  anchor,
  topOffset,
  bottomOffset,
  groups,
  startOpen,
  onInactive,
}: FloatingMenuProps & { startOpen: boolean; onInactive: () => void }) {
  const { t } = useTranslation();
  const simple = useSimpleMode();
  const { scheme } = useTheme();
  const pane = usePane();
  const reducedMotion = useReducedMotion();
  const lightMotion = useLightMotion();
  // Android springs open and shut even while the app keeps still (`CALM`), unless the system's Reduce Motion is on.
  const glide = Platform.OS === "android" && lightMotion;
  const still = reducedMotion && !glide;
  const reduceMotion = glide ? ReduceMotion.Never : ReduceMotion.System;
  const ink = glassInk(scheme);
  const [mounted, setMounted] = useState(open);
  const progress = useSharedValue(startOpen ? 1 : 0);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const inactiveRef = useRef(onInactive);
  inactiveRef.current = onInactive;
  const openRef = useRef(open);
  openRef.current = open;
  const wasMounted = useRef(mounted);
  const after = useRef<(() => void) | null>(null);
  const goneTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (goneTimer.current) clearTimeout(goneTimer.current);
    goneTimer.current = null;
    if (wasMounted.current && !mounted) {
      goneTimer.current = setTimeout(() => {
        goneTimer.current = null;
        const fn = after.current;
        after.current = null;
        fn?.();
        inactiveRef.current();
      }, GONE_MS);
    }
    wasMounted.current = mounted;
  }, [mounted]);

  useEffect(
    () => () => {
      if (goneTimer.current) clearTimeout(goneTimer.current);
    },
    [],
  );

  const settle = () => {
    if (!openRef.current) setMounted(false);
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: only `open` drives open/close animation
  useEffect(() => {
    if (open) {
      after.current = null;
      setMounted(true);
      progress.value = still ? 1 : withSpring(1, { mass: 1, damping: 22, stiffness: 360, reduceMotion });
    } else if (mounted) {
      if (still) {
        progress.value = 0;
        setMounted(false);
      } else {
        progress.value = withTiming(0, { duration: 120, easing: EASE_OUT, reduceMotion }, (done) => {
          if (done) scheduleOnRN(settle);
        });
      }
    }
  }, [open]);

  useEffect(() => {
    if (!open || Platform.OS !== "android") return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      closeRef.current();
      return true;
    });
    return () => sub.remove();
  }, [open]);

  const offsetSign = anchor.startsWith("top") ? -6 : 6;
  const scrimStyle = useAnimatedStyle(() => ({ opacity: progress.value }));
  const cardAnimStyle = useAnimatedStyle(() => ({
    opacity: progress.value,
    transform: [{ translateY: (1 - progress.value) * offsetSign }, { scale: 0.94 + progress.value * 0.06 }],
  }));

  if (!mounted) return null;
  const visibleGroups = groups.filter((g) => g.items.length > 0);
  if (visibleGroups.length === 0) return null;

  const pick = (item: FloatingMenuItem) => {
    if (item.disabled) return;
    haptics.selection();
    after.current = item.onPress;
    onClose();
  };

  const cardRim = glassLook(scheme, "card", simple).rim;
  const tint = scheme === "dark" ? "rgba(28, 29, 31, 0.90)" : "rgba(255, 255, 255, 0.92)";
  const opaque = scheme === "dark" ? "#1E1F21" : "#FFFFFF";
  const groupSep = scheme === "dark" ? "rgba(255, 255, 255, 0.05)" : "rgba(13, 14, 12, 0.05)";
  const dangerInk = scheme === "dark" ? "#FF8A8A" : "#D33333";

  const cardNode: ReactNode = (
    <Animated.View style={[styles.cardWrap, cardAnimStyle]}>
      <Glass liquid interactive={false} intensity={65} tint={tint} opaque={opaque} style={[styles.card, cardRim]}>
        {visibleGroups.map((group, gi) => (
          <View key={group.key}>
            {gi > 0 ? <View style={[styles.groupSep, { backgroundColor: groupSep }]} /> : null}
            {group.items.map((item, ii) => {
              const labelColor = item.danger ? dangerInk : ink.ink;
              return (
                <View key={item.key}>
                  {ii > 0 ? <View style={[styles.hair, { backgroundColor: ink.hair }]} /> : null}
                  <Pressable
                    onPress={() => pick(item)}
                    disabled={item.disabled}
                    accessibilityRole="button"
                    accessibilityLabel={item.badge ? `${item.label}, ${item.badge}` : item.label}
                    accessibilityState={{ disabled: Boolean(item.disabled), selected: Boolean(item.checked) }}
                    style={({ pressed }) => [
                      styles.row,
                      pressed && !item.disabled ? { backgroundColor: ink.hair } : null,
                      item.disabled ? styles.disabled : null,
                    ]}
                  >
                    {item.icon ? <Icon name={item.icon} size={17} color={labelColor} /> : null}
                    <View style={styles.words}>
                      <RNText
                        numberOfLines={1}
                        maxFontSizeMultiplier={CHROME_MAX_SCALE}
                        style={[styles.label, { color: labelColor }]}
                      >
                        {item.label}
                      </RNText>
                      {item.sub ? (
                        <RNText
                          numberOfLines={1}
                          maxFontSizeMultiplier={CHROME_MAX_SCALE}
                          style={[styles.sub, { color: ink.ink3 }]}
                        >
                          {item.sub}
                        </RNText>
                      ) : null}
                    </View>
                    {item.badge ? (
                      <RNText maxFontSizeMultiplier={CHROME_MAX_SCALE} style={[styles.badge, { color: ink.ink3 }]}>
                        {item.badge}
                      </RNText>
                    ) : null}
                    {item.checked ? <Icon name="check" size={16} color={ink.ink} /> : null}
                  </Pressable>
                </View>
              );
            })}
          </View>
        ))}
      </Glass>
    </Animated.View>
  );

  return (
    <Modal
      transparent
      visible
      animationType="none"
      statusBarTranslucent
      supportedOrientations={["portrait", "landscape"]}
      onRequestClose={hintBackOr(onClose)}
    >
      <Animated.View style={[StyleSheet.absoluteFill, scrimStyle]}>
        <Pressable
          style={[
            StyleSheet.absoluteFill,
            { backgroundColor: scheme === "dark" ? "rgba(0, 0, 0, 0.22)" : "rgba(13, 14, 12, 0.10)" },
          ]}
          onPress={onClose}
          accessibilityLabel={t("mobile.common.close")}
        />
      </Animated.View>
      {/* Over the page it was opened from, never the one beside it. */}
      <View
        pointerEvents="box-none"
        style={pane.form === "phone" ? StyleSheet.absoluteFill : [styles.page, { left: pane.x, width: pane.width }]}
      >
        {anchor === "top-center" ? (
          <View pointerEvents="box-none" style={[styles.topCenterHost, { top: topOffset ?? 96 }]}>
            {cardNode}
          </View>
        ) : anchor === "top-right" ? (
          <View pointerEvents="box-none" style={[styles.topRightHost, { top: topOffset ?? 96 }]}>
            {cardNode}
          </View>
        ) : (
          <View pointerEvents="box-none" style={[styles.bottomLeftHost, { bottom: bottomOffset ?? 90 }]}>
            {cardNode}
          </View>
        )}
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  page: { position: "absolute", top: 0, bottom: 0 },
  topCenterHost: { position: "absolute", left: 16, right: 16, alignItems: "center" },
  topRightHost: { position: "absolute", right: 16, alignItems: "flex-end" },
  bottomLeftHost: { position: "absolute", left: 16, alignItems: "flex-start" },
  cardWrap: { minWidth: 224, maxWidth: 292 },
  card: {
    borderRadius: 20,
    borderWidth: 1,
    paddingVertical: 4,
    overflow: "hidden",
  },
  groupSep: { height: 6 },
  hair: { height: StyleSheet.hairlineWidth, marginHorizontal: 16 },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    minHeight: 46,
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  disabled: { opacity: 0.45 },
  words: { flex: 1, minWidth: 0 },
  label: { fontFamily: DB_FONTES.texto500, fontSize: 15, lineHeight: 20 },
  sub: { fontFamily: DB_FONTES.texto400, fontSize: 12.5, lineHeight: 17 },
  badge: { fontFamily: DB_FONTES.texto500, fontSize: 13, lineHeight: 17 },
});
