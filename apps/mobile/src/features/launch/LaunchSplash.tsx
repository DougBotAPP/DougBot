import { useClientLook } from "@dougbot/client";
import { productName } from "@dougbot/client/lib/client-custom";
import { LinearGradient } from "expo-linear-gradient";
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
import { TAB_LOGO, TOP_GAP, TOP_ROW, tabHeaderHeight } from "@/features/shell/TabScreen";
import { Text } from "@/ui";
import { DougFace } from "@/ui/motion/DougFace";
import { PAGE_X } from "@/ui/rhythm";
import { useReducedMotion, useTheme } from "@/ui/theme";
import { SectionErrorBoundary } from "../shared/SectionErrorBoundary";
import { CURTAIN, curtainFrame } from "./curtain";
import { type LaunchPhase, launchWords } from "./launch-words";
import { LAUNCH, waitLine } from "./logic";

/** The header's logo the curtain glides toward (`TabTop`'s `TAB_LOGO` at the page's side, centered in `TOP_ROW`). */
const HEADER_LOGO = TAB_LOGO;
const SPLASH_HEAD = 88;

const CURTAIN_FILL = {
  darkLime: ["#D9FF7A", "#B8FA32", "#8CE606"] as const,
  lightLime: ["#E6FFAA", "#C8FA56", "#A4E816"] as const,
  darkWait: ["#141615", "#0B0D0B", "#070807"] as const,
  lightWait: ["#F4F6F2", "#EEF0EC", "#E5E8E2"] as const,
};

export interface LaunchSplashProps {
  /** The session and the organization are known: it may leave once minimum curtain timing finishes. */
  ready: boolean;
  /** The brand fonts are in (the name waits for them). */
  fontsReady: boolean;
  /** Its first frame is up: the native launch image can go. */
  onShown: () => void;
  /** It is gone. */
  onDone: () => void;
  /** Shown at the bottom when waiting on the person (e.g. unreachable server actions). */
  waiting?: ReactNode;
  /** Doug's eyes closed while retrying/idle on server-down state. */
  eyesClosed?: boolean;
  /** Kept for callers. */
  dusk?: boolean;
  /** Signed in on a tab screen: Doug glides toward the header mark when there is no Update Hero. */
  toHeader?: boolean;
  /** Current loading stage label while connecting. */
  phase?: LaunchPhase;
  /** Whether Conversas opens with an Update Hero card at top (curtain morphs onto its height). */
  hasUpdateHero?: boolean;
}

/**
 * Vidro Lima Curtain Morph entrance: starts full-screen with alive blinking Doug and progressive status
 * ("Carregando seus servidores" -> "Conectando ao servidor"), then retracts upward with rounded bottom corners
 * into the Update Hero or glides cleanly into the top header. Reduced motion uses a quiet cross-fade.
 */
