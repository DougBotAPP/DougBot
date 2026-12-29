import { memo, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Platform, StyleSheet, View } from "react-native";
import { GestureDetector, type PanGestureConfig, usePanGesture } from "react-native-gesture-handler";
import Animated, { type SharedValue, useAnimatedStyle, useSharedValue } from "react-native-reanimated";
import { Glass, PressScale, Text, useTheme } from "@/ui";
import type { WBox } from "./camera";
import { type CropRect, clampCrop, MIN_CROP } from "./logic";

/** A corner's handle: what shows, and the finger's reach around it. */
const HANDLE = 14;
const REACH = 44;
const BORDER = 2;
const DIM_STYLE = { backgroundColor: "rgba(0, 0, 0, 0.45)" } as const;

type Edge = "l" | "t" | "r" | "b";

/**
 * Cropping a picture on the canvas (ADR 0196 §2): the picture as it shows (`box`, on screen), the part to keep framed
 * by four corner handles inside it (a drag in the frame moves it), the rest dimmed; Apply keeps that part (as fractions
 * of what shows, `onApply`), Cancel leaves the picture as it was. The frame and dim masks follow the finger on the UI
 * thread via GPU-only transforms (zero Yoga layout recalculation per frame); the picture changes once, on Apply. It
 * covers the canvas meanwhile, so nothing else moves.
 */
