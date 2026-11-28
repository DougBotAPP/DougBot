import type { DougFaceName } from "@dougbot/ui/motion/doug-face";
import { EYE_Y } from "@dougbot/ui/motion/doug-face";
import { Canvas, Group, Path, Skia } from "@shopify/react-native-skia";
import { StatusBar } from "expo-status-bar";
import { useEffect, useId, useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import { Dimensions, StyleSheet, useWindowDimensions, View } from "react-native";
import Animated, {
  Easing,
  FadeIn,
  FadeOut,
  makeMutable,
  useAnimatedStyle,
  withDelay,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { VERDE_BOTAO } from "../../brand/tokens";
import { useDougEyes } from "../motion/DougFace";
import { Text } from "../Text";
import { useReducedMotion } from "../theme";
import {
  createStageStore,
  EYES_HEIGHT,
  EYES_WIDTH,
  eyesFrame,
  moodFace,
  STAGE_EASE_IN_OUT,
  STAGE_EASE_OUT,
  STAGE_MOVE_MS,
  STAGE_PRIORITY,
  STAGE_RADIUS,
  type StageRequest,
  stageEdge,
} from "./stage-logic";

/** The block's lime, its light at the top left, and the eyes' ink on it (the logo's own). */
const BODY = VERDE_BOTAO.colors[1];
const LIGHT = VERDE_BOTAO.colors[0];
const INK = "#0A0A0A";
const GRADIENT = `radial-gradient(120% 70% at 18% 0%, ${LIGHT} 0%, ${BODY} 58%)`;

const MOVE = { duration: STAGE_MOVE_MS, easing: Easing.bezier(...STAGE_EASE_IN_OUT) };
const OUT = Easing.bezier(...STAGE_EASE_OUT);
/** The camera's veil: the block fades off it a moment after it covered the screen, so the eyes are seen opening. */
const VEIL = { duration: 360, easing: OUT };
const CLEAR_DELAY_MS = 300;
const FACE_MS = 300;
/** The eyes over the camera: wide open, as the lab's frame. */
const FRAME_OPEN = 1.35;
/** Looking down at the form under him. */
const DOWN_LOOK = 0.8;
/** The status line's distance from the screen's bottom (over the home bar). */
const STATUS_GAP = 32;
/**
 * The Doug's pills at the eyes' full size: the two of them (their columns `EYE_X` and 11 wide each) as wide as the
 * box, so 37.6 of the drawer's units across 220 points.
 */
const EYES_K = EYES_WIDTH / 37.6;
const EYES_MID_X = (46.6 + 73.2) / 2;

const store = createStageStore();
const startHeight = Dimensions.get("window").height;

/**
 * The stage's state, one for the whole app: every block on screen draws it, so a screen arriving over another shows the
 * same block in the same place and the change of shape is one movement. It starts covering the screen, as the launch
 * leaves it.
 */
const stage = {
  /** The block's bottom edge, from the screen's top. */
  edge: makeMutable(startHeight + STAGE_RADIUS),
  /** How far the screen asking scrolled: the block goes up with its page. */
  lift: makeMutable(0),
  /** 1 shown, 0 faded off the camera. */
  veil: makeMutable(1),
  face: makeMutable<DougFaceName>("idle"),
  open: makeMutable(1),
  lookY: makeMutable(0),
  /** The eyes raised over a cover's title (a share of the screen's height). */
  raise: makeMutable(0),
};
/** How far the eyes go up to leave a cover's title its room under them. */
const TITLE_RAISE = 0.08;

/** The block scrolls with the page that asked for it (`AuthScaffold`'s scroll). */
export function setStageLift(y: number) {
  "worklet";
  stage.lift.value = y;
}

/**
 * A screen has the stage covering the screen now (the one under the launch): the launch opens into it instead of
 * fading. Not after a restart that found the stage already in place (a change of server).
 */
export function stageCovers(): boolean {
  return store.active()?.request.shape.kind === "cover";
}

/** The block's lime and its light, for what opens into it (the launch's tile). */
export const STAGE_BODY = BODY;
export const STAGE_GRADIENT = GRADIENT;

/**
 * The room the block takes at the top of a page, as a style for an empty view before the page's content: as tall as
 * the block's edge at every frame, so the content rides right under the block as it moves (up from the bottom as the
 * launch's cover rises, down and up between steps).
 */
export function useStageSpacer() {
  return useAnimatedStyle(() => ({ height: Math.max(0, stage.edge.value) }));
}

/**
 * Ask the stage for a shape, a mood and a caption while this is mounted and `request` isn't null. The one that wins
 * (`createStageStore`) moves the block; the others wait their turn (a screen under a pushed one). True while this one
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
  const clear = shape?.kind === "clear";
  const mood = request?.mood;
  const titled = shape?.kind === "cover" && Boolean(request?.caption?.title);
  useEffect(() => {
    if (!active || target === null || !mood) return;
    stage.edge.value = reduced ? target : withTiming(target, MOVE);
    stage.veil.value = clear
      ? reduced
        ? 0
        : withDelay(CLEAR_DELAY_MS, withTiming(0, VEIL))
      : withTiming(1, { ...VEIL, duration: reduced ? 0 : VEIL.duration });
    stage.face.value = moodFace(mood);
    const soft = { duration: reduced ? 0 : FACE_MS, easing: OUT };
    stage.open.value = withTiming(mood === "frame" ? FRAME_OPEN : 1, soft);
    stage.lookY.value = withTiming(mood === "down" ? DOWN_LOOK : 0, soft);
    stage.raise.value = reduced ? (titled ? TITLE_RAISE : 0) : withTiming(titled ? TITLE_RAISE : 0, MOVE);
  }, [active, target, clear, mood, reduced, titled]);
  return active;
}

/**
 * The Doug's stage, drawn: the lime block from the top of the screen to its edge (the corners round at the bottom,
 * its light pinned to the screen's top whatever its height), his eyes centered in what shows of it and sized to it,
 * and a cover's caption. Every screen that asks draws one (in its own layer, so it works inside overlays and sheets
 * too); they all draw the same state. Decoration: out of screen readers' way, captions excepted.
 */
export function StageBlock() {
  const active = useSyncExternalStore(store.subscribe, store.active);
  const request = active?.request ?? null;
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const reduced = useReducedMotion();
  const span = height + STAGE_RADIUS;
  const top = insets.top;
  const face = request ? moodFace(request.mood) : "idle";

  const blockStyle = useAnimatedStyle(() => ({
    opacity: stage.veil.value,
    transform: [{ translateY: stage.edge.value - stage.lift.value - span }],
  }));
  const glowStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: span - (stage.edge.value - stage.lift.value) }],
  }));
  const eyesStyle = useAnimatedStyle(() => {
    const frame = eyesFrame(stage.edge.value - stage.lift.value, height, top);
    return {
      opacity: frame.opacity * stage.veil.value,
      transform: [{ translateY: frame.center - stage.raise.value * height - EYES_HEIGHT / 2 }, { scale: frame.scale }],
    };
  });

  return (
    <View pointerEvents="none" style={StyleSheet.absoluteFill}>
      {/* Dark words on the lime under the status bar; light over the camera. */}
      {request ? <StatusBar style={request.shape.kind === "clear" ? "light" : "dark"} /> : null}
      <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={StyleSheet.absoluteFill}>
        <Animated.View style={[styles.block, { height: span }, blockStyle]}>
          <View style={[styles.clip, { backgroundColor: BODY }]}>
            <Animated.View style={[styles.glow, { height, experimental_backgroundImage: GRADIENT }, glowStyle]} />
          </View>
        </Animated.View>
        <Animated.View style={[styles.eyes, { left: (width - EYES_WIDTH) / 2 }, eyesStyle]}>
          <StageEyes face={face} />
        </Animated.View>
      </View>
      {request ? <StageCaptionView request={request} height={height} reduced={reduced} /> : null}
    </View>
  );
}