export function LaunchSplash({
  ready,
  fontsReady,
  onShown,
  onDone,
  waiting,
  eyesClosed,
  toHeader = false,
  phase = "servers",
  hasUpdateHero = false,
}: LaunchSplashProps) {
  const { t, i18n } = useTranslation();
  const { colors: c, scheme } = useTheme();
  const reduced = useReducedMotion();
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const product = productName(useClientLook(), "DougBot");
  const network = useNetworkState();
  const offline = network.isConnected === false || network.isInternetReachable === false;
  const words = launchWords(i18n.language);

  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), LAUNCH.lineAfter * 1000);
    return () => clearTimeout(timer);
  }, []);

  const [leaving, setLeaving] = useState(false);
  useEffect(() => {
    if (ready) setLeaving(true);
  }, [ready]);

  const asking = Boolean(waiting) && !leaving;
  const lateLine = leaving || asking ? null : waitLine(late, offline);
  const statusText = lateLine
    ? t(`mobile.splash.${lateLine}`)
    : !leaving && !asking
      ? phase === "connecting"
        ? words.connecting
        : words.servers
      : "";

  const headerLogoY = insets.top + TOP_GAP + (TOP_ROW - HEADER_LOGO) / 2;
  const heroTargetH = Math.min(height, tabHeaderHeight(insets.top) + 216);
  const logoCenterX = width / 2;
  const logoCenterY = height / 2 - 22;
  const targetCenterX = PAGE_X + HEADER_LOGO / 2;
  const targetCenterY = headerLogoY + HEADER_LOGO / 2;
  const glideToHeader = toHeader && !hasUpdateHero;
  const logoDx = glideToHeader ? targetCenterX - logoCenterX : 0;
  const logoDy = glideToHeader ? targetCenterY - logoCenterY : 0;
  const logoScaleEnd = glideToHeader ? HEADER_LOGO / SPLASH_HEAD : 1;
  const raise = height * (0.5 - LAUNCH.waitingAgent);

  const clock = useSharedValue(0);
  const leave = useSharedValue(false);
  const exitAt = useSharedValue(-1);
  const sent = useSharedValue(false);
  const up = useSharedValue(0);
  const lineIn = useSharedValue(1);

  useEffect(() => {
    leave.value = leaving;
  }, [leaving, leave]);

  useEffect(() => {
    lineIn.value = withTiming(statusText ? 1 : 0, { duration: reduced ? 0 : 220 });
  }, [statusText, lineIn, reduced]);

  useEffect(() => {
    if (leaving) return;
    up.value = withTiming(asking ? 1 : 0, {
      duration: reduced ? 0 : 420,
      easing: Easing.inOut(Easing.cubic),
    });
  }, [asking, leaving, reduced, up]);

  const doneRef = useRef(onDone);
  doneRef.current = onDone;
  const finish = useCallback(() => doneRef.current(), []);

  useFrameCallback((f) => {
    const dt = f.timeSincePreviousFrame;
    clock.value += typeof dt === "number" && Number.isFinite(dt) && dt > 0 ? dt : 16;
    if (leave.value && exitAt.value < 0 && (reduced || clock.value >= CURTAIN.minMs)) {
      exitAt.value = clock.value;
    }
  });

  const frame = useDerivedValue(() =>
    curtainFrame(clock.value, exitAt.value, height, heroTargetH, logoDx, logoDy, logoScaleEnd, hasUpdateHero, reduced),
  );

  useAnimatedReaction(
    () => frame.value.done,
    (over) => {
      if (!over || sent.value) return;
      sent.value = true;
      scheduleOnRN(finish);
    },
  );

  const curtainStyle = useAnimatedStyle(() => ({
    height: frame.value.curtainHeight,
    borderBottomLeftRadius: frame.value.bottomRadius,
    borderBottomRightRadius: frame.value.bottomRadius,
    opacity: frame.value.curtainOpacity,
  }));

  const brandStackStyle = useAnimatedStyle(() => ({
    opacity: frame.value.contentOpacity,
    transform: [{ translateY: -raise * up.value }],
  }));

  const logoGlideStyle = useAnimatedStyle(() => ({
    transform: [
      { translateX: frame.value.logoTranslateX },
      { translateY: frame.value.logoTranslateY },
      { scale: frame.value.logoScale },
    ],
  }));

  const statusStyle = useAnimatedStyle(() => ({
    opacity: lineIn.value * frame.value.contentOpacity,
  }));

  const panelStyle = useAnimatedStyle(() => ({
    opacity: up.value * frame.value.curtainOpacity,
  }));

  const shownOnce = useRef(false);
  const onLayout = () => {
    if (shownOnce.current) return;
    shownOnce.current = true;
    requestAnimationFrame(onShown);
  };

  const gradientColors = asking
    ? scheme === "dark"
      ? CURTAIN_FILL.darkWait
      : CURTAIN_FILL.lightWait
    : scheme === "dark"
      ? CURTAIN_FILL.darkLime
      : CURTAIN_FILL.lightLime;

  const sleepyFace = Boolean(offline || eyesClosed) && !leaving;
  const wordColor = asking ? c.ink : "#0A0A0A";
  const statusColor = asking ? c.muted : "#214200";

  return (
    <View
      style={StyleSheet.absoluteFill}
      pointerEvents={leaving ? "none" : "auto"}
      onLayout={onLayout}
      accessible={!asking}
      accessibilityLabel={statusText ? `${product}. ${statusText}` : product}
      accessibilityLiveRegion="polite"
    >
      <Animated.View style={[styles.curtain, curtainStyle]} pointerEvents="none">
        <LinearGradient
          colors={gradientColors}
          locations={[0, 0.52, 1]}
          start={{ x: 0.15, y: 0 }}
          end={{ x: 0.85, y: 1 }}
          style={StyleSheet.absoluteFill}
        />
        <View
          style={[
            styles.specularRim,
            { backgroundColor: asking ? "rgba(255, 255, 255, 0.1)" : "rgba(255, 255, 255, 0.55)" },
          ]}
        />
        <Animated.View style={[styles.centerWrap, brandStackStyle]}>
          <Animated.View style={[styles.headWrap, logoGlideStyle]}>
            <SectionErrorBoundary component="DougWalkStage" silent>
              <DougFace art="head" size={SPLASH_HEAD} alive={!reduced} face={sleepyFace ? "sleeping" : "idle"} />
            </SectionErrorBoundary>
          </Animated.View>
          {fontsReady ? (
            <RNText allowFontScaling={false} style={[styles.word, { color: wordColor }]}>
              <RNText allowFontScaling={false} style={styles.doug}>
                Doug
              </RNText>
              Bot
            </RNText>
          ) : null}
          <Animated.View style={[styles.lineWrap, statusStyle]}>
            <Text variant="callout" style={[styles.statusLine, { color: statusColor }]}>
              {statusText}
            </Text>
          </Animated.View>
        </Animated.View>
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
  curtain: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    overflow: "hidden",
    justifyContent: "center",
    alignItems: "center",
  },
  specularRim: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    height: 1.5,
  },
  centerWrap: {
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 24,
  },
  headWrap: {
    marginBottom: 14,
  },
  word: {
    fontFamily: DB_FONTES.titulo500,
    fontWeight: "500",
    fontSize: 32,
    lineHeight: 38,
    letterSpacing: -1.1,
  },
  doug: {
    fontFamily: DB_FONTES.titulo800,
    fontWeight: "800",
  },
  lineWrap: {
    marginTop: 10,
    minHeight: 22,
    alignItems: "center",
  },
  statusLine: {
    textAlign: "center",
    fontFamily: DB_FONTES.texto500,
    fontWeight: "500",
  },
  panel: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    paddingHorizontal: 24,
  },
});
