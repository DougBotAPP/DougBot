import { SOLTA } from "@dougbot/ui/motion/doug-face";
import { type DougPose, WALK, type WalkFrame } from "@dougbot/ui/motion/doug-walk";
import type { Matrix3 } from "@shopify/react-native-skia";

/** Constant 3×3 affine matrix from Doug's 120 box to the drawer's eye coordinates (`SOLTA`). */
export const EYES_IN_MATRIX: Matrix3 = [SOLTA.scale, 0, SOLTA.tx, 0, SOLTA.scale, SOLTA.ty, 0, 0, 1];

/** Zero-scale 3×3 matrix used when Doug is hidden (`frame.doug === null`). */
export const ZERO_MATRIX: Matrix3 = [0, 0, 0, 0, 0, 0, 0, 0, 1];

/**
 * Pure 3×3 row-major affine matrix for the stage container — zero `Skia.Matrix()` JSI allocations per frame.
 * Algebraically equivalent to:
 * `translate(tileX, tileY - raise) · scale(T) · translate(landX + 0.5, landY + 0.5) · scale(shrink) · translate(-0.5, lift - 0.5)`.
 */
export function walkAllMatrix(
  tileX: number,
  tileY: number,
  T: number,
  raiseY: number,
  f: Pick<WalkFrame, "landX" | "landY" | "shrink" | "lift">,
): Matrix3 {
  "worklet";
  const s = T * f.shrink;
  const tx = tileX + T * (f.landX + 0.5 - 0.5 * f.shrink);
  const ty = tileY - raiseY + T * (f.landY + 0.5 + f.shrink * (f.lift - 0.5));
  return [s, 0, tx, 0, s, ty, 0, 0, 1];
}

/**
 * Pure 3×3 row-major affine matrix for the tile pop/turn — zero `Skia.Matrix()` JSI allocations per frame.
 * Algebraically equivalent to: `translate(0.5, 0.5) · scale(tile * tileTurn, tile) · translate(-0.5, -0.5)`.
 */
export function walkTileMatrix(f: Pick<WalkFrame, "tile" | "tileTurn">): Matrix3 {
  "worklet";
  const sx = f.tile * f.tileTurn;
  const sy = f.tile;
  return [sx, 0, 0.5 * (1 - sx), 0, sy, 0.5 * (1 - sy), 0, 0, 1];
}

/**
 * Pure 3×3 row-major affine matrix for Doug's walk/jump pose — zero `Skia.Matrix()` JSI allocations per frame.
 * Algebraically equivalent to:
 * `translate(x, y + off) · scale(squashX, squashY) · translate(0, -off) · rotate(turnRad) · scale(size/120) · translate(-60, -60)`.
 */
export function walkPoseMatrix(p: DougPose): Matrix3 {
  "worklet";
  const off = p.size * WALK.base;
  const rad = (p.turn * Math.PI) / 180;
  const u = p.size / 120;
  const cu = Math.cos(rad) * u;
  const su = Math.sin(rad) * u;
  const qx = p.squashX;
  const qy = p.squashY;
  return [
    qx * cu,
    -qx * su,
    p.x - 60 * qx * (cu - su),
    qy * su,
    qy * cu,
    p.y + off + qy * (-off - 60 * (su + cu)),
    0,
    0,
    1,
  ];
}
