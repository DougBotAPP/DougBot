/**
 * Shared Vidro Lima optical geometry, Reanimated UI-thread math worklets, and SkSL runtime shader strings.
 *
 * Every worklet helper is declared above its callers with `"worklet"` and finite-input guards so Reanimated and
 * Skia UI-thread transforms stay deterministic without forward-reference capture errors.
 */

export interface StageRadialStop {
  offset: number;
  hex: string;
  opacity: number;
  css: string;
}

export interface LaunchOrbCurve {
  u: number;
  radius: number;
  squircleMorph: number;
  cornerRatio: number;
  peekMix: number;
}

export interface ShockwaveState {
  scale: number;
  opacity: number;
  width: number;
}

const STAGE_STOP_OFFSETS = [0, 0.12, 0.25, 0.38, 0.52, 0.66, 0.78, 0.9, 1] as const;

const toHex2 = (n: number) =>
  Math.max(0, Math.min(255, Math.round(n)))
    .toString(16)
    .padStart(2, "0");

/** Clamps a numeric input to [0, 1], returning 0 for non-finite values. */
export function clamp01W(v: number): number {
  "worklet";
  if (typeof v !== "number" || !Number.isFinite(v)) return 0;
  if (v <= 0) return 0;
  if (v >= 1) return 1;
  return v;
}

/** Smooth cubic Hermite interpolation between `edge0` and `edge1`. */
export function smoothstepW(edge0: number, edge1: number, x: number): number {
  "worklet";
  if (typeof x !== "number" || !Number.isFinite(x)) return 0;
  const span = edge1 - edge0;
  if (!Number.isFinite(span) || Math.abs(span) < 1e-6) return x >= edge1 ? 1 : 0;
  const t = clamp01W((x - edge0) / span);
  return t * t * (3 - 2 * t);
}

/** Cubic polynomial smooth minimum for liquid surface-tension bridges and metaballs. */
export function sminPoly(a: number, b: number, k: number): number {
  "worklet";
  const fa = typeof a === "number" && Number.isFinite(a) ? a : 0;
  const fb = typeof b === "number" && Number.isFinite(b) ? b : 0;
  const fk = typeof k === "number" && Number.isFinite(k) && k > 1e-4 ? k : 1e-4;
  const h = clamp01W(0.5 + (0.5 * (fb - fa)) / fk);
  return fb * (1 - h) + fa * h - fk * h * (1 - h);
}

/**
 * Continuous zero-pause contraction curve for the splash crystal orb morphing into the rounded brand squircle:
 * holds a 100% circular orb (`cornerRatio = 0.5`) through `p <= 0.58`, then smoothly morphs into the official
 * `0.28` rounded-square icon corner ratio with a `-18` deg corner peek across `p in [0.58, 0.74]`.
 */
export function vidroLaunchCurve(progress: number, startR: number, targetR: number): LaunchOrbCurve {
  "worklet";
  const p = clamp01W(progress);
  const r0 = typeof startR === "number" && Number.isFinite(startR) && startR > 0 ? startR : 1;
  const r1 = typeof targetR === "number" && Number.isFinite(targetR) && targetR > 0 ? targetR : 1;
  const u = 0.5 - 0.5 * Math.cos(Math.PI * p);
  const radius = r1 + (r0 - r1) * (1 - u) ** 1.75;
  const squircleMorph = smoothstepW(0.58, 0.74, p);
  const cornerRatio = 0.5 - 0.22 * squircleMorph;
  return { u, radius, squircleMorph, cornerRatio, peekMix: squircleMorph };
}

/**
 * Three-stop perceptual color shift from Vidro Lima through Warm Amber (`#FACC15`) to Coral Red,
 * avoiding a muddy desaturated olive midpoint during slide-to-cancel gestures.
 */
export function warningShiftRgb(t: number, dark: boolean): [number, number, number] {
  "worklet";
  const p = clamp01W(t);
  const w1 = smoothstepW(0, 0.5, p);
  const w2 = smoothstepW(0.5, 1, p);

  const limeR = dark ? 0.612 : 0.58;
  const limeG = dark ? 0.98 : 0.96;
  const limeB = 0.02;

  const amberR = 0.98;
  const amberG = 0.8;
  const amberB = 0.082;

  const coralR = dark ? 0.984 : 0.937;
  const coralG = dark ? 0.443 : 0.267;
  const coralB = dark ? 0.522 : 0.267;

  const midR = limeR + (amberR - limeR) * w1;
  const midG = limeG + (amberG - limeG) * w1;
  const midB = limeB + (amberB - limeB) * w1;

  return [midR + (coralR - midR) * w2, midG + (coralG - midG) * w2, midB + (coralB - midB) * w2];
}

/** Expanding optical shockwave envelope (`scale`, `opacity`, `width`) for burst confirmations. */
export function shockwaveEnvelope(progress: number): ShockwaveState {
  "worklet";
  const p = clamp01W(progress);
  if (p <= 0 || p >= 1) return { scale: 1, opacity: 0, width: 2.6 };
  const eased = 1 - (1 - p) ** 3;
  const opacity = smoothstepW(0, 0.1, p) * (1 - smoothstepW(0.45, 1, p));
  return {
    scale: 1 + 2.4 * eased,
    opacity,
    width: Math.max(0.6, 2.6 * (1 - 0.65 * eased)),
  };
}

/**
 * Generates smooth cubic-Hermite radial gradient stops ending at exact zero alpha so native SVG and
 * CSS radial ambient layers feather cleanly to the stage without clipping edges.
 */
export function stageRadialStops(rgba: readonly [number, number, number, number]): StageRadialStop[] {
  const r = Number.isFinite(rgba[0]) ? clamp01W(rgba[0]) : 0;
  const g = Number.isFinite(rgba[1]) ? clamp01W(rgba[1]) : 0;
  const b = Number.isFinite(rgba[2]) ? clamp01W(rgba[2]) : 0;
  const peak = Number.isFinite(rgba[3]) ? clamp01W(rgba[3]) : 0;
  const r255 = Math.round(r * 255);
  const g255 = Math.round(g * 255);
  const b255 = Math.round(b * 255);
  const hex = `#${toHex2(r255)}${toHex2(g255)}${toHex2(b255)}`;

  return STAGE_STOP_OFFSETS.map((offset) => {
    const inv = 1 - offset;
    const falloff = inv * inv * (3 - 2 * inv);
    const alpha = offset >= 1 ? 0 : Number((peak * falloff).toFixed(4));
    return {
      offset,
      hex,
      opacity: alpha,
      css: `rgba(${r255}, ${g255}, ${b255}, ${alpha})`,
    };
  });
}

/**
 * SkSL shader for the Vidro Lima crystal orb / rounded squircle morph (`LaunchSplash` fallback & `DougStage` aura).
 * Supports optional event-driven optical ripple (`uRipple`) while keeping the outer halo tapered inside `uSize`.
 */
