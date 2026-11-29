import type { DougFaceName } from "@dougbot/ui/motion/doug-face";
import { useEffect, useId, useLayoutEffect, useSyncExternalStore } from "react";
import { Dimensions, StyleSheet, useWindowDimensions, View } from "react-native";
import Animated, { Easing, FadeIn, FadeOut, makeMutable, useAnimatedStyle, withTiming } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { DougFace } from "../motion/DougFace";
import { Text } from "../Text";
import { useReducedMotion } from "../theme";
import {
  createStageStore,
  LOGO_BIG,
  LOGO_SIDE,
  logoFrame,
  moodFace,
  STAGE_EASE_IN_OUT,
  STAGE_EASE_OUT,
  STAGE_MOVE_MS,
  STAGE_PRIORITY,
  STAGE_RADIUS,
  type StageRequest,
  stageEdge,
  TITLE_RAISE,
} from "./stage-logic";

const MOVE = { duration: STAGE_MOVE_MS, easing: Easing.bezier(...STAGE_EASE_IN_OUT) };
const OUT = Easing.bezier(...STAGE_EASE_OUT);
const FACE_MS = 300;
/** Over the camera his eyes open a little wider as he goes. */
const FRAME_OPEN = 1.2;
/** Looking down at the field being typed in. */
const DOWN_LOOK = 0.8;
/** The status line's distance from the screen's bottom (over the home bar). */
const STATUS_GAP = 32;
/** The logo's corner, the app icon's share (as `DougFace` draws it). */
const LOGO_CORNER = Math.round(LOGO_BIG * 0.28);
/** He is drawn at his largest side and scaled down, so a screen that asks for him big gets him sharp. */
const DRAWN = LOGO_SIDE / LOGO_BIG;
/** The logo's soft lime light, as the launch's glow around the tile, quieter. */
const LOGO_GLOW = "0 0 48px rgba(156, 250, 5, 0.38)";

const store = createStageStore();
const startHeight = Dimensions.get("window").height;

/**
 * The stage's state, one for the whole app: every screen that asks draws the logo from it, so a screen arriving over
 * another shows the logo in the same place and the change is one movement. It starts as the launch leaves it: the
 * logo in the middle of the screen.
 */
const stage = {
  /** The bottom of the room the logo sits in, from the screen's top (a cover: the whole screen). */
  edge: makeMutable(startHeight + STAGE_RADIUS),
  /** How far the screen asking scrolled: the logo goes up with its page. */
  lift: makeMutable(0),
  face: makeMutable<DougFaceName>("idle"),
  open: makeMutable(1),
  lookY: makeMutable(0),
  /** The logo raised over a cover's title (a share of the screen's height). */
  raise: makeMutable(0),
  /** His largest side in a header room: the launch's tile, or `LOGO_BIG` on a screen that asks for him big. */
  max: makeMutable(LOGO_SIDE),
};

/** The logo scrolls with the page that asked for it (`AuthScaffold`'s scroll). */
export function setStageLift(y: number) {
  "worklet";
  stage.lift.value = y;
}

/**
 * A screen has the logo in the middle of the screen now (the one under the launch): the launch's tile stays where it
 * is and hands over to it instead of lifting away. Not after a restart that found the stage elsewhere.
 */
export function stageCovers(): boolean {
  return store.active()?.request.shape.kind === "cover";
}

/**
 * The room the logo takes at the top of a page, as a style for an empty view before the page's content: as tall as the
 * stage's edge at every frame, so the content rides right under the logo as it moves.
 */
export function useStageSpacer() {
  return useAnimatedStyle(() => ({ height: Math.max(0, stage.edge.value) }));
}

/**
 * Ask the stage for a shape, a mood and a caption while this is mounted and `request` isn't null. The one that wins
 * (`createStageStore`) moves the logo; the others wait their turn (a screen under a pushed one). True while this one
 * is the one shown.
 */
