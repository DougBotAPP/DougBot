import { useMediaOverview } from "@dougbot/client";
import {
  ditherPass,
  dougPlace,
  GEN_GROUND,
  GEN_SWEEP_LINE,
  GEN_TONES,
  genSceneScale,
  paintWaiting,
  passRows,
  pixelWords,
  REVEAL_MS,
  REVEAL_PASSES,
  REVEAL_TOTAL_MS,
  WAVE_HEIGHT,
  WAVE_MS,
  WAVE_WIDTH,
  waitProgress,
  waveEyes,
  wavePixels,
  wavePose,
  waveSize,
} from "@dougbot/ui/gen-reveal";
import { useViewability } from "@legendapp/list/react-native";
import {
  AlphaType,
  Canvas,
  ColorType,
  createPicture,
  FilterMode,
  MipmapMode,
  Picture,
  type SkImage,
  Skia,
  Image as SkiaImage,
} from "@shopify/react-native-skia";
import { Image } from "expo-image";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
} from "react-native";
import Animated, { Easing, ReduceMotion, useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { useLoop } from "@/agent/loop";
import { Icon, IconButton, Text } from "@/ui";
import { useAppInFront, useLightMotion } from "@/ui/motion/light";
import { router } from "@/ui/navigation";
import { openNewMedia } from "../media-gen/nav";
import { ModelLogo } from "../media-gen/parts";
import { useColors, useOrgId } from "../shared/hooks";
import { aspectRatio, genCardWidth } from "./gen-card-logic";
import { encodeFileList } from "./logic";
import { pictureCopy } from "./source";

/** How it was made, as the file's generation or the running one says it. */
export interface GenFacts {
  model: string;
  quality?: string | null;
  aspect?: string | null;
  seconds?: number | null;
  credits: number;
}

/** One picture or video of the card, as the web's `GenCard` takes it. */
export interface GenSlide {
  key: string;
  kind: "image" | "video";
  /** `loading`: not read yet, the ground alone. */
  state: "loading" | "waiting" | "done" | "failed";
  since: number;
  expectedMs: number;
  artifactId?: string | null;
  version?: number;
  facts?: GenFacts | null;
}

const GROUND = GEN_GROUND;
const hidden = { accessibilityElementsHidden: true, importantForAccessibility: "no-hide-descendants" as const };

/**
 * A generated picture or video in its frame, as the web's `GenCard` (docs/adr/doug-0011-media-generation.md, addendum
 * 2026-12-08): the picture on a dark ground, the model's logo and name, how it was made, the price, and "Usar na
 * Mídia". While it is made, waves pass behind the pixel Doug over "GERANDO SUA IMAGEM…"; when it
 * arrives, four dither passes before the photo. Several of one reply are one card, swiped through, with "1 / 4" and
 * dots. All of it is light motion (doug-0147's addendum 2026-12-07): still pictures moved by transforms and opacity on
 * the UI thread, never a frame clock, and nothing moves with Reduce Motion.
 */
export function GenCard({ slides, aspect }: { slides: GenSlide[]; aspect?: string | null }) {
  const c = useColors();
  const [column, setColumn] = useState(0);
  const [index, setIndex] = useState(0);
  const first = slides[0];
  const ratio = aspectRatio(first?.facts?.aspect ?? aspect);
  const width = genCardWidth(column, ratio);
  const height = Math.round(width / ratio);
  if (!first) return null;
  const at = Math.max(0, Math.min(index, slides.length - 1));
  const current = slides[at] ?? first;
  const many = slides.length > 1;
  const onSwipe = (e: NativeSyntheticEvent<NativeScrollEvent>) =>
    setIndex(Math.round(e.nativeEvent.contentOffset.x / Math.max(1, width)));
  const done = slides.flatMap((s) =>
    s.state === "done" && s.kind === "image" && s.artifactId ? [{ id: s.artifactId, version: s.version }] : [],
  );
  return (
    <View onLayout={(e) => setColumn(e.nativeEvent.layout.width)} style={styles.wrap}>
      <View style={[styles.card, { width, backgroundColor: c.raised, borderColor: c.line2 }]}>
        <View style={{ width, height, backgroundColor: GROUND }}>
          <ScrollView
            horizontal
            pagingEnabled
            scrollEnabled={many}
            showsHorizontalScrollIndicator={false}
            onScroll={many ? onSwipe : undefined}
            scrollEventThrottle={100}
            onMomentumScrollEnd={onSwipe}
          >
            {slides.map((s, i) => (
              <View key={s.key} style={{ width, height }}>
                <SlideView slide={s} width={width} height={height} distance={Math.abs(i - at)} set={done} />
              </View>
            ))}
          </ScrollView>
          {many ? (
            <>
              <View style={styles.count} {...hidden}>
                <Text variant="caption" style={styles.countText}>
                  {at + 1} / {slides.length}
                </Text>
              </View>
              <View style={styles.dots} {...hidden}>
                {slides.map((s, i) => (
                  <View key={s.key} style={[styles.dot, i === at && styles.dotOn]} />
                ))}
              </View>
            </>
          ) : null}
        </View>
        {current.facts ? <Foot slides={slides} current={current} /> : null}
      </View>
    </View>
  );
}

function Foot({ slides, current }: { slides: GenSlide[]; current: GenSlide }) {
  const { t, i18n } = useTranslation();
  const c = useColors();
  const orgId = useOrgId();
  const facts = current.facts;
  const models = useMediaOverview(orgId, Boolean(facts)).data?.models;
  if (!facts) return null;
  const label = models?.find((m) => m.id === facts.model)?.label ?? "";
  const many = slides.length > 1;
  const what =
    current.state === "waiting"
      ? t("mediaGen.making")
      : many
        ? t(current.kind === "video" ? "mediaGen.nVideos" : "mediaGen.nImages", { count: slides.length })
        : t(current.kind === "video" ? "mediaGen.video" : "mediaGen.image");
  // A phone's card is narrow: the quality stays in the picture's screen.
  const line = [
    what,
    facts.aspect,
    current.kind === "video" && facts.seconds ? t("mediaGen.secondsValue", { count: facts.seconds }) : null,
  ].filter(Boolean);
  const credits = slides.reduce((sum, s) => sum + (s.facts?.credits ?? 0), 0);
  const words = t("mediaGen.credits", { count: credits, formatted: "\u0000" }).split("\u0000").join(" ").trim();
  const ready = current.state === "done" && current.artifactId;
  return (
    <View style={[styles.foot, { borderTopColor: c.line }]}>
      <View style={[styles.face, { backgroundColor: c.sunken, borderColor: c.line }]} {...hidden}>
        <ModelLogo id={facts.model} label={label} />
      </View>
      <View style={styles.lines}>
        {label ? (
          <Text variant="subhead" style={styles.model}>
            {label}
          </Text>
        ) : null}
        <Text variant="caption" tone="muted">
          {line.join(" · ")}
        </Text>
      </View>
      <View
        style={styles.cost}
        accessible
        accessibilityLabel={t("mediaGen.credits", { count: credits, formatted: credits.toLocaleString(i18n.language) })}
      >
        <Text variant="title" style={styles.costNumber}>
          {credits.toLocaleString(i18n.language)}
        </Text>
        <Text variant="caption" tone="muted">
          {words}
        </Text>
      </View>
      <IconButton
        icon="sparkle"
        small
        label={t("mediaGen.useInMedia")}
        disabled={!ready}
        onPress={() => {
          if (ready && current.artifactId) openNewMedia({ kind: current.kind, ref: current.artifactId });
        }}
      />
    </View>
  );
}

function SlideView({
  slide,
  width,
  height,
  distance,
  set,
}: {
  slide: GenSlide;
  width: number;
  height: number;
  distance: number;
  set: { id: string; version?: number }[];
}) {
  const { t } = useTranslation();
  const light = useLightMotion();
  // Made while on screen: it arrives in passes. One already done is simply there.
  const [arriving, setArriving] = useState(false);
  const was = useRef(slide.state);
  useEffect(() => {
    if (was.current === "waiting" && slide.state === "done" && light) setArriving(true);
    was.current = slide.state;
  }, [slide.state, light]);
  if (slide.state === "loading") return null;
  if (slide.state === "failed")
    return (
      <View style={styles.failed} accessibilityRole="text">
        <Icon name="info" size={16} color={GEN_TONES.words} />
        <Text variant="caption" style={styles.failedText}>
          {t(slide.kind === "video" ? "mediaGen.videoFailed" : "mediaGen.imageFailed")}
        </Text>
      </View>
    );
  if (slide.state === "waiting" || !slide.artifactId) {
    // Keep a still Doug in the neighbouring slide so a slow swipe never reveals a blank card.
    if (distance > 1) return null;
    const props = { slide, width, height };
    return distance === 0 ? <WaitingInView {...props} /> : <Waiting {...props} visible={false} />;
  }
  const id = slide.artifactId;
  const open = () =>
    router.push({
      pathname: slide.kind === "video" ? "/file/[id]" : "/images",
      params:
        slide.kind === "video"
          ? { id }
          : {
              files: encodeFileList(set.length ? set : [{ id, version: slide.version }]),
              at: String(
                Math.max(
                  0,
                  set.findIndex((s) => s.id === id),
                ),
              ),
            },
    } as never);
  return (
    <Photo
      id={id}
      version={slide.version}
      kind={slide.kind}
      width={width}
      height={height}
      onPress={open}
      arriving={arriving && slide.kind === "image"}
      onArrived={() => setArriving(false)}
    />
  );
}

/** The picture (a video's first frame), whole on the ground; a tap opens it. */
function Photo({
  id,
  version,
  kind,
  width,
  height,
  onPress,
  arriving,
  onArrived,
}: {
  id: string;
  version?: number;
  kind: "image" | "video";
  width: number;
  height: number;
  onPress: () => void;
  arriving: boolean;
  onArrived: () => void;
}) {
  const { t } = useTranslation();
  const orgId = useOrgId();
  const source = useMemo(
    () => pictureCopy(orgId, id, kind === "video" ? "poster" : "view", version),
    [orgId, id, kind, version],
  );
  return (
    <View style={{ width, height }}>
      <PressableFill onPress={onPress} label={t(kind === "video" ? "mediaGen.video" : "mediaGen.image")}>
        <Image
          source={source}
          recyclingKey={source.cacheKey}
          contentFit="contain"
          transition={160}
          style={StyleSheet.absoluteFill}
          accessible={false}
        />
        {kind === "video" ? (
          <View style={styles.play} {...hidden}>
            <Icon name="play" size={20} color="#fff" />
          </View>
        ) : null}
      </PressableFill>
      {arriving ? <Arrival source={source} width={width} height={height} onDone={onArrived} /> : null}
    </View>
  );
}

function PressableFill({ onPress, label, children }: { onPress: () => void; label: string; children: ReactNode }) {
  const { t } = useTranslation();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="imagebutton"
      accessibilityLabel={label}
      accessibilityHint={t("mobile.files.openImage")}
      style={StyleSheet.absoluteFill}
    >
      {children}
    </Pressable>
  );
}