export const VIDRO_ORB_SHADER = `
uniform float2 uSize;
uniform float2 uCenter;
uniform float uRadius;
uniform float uCornerRatio;
uniform float uDark;
uniform float uOpacity;
uniform float uHandover;
uniform float3 uTint;

float ign(float2 p) {
  return fract(52.9829189 * fract(dot(p, float2(0.06711056, 0.00583715))));
}

float sdRoundBox(float2 p, float2 b, float r) {
  float2 q = abs(p) - b + float2(r);
  return length(max(q, float2(0.0))) + min(max(q.x, q.y), 0.0) - r;
}

float3 vidroLimaPalette(float2 rel, float halfSpan, float dark) {
  float3 s0 = dark > 0.5 ? float3(0.886, 1.000, 0.596) : float3(0.796, 1.000, 0.345);
  float3 s1 = dark > 0.5 ? float3(0.808, 1.000, 0.388) : float3(0.686, 0.992, 0.140);
  float3 s2 = float3(0.612, 0.980, 0.020);
  float3 s3 = dark > 0.5 ? float3(0.447, 0.831, 0.000) : float3(0.365, 0.745, 0.000);

  float span = max(halfSpan * 2.0, 1.0);
  float vy = clamp((rel.y / span) + 0.5, 0.0, 1.0);
  float vx = clamp((rel.x / span) + 0.5, 0.0, 1.0);
  float t = clamp(vy * 0.78 + vx * 0.22, 0.0, 1.0);

  float3 col = t < 0.34
    ? mix(s0, s1, t / 0.34)
    : t < 0.70
      ? mix(s1, s2, (t - 0.34) / 0.36)
      : mix(s2, s3, (t - 0.70) / 0.30);

  float topSun = exp(-max(pow(vy * 1.85, 2.0), 0.0)) * (1.0 - smoothstep(0.0, 0.65, vx));
  col = mix(col, float3(1.0), topSun * (dark > 0.5 ? 0.34 : 0.18));

  float botDeep = smoothstep(0.62, 1.0, vy);
  col = mix(col, float3(0.247, 0.541, 0.0), botDeep * (dark > 0.5 ? 0.24 : 0.32));
  return col;
}

half4 main(float2 p) {
  float safeR = max(uRadius, 1.0);
  float ratio = clamp(uCornerRatio, 0.24, 0.5);
  float cornerR = safeR * (ratio * 2.0);
  float2 rel = p - uCenter;
  float2 halfSz = float2(safeR);

  float d = sdRoundBox(rel, halfSz, cornerR);

  float eps = 0.75;
  float2 g = float2(
    sdRoundBox(rel + float2(eps, 0.0), halfSz, cornerR) - sdRoundBox(rel - float2(eps, 0.0), halfSz, cornerR),
    sdRoundBox(rel + float2(0.0, eps), halfSz, cornerR) - sdRoundBox(rel - float2(0.0, eps), halfSz, cornerR)
  );
  float gLen = length(g);
  float2 n = gLen > 1e-4 ? g / gLen : float2(0.0, -1.0);

  float cov = 1.0 - smoothstep(-0.75, 0.75, d);

  // Outer elevation shadow + Vidro Lima caustic spill that tapers smoothly to exact zero inside the canvas.
  float outDist = max(0.0, d);
  float canvasEdge = min(min(uCenter.x, uSize.x - uCenter.x), min(uCenter.y, uSize.y - uCenter.y)) - 1.5;
  float haloSpan = canvasEdge - safeR;
  float haloTaper = haloSpan > 2.0 ? (1.0 - smoothstep(safeR + haloSpan * 0.28, canvasEdge, length(rel))) : 1.0;
  float shadowA = exp(-outDist / max(safeR * 0.26, 4.0)) * (uDark > 0.5 ? 0.42 : 0.22) * haloTaper;
  float bottomArc = pow(max(dot(n, normalize(float2(0.08, 1.0))), 0.0001), 1.4);
  float topLeftArc = pow(max(dot(n, normalize(float2(-0.62, -0.78))), 0.0001), 1.8);
  float causticArc = max(bottomArc, topLeftArc * 0.72);
  float haloA = exp(-outDist / max(safeR * 0.42, 4.0)) * (0.28 + 0.72 * causticArc) * (uDark > 0.5 ? 0.56 : 0.36) * haloTaper;

  float3 haloLime = uDark > 0.5
    ? mix(float3(0.612, 0.980, 0.020), float3(0.84, 1.00, 0.44), 0.35 + 0.35 * bottomArc)
    : mix(float3(0.54, 0.95, 0.02), float3(0.76, 1.00, 0.28), 0.35 + 0.35 * bottomArc);
  float3 haloColor = mix(haloLime, uTint, 0.25);

  // Inside crystal lens: Beer-Lambert tint, focused top-left wet specular, and bottom caustic reflection.
  float depth = max(0.0, -d);
  float bevelW = clamp(safeR * 0.56, 4.0, 38.0);
  float rimCurve = 1.0 - smoothstep(0.0, bevelW, depth);
  float edgeScale = smoothstep(0.5, 6.0, length(rel));
  float3 bodyLime = vidroLimaPalette(rel, safeR, uDark);

  float wetTopLeft = pow(max(dot(n, normalize(float2(-0.56, -0.83))), 0.0001), uDark > 0.5 ? 2.8 : 4.2)
    * smoothstep(0.28, 0.98, rimCurve) * edgeScale;
  float innerCaustic = pow(max(dot(n, normalize(float2(0.38, 0.92))), 0.0001), 2.2)
    * smoothstep(0.22, 0.96, rimCurve) * edgeScale;

  float3 glassCol = mix(bodyLime, float3(0.90, 1.00, 0.48), clamp(innerCaustic * (uDark > 0.5 ? 0.54 : 0.40), 0.0, 0.64));
  glassCol = mix(glassCol, float3(0.76, 1.00, 0.38) * glassCol + bodyLime * 0.45, uHandover * 0.15);

  if (uDark < 0.5) {
    float tirRim = smoothstep(0.56, 0.96, rimCurve) * (1.0 - wetTopLeft) * edgeScale;
    glassCol = mix(glassCol, float3(0.24, 0.56, 0.00), tirRim * 0.28);
  }

  glassCol += float3(1.0) * (wetTopLeft * (uDark > 0.5 ? 0.78 : 0.66));

  float edgeLine = smoothstep(-1.4, -0.15, d) * (1.0 - smoothstep(-0.15, 0.9, d)) * edgeScale;
  if (uDark > 0.5) {
    float3 rimCol = mix(float3(0.86, 1.00, 0.48), float3(1.0), wetTopLeft * 0.7 + 0.22);
    glassCol += rimCol * (edgeLine * 0.58);
  } else {
    float3 lightEdge = mix(float3(0.26, 0.58, 0.00), float3(0.98, 1.00, 0.94), wetTopLeft * 0.85 + 0.15);
    glassCol = mix(glassCol, lightEdge, edgeLine * 0.82);
  }

  float outerA = max(shadowA, haloA) * (1.0 - cov);
  float3 outerRgb = mix(float3(0.0), haloColor, haloA / max(outerA, 1e-4));
  float outA = clamp(cov + outerA, 0.0, 1.0) * clamp(uOpacity, 0.0, 1.0);
  float3 rgb = mix(outerRgb, clamp(glassCol, float3(0.0), float3(1.0)), cov);

  float dither = (ign(p) - 0.5) / 255.0;
  rgb = clamp(rgb + dither * step(0.01, cov), float3(0.0), float3(1.0));
  return half4(half3(rgb * outA), half(outA));
}
`;

/**
 * Full refractive Vidro Lima crystal orb / squircle shader sampling a 1-shot captured backdrop (`uBackdrop`).
 * Renders true barrel bevel refraction, 3-channel RGB prismatic dispersion, Beer-Lambert optical transmission,
 * wet specular crescent, Claro emerald TIR bevel rim, and spilled directional Vidro Lima caustic halo.
 */
