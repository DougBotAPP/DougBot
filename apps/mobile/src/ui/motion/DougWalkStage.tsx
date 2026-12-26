import { eyeShape, eyeStroke } from "@dougbot/ui/motion/doug-face";
import type { WalkFrame } from "@dougbot/ui/motion/doug-walk";
import {
  BlurMask,
  Canvas,
  Group,
  Oval,
  Path,
  RoundedRect,
  rrect,
  type SkImage,
  Skia,
  Image as SkiaImage,
  usePathValue,
} from "@shopify/react-native-skia";
import { useMemo } from "react";
import { PixelRatio, StyleSheet } from "react-native";
import { type SharedValue, useDerivedValue } from "react-native-reanimated";
import { headArt, logoGround } from "./doug-art";
import { EYES_IN_MATRIX, walkAllMatrix, walkPoseMatrix, walkTileMatrix, ZERO_MATRIX } from "./walk-matrix";

/**
 * The Doug walking into his tile on the phone (docs/adr/doug-0060-animations.md, addendum 2026-11-29): the frames of
 * `@dougbot/ui/motion/doug-walk` (worklets) drawn by one Skia canvas on the UI thread, the same frames the web's
 * `DougStage` draws. The tile is the square `tile` (points); everything is drawn in its units, so he walks and jumps
 * around it. Outside the tile he is the green glass head; the part of him over the tile is black (clipped by it). The
 * art is the identity's, rasterized once per size (as `PullDoug`'s head): the logo's ground and his head without eyes,
 * his eyes drawn over it from `doug-face`.
 */

/** The tile's corner, as a share of its side (the app icon's 28%). */
const CORNER = 0.28;

/** One picture of the identity's SVG at `px` pixels, kept per key. */
const pictures = new Map<string, SkImage | null>();
function picture(key: string, svgText: string, px: number): SkImage | null {
  const id = `${key}@${px}`;
  if (pictures.has(id)) return pictures.get(id) ?? null;
  let image: SkImage | null = null;
  let svg: ReturnType<typeof Skia.SVG.MakeFromString> = null;
  let surface: ReturnType<typeof Skia.Surface.Make> = null;
  try {
    // Sized here: any size the drawing already says is dropped first (two of one attribute is no SVG at all).
    const sized = svgText.replace(/^<svg\b[^>]*>/, (tag) =>
      tag.replace(/\s(width|height)="[^"]*"/g, "").replace(/^<svg /, `<svg width="${px}" height="${px}" `),
    );
    svg = Skia.SVG.MakeFromString(sized);
    surface = Skia.Surface.Make(px, px);
    if (svg && surface) {
      surface.getCanvas().drawSvg(svg, px, px);
      surface.flush();
      image = surface.makeImageSnapshot();
    }
  } catch {
    image = null;
  } finally {
    surface?.dispose();
    svg?.dispose();
  }
  pictures.set(id, image);
  return image;
}

export interface StageBox {
  x: number;
  y: number;
  size: number;
}

