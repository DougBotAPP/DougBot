import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Keyboard,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  useWindowDimensions,
  View,
} from "react-native";
import { Gesture, GestureDetector, GestureHandlerRootView } from "react-native-gesture-handler";
import Animated, {
  Easing,
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import { recordAction } from "@/lib/breadcrumbs";
import { PAD } from "@/ui/device";
import { Glass } from "./Glass";
import { hintBackOr } from "./hints";
import { openedFromColumn } from "./last-touch";
import { useLightMotion } from "./motion/light";
import { PaneWidth } from "./pane";
import { formOf } from "./pane-layout";
import { SIMPLE_LAYOUT, useSimpleMode } from "./simple-mode";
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
/** A flick down faster than this (points per second) closes the sheet however short the drag. */
const CLOSE_FLICK = 850;
/** The spring the sheet settles back on when a drag lets go short of closing. */
const SNAP_BACK = { damping: 24, stiffness: 320, mass: 1, reduceMotion: ReduceMotion.Never } as const;

/**
 * Where the sheet stands for a drag of `dy` points: down it follows the finger, up it resists and never goes past
 * 28 points (the system's rubberband), so a pull the wrong way still answers. Not a number, it stays put.
 */
export function sheetDrag(dy: number): number {
  "worklet";
  if (!Number.isFinite(dy)) return 0;
  if (dy >= 0) return dy;
  const up = -dy;
  const limit = 28;
  return -limit * (up / (up + limit));
}

/** The sheet's top corners (the mockups' `.sheet`: edge to edge, only its top rounded). */
const RADIUS = 32;
/** The sheet's width with the phone sideways or on a tablet: a form as wide as the screen is hard to read. */
const WIDE_WIDTH = 560;
/** From this width the window is a tablet's, standing or not: its sheets are a centered card, never edge to edge. */
const TABLET_WIDTH = 768;

/**
 * The bottom sheet (no dialogs on the phone), as the redesign draws it (`.sheet`, `.veil`): edge to edge from the
 * bottom, only its top corners rounded, glass on iOS and an opaque surface on Android, a grabber to drag down, over a
 * dark veil that blurs what is behind it a little (one blurred layer, the sheet's own: never one per row), tapped to
 * close. Keyboard-aware for forms: with the keyboard up it fits the room above it and scrolls.
 */
export function Sheet(props: SheetProps) {
  const [active, setActive] = useState(props.open);
  // Track whether the sheet was closed before opening so `Keyboard.dismiss()` matches an always-mounted sheet.
  const dismissOnMount = useRef(!props.open);
  if (props.open && !active) setActive(true);
  if (!active) return null;
  return (
    <SheetModal
      {...props}
      dismissKeyboard={dismissOnMount.current}
      onInactive={() => {
        dismissOnMount.current = true;
        setActive(false);
      }}
    />
  );
}

function SheetModal({
  open,
  onClose,
  children,
  solid = false,
  onGone,
  header,
  maxHeight,
  dismissKeyboard,
  onInactive,
}: SheetProps & { dismissKeyboard: boolean; onInactive: () => void }) {
  const simple = useSimpleMode();
  const { colors, shadows, reducedMotion, motion, scheme } = useTheme();
  const lightMotion = useLightMotion();
  // Android glides in and out even while the app keeps still (`CALM`): a sheet that snaps reads as a glitch there.
  const glide = Platform.OS === "android" && lightMotion;
  const still = reducedMotion && !glide;
  const reduceMotion = glide ? ReduceMotion.Never : ReduceMotion.System;
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const veil = scheme === "dark" ? VEIL_DARK : VEIL_LIGHT;
  const room = width - 2 * Math.max(insets.left, insets.right);
  // An iPhone Duo open: on the page it was opened from, so none of it lies across the fold.
  const form = formOf(Platform.OS, PAD, width, height);
  const book = form === "duo";
  // On an iPad a card in the middle, as the system's own form sheet.
  const card = form === "ipad";
  const [left, setLeft] = useState(false);
  const wide = book
    ? { width: Math.floor(width / 2), alignSelf: left ? ("flex-start" as const) : ("flex-end" as const) }
    : width > height || width >= TABLET_WIDTH
      ? { width: Math.min(WIDE_WIDTH, room), alignSelf: "center" as const }
      : null;
  const [mounted, setMounted] = useState(open);
  const y = useSharedValue(height);
  const scrim = useSharedValue(0);
  // Whether the sheet is open, for the drag on the UI thread: a drag on a sheet sliding out would stop it there.
  const live = useSharedValue(open ? 1 : 0);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const goneRef = useRef(onGone);
  goneRef.current = onGone;
  const inactiveRef = useRef(onInactive);
  inactiveRef.current = onInactive;
  const openRef = useRef(open);
  openRef.current = open;
  const dismissFirst = useRef(dismissKeyboard);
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
  // The slide out ended, finished or cut short: still closed, the sheet goes. Reopened meanwhile, it stays.
  const settle = () => {
    if (!openRef.current) {
      recordAction("Sheet", "sheet_close");
      setMounted(false);
    }
  };

  const ease = Easing.bezier(0.32, 0.72, 0, 1);
  const ms = still ? 0 : 420;

  // Only `open` drives the animation; the rest is read at that moment.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only `open` drives the animation
  useEffect(() => {
    if (open) {
      // The screen's own field (the composer) lets go of the keyboard first. Kept, iOS gave the keyboard back
      // when the sheet closed and the composer stayed under it.
      if (!mounted || dismissFirst.current) Keyboard.dismiss();
      dismissFirst.current = false;
      recordAction("Sheet", "sheet_open");
      setMounted(true);
      setLeft(openedFromColumn());
      live.value = 1;
      y.value = height;
      y.value = withTiming(0, { duration: ms, easing: ease, reduceMotion });
      scrim.value = withTiming(1, { duration: still ? 0 : motion.panel, reduceMotion });
    } else if (mounted) {
      live.value = 0;
      scrim.value = withTiming(0, { duration: still ? 0 : motion.base, reduceMotion });
      // Whether or not it finished: a slide out cut short (reopened, the screen turned) used to leave the sheet mounted
      // and never gone, and what waited for it (a GIF to send) never ran.
      y.value = withTiming(height, { duration: still ? 0 : motion.panel, easing: ease, reduceMotion }, () => {
        scheduleOnRN(settle);
      });
    }
  }, [open]);

  // The drag runs on the UI thread: the sheet follows the finger even while JavaScript is busy. A tap still goes to
  // what is under the finger (the header's buttons and field); only a vertical move takes the sheet.
  const pan = useMemo(() => {
    const close = () => closeRef.current();
    return Gesture.Pan()
      .activeOffsetY([-6, 6])
      .failOffsetX([-16, 16])
      .onUpdate((e) => {
        if (live.value !== 1) return;
        y.value = sheetDrag(e.translationY);
      })
      .onEnd((e, success) => {
        if (live.value !== 1) return;
        const dy = Number.isFinite(e.translationY) ? e.translationY : 0;
        const vy = Number.isFinite(e.velocityY) ? e.velocityY : 0;
        if (success && (dy > CLOSE_DRAG || vy > CLOSE_FLICK)) scheduleOnRN(close);
        else y.value = lightMotion ? withSpring(0, SNAP_BACK) : withTiming(0, { duration: 0 });
      });
  }, [lightMotion, live, y]);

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
      {/* A modal is its own window on Android: its gestures need a root of their own. */}
      <GestureHandlerRootView style={styles.root}>
        <Animated.View style={[StyleSheet.absoluteFill, scrimStyle]}>
          <Glass solid={simple} intensity={16} tint={veil} opaque={veil} style={StyleSheet.absoluteFill}>
            <Pressable
              style={StyleSheet.absoluteFill}
              onPress={onClose}
              accessibilityLabel={t("mobile.a11y.closeSheet")}
            />
          </Glass>
        </Animated.View>
        <KeyboardAvoidingView
          behavior={Platform.OS === "ios" ? "padding" : "height"}
          style={[styles.dock, card ? styles.middle : null, { paddingTop: insets.top + 8 }]}
          pointerEvents="box-none"
        >
          <Animated.View
            accessibilityViewIsModal
            style={[
              styles.sheet,
              simple && styles.simpleSheet,
              card ? (simple ? styles.simpleCard : styles.card) : null,
              wide,
              // Android draws its lit top edge instead: a shadow there renders offscreen on every frame of the slide.
              {
                maxHeight: Math.min(maxHeight ?? height, height * 0.86),
                boxShadow: Platform.OS === "android" ? undefined : shadows.e3,
              },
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
                simple && styles.simpleSheet,
                card ? (simple ? styles.simpleCard : styles.card) : null,
                {
                  borderTopColor: simple ? colors.glassEdge : scheme === "dark" ? EDGE_DARK : EDGE_LIGHT,
                  borderLeftColor: simple ? colors.glassEdge : scheme === "dark" ? EDGE_SIDE_DARK : EDGE_SIDE_LIGHT,
                  borderRightColor: simple ? colors.glassEdge : scheme === "dark" ? EDGE_SIDE_DARK : EDGE_SIDE_LIGHT,
                },
              ]}
            >
              <GestureDetector gesture={pan}>
                <View>
                  <View
                    style={styles.grab}
                    accessibilityRole="adjustable"
                    accessibilityLabel={t("mobile.a11y.grabber")}
                  >
                    <View style={[styles.grabBar, { backgroundColor: colors.grabber }]} />
                  </View>
                  {header ?? null}
                </View>
              </GestureDetector>
              <ScrollView
                keyboardShouldPersistTaps="handled"
                showsVerticalScrollIndicator={false}
                contentContainerStyle={{ paddingHorizontal: 18, paddingBottom: 24 + (card ? 0 : insets.bottom) }}
              >
                <PaneWidth width={wide?.width ?? width}>{children}</PaneWidth>
              </ScrollView>
            </Glass>
          </Animated.View>
        </KeyboardAvoidingView>
      </GestureHandlerRootView>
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
  root: { flex: 1 },
  dock: { flex: 1, justifyContent: "flex-end" },
  middle: { justifyContent: "center" },
  card: { borderBottomLeftRadius: RADIUS, borderBottomRightRadius: RADIUS },
  simpleCard: { borderBottomLeftRadius: SIMPLE_LAYOUT.fieldRadius, borderBottomRightRadius: SIMPLE_LAYOUT.fieldRadius },
  // Shrinks to the room above the keyboard (its content scrolls), never past the status bar.
  simpleSheet: { borderTopLeftRadius: SIMPLE_LAYOUT.fieldRadius, borderTopRightRadius: SIMPLE_LAYOUT.fieldRadius },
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