export const VIDRO_ORB_REFRACT_SHADER = `
uniform shader uBackdrop;
uniform float2 uSize;
uniform float2 uCenter;
uniform float uRadius;
uniform float uCornerRatio;
uniform float uGlassBody;
uniform float uRefraction;
uniform float uChroma;
uniform float uSquash;
uniform float uDark;
uniform float uOpacity;
uniform float3 uTint;

float ign(float2 p) {
  return fract(52.9829189 * fract(dot(p, float2(0.06711056, 0.00583715))));
}

half3 sampleBg(float2 pt) {
  float2 clamped = clamp(pt, float2(1.0), max(uSize - float2(1.0), float2(2.0)));
  return uBackdrop.eval(clamped).rgb;
}

float sdRoundBox(float2 p, float2 b, float r) {
  float cr = clamp(r, 1.0, min(b.x, b.y));
  float2 q = abs(p) - b + float2(cr);
  return min(max(q.x, q.y), 0.0) + length(max(q, float2(0.0))) - cr;
}

float3 vidroLimaPalette(float2 rel, float halfSpan, float dark) {
  float3 s0 = dark > 0.5 ? float3(0.886, 1.000, 0.596) : float3(0.796, 1.000, 0.345);
  float3 s1 = dark > 0.5 ? float3(0.808, 1.000, 0.388) : float3(0.686, 0.992, 0.140);
  float3 s2 = float3(0.612, 0.980, 0.020);
  float3 s3 = dark > 0.5 ? float3(0.447, 0.831, 0.000) : float3(0.365, 0.745, 0.000);

  float span = max(halfSpan * 2.0, 1.0);
  float vy = clamp((rel.y / span) + 0.5, 0.0, 1.0);
  float3 col = vy < 0.30
    ? mix(s0, s1, vy / 0.30)
    : vy < 0.66
      ? mix(s1, s2, (vy - 0.30) / 0.36)
      : mix(s2, s3, (vy - 0.66) / 0.34);

  float minH = max(halfSpan, 12.0);
  float2 topOff = rel - float2(0.0, -halfSpan * 0.95);
  float topSun = exp(-dot(topOff, topOff) / (minH * minH * 2.2));
  col = mix(col, float3(1.0), topSun * (dark > 0.5 ? 0.36 : 0.16));

  float2 botOff = rel - float2(0.0, halfSpan * 1.15);
  float botDeep = exp(-dot(botOff, botOff) / (minH * minH * 1.6));
  col = mix(col, float3(0.247, 0.541, 0.0), botDeep * (dark > 0.5 ? 0.28 : 0.34));
  return col;
}

half4 main(float2 p) {
  float safeR = max(uRadius, 1.0);
  float sq = clamp(uSquash, -0.18, 0.18);
  float sy = max(0.76, 1.0 - sq * 0.62);
  float sx = 1.0 / sy;

  float ratio = clamp(uCornerRatio, 0.24, 0.5);
  float cornerR = safeR * (ratio * 2.0);
  float2 rel = float2((p.x - uCenter.x) * sx, (p.y - uCenter.y) / sy);
  float2 halfSz = float2(safeR);

  float d = sdRoundBox(rel, halfSz, cornerR);
  float eps = 1.25;
  float2 g = float2(
    sdRoundBox(rel + float2(eps, 0.0), halfSz, cornerR) - sdRoundBox(rel - float2(eps, 0.0), halfSz, cornerR),
    sdRoundBox(rel + float2(0.0, eps), halfSz, cornerR) - sdRoundBox(rel - float2(0.0, eps), halfSz, cornerR)
  );
  float gLen = length(g);
  float2 n = gLen > 1e-4 ? g / gLen : float2(0.0, -1.0);

  float effR = min(safeR, 96.0);
  float outDist = max(0.0, d);
  float dShadow = sdRoundBox(rel - float2(0.0, max(2.0, safeR * 0.09)), halfSz, cornerR);
  float canvasEdge = min(min(uCenter.x, uSize.x - uCenter.x), min(uCenter.y, uSize.y - uCenter.y)) - 1.5;
  float haloSpan = canvasEdge - safeR;
  float haloTaper = haloSpan > 2.0 ? (1.0 - smoothstep(safeR + haloSpan * 0.28, canvasEdge, length(rel))) : 1.0;

  float dropShadow = exp(-max(0.0, dShadow) / max(effR * 0.28, 3.0)) * smoothstep(-2.0, 12.0, d) * haloTaper;
  float topLeftArc = pow(max(dot(n, normalize(float2(-0.45, -0.89))), 0.0001), 1.4);
  float bottomArc = pow(max(dot(n, normalize(float2(0.25, 0.97))), 0.0001), 1.3);
  float causticArc = max(bottomArc, topLeftArc * 0.72);
  float greenHalo = exp(-outDist / max(effR * 0.44, 4.0)) * (0.28 + 0.72 * causticArc) * haloTaper;

  float3 haloLime = uDark > 0.5
    ? mix(float3(0.612, 0.980, 0.020), float3(0.84, 1.00, 0.44), 0.35 + 0.35 * bottomArc)
    : mix(float3(0.54, 0.95, 0.02), float3(0.76, 1.00, 0.28), 0.35 + 0.35 * bottomArc);
  haloLime = mix(haloLime, uTint, 0.22);

  float shadowA = dropShadow * (uDark > 0.5 ? 0.44 : 0.24);
  float haloA = greenHalo * (uDark > 0.5 ? 0.56 : 0.44);
  float cov = 1.0 - smoothstep(-0.75, 0.75, d);

  // Inside: curved crystal bevel + radial barrel refraction + RGB chromatic dispersion.
  float depth = max(0.0, -d);
  float bevelW = clamp(safeR * 0.62, 7.0, 44.0);
  float rimCurve = 1.0 - smoothstep(0.0, bevelW, depth);
  float centerScale = smoothstep(0.0, 8.0, length(rel));

  float bendPx = effR * clamp(uRefraction, 0.0, 2.2) * centerScale * (0.52 * pow(max(rimCurve, 0.0001), 1.65) - (1.0 - rimCurve) * 0.10);
  float dispPx = effR * clamp(uChroma, 0.0, 2.6) * centerScale * 0.075 * pow(max(rimCurve, 0.0001), 1.35);

  float3 refracted = float3(
    float(sampleBg(p - n * (bendPx + dispPx)).r),
    float(sampleBg(p - n * bendPx).g),
    float(sampleBg(p - n * (bendPx - dispPx)).b)
  );

  float3 brandLime = vidroLimaPalette(rel, safeR, uDark);
  float3 transmitted = refracted * (uDark > 0.5 ? float3(0.90, 1.00, 0.72) : float3(0.88, 1.00, 0.70));
  float bodyMix = clamp(uGlassBody, 0.0, 0.98) * (1.0 - (uDark > 0.5 ? 0.55 : 0.48) * pow(max(rimCurve, 0.0001), 1.15));
  float3 glassCol = mix(transmitted, brandLime, bodyMix);
  float rimGlow = pow(max(rimCurve, 0.0001), 2.1) * (1.0 - bodyMix);
  glassCol = mix(glassCol, brandLime, rimGlow * 0.30);

  float wetTopLeft = pow(max(dot(n, normalize(float2(-0.56, -0.83))), 0.0001), uDark > 0.5 ? 2.8 : 4.2) * smoothstep(0.28, 0.98, rimCurve) * centerScale;
  float innerCaustic = pow(max(dot(n, normalize(float2(0.38, 0.92))), 0.0001), 2.2) * smoothstep(0.22, 0.96, rimCurve) * centerScale;
  glassCol = mix(glassCol, float3(0.90, 1.00, 0.48), clamp(innerCaustic * (uDark > 0.5 ? 0.58 : 0.44), 0.0, 0.66));

  if (uDark < 0.5) {
    float tirRim = smoothstep(0.56, 0.96, rimCurve) * (1.0 - wetTopLeft) * centerScale;
    glassCol = mix(glassCol, float3(0.24, 0.56, 0.00), tirRim * 0.30);
  }

  glassCol += float3(1.0) * (wetTopLeft * (uDark > 0.5 ? 0.85 : 0.72));

  float edgeLine = (1.0 - smoothstep(0.5, 2.4, depth)) * centerScale;
  if (uDark > 0.5) {
    float3 edgeTint = mix(float3(0.94, 1.00, 0.80), float3(1.0), wetTopLeft * 0.85);
    glassCol += edgeTint * (edgeLine * 0.58);
  } else {
    float3 lightEdge = mix(float3(0.24, 0.56, 0.00), float3(1.0), wetTopLeft * 0.90);
    glassCol = mix(glassCol, lightEdge, edgeLine * 0.80);
  }

  float outerA = clamp(max(shadowA, haloA), 0.0, 0.92) * (1.0 - cov);
  float3 outerRgb = mix(float3(0.0), haloLime, haloA / max(outerA, 1e-4));
  float outA = clamp(cov + outerA, 0.0, 1.0) * clamp(uOpacity, 0.0, 1.0);
  float3 rgb = mix(outerRgb, clamp(glassCol, float3(0.0), float3(1.0)), cov);

  float dither = (ign(p) - 0.5) / 255.0;
  rgb = clamp(rgb + dither * step(0.01, cov), float3(0.0), float3(1.0));
  return half4(half3(rgb * outA), half(outA));
}
`;

/**
 * Skia RuntimeShader ImageFilter (`<BackdropFilter>`) for Constellation focus lens magnification,
 * curved-bevel barrel refraction, RGB chromatic dispersion, Vidro Lima caustic bloom, and expanding tap shockwaves.
 */