// The same small bitmap for both passes and every card, built only when a wait comes on screen.
let sheet: SkImage | null | undefined;
function waveImage() {
  if (sheet === undefined) {
    const info = {
      width: WAVE_WIDTH,
      height: WAVE_HEIGHT,
      colorType: ColorType.RGBA_8888,
      alphaType: AlphaType.Unpremul,
    };
    sheet = Skia.Image.MakeImage(info, Skia.Data.fromBytes(new Uint8Array(wavePixels().buffer)), WAVE_WIDTH * 4);
  }
  return sheet;
}

function waveStyle(phase: number, second: boolean, height: number) {
  "worklet";
  const { angle, offset, stretch, opacity } = wavePose(phase, second);
  return {
    opacity,
    transform: [{ rotate: `${angle}deg` }, { translateY: height * offset }, { scaleY: stretch }],
  };
}

type WaitProps = { slide: GenSlide; width: number; height: number };

/** Only the selected slide subscribes to the chat row. The same row visibility as the chat's stickers. */
function WaitingInView(props: WaitProps) {
  const [visible, setVisible] = useState(true);
  useViewability(({ isViewable }) => setVisible(isViewable), "stickers");
  return <Waiting {...props} visible={visible} />;
}

function Waiting({ slide, width, height, visible }: WaitProps & { visible: boolean }) {
  const { t } = useTranslation();
  const label = t(slide.kind === "video" ? "mediaGen.makingVideo" : "mediaGen.makingImage");
  const phase = useLoop(WAVE_MS, visible);
  const size = waveSize(width, height);
  const first = useAnimatedStyle(() => waveStyle(phase.value, false, size.height));
  const second = useAnimatedStyle(() => waveStyle(phase.value, true, size.height));
  const words = useMemo(() => pixelWords(label), [label]);
  const { still, eye, wordsY } = useMemo(() => {
    const unit = genSceneScale(width, height);
    const { eyes: eye, wordsY } = dougPlace(width, height, unit);
    const still = createPicture(
      (canvas) => {
        const paint = Skia.Paint();
        // Shade the centre behind the words once, with soft concentric ovals.
        paint.setColor(Skia.Color("rgba(16,19,22,0.085)"));
        for (let i = 0; i < 32; i++) {
          const f = i / 32;
          canvas.drawOval(Skia.XYWHRect((width * f) / 2, (height * f) / 2, width * (1 - f), height * (1 - f)), paint);
        }
        const colors = {
          head: Skia.Color(GEN_TONES.head),
          halo: Skia.Color(GEN_TONES.halo),
          lime: Skia.Color(GEN_TONES.lime),
          words: Skia.Color(GEN_TONES.words),
        };
        paintWaiting(
          (tone, x, y, w, h) => {
            paint.setColor(colors[tone]);
            canvas.drawRect(Skia.XYWHRect(x, y, w, h), paint);
          },
          { width, height, unit, words },
        );
      },
      { width, height },
    );
    return { still, eye, wordsY };
  }, [width, height, words]);
  const cell = eye.cell;
  const gaze = useAnimatedStyle(() => {
    const { x, open } = waveEyes(phase.value);
    return { transform: [{ translateX: cell * x }, { scaleY: open }] };
  });
  const image = visible ? waveImage() : null;
  const box = {
    ...size,
    position: "absolute" as const,
    left: (width - size.width) / 2,
    top: (height - size.height) / 2,
  };
  return (
    <View
      style={[styles.wait, { width, height }]}
      accessible={visible}
      accessibilityRole="progressbar"
      accessibilityLabel={label}
    >
      <View style={StyleSheet.absoluteFill} {...hidden}>
        {image
          ? [first, second].map((style, i) => (
              <Animated.View key={i === 0 ? "rise" : "fall"} style={[box, style]}>
                <Canvas style={size}>
                  <SkiaImage image={image} x={0} y={0} width={size.width} height={size.height} fit="fill" />
                </Canvas>
              </Animated.View>
            ))
          : null}
        <Canvas style={{ width, height }}>
          <Picture picture={still} />
        </Canvas>
        <Animated.View
          style={[
            styles.eyes,
            {
              left: eye.left,
              top: eye.top,
              width: 8 * cell,
              height: 4 * cell,
              borderLeftWidth: 2 * cell,
              borderRightWidth: 2 * cell,
            },
            gaze,
          ]}
        />
        {words ? null : (
          <Text variant="caption" style={[styles.words, { top: wordsY }]}>
            {label}
          </Text>
        )}
        {visible && slide.state === "waiting" ? <Bar since={slide.since} expectedMs={slide.expectedMs} /> : null}
      </View>
    </View>
  );
}

