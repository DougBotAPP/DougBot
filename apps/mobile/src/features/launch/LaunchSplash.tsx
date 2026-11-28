import { useClientLook } from "@dougbot/client";
import { productName } from "@dougbot/client/lib/client-custom";
import type { DougFaceName } from "@dougbot/ui/motion/doug-face";
import { LAUNCH_MOTION, launchFrame, type TileBox } from "@dougbot/ui/motion/launch";
import { BlurMask, Canvas, RoundedRect } from "@shopify/react-native-skia";
import { useNetworkState } from "expo-network";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text as RNText, StyleSheet, useWindowDimensions } from "react-native";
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
import { TOP_ROW } from "@/features/shell/TabScreen";
import { Text } from "@/ui";
import { DougFace } from "@/ui/motion/DougFace";
import { PAGE_X } from "@/ui/rhythm";
import { STAGE_BODY, STAGE_GRADIENT, stageCovers } from "@/ui/stage/DougStage";
import { STAGE_EASE_IN_OUT, STAGE_RADIUS } from "@/ui/stage/stage-logic";
import { useReducedMotion, useTheme } from "@/ui/theme";
import { LAUNCH, LOGO, waitLine } from "./logic";

/** The header's small logo the tile lands on (`TabTop`: 28 at the page's side, centered in its `TOP_ROW`). */
const HEADER_LOGO = 28;

export interface LaunchSplashProps {
  /** The session and the organization are known: it may leave (at once: nothing waits for the intro). */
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
 * Opening the app (docs/adr/doug-0060-animations.md). It starts exactly on the native launch image: the green glass
 * tile, empty and small. The tile pops up on a spring with a soft lime glow; then the Doug rises into it until his
 * head fills it, peeking (the official logo), blinks and settles. As soon as the app is ready (never waiting for any of
 * that) the tile flies into the header's small logo while the stage under it fades into the home, his eyes smiling on
 * the way. Ready by the intro's end, the whole of it is 0.9 s; ready at once, only the 0.36 s flight. One clock on the
 * UI thread (`launchFrame`), stopped while he only idles. Slow: one line says it's connecting; no network: one line
 * says so. Waiting on the person (`waiting`: a server that doesn't answer) the logo goes up and closes its eyes, the
 * panel comes in at the bottom. Reduced motion: still; the Doug fades into the tile, a short fade out.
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
  const [introDone, setIntroDone] = useState(reduced);
  useEffect(() => {
    const why = setTimeout(() => setLate(true), LAUNCH.lineAfter * 1000);
    const intro = setTimeout(() => setIntroDone(true), LAUNCH_MOTION.intro);
    return () => {
      clearTimeout(why);
      clearTimeout(intro);
    };
  }, []);
  // Once it starts leaving it goes, whatever happens next.
  const [leaving, setLeaving] = useState(false);
  // Opening on the Doug's stage (signed out: the sign-in's screens): the tile opens into the lime block that covers
  // the screen, which then rises into place (docs/adr/doug-0060-animations.md, addendum 2026-11-28).
  const [blooming, setBlooming] = useState(false);
  useEffect(() => {
    if (!ready) return;
    setLeaving(true);
    if (!toHeader && !reduced && stageCovers()) setBlooming(true);
  }, [ready, toHeader, reduced]);
  const asking = Boolean(waiting) && !leaving;
  const line = leaving || asking ? null : waitLine(late, offline);

  const from: TileBox = { x: width / 2 - LOGO / 2, y: height / 2 - LOGO / 2, size: LOGO };
  const to: TileBox | null = toHeader
    ? { x: PAGE_X, y: insets.top + (TOP_ROW - HEADER_LOGO) / 2, size: HEADER_LOGO }
    : null;
  const raise = height * (0.5 - LAUNCH.waitingAgent);

  // The clock: runs through the intro and the flight, stopped while he only idles (his own blinks then).
  const clock = useSharedValue(0);
  const leave = useSharedValue(false);
  const exitAt = useSharedValue(-1);
  const sent = useSharedValue(false);
  const sleepy = useSharedValue(false);
  const bloom = useSharedValue(0);
  const bloomOn = useSharedValue(false);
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
  useEffect(() => {
    if (!blooming) return;
    bloomOn.value = true;
    bloom.value = withTiming(1, { duration: BLOOM_MS, easing: Easing.bezier(...STAGE_EASE_IN_OUT) }, (over) => {
      if (over) scheduleOnRN(finish);
    });
  }, [blooming, bloom, bloomOn, finish]);
  useFrameCallback((f) => {
    clock.value += f.timeSincePreviousFrame ?? 16;
    if (leave.value && exitAt.value < 0) exitAt.value = clock.value;
  }, !introDone || leaving);

  const fx = from.x;
  const fy = from.y;
  const fs = from.size;
  const tx = to?.x ?? 0;
  const ty = to?.y ?? 0;
  const ts = to?.size ?? 0;
  const hasTo = to !== null;
  const frame = useDerivedValue(() => {
    const start = { x: fx, y: fy - raise * up.value, size: fs };
    const f = launchFrame(
      clock.value,
      exitAt.value < 0 ? null : exitAt.value,
      start,
      hasTo ? { x: tx, y: ty, size: ts } : null,
      reduced,
    );
    return f;
  });
  useAnimatedReaction(
    () => frame.value.done,
    (over) => {
      if (!over || sent.value || bloomOn.value) return;
      sent.value = true;
      scheduleOnRN(finish);
    },
  );
  const face = useDerivedValue<DougFaceName>(() => (sleepy.value ? "sleeping" : frame.value.face));
  const head = useDerivedValue(() => frame.value.head);
  const headOpacity = useDerivedValue(() => frame.value.headOpacity);
  const glow = useAnimatedStyle(() => ({
    opacity: frame.value.glow,
    transform: [{ scale: frame.value.glowScale }],
  }));
  const blink = useDerivedValue(() => frame.value.blink);
  const open = useDerivedValue(() => frame.value.open);
  const lookY = useDerivedValue(() => frame.value.lookY);

  const stage = useAnimatedStyle(() => ({ opacity: bloomOn.value ? 1 : frame.value.stage }));
  // The tile's lime opening to the whole screen (its bottom corners the block's), then the splash fading off the block
  // under it, so his eyes there come in as it goes.
  const bloomStyle = useAnimatedStyle(() => {
    // The tile grows evenly about its middle (a square opening, never a stretched box) until it covers the screen
    // and the block's place below it, its corners going from the tile's to the block's.
    const b = bloom.value;
    const cx = fx + LOGO / 2;
    const cy = fy + LOGO / 2;
    const full = 2 * Math.max(cx, width - cx, cy, height + STAGE_RADIUS - cy);
    const side = LOGO + (full - LOGO) * b;
    const r = LOGO * 0.28;
    return {
      opacity: bloomOn.value ? 1 : 0,
      left: cx - side / 2,
      top: cy - side / 2,
      width: side,
      height: side,
      borderRadius: r + (STAGE_RADIUS - r) * b,
    };
  });
  const whole = useAnimatedStyle(() => ({ opacity: 1 - Math.min(1, Math.max(0, (bloom.value - 0.78) / 0.22)) }));
  // Scaled about its middle by the transform: moved by half the change so the box lands where the frame says.
  const tile = useAnimatedStyle(() => {
    const f = frame.value;
    const grow = (fs * f.scale - fs) / 2;
    return {
      opacity: f.tileOpacity,
      transform: [{ translateX: f.x - fx + grow }, { translateY: f.y - fy + grow }, { scale: f.scale }],
    };
  });
  const words = useAnimatedStyle(() => ({ transform: [{ translateY: -raise * up.value }] }));
  const nameStyle = useAnimatedStyle(() => ({ opacity: frame.value.name }));
  const lineStyle = useAnimatedStyle(() => ({ opacity: lineIn.value * frame.value.name }));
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
    <Animated.View
      style={[StyleSheet.absoluteFill, whole]}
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
      <Animated.View
        style={[styles.tile, { left: from.x, top: from.y, width: LOGO, height: LOGO }, tile]}
        pointerEvents="none"
      >
        {/* The tile's soft lime glow as it pops: drawn once, moved by opacity and scale only. */}
        <Animated.View style={[styles.glow, glow]} pointerEvents="none">
          <TileGlow size={LOGO} />
        </Animated.View>
        <DougFace
          size={LOGO}
          art="logo"
          alive={introDone && !leaving}
          drive={{ face, head, headOpacity, blink, open, lookY }}
        />
      </Animated.View>
      <Animated.View
        style={[
          styles.bloom,
          { backgroundColor: STAGE_BODY, experimental_backgroundImage: STAGE_GRADIENT },
          bloomStyle,
        ]}
        pointerEvents="none"
      />
      {waiting ? (
        <Animated.View
          style={[styles.panel, { paddingBottom: insets.bottom + 24 }, panelStyle]}
          pointerEvents={asking ? "auto" : "none"}
        >
          {waiting}
        </Animated.View>
      ) : null}
    </Animated.View>
  );
}

