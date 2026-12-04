import { useClientLook } from "@dougbot/client";
import { productName } from "@dougbot/client/lib/client-custom";
import { type Landing, OPENING, openingFrame } from "@dougbot/ui/motion/doug-walk";
import { useNetworkState } from "expo-network";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text as RNText, StyleSheet, useWindowDimensions, View } from "react-native";
import Animated, {
  Easing,
  useAnimatedReaction,
  useAnimatedStyle,
  useDerivedValue,
  useFrameCallback,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import { DB_FONTES } from "@/brand/tokens";
import { TAB_LOGO, TOP_GAP, TOP_ROW } from "@/features/shell/TabScreen";
import { Text } from "@/ui";
import { DougWalkStage, type StageBox } from "@/ui/motion/DougWalkStage";
import { PAGE_X } from "@/ui/rhythm";
import { stageCovers } from "@/ui/stage/DougStage";
import { useReducedMotion, useTheme } from "@/ui/theme";
import { SectionErrorBoundary } from "../shared/SectionErrorBoundary";
import { LAUNCH, LOGO, waitLine } from "./logic";

/** The header's logo the tile lands on (`TabTop`'s `TAB_LOGO` at the page's side, centered in its `TOP_ROW`). */
const HEADER_LOGO = TAB_LOGO;
/** The opening always plays this far: he is the logo and the name is in (`OPENING`). */
const SHOWN_MS = OPENING.wordsFrom + OPENING.wordsMs + 50;

export interface LaunchSplashProps {
  /** The session and the organization are known: it may leave, once the walk has made the logo. */
  ready: boolean;
  /** The brand fonts are in (the name waits for them). */
  fontsReady: boolean;
  /** Its first frame is up: the native launch image can go (they look the same). */
  onShown: () => void;
  /** It is gone. */
  onDone: () => void;
  /**
   * What it waits on when the person can act on it (a server that doesn't answer: the reason and its buttons).
   * The logo goes up and this comes in at the bottom; the splash still leaves once ready.
   */
  waiting?: ReactNode;
  /** The Doug's eyes closed (nothing is happening; open while it checks again). */
  eyesClosed?: boolean;
  /** Kept for the callers: DougBot's stage has no sky. */
  dusk?: boolean;
  /** The app opens on a screen with the header's logo (signed in): the tile flies into it. Else it lifts and fades. */
  toHeader?: boolean;
}

/**
 * Opening the app (docs/adr/doug-0060-animations.md, addendum 2026-11-29). It starts exactly on the native launch image:
 * the green glass tile, empty and small. The tile pops, the Doug walks in from the left, jumps into it, lands and comes
 * closer until his head fills it (the official logo), with the name under it: the web's frames (`openingFrame`) drawn by
 * `DougWalkStage`. It always plays that far (`SHOWN_MS`, about 2.8 s); ready by then, the tile flies into the header's
 * logo (signed in) or hands over to the stage's logo in the same place (signed out). Not ready, he waits in his tile.
 * Slow: one line says it's connecting; no network: one line says so. Waiting on the person (`waiting`: a server that
 * doesn't answer) the logo goes up and closes its eyes, the panel comes in at the bottom. Reduced motion: still; the
 * Doug fades into the tile, a short fade out, as soon as it is ready.
 */
export function LaunchSplash({
  ready,
  fontsReady,
  onShown,
  onDone,
  waiting,
  eyesClosed,
  toHeader = false,
}: LaunchSplashProps) {
  const { t } = useTranslation();
  const { colors: c } = useTheme();
  const reduced = useReducedMotion();
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  // This build's name, or the client's this server belongs to (ADR doug-0032).
  const product = productName(useClientLook(), "DougBot");
  const network = useNetworkState();
  const offline = network.isConnected === false || network.isInternetReachable === false;

  const [late, setLate] = useState(false);
  useEffect(() => {
    const why = setTimeout(() => setLate(true), LAUNCH.lineAfter * 1000);
    return () => clearTimeout(why);
  }, []);
  // Once it starts leaving it goes, whatever happens next.
  const [leaving, setLeaving] = useState(false);
  // Signed out, the screen under it has the Doug's logo in the middle of the screen, on the stage: the tile stays where
  // it is and hands over to it (they are the same logo in the same place), which then rises into its screen
  // (docs/adr/doug-0060-animations.md, addendum 2026-11-28).
  const [handing, setHanding] = useState(false);
  useEffect(() => {
    if (!ready) return;
    setLeaving(true);
    if (!toHeader && stageCovers()) setHanding(true);
  }, [ready, toHeader]);
  const asking = Boolean(waiting) && !leaving;
  const line = leaving || asking ? null : waitLine(late, offline);

  const from: StageBox = { x: width / 2 - LOGO / 2, y: height / 2 - LOGO / 2, size: LOGO };
  const to: StageBox | null = toHeader
    ? { x: PAGE_X, y: insets.top + TOP_GAP + (TOP_ROW - HEADER_LOGO) / 2, size: HEADER_LOGO }
    : handing
      ? from
      : null;
  // Where the way out lands, in the tile's units (`Landing`): the header's logo, or nowhere (it lifts and fades).
  const land: Landing | null = to
    ? {
        x: (to.x + to.size / 2 - (from.x + from.size / 2)) / from.size,
        y: (to.y + to.size / 2 - (from.y + from.size / 2)) / from.size,
        scale: to.size / from.size,
      }
    : null;
  const raise = height * (0.5 - LAUNCH.waitingAgent);

  // The clock: the walk, the waiting loop and the way out (the splash is up only while the app opens).
  const clock = useSharedValue(0);
  const leave = useSharedValue(false);
  const exitAt = useSharedValue(-1);
  const sent = useSharedValue(false);
  const sleepy = useSharedValue(false);
  const up = useSharedValue(0);
  const lineIn = useSharedValue(0);
  useEffect(() => {
    leave.value = leaving;
  }, [leaving, leave]);
  useEffect(() => {
    sleepy.value = Boolean(offline || eyesClosed) && !leaving;
  }, [offline, eyesClosed, leaving, sleepy]);
  useEffect(() => {
    lineIn.value = withTiming(line ? 1 : 0, { duration: 300 });
  }, [line, lineIn]);
  useEffect(() => {
    if (leaving) return;
    up.value = withTiming(asking ? 1 : 0, { duration: reduced ? 0 : 450, easing: Easing.inOut(Easing.cubic) });
  }, [asking, leaving, reduced, up]);

  const done = useRef(onDone);
  done.current = onDone;
  const finish = useCallback(() => done.current(), []);
  useFrameCallback((f) => {
    clock.value += f.timeSincePreviousFrame ?? 16;
    // The walk is the opening: it leaves once ready, but never before he has jumped in and become the logo with its
    // name (an app ready at once still shows it; reduced motion goes as soon as it is ready).
    if (leave.value && exitAt.value < 0 && (reduced || clock.value >= SHOWN_MS)) exitAt.value = clock.value;
  });

  const lx = land?.x ?? 0;
  const ly = land?.y ?? 0;
  const ls = land?.scale ?? 1;
  const hasLand = land !== null;
  const frame = useDerivedValue(() =>
    openingFrame(
      clock.value,
      exitAt.value < 0 ? null : exitAt.value,
      reduced,
      false,
      hasLand ? { x: lx, y: ly, scale: ls } : null,
    ),
  );
  const lifted = useDerivedValue(() => raise * up.value);
  useAnimatedReaction(
    () => frame.value.done,
    (over) => {
      if (!over || sent.value) return;
      sent.value = true;
      scheduleOnRN(finish);
    },
  );
  const stage = useAnimatedStyle(() => ({ opacity: frame.value.stage }));
  const words = useAnimatedStyle(() => ({ transform: [{ translateY: -raise * up.value }] }));
  // The name as he becomes the logo; a line said while it waits goes with the stage (it never waits for the name).
  const nameStyle = useAnimatedStyle(() => ({ opacity: frame.value.words }));
  const lineStyle = useAnimatedStyle(() => ({ opacity: lineIn.value * frame.value.stage }));
  // Handing over to the stage's logo in the same place: he dissolves into it with the stage, never two logos at once.
  const dougStyle = useAnimatedStyle(() => ({ opacity: handing ? frame.value.stage : 1 }));
  const panelStyle = useAnimatedStyle(() => ({ opacity: up.value * frame.value.stage }));

  // The native image goes once this first frame is laid out (they look the same).
  const shownOnce = useRef(false);
  const onLayout = () => {
    if (shownOnce.current) return;
    shownOnce.current = true;
    requestAnimationFrame(onShown);
  };

  const lineText = line ? t(`mobile.splash.${line}`) : "";
  return (
    <View
      style={StyleSheet.absoluteFill}
      pointerEvents={leaving ? "none" : "auto"}
      onLayout={onLayout}
      // One element for screen readers, except while it waits on the person: then its buttons are reachable.
      accessible={!asking}
      accessibilityLabel={lineText ? `${product}. ${lineText}` : product}
      accessibilityLiveRegion="polite"
    >
      <Animated.View style={[StyleSheet.absoluteFill, { backgroundColor: c.bg }, stage]} />
      <Animated.View style={[styles.words, { top: from.y + LOGO + 18 }, words]} pointerEvents="none">
        {fontsReady ? (
          <Animated.View style={nameStyle}>
            {/* The signature's name, live text: Doug in Manrope 800, Bot in 500, one color (IDENTIDADE.md §3). */}
            <RNText allowFontScaling={false} style={[styles.word, { color: c.ink }]}>
              <RNText allowFontScaling={false} style={styles.doug}>
                Doug
              </RNText>
              Bot
            </RNText>
          </Animated.View>
        ) : null}
        <Animated.View style={[styles.line, lineStyle]}>
          <Text variant="callout" tone="muted" style={styles.center}>
            {lineText}
          </Text>
        </Animated.View>
      </Animated.View>
      {/* The Doug walking into his tile and becoming the logo (`DougWalkStage`, the web's frames). */}
      {/* An animation that breaks leaves the splash without him, never without its words or its way in. */}
      <Animated.View style={[StyleSheet.absoluteFill, dougStyle]} pointerEvents="none">
        <SectionErrorBoundary component="DougWalkStage" silent>
          <DougWalkStage frame={frame} tile={from} raise={lifted} sleepy={sleepy} />
        </SectionErrorBoundary>
      </Animated.View>
      {waiting ? (
        <Animated.View
          style={[styles.panel, { paddingBottom: insets.bottom + 24 }, panelStyle]}
          pointerEvents={asking ? "auto" : "none"}
        >
          {waiting}
        </Animated.View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  words: { position: "absolute", left: 0, right: 0, alignItems: "center" },
  word: { fontFamily: DB_FONTES.titulo500, fontWeight: "500", fontSize: 30, lineHeight: 38, letterSpacing: -1.05 },
  doug: { fontFamily: DB_FONTES.titulo800, fontWeight: "800" },
  line: { marginTop: 8, width: 320, alignItems: "center" },
  center: { textAlign: "center" },
  panel: { position: "absolute", left: 0, right: 0, bottom: 0, paddingHorizontal: 24 },
});