export const CONSTELLATION_LENS_FILTER_SHADER = `
uniform shader image;
uniform float2 uSize;
uniform float uCoordScale;
uniform float2 uCenter;
uniform float uRadius;
uniform float uRefraction;
uniform float uGlow;
uniform float uSquash;
uniform float uRipple;
uniform float2 uRippleCenter;
uniform float uDark;
uniform float uActive;

half4 sampleSky(float2 pt, float sc) {
  float2 px = clamp(pt * sc, float2(1.0), max(uSize * sc - float2(1.0), float2(2.0)));
  return image.eval(px);
}

half4 overPm(half3 srcRgb, half srcA, half4 dst) {
  half a = clamp(srcA, half(0.0), half(1.0));
  return half4(srcRgb * a + dst.rgb * (half(1.0) - a), a + dst.a * (half(1.0) - a));
}

half4 main(float2 p) {
  float sc = max(uCoordScale, 0.001);
  float2 coord = p / sc;
  half4 basePx = image.eval(p);

  // Expanding Liquid Glass tap shockwave ripple bending links & emitting Vidro Lima caustic crest over transparent sky.
  float rip = clamp(uRipple, 0.0, 1.0);
  if (rip > 0.004 && rip < 0.995) {
    float2 rRel = coord - uRippleCenter;
    float rDist = length(rRel);
    float2 rn = rDist > 1e-3 ? rRel / rDist : float2(0.0, -1.0);
    float eRip = 1.0 - pow(1.0 - rip, 2.8);
    float ringR = mix(22.0, 290.0, eRip);
    float ringEnv = (1.0 - smoothstep(0.45, 1.0, rip)) * smoothstep(0.0, 0.08, rip);
    float ringBand = exp(-pow((rDist - ringR) / 14.0, 2.0)) * ringEnv;
    if (ringBand > 0.004) {
      float rb = 10.0 * ringBand;
      float rp = 2.8 * ringBand;
      half4 cR = sampleSky(coord - rn * (rb + rp), sc);
      half4 cG = sampleSky(coord - rn * rb, sc);
      half4 cB = sampleSky(coord - rn * (rb - rp), sc);
      half wA = clamp(max(cR.a, max(cG.a, cB.a)), half(0.0), half(1.0));
      half4 wSky = half4(cR.r, cG.g, cB.b, wA);
      half3 wLime = uDark > 0.5 ? half3(0.612, 0.980, 0.020) : half3(0.45, 0.86, 0.02);
      basePx = overPm(wLime, half(ringBand * (uDark > 0.5 ? 0.34 : 0.26)), wSky);
    }
  }

  float act = clamp(uActive, 0.0, 1.0);
  if (act <= 0.01) return basePx;

  float safeR = max(uRadius, 1.0);
  float sq = clamp(uSquash, -0.18, 0.18);
  float sy = max(0.76, 1.0 - sq * 0.60);
  float sx = 1.0 / sy;

  float2 rel = float2((coord.x - uCenter.x) * sx, (coord.y - uCenter.y) / sy);
  float dist = length(rel);
  float r = dist / safeR;
  float2 n = dist > 1e-3 ? rel / dist : float2(0.0, -1.0);

  // Outside focus orb: transparent ambient + Vidro Lima caustic bloom over the page background.
  float outDist = max(0.0, dist - safeR);
  float shadow = exp(-outDist / max(safeR * 0.26, 3.0)) * smoothstep(0.92, 1.08, r) * act;
  float topLeftArc = pow(max(dot(n, normalize(float2(-0.50, -0.86))), 0.0001), 1.4);
  float bottomArc = pow(max(dot(n, normalize(float2(0.25, 0.97))), 0.0001), 1.3);
  float causticArc = max(bottomArc, topLeftArc * 0.72);
  float greenHalo = exp(-outDist / max(safeR * 0.55, 4.0)) * (0.28 + 0.72 * causticArc) * clamp(uGlow, 0.0, 2.0) * act;

  half3 haloTone = uDark > 0.5 ? half3(0.612, 0.980, 0.020) : half3(0.48, 0.88, 0.02);
  half4 shadowedPx = overPm(half3(0.0), half(shadow * (uDark > 0.5 ? 0.28 : 0.08)), basePx);
  half4 outerPx = overPm(haloTone, half(clamp(greenHalo * (uDark > 0.5 ? 0.42 : 0.28), 0.0, 0.52)), shadowedPx);

  if (r >= 1.04) return outerPx;

  // Inside focus lens: center magnification + curved barrel refraction + RGB prismatic edge dispersion.
  float rimCurve = smoothstep(0.28, 0.985, r);
  float centerMag = (1.0 - smoothstep(0.0, 0.86, r)) * 0.22;
  float cFade = smoothstep(0.0, 6.0, dist);
  float bendPx = safeR * clamp(uRefraction, 0.0, 2.0) * cFade * (0.42 * pow(max(rimCurve, 0.0001), 1.65) - centerMag * 0.24);
  float dispPx = safeR * 0.048 * cFade * pow(max(rimCurve, 0.0001), 1.35);

  half4 kR = sampleSky(coord - n * (bendPx + dispPx), sc);
  half4 kG = sampleSky(coord - n * bendPx, sc);
  half4 kB = sampleSky(coord - n * (bendPx - dispPx), sc);
  half sA = clamp(max(kR.a, max(kG.a, kB.a)), half(0.0), half(1.0));
  half4 refractedPx = half4(kR.r, kG.g, kB.b, sA);

  half3 tintCol = uDark > 0.5 ? half3(0.612, 0.980, 0.020) : half3(0.55, 0.95, 0.04);
  float tintA = (uDark > 0.5 ? 0.14 : 0.16) + 0.18 * pow(max(rimCurve, 0.0001), 1.6);
  half4 crystalPx = overPm(tintCol, half(tintA), refractedPx);

  float wetTopLeft = pow(max(dot(n, normalize(float2(-0.56, -0.83))), 0.0001), uDark > 0.5 ? 2.8 : 4.0) * smoothstep(0.45, 0.98, r);
  float innerBot = pow(max(dot(n, normalize(float2(0.32, 0.95))), 0.0001), 2.2) * smoothstep(0.42, 0.97, r);
  crystalPx = overPm(half3(0.88, 1.00, 0.44), half(innerBot * 0.36), crystalPx);
  if (uDark < 0.5) {
    float tir = smoothstep(0.72, 0.98, r) * (1.0 - wetTopLeft);
    crystalPx = overPm(half3(0.24, 0.56, 0.00), half(tir * 0.26), crystalPx);
  }
  crystalPx = overPm(half3(1.0), half(clamp(wetTopLeft * (uDark > 0.5 ? 0.72 : 0.62), 0.0, 0.85)), crystalPx);

  float edgeLine = smoothstep(0.93, 0.985, r) * (1.0 - smoothstep(0.985, 1.02, r));
  half3 rimCol = uDark > 0.5
    ? mix(half3(0.78, 1.00, 0.36), half3(1.0), half(wetTopLeft * 0.85))
    : mix(half3(0.26, 0.62, 0.00), half3(1.0), half(wetTopLeft * 0.85));
  crystalPx = overPm(rimCol, half(edgeLine * (uDark > 0.5 ? 0.72 : 0.78)), crystalPx);

  float insideMask = (1.0 - smoothstep(0.97, 1.03, r)) * act;
  return mix(outerPx, clamp(crystalPx, half4(0.0), half4(1.0)), half(insideMask));
}
`;

export interface VoiceMetaballOrbits {
  uO0: [number, number];
  uO1: [number, number];
  uO2: [number, number];
  uO3: [number, number];
}

/**
 * Computes the four pixel-invariant satellite orbit offsets for `VOICE_METABALL_SHADER` once per frame on the UI
 * thread instead of evaluating 12 trig operations per pixel inside SkSL.
 */
export function voiceMetaballOrbits(
  size: number,
  orbR: number,
  timeSec: number,
  level: number,
  active: number,
): VoiceMetaballOrbits {
  "worklet";
  const s = Number.isFinite(size) ? size : 0;
  const center = s * 0.5;
  const maxR = Math.max(center - 2, 1);
  const rawOrb = Number.isFinite(orbR) ? orbR : 20;
  const orbitBase = Math.min(Math.max(rawOrb, 20), maxR * 0.68);
  const lv = Number.isFinite(level) ? Math.min(Math.max(level, 0), 1.5) : 0;
  const act = Number.isFinite(active) ? Math.min(Math.max(active, 0), 1) : 0;
  const t = Number.isFinite(timeSec) ? timeSec : 0;

  const reachScale = 0.45 + (1 - 0.45) * act;
  const radScale = 0.55 + (1 - 0.55) * act;
  const r0 = orbitBase * (0.28 + 0.05 * lv) * radScale;
  const r1 = orbitBase * (0.24 + 0.05 * lv) * radScale;
  const r2 = orbitBase * (0.26 + 0.04 * lv) * radScale;
  const r3 = orbitBase * (0.22 + 0.05 * lv) * radScale;

  const oDist0 = Math.min(maxR * 0.9 - r0, orbitBase * (1.1 + 0.12 * Math.sin(t * 1.35) + 0.16 * lv)) * reachScale;
  const oDist1 = Math.min(maxR * 0.9 - r1, orbitBase * (1.16 + 0.14 * Math.cos(t * 1.05) + 0.15 * lv)) * reachScale;
  const oDist2 =
    Math.min(maxR * 0.9 - r2, orbitBase * (1.12 + 0.13 * Math.sin(t * 1.22 + 1.1) + 0.18 * lv)) * reachScale;
  const oDist3 =
    Math.min(maxR * 0.9 - r3, orbitBase * (1.08 + 0.12 * Math.cos(t * 1.45 + 2.1) + 0.16 * lv)) * reachScale;

  const a0 = t * 0.88;
  const a1 = -t * 0.72 + 1.62;
  const a2 = t * 0.64 + 3.22;
  const a3 = -t * 0.82 + 4.84;

  return {
    uO0: [Math.cos(a0) * oDist0, Math.sin(a0) * oDist0],
    uO1: [Math.cos(a1) * oDist1, Math.sin(a1) * oDist1],
    uO2: [Math.cos(a2) * oDist2, Math.sin(a2) * oDist2],
    uO3: [Math.cos(a3) * oDist3, Math.sin(a3) * oDist3],
  };
}

/**
 * SkSL shader for the voice call orb organic `sminPoly` metaball halo and liquid Vidro Lima satellites.
 * Satellites orbit outside `uOrbR` so fusing droplets, liquid bridges, and caustic halo remain clearly visible
 * around the central translucent crystal sphere, tapering to exact zero before the circular canvas edge.
 */
