/**
 * UI-thread worklet geometry for the Vidro Lima curtain morph entrance (`LaunchSplash`).
 * Every helper is declared above its caller and uses finite guards + literal defaults only.
 */

export const CURTAIN = {
  /** Minimum display duration before the curtain may start retracting (ms). */
  minMs: 700,
  /** Curtain retraction duration on standard motion (ms). */
  exitMs: 520,
  /** Cross-fade duration when Reduce Motion is enabled (ms). */
  reducedExitMs: 220,
  /** Bottom corner radius reached as the curtain morphs upward. */
  heroRadius: 34,
} as const;

export interface CurtainFrame {
  curtainHeight: number;
  bottomRadius: number;
  curtainOpacity: number;
  contentOpacity: number;
  logoScale: number;
  logoTranslateX: number;
  logoTranslateY: number;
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

function easeOutCubic(v: number): number {
  "worklet";
  const t = clamp01(v);
  const inv = 1 - t;
  return 1 - inv * inv * inv;
}

/**
 * Computes one frame of the Vidro Lima curtain entrance on the UI thread.
 * When `hasHero` is true, the curtain retracts downward-to-upward onto the Update Hero height with rounded bottom
 * corners before cross-dissolving seamlessly into the live card. Otherwise it retracts into the top header while
 * gliding Doug's mark toward the top-left header logo.
 */
export function curtainFrame(
  clockMs: number,
  exitAtMs: number,
  screenHeight: number,
  targetHeight: number,
  logoTargetDx: number,
  logoTargetDy: number,
  logoTargetScale: number,
  hasHero: boolean,
  reduced: boolean,
): CurtainFrame {
  "worklet";
  const clock = Math.max(0, finiteNum(clockMs, 0));
  const exitAt = finiteNum(exitAtMs, -1);
  const fullH = Math.max(1, finiteNum(screenHeight, 844));
  const targetH = Math.min(fullH, Math.max(0, finiteNum(targetHeight, 0)));
  const dx = finiteNum(logoTargetDx, 0);
  const dy = finiteNum(logoTargetDy, 0);
  const endScale = Math.max(0.05, finiteNum(logoTargetScale, 1));

  if (exitAt < 0) {
    return {
      curtainHeight: fullH,
      bottomRadius: 0,
      curtainOpacity: 1,
      contentOpacity: 1,
      logoScale: 1,
      logoTranslateX: 0,
      logoTranslateY: 0,
      done: false,
    };
  }

  const elapsed = Math.max(0, clock - exitAt);

  if (reduced) {
    const p = clamp01(elapsed / CURTAIN.reducedExitMs);
    const opacity = 1 - p;
    return {
      curtainHeight: fullH,
      bottomRadius: 0,
      curtainOpacity: opacity,
      contentOpacity: opacity,
      logoScale: 1,
      logoTranslateX: 0,
      logoTranslateY: 0,
      done: p >= 1,
    };
  }

  const p = clamp01(elapsed / CURTAIN.exitMs);
  const e = easeOutCubic(p);

  if (hasHero) {
    const curtainHeight = fullH + (targetH - fullH) * e;
    const bottomRadius = CURTAIN.heroRadius * clamp01(p * 1.4);
    const contentOpacity = 1 - clamp01(p / 0.45);
    const curtainOpacity = 1 - clamp01((p - 0.7) / 0.3);
    return {
      curtainHeight,
      bottomRadius,
      curtainOpacity,
      contentOpacity,
      logoScale: 1,
      logoTranslateX: 0,
      logoTranslateY: 0,
      done: p >= 1,
    };
  }

  const curtainHeight = fullH * (1 - e);
  const bottomRadius = CURTAIN.heroRadius * clamp01(p * 1.4);
  const contentOpacity = 1 - clamp01(p / 0.65);
  const curtainOpacity = 1 - clamp01((p - 0.55) / 0.45);
  return {
    curtainHeight,
    bottomRadius,
    curtainOpacity,
    contentOpacity,
    logoScale: 1 + (endScale - 1) * e,
    logoTranslateX: dx * e,
    logoTranslateY: dy * e,
    done: p >= 1,
  };
}