export const CropOverlay = memo(function CropOverlay({
  box,
  onApply,
  onCancel,
}: {
  box: WBox;
  onApply: (part: CropRect) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const { colors: c, shadows } = useTheme();
  const l = useSharedValue(box.x);
  const top = useSharedValue(box.y);
  const r = useSharedValue(box.x + box.w);
  const b = useSharedValue(box.y + box.h);
  const edges = useMemo(() => ({ l, t: top, r, b }), [l, top, r, b]);
  const apply = () =>
    onApply(
      clampCrop({
        x: (l.value - box.x) / box.w,
        y: (top.value - box.y) / box.h,
        w: (r.value - l.value) / box.w,
        h: (b.value - top.value) / box.h,
      }),
    );
  // The dimmed rest: above, below, and either side of the frame — GPU-only transforms (`transformOrigin: "left top"`).
  const above = useAnimatedStyle(() => ({
    transform: [{ scaleY: Math.max(0, top.value) }],
  }));
  const below = useAnimatedStyle(() => ({
    transform: [{ translateY: b.value }],
  }));
  const left = useAnimatedStyle(() => ({
    transform: [
      { translateY: top.value },
      { scaleX: Math.max(0, l.value) },
      { scaleY: Math.max(0, b.value - top.value) },
    ],
  }));
  const right = useAnimatedStyle(() => ({
    transform: [{ translateX: r.value }, { translateY: top.value }, { scaleY: Math.max(0, b.value - top.value) }],
  }));
  // Crisp 2px border lines drawn with GPU transforms so edge thickness never stretches with scale.
  const topEdge = useAnimatedStyle(() => ({
    transform: [{ translateX: l.value }, { translateY: top.value }, { scaleX: Math.max(0, r.value - l.value) }],
  }));
  const bottomEdge = useAnimatedStyle(() => ({
    transform: [{ translateX: l.value }, { translateY: b.value - BORDER }, { scaleX: Math.max(0, r.value - l.value) }],
  }));
  const leftEdge = useAnimatedStyle(() => ({
    transform: [{ translateX: l.value }, { translateY: top.value }, { scaleY: Math.max(0, b.value - top.value) }],
  }));
  const rightEdge = useAnimatedStyle(() => ({
    transform: [
      { translateX: r.value - BORDER },
      { translateY: top.value },
      { scaleY: Math.max(0, b.value - top.value) },
    ],
  }));
  return (
    <View style={[StyleSheet.absoluteFill, styles.clip]}>
      <Animated.View pointerEvents="none" style={[styles.dimTop, DIM_STYLE, above]} />
      <Animated.View pointerEvents="none" style={[styles.dimBottom, DIM_STYLE, below]} />
      <Animated.View pointerEvents="none" style={[styles.dimSide, DIM_STYLE, left]} />
      <Animated.View pointerEvents="none" style={[styles.dimRight, DIM_STYLE, right]} />
      <MoveFrame l={l} t={top} r={r} b={b} box={box} />
      <Animated.View pointerEvents="none" style={[styles.edgeH, topEdge]} />
      <Animated.View pointerEvents="none" style={[styles.edgeH, bottomEdge]} />
      <Animated.View pointerEvents="none" style={[styles.edgeV, leftEdge]} />
      <Animated.View pointerEvents="none" style={[styles.edgeV, rightEdge]} />
      <Corner x="l" y="t" edges={edges} box={box} />
      <Corner x="r" y="t" edges={edges} box={box} />
      <Corner x="l" y="b" edges={edges} box={box} />
      <Corner x="r" y="b" edges={edges} box={box} />
      <View style={styles.barAt} pointerEvents="box-none">
        <View style={Platform.OS === "android" ? { borderRadius: 16, boxShadow: shadows.e2 } : undefined}>
          <Glass liquid interactive={false} intensity={70} style={[styles.bar, { borderColor: c.line2 }]}>
            <Text variant="subhead" style={styles.title} numberOfLines={1}>
              {t("live.canvas.crop.label")}
            </Text>
            <PressScale
              haptic={false}
              onPress={onCancel}
              accessibilityRole="button"
              style={styles.button}
              contentStyle={styles.buttonIn}
            >
              <Text variant="subhead" tone="muted">
                {t("live.canvas.crop.cancel")}
              </Text>
            </PressScale>
            <PressScale
              haptic={false}
              onPress={apply}
              accessibilityRole="button"
              style={[styles.button, { backgroundColor: c.ink }]}
              contentStyle={styles.buttonIn}
            >
              <Text variant="subhead" style={[styles.strong, { color: c.bg }]}>
                {t("live.canvas.crop.apply")}
              </Text>
            </PressScale>
          </Glass>
        </View>
      </View>
    </View>
  );
});

/** The frame: a drag inside it moves it whole within the picture, positioned via GPU transforms only. */
const MoveFrame = memo(function MoveFrame({
  l,
  t,
  r,
  b,
  box,
}: {
  l: SharedValue<number>;
  t: SharedValue<number>;
  r: SharedValue<number>;
  b: SharedValue<number>;
  box: WBox;
}) {
  const from = useSharedValue({ l: 0, t: 0, r: 0, b: 0 });
  const bw = Math.max(1, box.w);
  const bh = Math.max(1, box.h);
  const boxX = box.x;
  const boxY = box.y;
  const boxW = box.w;
  const boxH = box.h;
  const style = useAnimatedStyle(() => ({
    transform: [
      { translateX: l.value },
      { translateY: t.value },
      { scaleX: Math.max(0, r.value - l.value) / bw },
      { scaleY: Math.max(0, b.value - t.value) / bh },
    ],
  }));
  const panConfig = useMemo<PanGestureConfig>(
    () => ({
      minDistance: 2,
      onBegin: () => {
        "worklet";
        from.value = { l: l.value, t: t.value, r: r.value, b: b.value };
      },
      onUpdate: (e) => {
        "worklet";
        const f = from.value;
        const dx = Math.min(Math.max(e.translationX, boxX - f.l), boxX + boxW - f.r);
        const dy = Math.min(Math.max(e.translationY, boxY - f.t), boxY + boxH - f.b);
        l.value = f.l + dx;
        r.value = f.r + dx;
        t.value = f.t + dy;
        b.value = f.b + dy;
      },
    }),
    [l, t, r, b, from, boxX, boxY, boxW, boxH],
  );
  const pan = usePanGesture(panConfig);
  return (
    <GestureDetector gesture={pan}>
      <Animated.View style={[styles.frameHit, { width: bw, height: bh }, style]} />
    </GestureDetector>
  );
});

/** A corner's handle: it moves its two edges, never past the picture's or closer than `MIN_CROP` to the others. */
const Corner = memo(function Corner({
  x,
  y,
  edges,
  box,
}: {
  x: Extract<Edge, "l" | "r">;
  y: Extract<Edge, "t" | "b">;
  edges: Record<Edge, SharedValue<number>>;
  box: WBox;
}) {
  const from = useSharedValue({ x: 0, y: 0 });
  const boxX = box.x;
  const boxY = box.y;
  const boxW = box.w;
  const boxH = box.h;
  const panConfig = useMemo<PanGestureConfig>(
    () => ({
      minDistance: 0,
      onBegin: () => {
        "worklet";
        from.value = { x: edges[x].value, y: edges[y].value };
      },
      onUpdate: (e) => {
        "worklet";
        const nx = from.value.x + e.translationX;
        const ny = from.value.y + e.translationY;
        edges[x].value =
          x === "l"
            ? Math.min(Math.max(nx, boxX), edges.r.value - MIN_CROP)
            : Math.max(Math.min(nx, boxX + boxW), edges.l.value + MIN_CROP);
        edges[y].value =
          y === "t"
            ? Math.min(Math.max(ny, boxY), edges.b.value - MIN_CROP)
            : Math.max(Math.min(ny, boxY + boxH), edges.t.value + MIN_CROP);
      },
    }),
    [x, y, edges, from, boxX, boxY, boxW, boxH],
  );
  const pan = usePanGesture(panConfig);
  const at = useAnimatedStyle(() => ({
    transform: [{ translateX: edges[x].value - REACH / 2 }, { translateY: edges[y].value - REACH / 2 }],
  }));
  return (
    <GestureDetector gesture={pan}>
      <Animated.View style={[styles.reach, at]}>
        <View style={styles.handle} />
      </Animated.View>
    </GestureDetector>
  );
});

const styles = StyleSheet.create({
  clip: { overflow: "hidden" },
  dimTop: { position: "absolute", left: 0, right: 0, top: 0, height: 1, transformOrigin: "left top" },
  dimBottom: { position: "absolute", left: 0, right: 0, top: 0, bottom: 0 },
  dimSide: { position: "absolute", left: 0, top: 0, width: 1, height: 1, transformOrigin: "left top" },
  dimRight: { position: "absolute", left: 0, right: 0, top: 0, height: 1, transformOrigin: "left top" },
  frameHit: { position: "absolute", left: 0, top: 0, transformOrigin: "left top" },
  edgeH: {
    position: "absolute",
    left: 0,
    top: 0,
    width: 1,
    height: BORDER,
    backgroundColor: "#ffffff",
    transformOrigin: "left top",
  },
  edgeV: {
    position: "absolute",
    left: 0,
    top: 0,
    width: BORDER,
    height: 1,
    backgroundColor: "#ffffff",
    transformOrigin: "left top",
  },
  reach: {
    position: "absolute",
    left: 0,
    top: 0,
    width: REACH,
    height: REACH,
    alignItems: "center",
    justifyContent: "center",
  },
  handle: {
    width: HANDLE,
    height: HANDLE,
    borderRadius: 4,
    backgroundColor: "#ffffff",
    boxShadow: "0px 1px 3px rgba(0, 0, 0, 0.35)",
  },
  barAt: { position: "absolute", top: 12, left: 12, right: 12, alignItems: "flex-start" },
  bar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    minHeight: 48,
    padding: 4,
    paddingLeft: 12,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  title: { fontWeight: "600", marginRight: 4, flexShrink: 1 },
  button: { minHeight: 40, minWidth: 44, borderRadius: 12 },
  buttonIn: { justifyContent: "center", alignItems: "center", paddingHorizontal: 12 },
  strong: { fontWeight: "600" },
});