export const VOICE_METABALL_SHADER = `
uniform float2 uSize;
uniform float uOrbR;
uniform float uTime;
uniform float uLevel;
uniform float uBreath;
uniform float uDark;
uniform float3 uGlowRgb;
uniform float uActive;
uniform float2 uO0;
uniform float2 uO1;
uniform float2 uO2;
uniform float2 uO3;

float sminPoly(float a, float b, float k) {
  float safeK = max(k, 0.001);
  float h = clamp(0.5 + 0.5 * (b - a) / safeK, 0.0, 1.0);
  return mix(b, a, h) - safeK * h * (1.0 - h);
}

float ign(float2 p) {
  return fract(52.9829189 * fract(dot(p, float2(0.06711056, 0.00583715))));
}

half4 main(float2 p) {
  float2 center = uSize * 0.5;
  float maxR = max(min(center.x, center.y) - 2.0, 1.0);
  float orbitBase = clamp(uOrbR, 20.0, maxR * 0.68);
  float lv = clamp(uLevel, 0.0, 1.5);
  float breath = clamp(uBreath, -1.0, 1.0);
  float act = clamp(uActive, 0.0, 1.0);
  float coreR = orbitBase * (0.98 + 0.04 * breath + 0.09 * min(1.0, lv * 1.4));
  float k = orbitBase * (0.38 + 0.16 * lv);

  float2 rel = p - center;
  float dC = length(rel) - coreR;

  // Four liquid droplets orbiting clearly OUTSIDE uOrbR (precomputed per-frame in uO0..uO3).
  float r0 = orbitBase * (0.28 + 0.05 * lv) * mix(0.55, 1.0, act);
  float r1 = orbitBase * (0.24 + 0.05 * lv) * mix(0.55, 1.0, act);
  float r2 = orbitBase * (0.26 + 0.04 * lv) * mix(0.55, 1.0, act);
  float r3 = orbitBase * (0.22 + 0.05 * lv) * mix(0.55, 1.0, act);

  float d0 = length(rel - uO0) - r0;
  float d1 = length(rel - uO1) - r1;
  float d2 = length(rel - uO2) - r2;
  float d3 = length(rel - uO3) - r3;

  float d = dC;
  d = sminPoly(d, d0, k);
  d = sminPoly(d, d1, k);
  d = sminPoly(d, d2, k);
  d = sminPoly(d, d3, k);

  // Exponential bridge color blending across strictly-brand green tones (high contrast in both dark & light).
  float spread = max(k * 0.75, 10.0);
  float wC = exp(-clamp(dC, -30.0, 200.0) / spread) * 1.15;
  float w0 = exp(-clamp(d0, -30.0, 200.0) / spread);
  float w1 = exp(-clamp(d1, -30.0, 200.0) / spread);
  float w2 = exp(-clamp(d2, -30.0, 200.0) / spread);
  float w3 = exp(-clamp(d3, -30.0, 200.0) / spread);
  float wSum = max(wC + w0 + w1 + w2 + w3, 1e-4);

  float3 cC = uGlowRgb;
  float3 c0 = uDark > 0.5 ? float3(0.886, 1.000, 0.596) : float3(0.320, 0.680, 0.000);
  float3 c1 = uDark > 0.5 ? float3(0.612, 0.980, 0.020) : float3(0.450, 0.840, 0.020);
  float3 c2 = uDark > 0.5 ? float3(0.447, 0.831, 0.000) : float3(0.240, 0.540, 0.000);
  float3 c3 = mix(uGlowRgb, float3(0.95, 1.00, 0.52), 0.35);
  float3 blobColor = (cC * wC + c0 * w0 + c1 * w1 + c2 * w2 + c3 * w3) / wSum;

  float dist = length(rel);
  float theta = atan(rel.y, rel.x);
  float swirlAngle = theta + exp(-dist / max(coreR * 0.85, 1.0)) * (2.6 + lv * 2.8) - uTime * (1.2 + lv * 2.4);
  float swirl = 0.5 + 0.5 * sin(swirlAngle * 3.0 - dist * 0.06 + uTime * 2.0);
  float coreMask = clamp(wC / wSum, 0.0, 1.0);

  float radialFade = 1.0 - smoothstep(maxR * 0.78, maxR, dist);
  float haloFalloff = exp(-max(d, 0.0) / max(orbitBase * (0.28 + 0.24 * lv), 6.0));
  float outerA = haloFalloff * radialFade * (uDark > 0.5 ? (0.48 + 0.30 * lv) : (0.30 + 0.24 * lv));

  float bodyMask = (1.0 - smoothstep(-1.4, 1.4, d)) * radialFade;
  float innerRim = smoothstep(0.0, max(orbitBase * 0.42, 6.0), -d);
  float fresnel = pow(1.0 - innerRim, 2.2);
  float2 specOff = rel + float2(orbitBase * 0.34, orbitBase * 0.38);
  float spec = exp(-dot(specOff, specOff) / max(orbitBase * orbitBase * 0.40, 12.0));

  float3 deepTone = mix(blobColor * (uDark > 0.5 ? 0.36 : 0.68), blobColor, 0.48 + 0.45 * swirl * coreMask + 0.28 * innerRim);
  deepTone += blobColor * (0.32 + 0.36 * lv) * fresnel;
  deepTone += float3(1.0) * (fresnel * 0.34 + spec * (uDark > 0.5 ? 0.28 : 0.42));

  float edgeAA = smoothstep(-1.4, -0.15, d) * (1.0 - smoothstep(-0.15, 1.2, d)) * radialFade;
  deepTone += float3(0.95, 1.00, 0.76) * (edgeAA * (uDark > 0.5 ? 0.48 : 0.34));

  float bodyAlpha = bodyMask * (uDark > 0.5 ? 0.94 : 0.88);
  float alpha = clamp(max(outerA, bodyAlpha), 0.0, 1.0);
  float3 rgb = mix(blobColor, clamp(deepTone, float3(0.0), float3(1.0)), bodyMask);
  float dither = (ign(p) - 0.5) / 255.0;
  rgb = clamp(rgb + dither * step(0.005, alpha), float3(0.0), float3(1.0));
  return half4(half3(rgb * alpha), half(alpha));
}
`;

/**
 * SkSL shader for the rising liquid Vidro Lima meniscus inside HoldButton on an expanded bleed canvas.
 * Renders the translucent resting frosted pill, animated dual-harmonic slosh meniscus, glowing crest line,
 * outer pressure caustic halo while holding, and full radial confirmation shockwave ring on 100%.
 */
export const HOLD_LIQUID_SHADER = `
uniform float2 uSize;
uniform float2 uBtnCenter;
uniform float2 uBtnHalf;
uniform float uBtnR;
uniform float uFill;
uniform float uTime;
uniform float uBurst;
uniform float uDark;

float sdRoundBox(float2 p, float2 b, float r) {
  float cr = clamp(r, 1.0, min(b.x, b.y));
  float2 q = abs(p) - b + float2(cr);
  return min(max(q.x, q.y), 0.0) + length(max(q, float2(0.0))) - cr;
}

float ign(float2 p) {
  return fract(52.9829189 * fract(dot(p, float2(0.06711056, 0.00583715))));
}

float edgeXAt(float relY, float2 halfSz, float fill, float t) {
  float ny = clamp(relY / max(halfSz.y, 1.0), -1.0, 1.0);
  float f = clamp(fill, 0.0, 1.0);
  float fillWave = sin(f * 3.14159265);
  float capillary = (ny * ny) * 6.5 * fillWave;
  float slosh = (sin(relY * 0.16 + t * 8.5) * 4.2 + cos(relY * 0.28 - t * 5.8) * 2.1) * fillWave;
  return mix(-halfSz.x - 14.0, halfSz.x + 14.0, f) + capillary + slosh;
}

half4 main(float2 p) {
  float2 halfSz = max(uBtnHalf, float2(4.0));
  float safeR = min(max(uBtnR, 1.0), min(halfSz.x, halfSz.y));
  float2 rel = p - uBtnCenter;
  float dBtn = sdRoundBox(rel, halfSz, safeR);
  float fill = clamp(uFill, 0.0, 1.0);
  float burst = clamp(uBurst, 0.0, 1.0);

  // Taper outer bleed cleanly inside the expanded canvas so edges never hard-clip.
  float edgeClear = min(min(p.x, uSize.x - p.x), min(p.y, uSize.y - p.y));
  float bleedTaper = smoothstep(0.0, 22.0, edgeClear);

  // Outer pressure caustic halo + pill-concentric confirmation shockwave radiating cleanly inside the bleed.
  float haloOut = max(0.0, dBtn);
  float glowStrength = (0.14 + 0.86 * fill) * (0.28 + 0.72 * fill);
  float burstFlash = exp(-burst * 4.5) * 0.55 * step(0.005, burst);
  float haloA = exp(-haloOut / (14.0 + 14.0 * fill)) * (glowStrength * (uDark > 0.5 ? 0.52 : 0.36) + burstFlash) * bleedTaper;
  float3 outerRgb = uDark > 0.5 ? float3(0.612, 0.980, 0.020) : float3(0.45, 0.86, 0.02);

  float burstRingA = 0.0;
  float3 burstRingRgb = outerRgb;
  if (burst > 0.004 && burst < 0.996) {
    float bDist = max(0.0, dBtn);
    float eBurst = 1.0 - pow(1.0 - burst, 3.0);
    float ringR = mix(0.0, 52.0, eBurst);
    float ringEnv = (1.0 - smoothstep(0.42, 1.0, burst)) * smoothstep(0.0, 0.08, burst);
    float ringBand = exp(-pow((bDist - ringR) / 11.0, 2.0)) * ringEnv * bleedTaper;
    float crest = exp(-pow((bDist - ringR) / 2.6, 2.0)) * ringEnv * bleedTaper;
    burstRingA = clamp(ringBand * 0.62 + crest * 0.75, 0.0, 0.95);
    burstRingRgb = mix(outerRgb, float3(1.0), clamp(crest / max(burstRingA, 1e-4), 0.0, 1.0));
  }

  float outGlowA = clamp(max(haloA, burstRingA), 0.0, 0.95);
  float3 outGlowRgb = burstRingA > haloA ? burstRingRgb : outerRgb;

  if (dBtn >= 1.5) {
    if (outGlowA <= 0.003) return half4(0.0);
    return half4(half3(outGlowRgb * outGlowA), half(outGlowA));
  }

  // Inside HoldButton Pill: shared meniscus frontier + translucent resting glass substrate + rich crystal fill.
  float ex = edgeXAt(rel.y, halfSz, fill, uTime);
  float vy = clamp((rel.y + halfSz.y) / max(2.0 * halfSz.y, 1.0), 0.0, 1.0);
  float depth = max(0.0, -dBtn);
  float rimCurve = 1.0 - smoothstep(0.0, 10.0, depth);

  float3 restBase = uDark > 0.5 ? float3(0.095, 0.130, 0.068) : float3(0.895, 0.942, 0.840);
  float topRest = exp(-pow((vy - 0.10) * 5.0, 2.0));
  restBase += float3(1.0) * (topRest * (uDark > 0.5 ? 0.07 : 0.22));
  float restAlpha = uDark > 0.5 ? 0.82 : 0.86;

  float3 s0 = uDark > 0.5 ? float3(0.886, 1.000, 0.596) : float3(0.796, 1.000, 0.345);
  float3 s1 = uDark > 0.5 ? float3(0.808, 1.000, 0.388) : float3(0.686, 0.992, 0.140);
  float3 s2 = float3(0.612, 0.980, 0.020);
  float3 s3 = uDark > 0.5 ? float3(0.447, 0.831, 0.000) : float3(0.365, 0.745, 0.000);

  float3 limeBody = vy < 0.30
    ? mix(s0, s1, vy / 0.30)
    : vy < 0.66
      ? mix(s1, s2, (vy - 0.30) / 0.36)
      : mix(s2, s3, (vy - 0.66) / 0.34);

  float caustic = 0.5 + 0.5 * sin(rel.x * 0.075 - uTime * 4.6 + sin(rel.y * 0.14 + uTime * 2.1) * 1.4);
  limeBody = mix(limeBody, float3(0.90, 1.00, 0.52), pow(max(caustic, 0.0001), 2.2) * (uDark > 0.5 ? 0.22 : 0.16));
  limeBody += float3(1.0) * (exp(-pow((vy - 0.10) * 5.2, 2.0)) * (uDark > 0.5 ? 0.34 : 0.24));

  if (uDark < 0.5) {
    limeBody = mix(limeBody, float3(0.24, 0.56, 0.00), rimCurve * 0.30);
  } else {
    limeBody += float3(0.94, 1.00, 0.78) * (rimCurve * 0.18);
  }

  float distFront = abs(rel.x - ex);
  float hasFront = smoothstep(0.0, 0.04, fill) * (1.0 - smoothstep(0.96, 1.0, fill));
  float frontZone = exp(-pow(distFront / 13.0, 2.0)) * hasFront;
  float crestLine = exp(-pow(distFront / 2.6, 2.0)) * hasFront;

  float3 restEdge = mix(restBase, float3(0.84, 1.00, 0.42), frontZone * 0.48);
  float liquidMask = (1.0 - smoothstep(-1.4, 1.4, rel.x - ex)) * step(0.004, fill);
  float3 pillCol = mix(restEdge, limeBody, liquidMask);
  pillCol = mix(pillCol, float3(0.98, 1.00, 0.90), crestLine * 0.85);

  float pillRim = 1.0 - smoothstep(0.5, 2.0, depth);
  float3 rimCol = uDark > 0.5
    ? mix(float3(0.45, 0.78, 0.08), float3(0.94, 1.00, 0.84), liquidMask)
    : mix(float3(0.32, 0.72, 0.02), float3(0.24, 0.56, 0.00), liquidMask);
  if (uDark > 0.5) {
    pillCol += rimCol * (pillRim * 0.62);
  } else {
    pillCol = mix(pillCol, rimCol, pillRim * 0.62);
  }

  float insideMask = 1.0 - smoothstep(-1.0, 1.0, dBtn);
  float pillA = mix(restAlpha, 1.0, max(liquidMask, max(frontZone * 0.5, pillRim * 0.85)));
  float outA = mix(outGlowA, pillA, insideMask);
  float3 outRgb = mix(outGlowRgb, clamp(pillCol, float3(0.0), float3(1.0)), insideMask);
  outRgb = clamp(outRgb + (ign(p) - 0.5) / 255.0, float3(0.0), float3(1.0));
  return half4(half3(outRgb * outA), half(outA));
}
`;

