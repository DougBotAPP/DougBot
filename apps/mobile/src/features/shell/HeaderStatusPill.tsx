import { Canvas } from "@shopify/react-native-skia";
import { LinearGradient } from "expo-linear-gradient";
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text as RNText, StyleSheet, View } from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  type SharedValue,
  useAnimatedReaction,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withRepeat,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { SvgXml } from "react-native-svg";
import { scheduleOnRN } from "react-native-worklets";
import { DB_FONTES } from "@/brand/tokens";
import { useAppActive } from "@/lib/useAppActive";
import { useRealtime } from "@/providers/realtime";
import { useReducedMotion, useTheme } from "@/ui";
import { scopeSvgIds } from "@/ui/DougLogo";
import { specularGlassBox } from "@/ui/glass-look";
import { type DougDrive, DougEyes, useDougEyes } from "@/ui/motion/DougFace";
import { eyeInk, headArt } from "@/ui/motion/doug-art";
import { useStillMotion } from "@/ui/motion/still";
import { PAGE_X } from "@/ui/rhythm";
import { useSimpleMode } from "@/ui/simple-mode";
import { CHROME_MAX_SCALE } from "@/ui/type-scale";
import {
  formatReconnectElapsed,
  headerStatusWords,
  RECONNECT_BANNER_BOTTOM_GAP,
  RECONNECT_BANNER_COLORS,
  RECONNECT_BANNER_HEIGHT,
  RECONNECT_BANNER_RADIUS,
  RECONNECT_BANNER_TOP_GAP,
  RECONNECT_DOUG_LOOP_MS,
  RECONNECT_DOUG_SIZE,
  RECONNECT_ENTER_SPRING,
  RECONNECT_EXIT_MS,
  RECONNECT_GRACE_MS,
  RECONNECT_SHIMMER_MS,
  reconnectBannerTransform,
  reconnectDougPose,
  reconnectRoom,
  reconnectShimmerOffset,
  shouldShowReconnectPill,
} from "./header-status";

/** The seconds already gone when the banner shows. */
const AWAY_AT_FIRST = Math.round(RECONNECT_GRACE_MS / 1000);
const EASE_EXIT = Easing.in(Easing.cubic);
const SHIMMER_START = { x: 0, y: 0.5 } as const;
const SHIMMER_END = { x: 1, y: 0.5 } as const;

/**
 * Animated lime-green drop-down banner revealed beneath the header once the realtime socket has been away for
 * `RECONNECT_GRACE_MS` (`Reconectando · 0:03`). Stays unmounted while connected so idle screens pay zero Skia/Reanimated
 * cost. `room`: how far down it asks the page to go (`useReconnectRoom`), so it never covers what is under it.
 */
export function HeaderStatusPill({ paused = false, room }: { paused?: boolean; room: SharedValue<number> }) {
  const { status } = useRealtime();
  // Open once, or refused once: from there a new try is a reconnect.
  const known = useRef(false);
  if (status === "open" || status === "reconnecting") known.current = true;
  const away = shouldShowReconnectPill(status, known.current);
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (!away) {
      setLate(false);
      return;
    }
    const timer = setTimeout(() => setLate(true), RECONNECT_GRACE_MS);
    return () => clearTimeout(timer);
  }, [away]);
  const visible = away && late;

  const [rendered, setRendered] = useState(visible);
  useEffect(() => {
    if (visible) setRendered(true);
  }, [visible]);

  const handleHidden = useCallback(() => setRendered(false), []);

  if (!visible && !rendered) return null;
  return <ReconnectBanner visible={visible} paused={paused} onHidden={handleHidden} room={room} />;
}

/** The room the banner asks for and the style of the page that gives it: a transform on the UI thread, no layout. */
export function useReconnectRoom() {
  const room = useSharedValue(0);
  const style = useAnimatedStyle(() => ({ transform: [{ translateY: room.value }] }));
  return { room, style };
}