/** His eyes on the block: the face's own pills and smiles (`useDougEyes`), blinking on their own, in the logo's ink. */
function StageEyes({ face }: { face: DougFaceName }) {
  const eyes = useDougEyes({
    art: "head",
    size: EYES_WIDTH,
    face,
    alive: true,
    seed: 3,
    drive: { face: stage.face, open: stage.open, lookY: stage.lookY },
  });
  const matrix = useMemo(
    () =>
      Skia.Matrix()
        .translate(EYES_WIDTH / 2, EYES_HEIGHT / 2)
        .scale(EYES_K, EYES_K)
        .translate(-EYES_MID_X, -EYE_Y),
    [],
  );
  return (
    <Canvas style={StyleSheet.absoluteFill}>
      <Group matrix={matrix}>
        <Group transform={eyes.leftSquash}>
          <Path path={eyes.leftPath} style="stroke" strokeWidth={eyes.leftWidth} strokeCap="round" color={INK} />
        </Group>
        <Group transform={eyes.rightSquash}>
          <Path path={eyes.rightPath} style="stroke" strokeWidth={eyes.rightWidth} strokeCap="round" color={INK} />
        </Group>
      </Group>
    </Canvas>
  );
}

/**
 * A cover's words: a title and a line under the eyes ("Conectado"), or one status line at the bottom ("Entrando…").
 * They come in a moment after the block lands and leave at once.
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
        style={[styles.caption, side, { top: height * 0.585 }]}
        accessibilityLiveRegion="polite"
      >
        <Text variant="title" accessibilityRole="header" style={[styles.center, { color: INK }]}>
          {caption.title}
        </Text>
        <Text variant="subhead" style={[styles.center, { color: INK, opacity: 0.66 }]}>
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
      <Text variant="footnote" numberOfLines={2} style={[styles.center, { color: INK }]}>
        {caption.text}
      </Text>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  block: { position: "absolute", left: 0, right: 0, top: 0 },
  clip: {
    flex: 1,
    overflow: "hidden",
    borderBottomLeftRadius: STAGE_RADIUS,
    borderBottomRightRadius: STAGE_RADIUS,
    borderCurve: "continuous",
  },
  glow: { position: "absolute", left: 0, right: 0, top: 0 },
  eyes: { position: "absolute", top: 0, width: EYES_WIDTH, height: EYES_HEIGHT },
  caption: { position: "absolute", alignItems: "center", gap: 8 },
  center: { textAlign: "center" },
});