/**
 * SkSL shader for the voice dictation orb overlay: glossy crystal orb body + voice-reactive concentric soundwaves +
 * horizontal `sminPoly` cancel bridge (Vidro Lima -> Warm Amber -> Coral Red) + vertical `sminPoly` lock fusion +
 * send/cancel optical shockwave ring.
 */
export const DICTATION_BRIDGE_SHADER = `
uniform float2 uSize;
uniform float2 uRestCenter;
uniform float2 uOrbCenter;
uniform float uOrbR;
uniform float2 uLockCenter;
uniform float uLockR;
uniform float uPullX;
uniform float uPullY;
uniform float uVoice;
uniform float uTime;
uniform float uRipple;
uniform float uRippleCancel;
uniform float uDark;
uniform float uAlpha;

float sminPoly(float a, float b, float k) {
  float safeK = max(k, 0.001);
  float h = clamp(0.5 + 0.5 * (b - a) / safeK, 0.0, 1.0);
  return mix(b, a, h) - safeK * h * (1.0 - h);
}

half4 main(float2 p) {
  float alphaMaster = clamp(uAlpha, 0.0, 1.0);
  float rp = clamp(uRipple, 0.0, 1.0);
  float hasRipple = step(0.004, rp) * (1.0 - step(0.996, rp));
  if (alphaMaster <= 0.004 && hasRipple <= 0.0) return half4(0.0);

  // Taper outer effects safely inside canvas edges.
  float edgeClear = min(min(p.x, uSize.x - p.x), min(p.y, uSize.y - p.y));
  float bleedTaper = smoothstep(0.0, 24.0, edgeClear);

  // 3-stop perceptual warning shift: Vidro Lima -> Warm Amber -> Luminous Coral Red.
  float pullX = clamp(uPullX, 0.0, 1.0);
  float w1 = smoothstep(0.18, 0.54, pullX);
  float w2 = smoothstep(0.54, 0.90, pullX);

  float3 limeHi = uDark > 0.5 ? float3(0.886, 1.000, 0.596) : float3(0.796, 1.000, 0.345);
  float3 limeMd = uDark > 0.5 ? float3(0.612, 0.980, 0.020) : float3(0.580, 0.960, 0.020);
  float3 limeLo = uDark > 0.5 ? float3(0.447, 0.831, 0.000) : float3(0.365, 0.745, 0.000);

  float3 amberHi = float3(1.000, 0.920, 0.450);
  float3 amberMd = float3(0.985, 0.745, 0.090);
  float3 amberLo = float3(0.840, 0.460, 0.020);

  float3 coralHi = float3(0.996, 0.675, 0.710);
  float3 coralMd = float3(0.984, 0.380, 0.465);
  float3 coralLo = float3(0.765, 0.125, 0.205);

  float3 hi = mix(mix(limeHi, amberHi, w1), coralHi, w2);
  float3 md = mix(mix(limeMd, amberMd, w1), coralMd, w2);
  float3 lo = mix(mix(limeLo, amberLo, w1), coralLo, w2);

  float voice = clamp(uVoice, 0.0, 1.0);
  float orbR = max(uOrbR, 6.0) * (1.0 + 0.09 * voice);
  float dOrb = length(p - uOrbCenter) - orbR;

  float d = dOrb;

  // Horizontal surface-tension anchor bridge gated on left-drag pull (uPullX > 0.01).
  if (pullX > 0.01) {
    float snap = 1.0 - smoothstep(0.68, 0.95, pullX);
    float anchorR = max(4.0, orbR * (0.42 - 0.20 * pullX)) * snap;
    if (anchorR > 0.8) {
      float dAnchor = length(p - uRestCenter) - anchorR;
      d = sminPoly(d, dAnchor, 24.0 * snap);
    }
  }

  // Vertical upward surface-tension bridge fusing into LockPill (uPullY > 0.01).
  float pullY = clamp(uPullY, 0.0, 1.0);
  if (pullY > 0.01 && uLockR > 1.0) {
    float dLock = length(p - uLockCenter) - uLockR * (0.68 + 0.32 * pullY);
    d = sminPoly(d, dLock, 24.0 * smoothstep(0.02, 0.55, pullY));
  }

  // Concentric expanding acoustic halo & traveling liquid pulse rings.
  float phase = fract(uTime * 1.45);
  float waveR = phase * (28.0 + 26.0 * voice);
  float ringEnv = (1.0 - phase) * (0.34 + 0.48 * voice);
  float waveBand = exp(-pow((max(dOrb, 0.0) - waveR) / 3.4, 2.0)) * ringEnv * bleedTaper;
  float causticHalo = exp(-max(d, 0.0) / (15.0 + 18.0 * voice)) * (0.42 + 0.48 * voice) * bleedTaper;

  float bodyCov = (1.0 - smoothstep(-1.0, 1.0, d)) * bleedTaper;
  float rimDepth = clamp(-d / max(orbR * 0.50, 4.0), 0.0, 1.0);
  float2 nRel = p - uOrbCenter;
  float nLen = max(length(nRel), 1e-4);
  float2 n = nRel / nLen;
  float vy = clamp(0.5 + n.y * 0.46, 0.0, 1.0);
  float3 bodyCol = vy < 0.45 ? mix(hi, md, vy / 0.45) : mix(md, lo, (vy - 0.45) / 0.55);

  float wetTop = pow(max(dot(n, normalize(float2(-0.56, -0.83))), 0.0001), uDark > 0.5 ? 2.6 : 3.8)
    * (1.0 - smoothstep(0.0, 0.72, rimDepth));
  float botBounce = pow(max(dot(n, normalize(float2(0.32, 0.95))), 0.0001), 2.0) * (1.0 - smoothstep(0.0, 0.70, rimDepth));
  bodyCol = mix(bodyCol, float3(0.92, 1.00, 0.62), botBounce * 0.36);
  bodyCol += float3(1.0) * (wetTop * (uDark > 0.5 ? 0.72 : 0.58));

  float edgeLine = smoothstep(-1.5, -0.15, d) * (1.0 - smoothstep(-0.15, 0.9, d));
  if (uDark > 0.5) {
    bodyCol += float3(0.94, 1.00, 0.78) * (edgeLine * 0.58);
  } else {
    float3 tirEdge = mix(float3(0.24, 0.56, 0.00), float3(1.0), wetTop * 0.75 + 0.20);
    bodyCol = mix(bodyCol, tirEdge, edgeLine * 0.74);
  }

  float liveA = clamp(max(bodyCov, max(causticHalo, waveBand)), 0.0, 1.0) * alphaMaster;
  float3 liveRgb = mix(md, clamp(bodyCol, float3(0.0), float3(1.0)), bodyCov);

  // Send / Cancel completion optical shockwave.
  float ripA = 0.0;
  float3 ripRgb = limeMd;
  if (hasRipple > 0.5) {
    float rDist = length(p - uOrbCenter);
    float ringR = 20.0 + rp * 92.0;
    float rW = 11.0 * (1.0 - rp * 0.45);
    float band = exp(-pow((rDist - ringR) / max(rW, 2.0), 2.0)) * (1.0 - rp) * bleedTaper;
    float crest = exp(-pow((rDist - ringR) / 2.6, 2.0)) * (1.0 - rp) * bleedTaper;
    ripA = clamp(band * 0.65 + crest * 0.55, 0.0, 0.95);
    ripRgb = mix(mix(limeMd, coralHi, clamp(uRippleCancel, 0.0, 1.0)), float3(1.0), clamp(crest, 0.0, 0.75));
  }

  float outA = clamp(max(liveA, ripA), 0.0, 1.0);
  float3 outRgb = ripA > liveA ? ripRgb : liveRgb;
  return half4(half3(outRgb * outA), half(outA));
}
`;

