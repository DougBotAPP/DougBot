import { toastNod } from "@dougbot/ui/motion/micro";
import { LinearGradient } from "expo-linear-gradient";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import { Pressable, StyleSheet, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, {
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import { AgentAvatar } from "@/agent/AgentAvatar";
import { type AgentLookInput, lookOf } from "@/agent/looks";
import { CodeWords } from "./CodeWords";
import { Glass } from "./Glass";
import { glassLook } from "./glass-look";
import { haptics } from "./haptics";
import { Icon, type IconName } from "./Icon";
import { IconButton } from "./IconButton";
import { type ToastTone, toastGlow, toastToneOf, toneColor, withAlpha } from "./palette";
import { CARD_PAD, SCREEN_X, TOOL_H, TOUCH } from "./rhythm";
import { useSimpleMode } from "./simple-mode";
import { pillSurface, surfaceStyle } from "./surfaces";
import { Text } from "./Text";
import { useTheme } from "./theme";
import { CHROME_MAX_SCALE, weights } from "./type-scale";

export interface ToastInput {
  title: string;
  subtitle?: string;
  /** Default: a check (done). */
  icon?: IconName;
  /** The glow's and the icon's color; by default from the icon (`toastToneOf`: a failure, done, anything else). */
  tone?: ToastTone;
  /** Show this agent's face instead of the icon (looks from `rememberAgentLooks`). */
  agentId?: string;
  /** Or pass the look directly. */
  agent?: AgentLookInput;
  /**
   * One word at the toast's end that acts on what it reports ("Desfazer" after "Feito"): the toast stays longer
   * (`ACTION_MS`) and takes touches; tapping the word runs it and puts the toast away.
   */
  action?: { label: string; onPress: () => void; agentLink?: { icon: IconName; color: string } };
  /** The title's lines at most (default 1): 2 where its end must show, a date after a long phrase. */
  lines?: 1 | 2;
}

type ToastFn = (input: ToastInput) => void;

const ToastContext = createContext<ToastFn | null>(null);
/** How long a plain toast stays; one with an action waits for the hand. */
const SHOW_MS = 2600;
const ACTION_MS = 5000;
/** How long the toast takes to arrive, and to leave (faster: the reading is done). */
const ENTER_MS = 280;
const LEAVE_MS = 220;
/** The toast's corner and the room around its icon tile: the tile's corner is the toast's less that room (concentric). */
const TOAST_R = 24;
const TOAST_PAD = 12;
const LINK_INSET = 8;
/* Radius 24 (a panel), the tile inside 24 − 12 = 12. */
/** Where the toast rests off screen, above the top edge. */
const HIDDEN_Y = -160;
/** A swipe up this far, or a flick, puts it away. */
const DISMISS_Y = -28;
const FLICK = -600;
/** Entering and leaving: the strong ease-out (starts fast, settles). */
const EASE_OUT = Easing.bezier(0.23, 1, 0.32, 1);

const noop: ToastFn = () => {};

/** A success's nod: the leading face dips once, a few points, as the toast settles. Still with reduced motion. */
function Nod({ on, children }: { on: boolean; children: ReactNode }) {
  const { reducedMotion } = useTheme();
  const t = useSharedValue(0);
  useEffect(() => {
    if (!on || reducedMotion) return;
    t.set(withDelay(ENTER_MS * 0.6, withTiming(NOD_MS, { duration: NOD_MS, easing: Easing.linear })));
  }, [on, reducedMotion, t]);
  const style = useAnimatedStyle(() => {
    const dip = toastNod(t.get());
    return { transform: [{ translateY: dip }, { rotate: `${dip * 1.5}deg` }] };
  });
  return <Animated.View style={style}>{children}</Animated.View>;
}
const NOD_MS = 420;

/** `const toast = useToast(); toast({ title, subtitle?, icon?, agentId?, action? })`: a glass note from the top. */
export function useToast(): ToastFn {
  return useContext(ToastContext) ?? noop;
}

type ToastItem = ToastInput & { key: number };

interface ToastStore {
  show: ToastFn;
  dismiss: (key: number) => void;
  getSnapshot: () => ToastItem | null;
  subscribe: (listener: () => void) => () => void;
}

function createToastStore(): ToastStore {
  let current: ToastItem | null = null;
  let counter = 0;
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const listener of listeners) listener();
  };
  return {
    show(input) {
      counter += 1;
      current = { ...input, key: counter };
      emit();
    },
    dismiss(key) {
      if (current?.key !== key) return;
      current = null;
      emit();
    },
    getSnapshot: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** Isolated leaf overlay: only this subtree re-renders when a toast shows or leaves, never `ToastHost` or `{children}`. */
function ToastOverlay({ store }: { store: ToastStore }) {
  const current = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const key = current?.key;
  const onDone = useCallback(() => {
    if (key !== undefined) store.dismiss(key);
  }, [store, key]);
  if (!current) return null;
  return <ToastView key={current.key} item={current} onDone={onDone} />;
}

/** Provides `useToast` and draws the toast above everything (place it once, near the root). */
export function ToastHost({ children }: { children?: ReactNode }) {
  const storeRef = useRef<ToastStore | null>(null);
  if (!storeRef.current) storeRef.current = createToastStore();
  const store = storeRef.current;
  return (
    <ToastContext.Provider value={store.show}>
      {children}
      <ToastOverlay store={store} />
    </ToastContext.Provider>
  );
}

/**
 * The toast: it drops in from the top on a strong ease-out (no bounce: nobody threw it) and leaves the way it came,
 * a little faster. A swipe up follows the finger 1:1
 * (a pull down resists, the toast lives above) and lets go on distance or on a flick, the spring seeded with the
 * finger's speed; it goes by itself after a while. With an action, it waits longer and the word at its end runs it.
 */
function ToastView({ item, onDone }: { item: ToastInput; onDone: () => void }) {
  const simple = useSimpleMode();
  const { colors, shadows, reducedMotion, scheme } = useTheme();
  const insets = useSafeAreaInsets();
  const y = useSharedValue(reducedMotion ? 0 : HIDDEN_Y);
  const opacity = useSharedValue(0);
  const doneRef = useRef(onDone);
  doneRef.current = onDone;
  // Gone once: the timer, a swipe or the action may each ask for it.
  const leaving = useRef(false);
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tone = item.tone ?? toastToneOf(item.icon);
  const urgent = tone === "danger" || tone === "warning";

  const leave = useCallback(
    (velocity = 0) => {
      if (leaving.current) return;
      leaving.current = true;
      opacity.set(withTiming(0, { duration: LEAVE_MS, easing: EASE_OUT }));
      if (reducedMotion) y.set(0);
      else y.set(withSpring(HIDDEN_Y, { duration: 300, dampingRatio: 1, velocity, overshootClamping: true }));
      leaveTimer.current = setTimeout(() => doneRef.current(), LEAVE_MS + 120);
    },
    [opacity, reducedMotion, y],
  );

  useEffect(
    () => () => {
      if (leaveTimer.current) clearTimeout(leaveTimer.current);
    },
    [],
  );

  useEffect(() => {
    y.set(reducedMotion ? 0 : withSpring(0, { mass: 1, damping: 24, stiffness: 300 }));
    opacity.set(withTiming(1, { duration: reducedMotion ? LEAVE_MS : ENTER_MS, easing: EASE_OUT }));
    const hide = setTimeout(() => leave(), item.action || urgent ? ACTION_MS : SHOW_MS);
    return () => clearTimeout(hide);
  }, [y, opacity, reducedMotion, leave, item.action, urgent]);

  // Finger down: the toast is the finger (up freely, down with resistance). Finger up: distance or a flick dismisses,
  // else it springs home with the finger's speed.
  const start = useSharedValue(0);
  const pan = useMemo(
    () =>
      Gesture.Pan()
        .activeOffsetY([-6, 6])
        .onStart(() => {
          start.set(y.get());
        })
        .onUpdate((e) => {
          const next = start.get() + e.translationY;
          y.set(next <= 0 ? next : rubberband(next));
        })
        .onEnd((e) => {
          if (y.get() < DISMISS_Y || e.velocityY < FLICK) {
            scheduleOnRN(leave, e.velocityY);
          } else {
            y.set(withSpring(0, { duration: 400, dampingRatio: 0.8, velocity: e.velocityY }));
          }
        }),
    [leave, start, y],
  );

  const style = useAnimatedStyle(() => ({ opacity: opacity.get(), transform: [{ translateY: y.get() }] }));
  const look = item.agent ?? (item.agentId ? lookOf(item.agentId) : undefined);
  const link = tone === "success" && look ? item.action?.agentLink : undefined;
  const glow = toastGlow(colors, tone, scheme);
  const clear = glassLook(scheme, "clear", simple);
  const act = () => {
    if (leaving.current) return;
    haptics.light();
    item.action?.onPress();
    leave();
  };

  return (
    <GestureDetector gesture={pan}>
      <Animated.View
        // Touchable: a swipe up puts any toast away, and the word at its end acts.
        accessibilityLiveRegion={urgent ? "assertive" : "polite"}
        accessibilityRole={urgent ? "alert" : "none"}
        style={[styles.box, { top: insets.top + 6, borderRadius: TOAST_R, boxShadow: shadows.e3 }, style]}
      >
        <Glass
          liquid
          interactive={false}
          intensity={70}
          style={[link ? styles.receipt : styles.glass, clear.rim, { borderWidth: clear.rimWidth }]}
        >
          {!simple && (
            <LinearGradient
              colors={link ? [withAlpha(link.color, 0.2), withAlpha(link.color, 0)] : glow.colors}
              locations={link ? undefined : glow.locations}
              start={link ? { x: 0, y: 0 } : { x: 0, y: 0.5 }}
              end={link ? { x: 0.65, y: 1 } : { x: 1, y: 0.5 }}
              style={[StyleSheet.absoluteFill, { borderRadius: TOAST_R }]}
              pointerEvents="none"
            />
          )}
          {link && look && item.action ? (
            <AgentReceipt
              item={item}
              look={look}
              icon={link.icon}
              label={item.action.label}
              onPress={act}
              onClose={() => leave()}
            />
          ) : (
            <>
              <Nod on={tone === "success"}>
                {look ? (
                  <AgentAvatar agent={look} size={34} />
                ) : (
                  <View
                    style={[styles.tile, { backgroundColor: clear.solid, ...clear.rim, borderWidth: clear.rimWidth }]}
                  >
                    <Icon name={item.icon ?? "check"} size={18} color={toneColor(colors, tone)} />
                  </View>
                )}
              </Nod>
              <View style={styles.words}>
                <Text variant="subhead" numberOfLines={item.lines ?? 1} style={styles.title}>
                  <CodeWords text={item.title} />
                </Text>
                {item.subtitle ? (
                  <Text variant="footnote" numberOfLines={2}>
                    {item.subtitle}
                  </Text>
                ) : null}
              </View>
              {item.action ? (
                <Pressable
                  onPress={act}
                  accessibilityRole="button"
                  hitSlop={10}
                  style={({ pressed }) => [styles.action, pressed && styles.pressed]}
                >
                  <Text
                    variant="subhead"
                    numberOfLines={1}
                    maxFontSizeMultiplier={CHROME_MAX_SCALE}
                    style={styles.actionText}
                  >
                    {item.action.label}
                  </Text>
                </Pressable>
              ) : null}
            </>
          )}
        </Glass>
      </Animated.View>
    </GestureDetector>
  );
}

function AgentReceipt({
  item,
  look,
  icon,
  label,
  onPress,
  onClose,
}: {
  item: ToastInput;
  look: AgentLookInput;
  icon: IconName;
  label: string;
  onPress: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const simple = useSimpleMode();
  const { colors, scheme } = useTheme();
  return (
    <>
      <View style={styles.receiptHead}>
        <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
          <Nod on>
            <AgentAvatar agent={look} size={42} live={false} />
          </Nod>
          <View style={[styles.seal, { backgroundColor: colors.green, borderColor: colors.glassSolid }]}>
            <Icon name="check" size={14} color={colors.greenInk} />
          </View>
        </View>
        <View style={styles.words}>
          <View style={styles.receiptTitle}>
            <Text variant="subhead" style={[styles.words, styles.title]}>
              {item.title}
            </Text>
            <View style={styles.close}>
              <IconButton icon="x" small label={t("mobile.common.close")} onPress={onClose} />
            </View>
          </View>
          {item.subtitle ? (
            <Text variant="footnote" tone="ink2" style={styles.detail}>
              {item.subtitle}
            </Text>
          ) : null}
        </View>
      </View>
      <Pressable
        accessibilityRole="button"
        onPress={onPress}
        style={({ pressed }) => [
          styles.link,
          surfaceStyle(pillSurface(scheme, simple), TOAST_R - LINK_INSET),
          pressed && styles.pressed,
        ]}
      >
        <Icon name={icon} size={18} color={colors.ink} />
        <Text variant="subhead" style={[styles.words, styles.actionText]}>
          {label}
        </Text>
        <Icon name="right" size={16} />
      </Pressable>
    </>
  );
}

/** Pulled down past rest, the toast follows less the further it goes (it lives above, there is nothing below). */
function rubberband(overshoot: number, dimension = 80, constant = 0.55) {
  "worklet";
  return (overshoot * dimension * constant) / (dimension + constant * Math.abs(overshoot));
}

const styles = StyleSheet.create({
  box: { position: "absolute", left: SCREEN_X, right: SCREEN_X },
  glass: {
    borderRadius: TOAST_R,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 13,
  },
  tile: { width: 34, height: 34, borderRadius: TOAST_R - TOAST_PAD, alignItems: "center", justifyContent: "center" },
  words: { flex: 1, minWidth: 0 },
  title: { fontWeight: weights.semibold },
  receipt: { borderRadius: TOAST_R, gap: TOAST_PAD, padding: LINK_INSET, paddingTop: CARD_PAD },
  receiptHead: { flexDirection: "row", alignItems: "flex-start", gap: TOAST_PAD, paddingLeft: CARD_PAD - LINK_INSET },
  receiptTitle: { flexDirection: "row", alignItems: "flex-start", gap: 4 },
  close: { marginVertical: (20 - TOOL_H) / 2 },
  detail: { marginTop: 4, paddingRight: CARD_PAD - LINK_INSET },
  seal: {
    position: "absolute",
    right: -4,
    bottom: -4,
    width: 20,
    height: 20,
    borderRadius: 10,
    borderWidth: 2,
    alignItems: "center",
    justifyContent: "center",
  },
  link: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: TOUCH,
    gap: 8,
    paddingHorizontal: TOAST_PAD,
    paddingVertical: 8,
  },
  // The word stands on its own at the end: no plate, a 44-point target through the slop.
  action: { paddingLeft: 4, minHeight: 34, justifyContent: "center" },
  actionText: { fontWeight: weights.semibold },
  pressed: { opacity: 0.6 },
});