/** The tile opening into the stage: a little shorter than the stage's own move, which follows it. */
const BLOOM_MS = 460;

/** How far the glow reaches past the tile, and how soft it is. */
const GLOW_REACH = 28;
const GLOW_BLUR = 16;

/** A rounded tile of lime light, blurred: the glow behind the tile (Skia, static). */
function TileGlow({ size }: { size: number }) {
  const side = size + GLOW_REACH * 2;
  return (
    <Canvas style={{ width: side, height: side }}>
      <RoundedRect
        x={GLOW_REACH}
        y={GLOW_REACH}
        width={size}
        height={size}
        r={Math.round(size * 0.28)}
        color="rgba(156, 250, 5, 0.55)"
      >
        <BlurMask blur={GLOW_BLUR} style="normal" />
      </RoundedRect>
    </Canvas>
  );
}

const styles = StyleSheet.create({
  tile: { position: "absolute" },
  bloom: { position: "absolute", overflow: "hidden" },
  glow: { position: "absolute", left: -GLOW_REACH, top: -GLOW_REACH },
  words: { position: "absolute", left: 0, right: 0, alignItems: "center" },
  word: { fontFamily: DB_FONTES.titulo500, fontWeight: "500", fontSize: 30, lineHeight: 38, letterSpacing: -1.05 },
  doug: { fontFamily: DB_FONTES.titulo800, fontWeight: "800" },
  line: { marginTop: 8, width: 320, alignItems: "center" },
  center: { textAlign: "center" },
  panel: { position: "absolute", left: 0, right: 0, bottom: 0, paddingHorizontal: 24 },
});
