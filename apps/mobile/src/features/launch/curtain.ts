import { clamp01W, smoothstepW, vidroLaunchCurve } from "@/ui/motion/vidro-lima";

/**
 * UI-thread worklet geometry for the Vidro Lima curtain entrance (`LaunchSplash`).
 * Every helper is declared above its caller and uses finite guards + literal defaults only.
 * Drives GPU-only transforms (`translateY`, `scale`) and `opacity` — never Yoga layout `height` or
 * animated `borderRadius` — so the curtain slides smoothly without stalling or leaving a sliver under
 * the status bar.
 */

export const CURTAIN = {
  /** Minimum display duration before the curtain may start retracting (ms). */
  minMs: 900,
  /** Brief settle beat after `ready` so `(app)` finishes mounting behind the opaque curtain (ms). */
  settleMs: 160,
  /** Curtain retraction duration on standard motion (ms). */
  exitMs: 640,
  /** Cross-fade duration when Reduce Motion is enabled (ms). */
  reducedExitMs: 220,
  /** Soft handover fade from solid native #B8FA32 into the gradient curtain surface (ms). */
  handoverMs: 360,
  /** Delay after JS mounts before Doug blinks once cleanly on stage (ms). */
  greetingBlinkDelayMs: 240,
  /** Static bottom corner radius baked into the curtain surface (clipped below viewport while idle). */
  heroRadius: 34,
  /** Final subtle scale applied to Doug's head as the curtain slides up (`1 -> 0.84`). */
  dougScaleEnd: 0.84,
  /** Doug head size (pt), matching `expo-splash-screen` `imageWidth`. */
  splashHead: 88,
} as const;

export interface CurtainFrame {
  /** Static height of the curtain container (`screenHeight + CURTAIN.heroRadius`), never animated. */
  curtainTotalHeight: number;
  /** GPU-only vertical translation (`0` at rest -> `-(screenHeight + heroRadius)` off-screen, or hero target). */
  curtainTranslateY: number;
  /** Screen Y coordinate of the curtain's rounded bottom edge (`0` when fully exited without hero). */
  visibleBottomY: number;
  /** Opacity of the curtain surface (`1` at rest, `0` when finished). */
  curtainOpacity: number;
  /** Opacity of Doug centered inside the curtain (`1` at rest, fades cleanly before reaching the status bar). */
  contentOpacity: number;
  /** Opacity of the bottom status line (`1` at rest, fades promptly as exit begins). */
  statusOpacity: number;
  /** Subtle scale of Doug's head during exit (`1 -> 0.84`, `1` on reduced motion). */
  dougScale: number;
  /** Doug's translation inside the curtain (his raise included): centered in the visible surface, never in the status bar. */
  dougTranslateY: number;
  /** True once `progress >= 1`. */
  done: boolean;
}