/** The thin bar advances every two seconds while the app is in front. */
function Bar({ since, expectedMs }: { since: number; expectedMs: number }) {
  const active = useAppInFront();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 2000);
    return () => clearInterval(timer);
  }, [active]);
  const p = waitProgress(now - since, expectedMs);
  return (
    <View style={styles.bar} {...hidden}>
      <View style={[styles.barFill, { width: `${Math.round(p * 1000) / 10}%` }]} />
    </View>
  );
}

const easeInOut = (x: number) => {
  "worklet";
  return x < 0.5 ? 2 * x * x : 1 - (-2 * x + 2) ** 2 / 2;
};

/** How far layer `n` (1 to 3 the passes after the first, 4 the photo) has swept down at `ms`, 0 to 1. */
const sweepOf = (ms: number, n: number) => {
  "worklet";
  if (ms < REVEAL_MS.open) return 0;
  const beat = REVEAL_MS.sweep + REVEAL_MS.hold;
  const k = (ms - REVEAL_MS.open) / beat;
  const from = Math.floor(k);
  if (from > n - 1) return 1;
  if (from < n - 1) return 0;
  return easeInOut(Math.min(1, ((k - from) * beat) / REVEAL_MS.sweep));
};

/** The picture's passes: read from its bytes, sampled to each pass's cells and dithered, as the web's. */
async function passImages(source: { uri: string; headers?: Record<string, string> }, w: number, h: number) {
  const res = await fetch(source.uri, { headers: source.headers });
  if (!res.ok) return null;
  const photo = Skia.Image.MakeImageFromEncoded(Skia.Data.fromBytes(new Uint8Array(await res.arrayBuffer())));
  if (!photo) return null;
  const out: SkImage[] = [];
  let ok = false;
  try {
    for (const p of REVEAL_PASSES) {
      const rows = passRows(p.cols, w, h);
      const surface = Skia.Surface.Make(p.cols, rows);
      if (!surface) return null;
      const info = { width: p.cols, height: rows, colorType: ColorType.RGBA_8888, alphaType: AlphaType.Unpremul };
      let snapshot: SkImage | null = null;
      let pixels: Float32Array | Uint8Array | null = null;
      try {
        const canvas = surface.getCanvas();
        canvas.clear(Skia.Color(GROUND));
        const s = Math.min(p.cols / photo.width(), rows / photo.height());
        const dw = photo.width() * s;
        const dh = photo.height() * s;
        canvas.drawImageRect(
          photo,
          Skia.XYWHRect(0, 0, photo.width(), photo.height()),
          Skia.XYWHRect((p.cols - dw) / 2, (rows - dh) / 2, dw, dh),
          Skia.Paint(),
        );
        surface.flush();
        snapshot = surface.makeImageSnapshot();
        pixels = snapshot.readPixels(0, 0, info);
      } finally {
        snapshot?.dispose();
        surface.dispose();
      }
      if (!pixels) return null;
      const dithered = ditherPass(pixels, p.cols, rows, p.kind);
      const image = Skia.Image.MakeImage(
        { ...info, alphaType: AlphaType.Opaque },
        Skia.Data.fromBytes(new Uint8Array(dithered.buffer)),
        p.cols * 4,
      );
      if (!image) return null;
      out.push(image);
    }
    ok = true;
    return out;
  } finally {
    photo.dispose();
    if (!ok) {
      for (const img of out) img.dispose();
    }
  }
}