/**
 * SkSL shader for NoticeIsland's translucent obsidian smoked glass bevel, vivid bioluminescent Vidro Lima
 * perimeter sweep, internal arrival ripple, and crisp emerald-lime Fresnel rim over iOS BlurView bokeh.
 */
export const ISLAND_BEVEL_SHADER = `
uniform float2 uSize;
uniform float uCornerR;
uniform float uSweep;
uniform float uRipple;
uniform float uActive;
uniform float uDark;
uniform float uGlow;

float sdRoundBox(float2 p, float2 b, float r) {
  float2 q = abs(p) - b + float2(r);
  return length(max(q, float2(0.0))) + min(max(q.x, q.y), 0.0) - r;
}

float ign(float2 p) {
  return fract(52.9829189 * fract(dot(p, float2(0.06711056, 0.00583715))));
}

half4 main(float2 p) {
  float2 center = uSize * 0.5;
  float2 halfSz = max(center - float2(0.5), float2(1.0));
  float safeR = min(max(uCornerR, 1.0), min(halfSz.x, halfSz.y));
  float2 rel = p - center;
  float d = sdRoundBox(rel, halfSz, safeR);
  float cov = 1.0 - smoothstep(-0.85, 0.85, d);
  if (cov <= 0.001) return half4(0.0);

  float depth = max(0.0, -d);
  float bevelW = clamp(min(halfSz.x, halfSz.y) * 0.52, 7.0, 15.0);
  float rimCurve = pow(max(1.0 - smoothstep(0.0, bevelW, depth), 0.0001), 2.1);

  float eps = 0.75;
  float2 g = float2(
    sdRoundBox(rel + float2(eps, 0.0), halfSz, safeR) - sdRoundBox(rel - float2(eps, 0.0), halfSz, safeR),
    sdRoundBox(rel + float2(0.0, eps), halfSz, safeR) - sdRoundBox(rel - float2(0.0, eps), halfSz, safeR)
  );
  float gLen = length(g);
  float2 fn = gLen > 1e-4 ? g / gLen : float2(0.0, -1.0);

  // Translucent smoked center letting BlurView bokeh breathe through, framing bright curved bevels.
  float3 obsidianCore = uDark > 0.5 ? float3(0.036, 0.052, 0.036) : float3(0.052, 0.072, 0.048);
  float3 bevelFrost = uDark > 0.5 ? float3(0.115, 0.165, 0.105) : float3(0.140, 0.205, 0.125);
  float3 glassCol = mix(obsidianCore, bevelFrost, rimCurve * 0.78);

  float wetTop = pow(max(dot(fn, normalize(float2(-0.52, -0.85))), 0.0001), 3.2) * smoothstep(0.22, 0.98, rimCurve);
  float innerBot = pow(max(dot(fn, normalize(float2(0.24, 0.97))), 0.0001), 1.9) * smoothstep(0.24, 0.98, rimCurve);
  glassCol += float3(0.612, 0.980, 0.020) * (innerBot * 0.42 * (0.45 + 0.55 * clamp(uGlow, 0.0, 1.0)));
  glassCol += float3(0.92, 1.00, 0.78) * (wetTop * (uDark > 0.5 ? 0.52 : 0.62));

  // Bioluminescent Vidro Lima perimeter sweep on notice arrival/expand/brand settle.
  float sw = clamp(uSweep, 0.0, 1.0);
  float biolumMask = 0.0;
  if (sw > 0.004 && sw < 0.996) {
    float sweepEnv = smoothstep(0.0, 0.12, sw) * (1.0 - smoothstep(0.75, 1.0, sw));
    float angle = atan(rel.y, rel.x);
    float phase = angle - (sw * 6.2831853 - 1.5707963);
    float biolum = pow(max(0.5 + 0.5 * cos(phase), 0.0001), 5.0) * smoothstep(0.26, 0.98, rimCurve) * sweepEnv;
    biolumMask = biolum * 0.92 * max(0.45, clamp(uGlow, 0.0, 1.0));
    glassCol += float3(0.78, 1.00, 0.28) * biolumMask;
  }

  // Expanding internal arrival/approval optical ripple wave.
  float rp = clamp(uRipple, 0.0, 1.0);
  float ripMask = 0.0;
  if (rp > 0.004 && rp < 0.996) {
    float rippleEnv = smoothstep(0.0, 0.08, rp) * (1.0 - smoothstep(0.55, 1.0, rp));
    float maxDiag = max(length(halfSz), 24.0);
    float ringR = mix(10.0, maxDiag, 1.0 - pow(1.0 - rp, 3.0));
    float ringBand = exp(-pow((length(rel) - ringR) / 18.0, 2.0)) * rippleEnv;
    ripMask = ringBand * 0.58;
    glassCol += float3(0.74, 1.00, 0.24) * ripMask;
  }

  float edgeLine = smoothstep(-1.6, -0.15, d) * (1.0 - smoothstep(-0.15, 0.9, d));
  float3 rimTint = mix(float3(0.52, 0.96, 0.04), float3(0.92, 1.00, 0.74), wetTop * 0.65 + 0.25);
  glassCol += rimTint * (edgeLine * (uDark > 0.5 ? 0.68 : 0.78));

  float centerAlpha = mix(0.22, uDark > 0.5 ? 0.42 : 0.48, clamp(uActive, 0.0, 1.0));
  float bevelAlpha = mix(0.42, 0.86, clamp(uActive, 0.0, 1.0));
  float outA = clamp(max(mix(centerAlpha, bevelAlpha, rimCurve), max(biolumMask * 0.9, max(ripMask, edgeLine * 0.92))), 0.0, 0.95) * cov;
  glassCol = clamp(glassCol + (ign(p) - 0.5) / 255.0, float3(0.0), float3(1.0));
  return half4(half3(glassCol * outA), half(outA));
}
`;

/**
 * Unconstrained outer canvas shader behind NoticeIsland: renders spilled Vidro Lima caustic aura,
 * expanding arrival/approval optical shockwave ring, and the unified `sminPoly` obsidian-emerald
 * liquid neck bridging the hardware camera pill into the pulled-down island.
 */