function finiteNum(v: number, fallback = 0): number {
  "worklet";
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function clamp01(v: number): number {
  "worklet";
  const n = finiteNum(v, 0);
  if (n <= 0) return 0;
  if (n >= 1) return 1;
  return n;
}

/**
 * Computes one GPU-only frame of the Vidro Lima curtain entrance from normalized `progress` (`0` = resting full-screen,
 * `1` = fully exited). The curtain view keeps static height `screenHeight + CURTAIN.heroRadius` and static rounded
 * bottom corners (`CURTAIN.heroRadius`) clipped by its root container; only `translateY`, `scale`, and `opacity` animate.
 */
export function curtainFrame(
  progress: number,
  screenHeight: number,
  targetHeight: number,
  hasHero: boolean,
  reduced: boolean,
  minDougCenterY = 0,
  dougRaisedBy = 0,
): CurtainFrame {
  "worklet";
  const p = clamp01(progress);
  const fullH = Math.max(1, finiteNum(screenHeight, 844));
  const totalH = fullH + CURTAIN.heroRadius;
  const targetH = Math.min(fullH, Math.max(0, finiteNum(targetHeight, 0)));
  // How far above the middle Doug rests: raised over the server-down panel, and still so when the server comes back.
  const raised = Math.min(fullH / 2, Math.max(0, finiteNum(dougRaisedBy, 0)));
  const restCenterY = fullH / 2 - raised;
  const restTranslateY = raised > 0 ? -raised : 0;
  const minCenterY = Math.min(restCenterY, Math.max(0, finiteNum(minDougCenterY, 0)));

  if (p <= 0) {
    return {
      curtainTotalHeight: totalH,
      curtainTranslateY: 0,
      visibleBottomY: totalH,
      curtainOpacity: 1,
      contentOpacity: 1,
      statusOpacity: 1,
      dougScale: 1,
      dougTranslateY: restTranslateY,
      done: false,
    };
  }

  if (reduced) {
    const opacity = 1 - p;
    return {
      curtainTotalHeight: totalH,
      curtainTranslateY: 0,
      visibleBottomY: totalH,
      curtainOpacity: opacity,
      contentOpacity: opacity,
      statusOpacity: opacity,
      dougScale: 1,
      dougTranslateY: restTranslateY,
      done: p >= 1,
    };
  }

  const travel = hasHero ? Math.max(0, totalH - targetH) : totalH;
  const curtainTranslateY = -travel * p;
  const visibleBottomY = totalH + curtainTranslateY;

  // Keep Doug centered inside the visible portion of the rising curtain (half the curtain's upward shift),
  // clamped below `minCenterY` so Doug never translates into the top status bar.
  const desiredScreenY = Math.max(minCenterY, restCenterY + 0.5 * curtainTranslateY);
  const dougTranslateY = desiredScreenY - (fullH / 2 + curtainTranslateY);

  const dougScale = 1 + (CURTAIN.dougScaleEnd - 1) * p;
  const contentOpacity = 1 - clamp01((p - 0.35) / 0.47);
  const statusOpacity = 1 - clamp01(p / 0.25);
  const curtainOpacity = hasHero ? 1 - clamp01((p - 0.72) / 0.28) : 1 - clamp01((p - 0.82) / 0.18);

  return {
    curtainTotalHeight: totalH,
    curtainTranslateY,
    visibleBottomY,
    curtainOpacity,
    contentOpacity,
    statusOpacity,
    dougScale,
    dougTranslateY,
    done: p >= 1,
  };
}

export interface LaunchOrbFrame {
  cx: number;
  cy: number;
  radius: number;
  cornerRatio: number;
  orbOpacity: number;
  dougScale: number;
  dougTranslateX: number;
  dougTranslateY: number;
  dougOpacity: number;
  peekDeg: number;
  statusOpacity: number;
}

/**
 * Continuous UI-thread frame for the crystal orb contraction into the rounded squircle logo (`63%` morph)
 * and final dock on the header or auth stage logo.
 */
export function launchOrbFrame(
  progress: number,
  screenWidth: number,
  screenHeight: number,
  targetX: number,
  targetY: number,
  targetSize: number,
  reduced = false,
): LaunchOrbFrame {
  "worklet";
  const p = clamp01W(progress);
  const w = Math.max(1, finiteNum(screenWidth, 390));
  const h = Math.max(1, finiteNum(screenHeight, 844));
  const sx = w * 0.5;
  const sy = h * 0.5;
  const tx = finiteNum(targetX, sx);
  const ty = finiteNum(targetY, sy);
  const ts = Math.max(8, finiteNum(targetSize, 32));

  if (reduced) {
    const fade = 1 - p;
    return {
      cx: sx,
      cy: sy,
      radius: Math.hypot(sx, sy) + 40,
      cornerRatio: 0.5,
      orbOpacity: fade,
      dougScale: 1,
      dougTranslateX: 0,
      dougTranslateY: 0,
      dougOpacity: fade,
      peekDeg: 0,
      statusOpacity: fade,
    };
  }

  const startR = Math.hypot(sx, sy) + 48;
  const endR = ts * 0.5;
  const curve = vidroLaunchCurve(p, startR, endR);
  const cx = sx + (tx - sx) * curve.u;
  const cy = sy + (ty - sy) * curve.u;

  const baseHead = 88;
  const fitRatio = Math.min(1, (curve.radius * 1.42) / baseHead);
  const targetRatio = ts / baseHead;
  const scaleBlend = smoothstepW(0.54, 0.78, p);
  const dougScale = fitRatio * (1 - scaleBlend) + targetRatio * scaleBlend;

  const peekDeg = -18 * curve.peekMix;
  const fadeOut = 1 - smoothstepW(0.84, 1, p);

  return {
    cx,
    cy,
    radius: curve.radius,
    cornerRatio: curve.cornerRatio,
    orbOpacity: fadeOut,
    dougScale,
    dougTranslateX: cx - sx,
    dougTranslateY: cy - sy,
    dougOpacity: fadeOut,
    peekDeg,
    statusOpacity: 1 - clamp01W(p / 0.22),
  };
}