const NEAREST = { filter: FilterMode.Nearest, mipmap: MipmapMode.None } as const;

/**
 * The arrival over the photo: the passes stacked on the ground, the first coming in, each next one sweeping down, and
 * the photo under them uncovered last, from the top. Anything that fails leaves the photo as it is.
 */
function Arrival({
  source,
  width,
  height,
  onDone,
}: {
  source: { uri: string; headers?: Record<string, string> };
  width: number;
  height: number;
  onDone: () => void;
}) {
  const [passes, setPasses] = useState<SkImage[] | null>(null);
  const ms = useSharedValue(0);
  const finish = useRef(onDone);
  finish.current = onDone;
  useEffect(() => {
    let gone = false;
    let owned: SkImage[] | null = null;
    const disposeAll = (list: SkImage[] | null) => {
      if (!list) return;
      for (const img of list) img.dispose();
    };
    const done = () => finish.current();
    passImages(source, width, height)
      .then((list) => {
        if (gone) {
          disposeAll(list);
          return;
        }
        if (!list) return finish.current();
        owned = list;
        setPasses(list);
        ms.value = withTiming(
          REVEAL_TOTAL_MS,
          { duration: REVEAL_TOTAL_MS, easing: Easing.linear, reduceMotion: ReduceMotion.Never },
          (ended) => {
            if (ended) scheduleOnRN(done);
          },
        );
      })
      .catch(() => {
        if (!gone) finish.current();
      });
    return () => {
      gone = true;
      disposeAll(owned);
      owned = null;
    };
  }, [source, width, height, ms]);
  // The ground and the passes, uncovered from the top as the photo sweeps in last.
  const cover = useAnimatedStyle(() => ({ transform: [{ translateY: sweepOf(ms.value, 4) * height }] }));
  const coverInner = useAnimatedStyle(() => ({ transform: [{ translateY: -sweepOf(ms.value, 4) * height }] }));
  const firstIn = useAnimatedStyle(() => ({ opacity: Math.min(1, ms.value / REVEAL_MS.open) }));
  // Each pass after the first shows down to its edge: its clip moved up by what is still hidden, its picture back down.
  const outer1 = useAnimatedStyle(() => ({ transform: [{ translateY: (sweepOf(ms.value, 1) - 1) * height }] }));
  const inner1 = useAnimatedStyle(() => ({ transform: [{ translateY: (1 - sweepOf(ms.value, 1)) * height }] }));
  const outer2 = useAnimatedStyle(() => ({ transform: [{ translateY: (sweepOf(ms.value, 2) - 1) * height }] }));
  const inner2 = useAnimatedStyle(() => ({ transform: [{ translateY: (1 - sweepOf(ms.value, 2)) * height }] }));
  const outer3 = useAnimatedStyle(() => ({ transform: [{ translateY: (sweepOf(ms.value, 3) - 1) * height }] }));
  const inner3 = useAnimatedStyle(() => ({ transform: [{ translateY: (1 - sweepOf(ms.value, 3)) * height }] }));
  const sweeps = [
    { outer: outer1, inner: inner1 },
    { outer: outer2, inner: inner2 },
    { outer: outer3, inner: inner3 },
  ];
  const line = useAnimatedStyle(() => {
    let y = 0;
    let moving = false;
    for (let n = 1; n <= 4; n++) {
      const e = sweepOf(ms.value, n);
      if (e > 0 && e < 1) {
        y = e * height;
        moving = true;
      }
    }
    return { opacity: moving ? 1 : 0, transform: [{ translateY: y - 1 }] };
  });
  const layer = (image: SkImage | undefined) =>
    image ? (
      <Canvas style={{ width, height }}>
        <SkiaImage image={image} x={0} y={0} width={width} height={height} fit="fill" sampling={NEAREST} />
      </Canvas>
    ) : null;
  return (
    <View style={[StyleSheet.absoluteFill, styles.clip]} pointerEvents="none" {...hidden}>
      <Animated.View style={[StyleSheet.absoluteFill, styles.clip, cover]}>
        <Animated.View style={[{ width, height, backgroundColor: GROUND }, coverInner]}>
          {passes ? (
            <>
              <Animated.View style={[StyleSheet.absoluteFill, firstIn]}>{layer(passes[0])}</Animated.View>
              {sweeps.map((s, i) => (
                <Animated.View key={REVEAL_PASSES[i + 1]?.kind} style={[StyleSheet.absoluteFill, styles.clip, s.outer]}>
                  <Animated.View style={s.inner}>{layer(passes[i + 1])}</Animated.View>
                </Animated.View>
              ))}
            </>
          ) : null}
        </Animated.View>
      </Animated.View>
      <Animated.View style={[styles.line, line]} />
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { alignSelf: "stretch" },
  wait: { overflow: "hidden", backgroundColor: "#101316" },
  eyes: { position: "absolute", borderColor: "#fff" },
  card: { borderRadius: 16, overflow: "hidden", borderWidth: StyleSheet.hairlineWidth },
  clip: { overflow: "hidden" },
  count: {
    position: "absolute",
    top: 12,
    right: 12,
    height: 24,
    paddingHorizontal: 8,
    borderRadius: 12,
    justifyContent: "center",
    backgroundColor: "rgba(14,16,18,0.55)",
  },
  countText: { color: "#fff", fontWeight: "600", fontVariant: ["tabular-nums"] },
  dots: {
    position: "absolute",
    bottom: 12,
    alignSelf: "center",
    flexDirection: "row",
    gap: 8,
    padding: 8,
    borderRadius: 999,
    backgroundColor: "rgba(14,16,18,0.45)",
  },
  dot: { width: 6, height: 6, borderRadius: 3, backgroundColor: "rgba(255,255,255,0.45)" },
  dotOn: { width: 16, backgroundColor: "#fff" },
  bar: { position: "absolute", left: 0, right: 0, bottom: 0, height: 2 },
  barFill: { height: 2, backgroundColor: GEN_TONES.words },
  foot: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    padding: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  face: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: StyleSheet.hairlineWidth,
  },
  lines: { flex: 1, minWidth: 0 },
  model: { fontWeight: "600" },
  cost: { alignItems: "flex-end" },
  costNumber: { fontVariant: ["tabular-nums"] },
  failed: { flex: 1, alignItems: "center", justifyContent: "center", gap: 8, padding: 16 },
  failedText: { color: GEN_TONES.words, textAlign: "center" },
  words: { position: "absolute", left: 16, right: 16, textAlign: "center", color: GEN_TONES.words },
  play: {
    position: "absolute",
    alignSelf: "center",
    top: "50%",
    marginTop: -20,
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(14,16,18,0.55)",
  },
  line: { position: "absolute", left: 0, right: 0, top: 0, height: 2, backgroundColor: GEN_SWEEP_LINE },
});