export const ISLAND_OUTER_SHADER = `
uniform float2 uSize;
uniform float2 uCamCenter;
uniform float2 uCamHalf;
uniform float uCamR;
uniform float2 uIslandCenter;
uniform float2 uIslandHalf;
uniform float uIslandR;
uniform float uDragY;
uniform float uRipple;
uniform float uGlow;
uniform float uDark;
uniform float uAlpha;

float sdRoundBox(float2 p, float2 b, float r) {
  float cr = clamp(r, 1.0, min(b.x, b.y));
  float2 q = abs(p) - b + float2(cr);
  return min(max(q.x, q.y), 0.0) + length(max(q, float2(0.0))) - cr;
}

float sminPoly(float a, float b, float k) {
  if (k <= 0.001) return min(a, b);
  float h = clamp(0.5 + 0.5 * (b - a) / k, 0.0, 1.0);
  return mix(b, a, h) - k * h * (1.0 - h);
}

half4 main(float2 p) {
  float alphaMaster = clamp(uAlpha, 0.0, 1.0);
  if (alphaMaster <= 0.004) return half4(0.0);

  float edgeClear = min(min(p.x, uSize.x - p.x), min(p.y, uSize.y - p.y));
  float bleedTaper = smoothstep(0.0, 12.0, edgeClear);

  // 1. Expanding arrival / approval optical shockwave ring across the top viewport.
  float rip = clamp(uRipple, 0.0, 1.0);
  float ripA = 0.0;
  float3 limeWave = uDark > 0.5 ? float3(0.72, 1.00, 0.24) : float3(0.45, 0.88, 0.02);
  float3 ripRgb = limeWave;
  if (rip > 0.004 && rip < 0.995) {
    float rDist = length(p - uIslandCenter);
    float ringR = mix(36.0, 220.0, 1.0 - pow(1.0 - rip, 2.8));
    float ringEnv = (1.0 - smoothstep(0.42, 1.0, rip)) * smoothstep(0.0, 0.08, rip);
    float band = exp(-pow((rDist - ringR) / 14.0, 2.0)) * ringEnv * bleedTaper;
    float crest = exp(-pow((rDist - ringR) / 3.0, 2.0)) * ringEnv * bleedTaper;
    ripA = clamp(band * 0.56 + crest * 0.65, 0.0, 0.92);
    ripRgb = mix(limeWave, float3(1.0), clamp(crest / max(ripA, 1e-4), 0.0, 0.8));
  }

  // 2. Spilled Vidro Lima caustic aura outside the island perimeter.
  float dIsl = sdRoundBox(p - uIslandCenter, max(uIslandHalf, float2(4.0)), uIslandR);
  float outD = max(0.0, dIsl);
  float glowMult = clamp(uGlow, 0.2, 1.8);
  float causticA = exp(-outD / 16.0) * (uDark > 0.5 ? 0.34 : 0.26) * glowMult * step(-1.0, dIsl) * bleedTaper;

  // 3. Unified sminPoly obsidian-emerald liquid neck bridging hardware camera pill to pulled-down island.
  float neckA = 0.0;
  float3 neckRgb = float3(0.04, 0.06, 0.04);
  if (uDragY > 0.5 && uCamHalf.x > 1.0) {
    float dCam = sdRoundBox(p - uCamCenter, uCamHalf, uCamR);
    float kNeck = 22.0 * smoothstep(0.5, 16.0, uDragY);
    float dUnion = sminPoly(dIsl, dCam, kNeck);
    float cov = 1.0 - smoothstep(-0.85, 0.85, dUnion);
    float maskOutsideIsland = smoothstep(-2.0, 3.0, dIsl);
    float neckRim = smoothstep(-1.6, -0.1, dUnion) * (1.0 - smoothstep(-0.1, 1.0, dUnion));
    neckRgb = mix(float3(0.04, 0.05, 0.04), float3(0.612, 0.980, 0.020), neckRim * 0.72);
    neckA = cov * maskOutsideIsland * clamp(uDragY / 6.0, 0.0, 1.0) * 0.94;
  }

  float outA = clamp(max(neckA, max(causticA, ripA)), 0.0, 1.0) * alphaMaster;
  float3 outRgb = neckA >= max(causticA, ripA)
    ? neckRgb
    : ripA > causticA
      ? ripRgb
      : limeWave;
  return half4(half3(outRgb * outA), half(outA));
}
`;

/**
 * SkSL shader for PullDoug: elastic glossy Vidro Lima liquid droplet + top-edge surface-tension neck,
 * Beer-Lambert 4-stop green fill, wet top-left specular crescent, and expanding optical catch ring.
 */
export const PULL_DROP_SHADER = `
uniform float2 uSize;
uniform float2 uHeadCenter;
uniform float uHeadR;
uniform float uEdgeY;
uniform float uSnapMix;
uniform float uPulse;
uniform float uAlpha;
uniform float uDark;

float sminPoly(float a, float b, float k) {
  float safeK = max(k, 0.001);
  float h = clamp(0.5 + 0.5 * (b - a) / safeK, 0.0, 1.0);
  return mix(b, a, h) - safeK * h * (1.0 - h);
}

half4 main(float2 p) {
  float masterA = clamp(uAlpha, 0.0, 1.0);
  if (masterA <= 0.004 || uEdgeY <= 2.0) return half4(0.0);

  float r = max(uHeadR, 12.0) * 1.18;
  float2 rel = p - uHeadCenter;
  float dDrop = length(rel) - r;

  // Surface-tension meniscus neck fusing top bar (y <= 0) down into the pulled crystal droplet.
  float snap = clamp(uSnapMix, 0.0, 1.0);
  float dBar = p.y - 2.0;
  float kNeck = max(8.0, r * (0.62 - 0.34 * snap));
  float d = p.y < uHeadCenter.y + r * 0.2 ? sminPoly(dDrop, dBar, kNeck) : dDrop;

  // Clip neck cleanly inside viewport gap above list edge.
  float cov = (1.0 - smoothstep(-0.9, 0.9, d)) * (1.0 - smoothstep(-10.0, 2.0, dBar - max(uEdgeY, 4.0) - r));
  float outerGlow = exp(-max(dDrop, 0.0) / 14.0) * (uDark > 0.5 ? 0.42 : 0.30);

  float2 n = length(rel) > 1e-4 ? normalize(rel) : float2(0.0, -1.0);
  float vy = clamp(0.5 + (rel.y / max(r * 2.0, 1.0)), 0.0, 1.0);
  float3 hi = uDark > 0.5 ? float3(0.886, 1.000, 0.596) : float3(0.796, 1.000, 0.345);
  float3 md = float3(0.612, 0.980, 0.020);
  float3 lo = uDark > 0.5 ? float3(0.447, 0.831, 0.000) : float3(0.365, 0.745, 0.000);
  float3 dropCol = vy < 0.45 ? mix(hi, md, vy / 0.45) : mix(md, lo, (vy - 0.45) / 0.55);

  float rim = clamp(1.0 - max(0.0, -d) / max(r * 0.45, 4.0), 0.0, 1.0);
  float wetTop = pow(max(dot(n, normalize(float2(-0.56, -0.83))), 0.0001), 3.0) * smoothstep(0.2, 0.95, rim);
  dropCol += float3(1.0) * (wetTop * (uDark > 0.5 ? 0.65 : 0.55));
  float edgeLine = smoothstep(-1.5, -0.15, d) * (1.0 - smoothstep(-0.15, 0.9, d));
  dropCol += float3(0.94, 1.00, 0.76) * (edgeLine * 0.52);

  // Expanding optical catch ring when refresh locks in.
  float pl = clamp(uPulse, 0.0, 1.0);
  float pulseA = 0.0;
  if (pl > 0.005 && pl < 0.995) {
    float ringR = r * (0.95 + 1.15 * (1.0 - pow(1.0 - pl, 3.0)));
    float ringBand = exp(-pow((length(rel) - ringR) / 4.0, 2.0)) * (1.0 - pl);
    pulseA = ringBand * 0.85;
  }

  float dropA = clamp(max(cov * 0.62, outerGlow), 0.0, 0.78);
  float outA = clamp(max(dropA, pulseA), 0.0, 1.0) * masterA;
  float3 outRgb = pulseA > dropA ? float3(0.88, 1.00, 0.52) : mix(md, dropCol, cov);
  return half4(half3(outRgb * outA), half(outA));
}
`;

/**
 * SkSL shader for SendPop: luminous Vidro Lima caustic swell behind the Send button + crisp expanding
 * optical shockwave ring + staggered second harmonic turbo ring for Hold-to-Send-Now.
 */
export const SEND_SHOCKWAVE_SHADER = `
uniform float2 uSize;
uniform float2 uCenter;
uniform float uBtnR;
uniform float uWave1;
uniform float uWave2;
uniform float uSwell;
uniform float uDark;

half4 main(float2 p) {
  float2 rel = p - uCenter;
  float dist = length(rel);
  float edgeClear = min(min(p.x, uSize.x - p.x), min(p.y, uSize.y - p.y));
  float bleedTaper = smoothstep(0.0, 12.0, edgeClear);

  float sw = clamp(uSwell, 0.0, 1.0);
  float outD = max(0.0, dist - max(uBtnR, 8.0));
  float swellA = exp(-outD / 14.0) * sw * (uDark > 0.5 ? 0.58 : 0.42) * bleedTaper;
  float3 lime = uDark > 0.5 ? float3(0.612, 0.980, 0.020) : float3(0.420, 0.840, 0.020);
  float3 hi = float3(0.92, 1.00, 0.72);

  float w1 = clamp(uWave1, 0.0, 1.0);
  float w1Env = smoothstep(0.0, 0.08, w1) * (1.0 - smoothstep(0.45, 1.0, w1)) * step(0.004, w1);
  float r1 = mix(max(uBtnR, 8.0), max(uBtnR, 8.0) + 52.0, 1.0 - pow(1.0 - w1, 3.0));
  float b1 = exp(-pow((dist - r1) / 9.5, 2.0)) * w1Env * bleedTaper;
  float c1 = exp(-pow((dist - r1) / 2.2, 2.0)) * w1Env * bleedTaper;

  float w2 = clamp(uWave2, 0.0, 1.0);
  float w2Env = smoothstep(0.0, 0.08, w2) * (1.0 - smoothstep(0.45, 1.0, w2)) * step(0.004, w2);
  float r2 = mix(max(uBtnR, 8.0), max(uBtnR, 8.0) + 64.0, 1.0 - pow(1.0 - w2, 3.0));
  float b2 = exp(-pow((dist - r2) / 10.5, 2.0)) * w2Env * bleedTaper;
  float c2 = exp(-pow((dist - r2) / 2.4, 2.0)) * w2Env * bleedTaper;

  float totalWaveA = clamp(b1 * 0.58 + c1 * 0.72 + b2 * 0.50 + c2 * 0.65, 0.0, 0.96);
  float outA = clamp(max(swellA, totalWaveA), 0.0, 0.98);
  if (outA <= 0.003) return half4(0.0);

  float coreMix = clamp((c1 + c2) / max(totalWaveA, 1e-4), 0.0, 1.0);
  float3 waveRgb = mix(lime, hi, coreMix);
  float3 outRgb = totalWaveA > swellA ? waveRgb : mix(lime, hi, 0.35);
  return half4(half3(outRgb * outA), half(outA));
}
`;