export function useStageRequest(request: StageRequest | null, priority: number = STAGE_PRIORITY.screen): boolean {
  const id = useId();
  const active = useSyncExternalStore(store.subscribe, () => store.active()?.id === id);
  useLayoutEffect(() => {
    if (request) store.set(id, priority, request);
    else store.remove(id);
  });
  useLayoutEffect(() => () => store.remove(id), [id]);
  const { height } = useWindowDimensions();
  const reduced = useReducedMotion();
  const shape = request?.shape;
  const target = shape ? stageEdge(shape, height) : null;
  const mood = request?.mood;
  const titled = shape?.kind === "cover" && Boolean(request?.caption?.title);
  const big = shape?.kind === "header" && shape.big === true;
  useEffect(() => {
    if (!active || target === null || !mood) return;
    stage.edge.value = reduced ? target : withTiming(target, MOVE);
    stage.face.value = moodFace(mood);
    const soft = { duration: reduced ? 0 : FACE_MS, easing: OUT };
    stage.open.value = withTiming(mood === "frame" ? FRAME_OPEN : 1, soft);
    stage.lookY.value = withTiming(mood === "down" ? DOWN_LOOK : 0, soft);
    stage.raise.value = reduced ? (titled ? TITLE_RAISE : 0) : withTiming(titled ? TITLE_RAISE : 0, MOVE);
    const max = big ? LOGO_BIG : LOGO_SIDE;
    stage.max.value = reduced ? max : withTiming(max, MOVE);
  }, [active, target, mood, reduced, titled, big]);
  return active;
}

/**
 * The Doug's stage, drawn: his logo (the lime glass tile, the Doug peeking from its corner, his eyes alive) centered in
 * the room the screen leaves it at the top, sized to that room, with a soft lime light, and a cover's caption under
 * it. Nothing else: the screen's own background stays. Every screen that asks draws one (in its own layer, so it works
 * inside overlays too); they all draw the same state. Decoration: out of screen readers' way, captions excepted.
 */
export function StageBlock() {
  const active = useSyncExternalStore(store.subscribe, store.active);
  const request = active?.request ?? null;
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const reduced = useReducedMotion();
  const top = insets.top;
  const face = request ? moodFace(request.mood) : "idle";

  const logoStyle = useAnimatedStyle(() => {
    const frame = logoFrame(stage.edge.value - stage.lift.value, height, top, stage.max.value);
    return {
      opacity: frame.opacity,
      transform: [
        { translateY: frame.center - stage.raise.value * height - LOGO_BIG / 2 },
        { scale: frame.scale * DRAWN },
      ],
    };
  });

  return (
    <View pointerEvents="none" style={StyleSheet.absoluteFill}>
      <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={StyleSheet.absoluteFill}>
        <Animated.View style={[styles.logo, { left: (width - LOGO_BIG) / 2 }, logoStyle]}>
          <View style={styles.glow} />
          <DougFace
            size={LOGO_BIG}
            art="logo"
            face={face}
            drive={{ face: stage.face, open: stage.open, lookY: stage.lookY }}
            seed={3}
          />
        </Animated.View>
      </View>
      {request ? <StageCaptionView request={request} height={height} reduced={reduced} /> : null}
    </View>
  );
}

/**
 * A cover's words: a title and a line under the logo ("estudio.example", "Conferindo o servidor…"), or one status line
 * at the bottom. They come in a moment after the logo lands and leave at once.
 */
function StageCaptionView({ request, height, reduced }: { request: StageRequest; height: number; reduced: boolean }) {
  const insets = useSafeAreaInsets();
  const caption = request.shape.kind === "cover" ? request.caption : undefined;
  if (!caption) return null;
  const enter = reduced
    ? FadeIn.duration(160)
    : FadeIn.duration(300)
        .delay(caption.title ? 420 : 160)
        .easing(OUT);
  const exit = FadeOut.duration(160);
  const side = { left: insets.left + 24, right: insets.right + 24 };
  if (caption.title)
    return (
      <Animated.View
        key={`title-${caption.title}-${caption.text}`}
        entering={enter}
        exiting={exit}
        style={[styles.caption, side, { top: height * (0.5 - TITLE_RAISE) + LOGO_SIDE / 2 + 24 }]}
        accessibilityLiveRegion="polite"
      >
        <Text variant="display" accessibilityRole="header" style={styles.center}>
          {caption.title}
        </Text>
        <Text variant="subhead" tone="muted" style={styles.center}>
          {caption.text}
        </Text>
      </Animated.View>
    );
  return (
    <Animated.View
      key={`status-${caption.text}`}
      entering={enter}
      exiting={exit}
      style={[styles.caption, side, { bottom: insets.bottom + STATUS_GAP }]}
      accessibilityRole="progressbar"
      accessibilityLabel={caption.text}
      accessibilityLiveRegion="polite"
    >
      <Text variant="footnote" tone="muted" numberOfLines={2} style={styles.center}>
        {caption.text}
      </Text>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  logo: { position: "absolute", top: 0, width: LOGO_BIG, height: LOGO_BIG },
  glow: {
    ...StyleSheet.absoluteFill,
    borderRadius: LOGO_CORNER,
    borderCurve: "continuous",
    boxShadow: LOGO_GLOW,
  },
  caption: { position: "absolute", alignItems: "center", gap: 8 },
  center: { textAlign: "center" },
});
