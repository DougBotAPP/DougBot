import { useClientLook } from "@dougbot/client";
import { productName } from "@dougbot/client/lib/client-custom";
import { useNetworkState } from "expo-network";
import { type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text as RNText, StyleSheet, useWindowDimensions, View } from "react-native";
import Animated, { Easing, useAnimatedStyle, useSharedValue, withDelay, withTiming } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { SvgXml } from "react-native-svg";
import { scheduleOnRN } from "react-native-worklets";
import { iconSvg } from "@/brand/doug-icons.js";
import { DB_FONTES } from "@/brand/tokens";
import { Text } from "@/ui";
import { scopeSvgIds } from "@/ui/DougLogo";
import { useReducedMotion, useTheme } from "@/ui/theme";
import { LAUNCH, LOGO, SPLASH_LOGO, waitLine } from "./logic";

/** The agent's canvas: room around the body for the turn and the breath. */
const BOX = Math.ceil(LOGO * 1.5);
const EASE_OUT = Easing.bezier(0.23, 1, 0.32, 1);
const EASE_IN_OUT = Easing.bezier(0.77, 0, 0.175, 1);
const PAD = (BOX - LOGO) / 2;
/** Room above the panel when it waits on the person. */
const PX = 4;
const SPRITE_CELLS = 9;

export interface LaunchSplashProps {
  /** The session and the organization are known: it may leave (after its minimum). */
  ready: boolean;
  /** The brand fonts are in (the name waits for them). */
  fontsReady: boolean;
  /** Its first frame is up: the native launch image can go (they look the same). */
  onShown: () => void;
  /** It is gone. */
  onDone: () => void;
  /**
   * What it waits on when the person can act on it (a server that doesn't answer: the reason and its buttons).
   * The agent goes up, the sky with it, and this comes in at the bottom; the splash still leaves once ready.
   */
  waiting?: ReactNode;
  /** The agent's eyes closed (nothing is happening; open while it checks again). */
  eyesClosed?: boolean;
  /** The sky at dusk: the app waits on a team's own server, not the Cloud (its sky says which fell silent). */
  dusk?: boolean;
}

/**
 * Opening the app. It starts exactly on the native launch image (the logo
 * agent centered, 120 pt image), then the pixel sky rises from the bottom with little agents going up in it,
 * the agent lifts and looks at them, and the name comes in. Once the app is ready (and at least 0.9 s have
 * played) the agent and the name go up and out, the sky sinks and the screen fades into the app. Slow: one
 * line says it's connecting; no network: one line says so. Waiting on the person (`waiting`: a server that
 * doesn't answer) the agent goes up and closes its eyes, the sprites keep above the panel that comes in at the
 * bottom, and the splash stays until the app is ready. Reduced motion: the logo still, a short fade.
 */