function ReconnectBanner({
  visible,
  paused,
  onHidden,
  room,
}: {
  visible: boolean;
  paused: boolean;
  onHidden: () => void;
  room: SharedValue<number>;
}) {
  const { i18n } = useTranslation();
  const simple = useSimpleMode();
  const { scheme, colors } = useTheme();
  const appActive = useAppActive();
  const reduced = useReducedMotion();
  const still = useStillMotion(paused || !appActive);
  const w = headerStatusWords(i18n.language);
  const palette = RECONNECT_BANNER_COLORS[scheme === "dark" ? "dark" : "light"];

  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const onHiddenRef = useRef(onHidden);
  onHiddenRef.current = onHidden;
  const finishExit = useCallback(() => {
    if (!visibleRef.current) onHiddenRef.current();
  }, []);

  const reveal = useSharedValue(reduced && visible ? 1 : 0);
  useEffect(() => {
    cancelAnimation(reveal);
    if (visible) {
      reveal.value = reduced ? 1 : withSpring(1, RECONNECT_ENTER_SPRING);
    } else if (reduced) {
      reveal.value = 0;
      finishExit();
    } else {
      reveal.value = withTiming(0, { duration: RECONNECT_EXIT_MS, easing: EASE_EXIT }, (done) => {
        if (done) scheduleOnRN(finishExit);
      });
    }
    return () => cancelAnimation(reveal);
  }, [visible, reduced, reveal, finishExit]);

  useAnimatedReaction(
    () => reconnectRoom(reveal.value),
    (points) => {
      room.value = points;
    },
  );
  // Gone for any reason (its tab, a failure), it leaves the page in its place.
  useEffect(
    () => () => {
      room.value = 0;
    },
    [room],
  );

  const bannerRevealStyle = useAnimatedStyle(() => {
    const frame = reconnectBannerTransform(reveal.value);
    return {
      opacity: frame.opacity,
      transform: [{ translateY: frame.translateY }, { scale: frame.scale }],
    };
  });

  const [bannerWidth, setBannerWidth] = useState(0);
  const shimmer = useSharedValue(0);
  useEffect(() => {
    if (!visible || still || bannerWidth <= 0) {
      cancelAnimation(shimmer);
      shimmer.value = 0;
      return;
    }
    shimmer.value = 0;
    shimmer.value = withRepeat(
      withTiming(1, { duration: RECONNECT_SHIMMER_MS, easing: Easing.inOut(Easing.ease) }),
      -1,
    );
    return () => cancelAnimation(shimmer);
  }, [visible, still, bannerWidth, shimmer]);

  const shimmerBandWidth = bannerWidth > 0 ? reconnectShimmerOffset(0, bannerWidth).bandWidth : 0;
  const shimmerStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: reconnectShimmerOffset(shimmer.value, bannerWidth).translateX }],
  }));

  const dougPhase = useSharedValue(0);
  useEffect(() => {
    if (!visible || still) {
      cancelAnimation(dougPhase);
      dougPhase.value = 0;
      return;
    }
    dougPhase.value = 0;
    dougPhase.value = withRepeat(withTiming(1, { duration: RECONNECT_DOUG_LOOP_MS, easing: Easing.linear }), -1);
    return () => cancelAnimation(dougPhase);
  }, [visible, still, dougPhase]);

  const pose = useDerivedValue(() => reconnectDougPose(dougPhase.value, still));
  const lookX = useDerivedValue(() => pose.value.lookX);
  const lookY = useDerivedValue(() => pose.value.lookY);
  const blink = useDerivedValue(() => pose.value.blink);
  const drive: DougDrive = useMemo(() => ({ lookX, lookY, blink }), [lookX, lookY, blink]);
  const eyes = useDougEyes({
    art: "head",
    size: RECONNECT_DOUG_SIZE,
    face: "idle",
    alive: false,
    seed: 11,
    drive,
  });

  const dougBodyStyle = useAnimatedStyle(() => ({
    transform: [
      { translateY: pose.value.translateY },
      { rotate: `${pose.value.rotateDeg}deg` },
      { scaleX: pose.value.scaleX },
      { scaleY: pose.value.scaleY },
    ],
  }));

  const scope = useId().replace(/[^a-zA-Z0-9]/g, "");
  const headXml = useMemo(() => scopeSvgIds(headArt(false), `${scope}rh`), [scope]);
  const dougEyeInk = eyeInk("head", false);

  return (
    <View pointerEvents="none" style={styles.host}>
      <Animated.View
        pointerEvents="none"
        onLayout={(e) => {
          const next = e.nativeEvent.layout.width;
          if (Number.isFinite(next) && next > 0 && Math.abs(next - bannerWidth) > 0.5) {
            setBannerWidth(next);
          }
        }}
        style={[
          styles.banner,
          specularGlassBox(scheme, "green", RECONNECT_BANNER_RADIUS, simple),
          !simple && { backgroundColor: palette.bg },
          bannerRevealStyle,
        ]}
      >
        {!simple && !still && shimmerBandWidth > 0 ? (
          <Animated.View pointerEvents="none" style={[styles.shimmer, { width: shimmerBandWidth }, shimmerStyle]}>
            <LinearGradient
              colors={palette.shimmer}
              start={SHIMMER_START}
              end={SHIMMER_END}
              style={StyleSheet.absoluteFill}
            />
          </Animated.View>
        ) : null}
        <View
          style={styles.dougBox}
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          pointerEvents="none"
        >
          <Animated.View style={[StyleSheet.absoluteFill, dougBodyStyle]}>
            <View style={StyleSheet.absoluteFill} shouldRasterizeIOS renderToHardwareTextureAndroid>
              <SvgXml xml={headXml} width={RECONNECT_DOUG_SIZE} height={RECONNECT_DOUG_SIZE} />
            </View>
            <Canvas style={StyleSheet.absoluteFill}>
              <DougEyes eyes={eyes} ink={dougEyeInk} />
            </Canvas>
          </Animated.View>
        </View>
        <ElapsedLabel
          visible={visible}
          appActive={appActive}
          label={w.reconnecting}
          color={simple ? colors.greenInk : palette.ink}
        />
      </Animated.View>
    </View>
  );
}