export function DougWalkStage({
  frame,
  tile,
  raise,
  sleepy,
}: {
  frame: SharedValue<WalkFrame>;
  /** The tile's place and side on screen (points). */
  tile: StageBox;
  /** How far up the whole is moved (points; the launch's waiting panel lifts it). */
  raise?: SharedValue<number>;
  /** His eyes shut whatever the frame says (nothing is happening, the network is gone). */
  sleepy?: SharedValue<boolean>;
}) {
  const T = tile.size;
  const px = Math.round(T * 1.6 * PixelRatio.get());
  const ground = useMemo(() => picture("ground", logoGround(), Math.round(T * PixelRatio.get())), [T]);
  const black = useMemo(() => picture("head-black", headArt(false), px), [px]);
  const green = useMemo(() => picture("head-green", headArt(true), px), [px]);
  const unit = useMemo(() => rrect(Skia.XYWHRect(0, 0, 1, 1), CORNER, CORNER), []);

  // The whole: the tile's place and side, then the way out (landing on the header's logo, or lifting).
  // Pure 3×3 Matrix3 tuples avoid allocating 3 native Skia.Matrix() JSI host objects per frame.
  const allMatrix = useDerivedValue(() => walkAllMatrix(tile.x, tile.y, T, raise ? raise.value : 0, frame.value));
  const tileMatrix = useDerivedValue(() => walkTileMatrix(frame.value));
  const tileOpacity = useDerivedValue(() => frame.value.tileOpacity);
  const glow = useDerivedValue(() => frame.value.glow);
  const shown = (f: WalkFrame) => {
    "worklet";
    return f.doug !== null && f.dougOpacity > 0;
  };
  const floorOpacity = useDerivedValue(() => {
    const f = frame.value;
    return shown(f) ? 0.45 * f.floor * f.outside * f.dougOpacity : 0;
  });
  const floorX = useDerivedValue(() => (frame.value.doug ? frame.value.doug.x : 0.5));
  const floorRx = useDerivedValue(() => 0.27 * Math.max(0.3, frame.value.floor));
  const floorRect = useDerivedValue(() =>
    Skia.XYWHRect(floorX.value - floorRx.value, 1.02 - 0.045, floorRx.value * 2, 0.09),
  );
  const pose = useDerivedValue(() => {
    const f = frame.value;
    return f.doug ? walkPoseMatrix(f.doug) : ZERO_MATRIX;
  });
  const greenOpacity = useDerivedValue(() => {
    const f = frame.value;
    return shown(f) ? f.outside * f.dougOpacity : 0;
  });
  const blackOpacity = useDerivedValue(() => {
    const f = frame.value;
    return shown(f) ? f.dougOpacity : 0;
  });

  // His eyes in the drawer's coordinates, the squash applied to the points (as the web's `eyePathD`).
  const eye = (i: 0 | 1) => {
    "worklet";
    const f = frame.value;
    const asleep = sleepy ? sleepy.value : false;
    return eyeStroke(eyeShape(asleep ? "sleeping" : f.face, i), {
      lookX: asleep ? 0 : f.lookX,
      lookY: asleep ? 0 : f.lookY,
      open: 1,
      blink: asleep ? 0 : f.blink,
    });
  };
  const left = useDerivedValue(() => eye(0));
  const right = useDerivedValue(() => eye(1));
  const leftPath = usePathValue((p) => {
    "worklet";
    const s = left.value;
    const y = (v: number) => s.my + (v - s.my) * s.squash;
    p.moveTo(s.x0, y(s.y0));
    p.quadTo(s.cx, y(s.cy), s.x1, y(s.y1));
  });
  const rightPath = usePathValue((p) => {
    "worklet";
    const s = right.value;
    const y = (v: number) => s.my + (v - s.my) * s.squash;
    p.moveTo(s.x0, y(s.y0));
    p.quadTo(s.cx, y(s.cy), s.x1, y(s.y1));
  });
  const leftWidth = useDerivedValue(() => left.value.width);
  const rightWidth = useDerivedValue(() => right.value.width);

  const eyes = (ink: string) => (
    <Group matrix={EYES_IN_MATRIX}>
      <Path path={leftPath} style="stroke" strokeWidth={leftWidth} strokeCap="round" color={ink} />
      <Path path={rightPath} style="stroke" strokeWidth={rightWidth} strokeCap="round" color={ink} />
    </Group>
  );

  return (
    <Canvas style={StyleSheet.absoluteFill} pointerEvents="none">
      <Group matrix={allMatrix}>
        {/* The light on the floor under him while he walks outside, and the tile's lime glow. */}
        <Oval rect={floorRect} color="#9CFA05" opacity={floorOpacity}>
          <BlurMask blur={0.045} style="normal" />
        </Oval>
        <RoundedRect x={0} y={0} width={1} height={1} r={CORNER} color="#9CFA05" opacity={glow}>
          <BlurMask blur={0.13} style="normal" />
        </RoundedRect>
        <Group matrix={tileMatrix} opacity={tileOpacity} clip={unit}>
          {ground ? <SkiaImage image={ground} x={0} y={0} width={1} height={1} fit="fill" /> : null}
        </Group>
        {/* Green outside the tile, black over it. */}
        <Group matrix={pose} opacity={greenOpacity}>
          {green ? <SkiaImage image={green} x={0} y={0} width={120} height={120} fit="fill" /> : null}
          {eyes("#0A0A0A")}
        </Group>
        <Group clip={unit}>
          <Group matrix={pose} opacity={blackOpacity}>
            {black ? <SkiaImage image={black} x={0} y={0} width={120} height={120} fit="fill" /> : null}
            {eyes("#FFFFFF")}
          </Group>
        </Group>
      </Group>
    </Canvas>
  );
}