export function LaunchSplash({
  ready,
  fontsReady,
  onShown,
  onDone,
  waiting,
  eyesClosed,
  dusk = false,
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

  // Its own timers (the agents' clock can start paused): the minimum, and when to say why it waits.
  const [played, setPlayed] = useState(reduced);
  const [late, setLate] = useState(false);
  useEffect(() => {
    const min = setTimeout(() => setPlayed(true), LAUNCH.min * 1000);
    const why = setTimeout(() => setLate(true), LAUNCH.lineAfter * 1000);
    return () => {
      clearTimeout(min);
      clearTimeout(why);
    };
  }, []);
  // Once it starts leaving it goes, whatever happens next.
  const [leaving, setLeaving] = useState(false);
  useEffect(() => {
    if (ready && played) setLeaving(true);
  }, [ready, played]);
  const asking = Boolean(waiting) && !leaving;
  const line = leaving || asking ? null : waitLine(late, offline);

  const level = useSharedValue(0);
  const lift = useSharedValue(0);
  const away = useSharedValue(0);
  const name = useSharedValue(0);
  const lineIn = useSharedValue(0);
  const shown = useSharedValue(1);
  // Waiting on the person: the agent up (0 → 1), the panel in, and where the sprites start (above the panel).
  const up = useSharedValue(0);
  const floor = useSharedValue(0.95);
  const [panelTop, setPanelTop] = useState<number | null>(null);

  useEffect(() => {
    if (reduced) return;
    const rise = { duration: LAUNCH.rise * 1000, easing: Easing.out(Easing.cubic) };
    level.value = withTiming(LAUNCH.sky, rise);
    lift.value = withTiming(1, rise);
    name.value = withDelay(LAUNCH.nameAt * 1000, withTiming(1, { duration: 350 }));
  }, [reduced, level, lift, name]);

  useEffect(() => {
    lineIn.value = withTiming(line ? 1 : 0, { duration: 300 });
  }, [line, lineIn]);

  // Only once it has waited on the person: an ordinary launch keeps its own rise.
  const asked = useRef(false);
  useEffect(() => {
    if (leaving || (!asking && !asked.current)) return;
    asked.current = asking;
    const move = { duration: reduced ? 0 : 450, easing: Easing.inOut(Easing.cubic) };
    up.value = withTiming(asking ? 1 : 0, move);
    if (!reduced) level.value = withTiming(asking ? LAUNCH.waitingSky : LAUNCH.sky, move);
    // The sprites rise from just above the panel (a sprite's height and a little more), so none crosses its text.
    const above = panelTop === null ? 0.95 : (panelTop - SPRITE_CELLS * PX - 12) / height;
    floor.value = withTiming(asking ? Math.min(0.95, above) : 0.95, move);
  }, [asking, leaving, reduced, panelTop, height, up, level, floor]);

  const done = useRef(onDone);
  done.current = onDone;
  const finish = useCallback(() => done.current(), []);
  useEffect(() => {
    if (!leaving) return;
    const end = (finished?: boolean) => {
      "worklet";
      if (finished) scheduleOnRN(finish);
    };
    if (reduced) {
      shown.value = withTiming(0, { duration: LAUNCH.reducedExit * 1000 }, end);
      return;
    }
    // The handover into the app, one gesture: the agent lifts away toward the top (where the app's bar will be) as
    // the sky sinks to the horizon and the splash thins out over the screen under it, so the home is seen arriving
    // through it rather than cut to. On-screen moves on the strong ease-in-out, the fade on ease-out.
    const ms = LAUNCH.exit * 1000;
    away.value = withTiming(1, { duration: ms * 0.6, easing: EASE_IN_OUT });
    level.value = withTiming(0, { duration: ms, easing: EASE_IN_OUT });
    shown.value = withDelay(ms * 0.25, withTiming(0, { duration: ms * 0.75, easing: EASE_OUT }, end));
  }, [leaving, reduced, away, level, shown, finish]);

  // The native image goes once this first frame is laid out (it looks the same).
  const shownOnce = useRef(false);
  const onLayout = () => {
    if (shownOnce.current) return;
    shownOnce.current = true;
    requestAnimationFrame(onShown);
  };

  // DougBot's official logo (rule 6 of the redesign: the lime piece with the Doug peeking from its corner), drawn by
  // the identity's code (never an image): his eyes open at rest; leaving, they smile (he finished); with nothing
  // happening (no network, nobody answers) they close. The same drawing as the native launch image.
  const face = leaving ? "happy" : offline || eyesClosed ? "asleep" : "normal";
  const svgId = `s${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const doug = useMemo(
    () => scopeSvgIds(iconSvg({ ground: "day", color: "green", face, pose: "peek" }), svgId),
    [face, svgId],
  );

  const overlay = useAnimatedStyle(() => ({ opacity: shown.value }));
  const raise = height * (0.5 - LAUNCH.waitingAgent);
  const mark = useAnimatedStyle(() => ({
    opacity: 1 - away.value,
    transform: [
      { translateY: -LAUNCH.lift * lift.value - raise * up.value - 96 * away.value },
      { scale: 1 - 0.3 * away.value },
    ],
  }));
  const panelStyle = useAnimatedStyle(() => ({ opacity: up.value * (1 - away.value) }));
  const nameStyle = useAnimatedStyle(() => ({ opacity: name.value }));
  const lineStyle = useAnimatedStyle(() => ({ opacity: lineIn.value }));
  // DougBot's stage has no sky (`dusk` stays in the props for the callers).
  void dusk;
  const lineText = line ? t(`mobile.splash.${line}`) : "";

  return (
    <Animated.View
      style={[StyleSheet.absoluteFill, { backgroundColor: c.bg }, overlay]}
      pointerEvents={leaving ? "none" : "auto"}
      onLayout={onLayout}
      // One element for screen readers, except while it waits on the person: then its buttons are reachable.
      accessible={!asking}
      accessibilityLabel={lineText ? `${product}. ${lineText}` : product}
      accessibilityLiveRegion="polite"
    >
      <Animated.View
        style={[styles.mark, { left: width / 2 - BOX / 2, top: height / 2 - BOX / 2 }, mark]}
        pointerEvents="none"
      >
        <View style={styles.agent}>
          <View style={[styles.logo, { width: SPLASH_LOGO, height: SPLASH_LOGO, borderRadius: SPLASH_LOGO * 0.28 }]}>
            <SvgXml xml={doug} width={SPLASH_LOGO} height={SPLASH_LOGO} />
          </View>
        </View>
        {fontsReady ? (
          <Animated.View style={[styles.name, reduced ? styles.still : nameStyle]}>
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
      {waiting ? (
        <Animated.View
          style={[styles.panel, { paddingBottom: insets.bottom + 24 }, panelStyle]}
          pointerEvents={asking ? "auto" : "none"}
        >
          <View onLayout={(e) => setPanelTop(height - insets.bottom - 24 - e.nativeEvent.layout.height)}>
            {waiting}
          </View>
        </Animated.View>
      ) : null}
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  mark: { position: "absolute", width: BOX, height: BOX },
  agent: { width: BOX, height: BOX, alignItems: "center", justifyContent: "center" },
  logo: { overflow: "hidden" },
  // Under the body (the canvas has room around it), centered on the agent.
  name: { position: "absolute", top: PAD + LOGO + 18, left: BOX / 2 - 160, width: 320, alignItems: "center" },
  word: { fontFamily: DB_FONTES.titulo500, fontWeight: "500", fontSize: 30, lineHeight: 38, letterSpacing: -1.05 },
  doug: { fontFamily: DB_FONTES.titulo800, fontWeight: "800" },
  line: { position: "absolute", top: PAD + LOGO + 64, left: BOX / 2 - 160, width: 320, alignItems: "center" },
  center: { textAlign: "center" },
  panel: { position: "absolute", left: 0, right: 0, bottom: 0, paddingHorizontal: 24 },
  still: { opacity: 1 },
});