/** Isolated 1s timer leaf so ticking elapsed time never re-renders the Skia/SVG banner above it. */
const ElapsedLabel = memo(function ElapsedLabel({
  visible,
  appActive,
  label,
  color,
}: {
  visible: boolean;
  appActive: boolean;
  label: string;
  color: string;
}) {
  const [elapsed, setElapsed] = useState(AWAY_AT_FIRST);
  useEffect(() => {
    if (!visible) return;
    setElapsed(AWAY_AT_FIRST);
    if (!appActive) return;
    const timer = setInterval(() => setElapsed((s) => s + 1), 1000);
    return () => clearInterval(timer);
  }, [visible, appActive]);
  return (
    <RNText
      numberOfLines={1}
      maxFontSizeMultiplier={CHROME_MAX_SCALE}
      accessibilityRole="text"
      accessibilityLiveRegion="polite"
      style={[styles.label, { color }]}
    >
      {`${label} · ${formatReconnectElapsed(elapsed)}`}
    </RNText>
  );
});

const styles = StyleSheet.create({
  host: {
    // The page's own edges, the card's under it.
    paddingHorizontal: PAGE_X,
    paddingTop: RECONNECT_BANNER_TOP_GAP,
    paddingBottom: RECONNECT_BANNER_BOTTOM_GAP,
  },
  banner: {
    width: "100%",
    height: RECONNECT_BANNER_HEIGHT,
    paddingHorizontal: 14,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    overflow: "hidden",
  },
  shimmer: {
    position: "absolute",
    top: 0,
    bottom: 0,
    left: 0,
  },
  dougBox: {
    width: RECONNECT_DOUG_SIZE,
    height: RECONNECT_DOUG_SIZE,
  },
  label: {
    fontFamily: DB_FONTES.texto700,
    fontSize: 12.5,
    lineHeight: 16,
    letterSpacing: -0.1,
    fontVariant: ["tabular-nums"],
    flexShrink: 1,
  },
});
