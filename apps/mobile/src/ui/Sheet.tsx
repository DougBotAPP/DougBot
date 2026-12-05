import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Keyboard,
  KeyboardAvoidingView,
  Modal,
  PanResponder,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  useWindowDimensions,
  View,
} from "react-native";
import Animated, { Easing, useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import { recordAction } from "@/lib/breadcrumbs";
import { Glass } from "./Glass";
import { hintBackOr } from "./hints";
import { useTheme } from "./theme";

export interface SheetProps {
  open: boolean;
  onClose: () => void;
  children?: ReactNode;
  /** An opaque surface instead of glass (requests to approve, forms). */
  solid?: boolean;
  /**
   * Once the sheet is gone from the screen (slid out and its modal dismissed). Something the system presents (the
   * photo library, the camera) must wait for it: presented over a sheet still leaving, iOS dismisses it with the
   * sheet, and its answer never comes.
   */
  onGone?: () => void;
  /**
   * Pinned over the content while it scrolls (a picker's bar and its search): it drags the sheet as the grabber does,
   * and a tap still reaches what is in it.
   */
  header?: ReactNode;
  /**
   * The most the sheet is tall, its foot included (the redesign's "+ Widget", `.addsheet`: 420): what doesn't fit
   * scrolls under its foot. Never past 86% of the screen, as every sheet.
   */
  maxHeight?: number;
}

/** After the sheet unmounts, the time iOS takes to dismiss its modal before something else may be presented. */
const GONE_MS = 80;

/** How far the grabber must be dragged down to close (points), as on the web. */
const CLOSE_DRAG = 90;
/** The sheet's top corners (the mockups' `.sheet`: edge to edge, only its top rounded). */
const RADIUS = 32;
/** The sheet's width with the phone sideways: a form as wide as the phone is hard to read. */
const WIDE_WIDTH = 560;

/**
 * The bottom sheet (no dialogs on the phone), as the redesign draws it (`.sheet`, `.veil`): edge to edge from the
 * bottom, only its top corners rounded, glass on iOS and an opaque surface on Android, a grabber to drag down, over a
 * dark veil that blurs what is behind it a little (one blurred layer, the sheet's own: never one per row), tapped to
 * close. Keyboard-aware for forms: with the keyboard up it fits the room above it and scrolls.
 */
export function Sheet({ open, onClose, children, solid = false, onGone, header, maxHeight }: SheetProps) {
  const { colors, shadows, reducedMotion, motion, scheme } = useTheme();
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const veil = scheme === "dark" ? VEIL_DARK : VEIL_LIGHT;
  const room = width - 2 * Math.max(insets.left, insets.right);
  const wide = width > height ? { width: Math.min(WIDE_WIDTH, room), alignSelf: "center" as const } : null;
  const [mounted, setMounted] = useState(open);
  const y = useSharedValue(height);
  const scrim = useSharedValue(0);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const goneRef = useRef(onGone);
  goneRef.current = onGone;
  const openRef = useRef(open);
  openRef.current = open;
  const wasMounted = useRef(mounted);
  const goneTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Unmounted, the modal still dismisses for a moment on iOS: what follows waits for that too. Back on screen before
  // then, it isn't gone after all.
  useEffect(() => {
    if (goneTimer.current) clearTimeout(goneTimer.current);
    goneTimer.current = null;
    if (wasMounted.current && !mounted) {
      goneTimer.current = setTimeout(() => {
        goneTimer.current = null;
        goneRef.current?.();
      }, GONE_MS);
    }
    wasMounted.current = mounted;
  }, [mounted]);
  // The slide out ended, finished or cut short: still closed, the sheet goes. Reopened meanwhile, it stays.
  const settle = () => {
    if (!openRef.current) {
      recordAction("Sheet", "sheet_close");
      setMounted(false);
    }
  };

  const ease = Easing.bezier(0.32, 0.72, 0, 1);
  const ms = reducedMotion ? 0 : 420;

  // Only `open` drives the animation; the rest is read at that moment.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only `open` drives the animation
  useEffect(() => {
    if (open) {
      // The screen's own field (the composer) lets go of the keyboard first. Kept, iOS gave the keyboard back
      // when the sheet closed and the composer stayed under it.
      if (!mounted) Keyboard.dismiss();
      recordAction("Sheet", "sheet_open");
      setMounted(true);
      y.value = height;
      y.value = withTiming(0, { duration: ms, easing: ease });
      scrim.value = withTiming(1, { duration: reducedMotion ? 0 : motion.panel });
    } else if (mounted) {
      scrim.value = withTiming(0, { duration: reducedMotion ? 0 : motion.base });
      // Whether or not it finished: a slide out cut short (reopened, the screen turned) used to leave the sheet mounted
      // and never gone, and what waited for it (a GIF to send) never ran.
      y.value = withTiming(height, { duration: reducedMotion ? 0 : motion.panel, easing: ease }, () => {
        scheduleOnRN(settle);
      });
    }
  }, [open]);

  const pan = useMemo(
    () =>
      PanResponder.create({
        // A tap goes to what is under the finger (the header's buttons and field); a move down takes the sheet.
        onStartShouldSetPanResponder: () => false,
        // Only while open: a drag on a sheet sliding out would stop its slide where the finger is.
        onMoveShouldSetPanResponder: (_e, g) => openRef.current && g.dy > 4 && Math.abs(g.dy) > Math.abs(g.dx),
        onPanResponderMove: (_e, g) => {
          if (openRef.current) y.value = Math.max(0, g.dy);
        },
        onPanResponderRelease: (_e, g) => {
          if (!openRef.current) return;
          if (g.dy > CLOSE_DRAG || g.vy > 1.2) closeRef.current();
          else y.value = withTiming(0, { duration: 220, easing: Easing.bezier(0.2, 0.8, 0.2, 1) });
        },
        onPanResponderTerminate: () => {
          if (openRef.current) y.value = withTiming(0, { duration: 220 });
        },
      }),
    [y],
  );

  const sheetStyle = useAnimatedStyle(() => ({ transform: [{ translateY: y.value }] }));
  const scrimStyle = useAnimatedStyle(() => ({ opacity: scrim.value }));

  if (!mounted) return null;
  return (
    // Both ways, or iOS aborts: a modal's default is portrait, and a view lying down shares no orientation with it.
    <Modal
      transparent
      visible
      animationType="none"
      statusBarTranslucent
      supportedOrientations={["portrait", "landscape"]}
      onRequestClose={hintBackOr(onClose)}
    >
      <Animated.View style={[StyleSheet.absoluteFill, scrimStyle]}>
        <Glass intensity={16} tint={veil} opaque={veil} style={StyleSheet.absoluteFill}>
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={onClose}
            accessibilityLabel={t("mobile.a11y.closeSheet")}
          />
        </Glass>
      </Animated.View>
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : "height"}
        style={[styles.dock, { paddingTop: insets.top + 8 }]}
        pointerEvents="box-none"
      >
        <Animated.View
          accessibilityViewIsModal
          style={[
            styles.sheet,
            wide,
            { maxHeight: Math.min(maxHeight ?? height, height * 0.86), boxShadow: shadows.e3 },
            sheetStyle,
          ]}
        >
          <Glass
            liquid
            interactive={false}
            solid={solid}
            intensity={70}
            style={[
              styles.surface,
              {
                borderTopColor: scheme === "dark" ? EDGE_DARK : EDGE_LIGHT,
                borderLeftColor: scheme === "dark" ? EDGE_SIDE_DARK : EDGE_SIDE_LIGHT,
                borderRightColor: scheme === "dark" ? EDGE_SIDE_DARK : EDGE_SIDE_LIGHT,
              },
            ]}
          >
            <View
              {...pan.panHandlers}
              style={styles.grab}
              accessibilityRole="adjustable"
              accessibilityLabel={t("mobile.a11y.grabber")}
            >
              <View style={[styles.grabBar, { backgroundColor: colors.grabber }]} />
            </View>
            {header ? <View {...pan.panHandlers}>{header}</View> : null}
            <ScrollView
              keyboardShouldPersistTaps="handled"
              showsVerticalScrollIndicator={false}
              contentContainerStyle={{ paddingHorizontal: 18, paddingBottom: 24 + insets.bottom }}
            >
              {children}
            </ScrollView>
          </Glass>
        </Animated.View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

/** The veil over the screen (`.veil`): the dark stage's 55% black, the light one's soft green-gray. */
const VEIL_DARK = "rgba(0, 0, 0, 0.55)";
const VEIL_LIGHT = "rgba(20, 24, 16, 0.25)";
/** The sheet's lit top edge and subtle side shoulders wrapping the 32pt corners. */
const EDGE_DARK = "rgba(255, 255, 255, 0.22)";
const EDGE_LIGHT = "rgba(255, 255, 255, 0.95)";
const EDGE_SIDE_DARK = "rgba(255, 255, 255, 0.1)";
const EDGE_SIDE_LIGHT = "rgba(255, 255, 255, 0.72)";

const styles = StyleSheet.create({
  dock: { flex: 1, justifyContent: "flex-end" },
  // Shrinks to the room above the keyboard (its content scrolls), never past the status bar.
  sheet: { borderTopLeftRadius: RADIUS, borderTopRightRadius: RADIUS, flexShrink: 1 },
  surface: {
    borderTopLeftRadius: RADIUS,
    borderTopRightRadius: RADIUS,
    borderTopWidth: 1,
    borderLeftWidth: 1,
    borderRightWidth: 1,
    overflow: "hidden",
    flexShrink: 1,
  },
  // The whole strip over the content drags, its top edge included (the surface's own padding didn't).
  grab: { alignItems: "center", paddingTop: 10, paddingBottom: 10 },
  // The redesign's grabber (`.grab`): 40 × 5, round ends.
  grabBar: { width: 40, height: 5, borderRadius: 3 },
});
