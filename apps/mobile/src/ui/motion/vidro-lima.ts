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
  const radius = r1 + (r0 - r1) * (1 - u) ** 2.25;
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
 * SkSL shader for the Vidro Lima crystal orb / rounded squircle morph (`LaunchSplash` and `DougStage` aura).
 * Outputs premultiplied RGBA so transparent regions composite cleanly over live UI behind the orb.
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
  col = mix(col, float3(1.0), topSun * (dark > 0.5 ? 0.32 : 0.16));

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
  float haloA = exp(-outDist / max(safeR * 0.42, 4.0)) * (0.28 + 0.72 * causticArc) * (uDark > 0.5 ? 0.52 : 0.34) * haloTaper;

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
    glassCol += rimCol * (edgeLine * 0.55);
  } else {
    float3 lightEdge = mix(float3(0.26, 0.58, 0.00), float3(0.98, 1.00, 0.94), wetTopLeft * 0.85 + 0.15);
    glassCol = mix(glassCol, lightEdge, edgeLine * 0.82);
  }

  float outerA = max(shadowA, haloA) * (1.0 - cov);
  float3 outerRgb = mix(float3(0.0), haloColor, haloA / max(outerA, 1e-4));
  float outA = clamp(cov + outerA, 0.0, 1.0) * clamp(uOpacity, 0.0, 1.0);
  float3 rgb = mix(outerRgb, clamp(glassCol, float3(0.0), float3(1.0)), cov);

  // 1-LSB interleaved gradient noise dithering prevents dark OLED gradient banding.
  float dither = (ign(p) - 0.5) / 255.0;
  rgb = clamp(rgb + dither * step(0.01, cov), float3(0.0), float3(1.0));
  return half4(half3(rgb * outA), half(outA));
}
`;

/**
 * SkSL shader for the voice call orb organic `sminPoly` metaball halo and liquid Vidro Lima crystal bloom.
 * Alpha tapers cleanly to zero within the bounding circle so no rectangular canvas edge is ever visible.
 */
export const VOICE_METABALL_SHADER = `
uniform float2 uSize;
uniform float uTime;
uniform float uLevel;
uniform float uBreath;
uniform float uDark;
uniform float3 uGlowRgb;
uniform float uActive;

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
  float baseOrbR = maxR * 0.54;
  float lv = clamp(uLevel, 0.0, 1.5);
  float k = baseOrbR * (0.28 + 0.14 * lv);

  float2 rel = p - center;
  float dC = length(rel) - baseOrbR * (1.0 + 0.05 * uBreath + 0.09 * min(1.0, lv * 1.4));

  // Four orbiting metaball lobes driven by time + voice amplitude.
  float amp = baseOrbR * (0.14 + 0.24 * lv) * uActive;
  float orbSub = baseOrbR * (0.34 + 0.06 * lv);
  float2 o0 = float2(cos(uTime * 1.15), sin(uTime * 0.92)) * amp;
  float2 o1 = float2(cos(uTime * 0.87 + 1.9), sin(uTime * 1.31 + 1.9)) * amp;
  float2 o2 = float2(cos(-uTime * 1.05 + 3.7), sin(uTime * 0.79 + 3.7)) * amp;
  float2 o3 = float2(cos(uTime * 0.95 + 5.1), sin(-uTime * 1.12 + 5.1)) * amp;

  float d = dC;
  d = sminPoly(d, length(rel - o0) - orbSub, k);
  d = sminPoly(d, length(rel - o1) - orbSub * 0.9, k);
  d = sminPoly(d, length(rel - o2) - orbSub * 0.85, k);
  d = sminPoly(d, length(rel - o3) - orbSub * 0.92, k);

  float theta = atan(rel.y, rel.x);
  float dist = length(rel);
  float swirl = 0.5 + 0.5 * sin(theta * 3.0 - dist * 0.07 + uTime * (1.6 + 2.2 * lv));

  float radialFade = 1.0 - smoothstep(maxR * 0.62, maxR, dist);
  float haloFalloff = exp(-max(d, 0.0) / max(baseOrbR * (0.38 + 0.22 * lv), 6.0));
  float outerA = haloFalloff * radialFade * (uDark > 0.5 ? (0.38 + 0.28 * lv) : (0.22 + 0.20 * lv));

  float bodyMask = (1.0 - smoothstep(-1.5, 1.5, d)) * radialFade;
  float innerRim = smoothstep(0.0, max(baseOrbR * 0.35, 4.0), -d);
  float fresnel = pow(1.0 - innerRim, 2.0);
  float2 specOff = rel + float2(baseOrbR * 0.34, baseOrbR * 0.38);
  float spec = exp(-dot(specOff, specOff) / max(baseOrbR * baseOrbR * 0.36, 12.0));

  float3 tint = uGlowRgb;
  float3 bodyCol = mix(tint * (uDark > 0.5 ? 0.35 : 0.62), tint, 0.45 + 0.45 * swirl);
  bodyCol += tint * (0.28 + 0.30 * lv) * fresnel;
  bodyCol += float3(1.0) * (fresnel * 0.26 + spec * (uDark > 0.5 ? 0.22 : 0.34));

  float alpha = clamp(max(outerA, bodyMask * (uDark > 0.5 ? 0.46 : 0.34)), 0.0, 1.0);
  float3 rgb = mix(tint, clamp(bodyCol, float3(0.0), float3(1.0)), bodyMask);
  float dither = (ign(p) - 0.5) / 255.0;
  rgb = clamp(rgb + dither * step(0.005, alpha), float3(0.0), float3(1.0));
  return half4(half3(rgb * alpha), half(alpha));
}
`;

/**
 * SkSL shader for the rising liquid Vidro Lima meniscus inside HoldButton, plus confirmation burst.
 * Clips cleanly to the rounded button pill with premultiplied RGBA output.
 */
export const HOLD_LIQUID_SHADER = `
uniform float2 uSize;
uniform float uRadius;
uniform float uFill;
uniform float uTime;
uniform float uBurst;
uniform float uDark;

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
  float safeR = min(max(uRadius, 1.0), min(halfSz.x, halfSz.y));
  float2 rel = p - center;
  float d = sdRoundBox(rel, halfSz, safeR);
  float pillMask = 1.0 - smoothstep(-0.75, 0.75, d);
  if (pillMask <= 0.001) return half4(0.0);

  float u = clamp(p.x / max(uSize.x, 1.0), 0.0, 1.0);
  float v = clamp(p.y / max(uSize.y, 1.0), 0.0, 1.0);
  float fill = clamp(uFill, 0.0, 1.0);

  // Horizontal progression combined with slight vertical meniscus rise and dual-harmonic surface wave.
  float meniscusBase = mix(-0.08, 1.08, fill);
  float waveAmp = (1.0 - smoothstep(0.86, 1.0, fill)) * smoothstep(0.0, 0.08, fill) * 0.045;
  float wave = sin(v * 9.5 + uTime * 7.5) * waveAmp + cos(v * 15.0 - uTime * 5.2) * (waveAmp * 0.45);
  float boundaryU = meniscusBase + wave + (1.0 - v) * 0.025 * (1.0 - fill);
  float liquidCov = (1.0 - smoothstep(boundaryU - 0.018, boundaryU + 0.018, u)) * step(0.004, fill);

  float3 restBg = uDark > 0.5
    ? mix(float3(0.42, 0.66, 0.05), float3(0.32, 0.52, 0.04), v)
    : mix(float3(0.76, 0.97, 0.36), float3(0.68, 0.91, 0.24), v);

  float3 s0 = uDark > 0.5 ? float3(0.886, 1.000, 0.596) : float3(0.796, 1.000, 0.345);
  float3 s1 = uDark > 0.5 ? float3(0.808, 1.000, 0.388) : float3(0.686, 0.992, 0.140);
  float3 s2 = float3(0.612, 0.980, 0.020);
  float3 s3 = uDark > 0.5 ? float3(0.447, 0.831, 0.000) : float3(0.365, 0.745, 0.000);
  float3 liqCol = v < 0.30
    ? mix(s0, s1, v / 0.30)
    : v < 0.68
      ? mix(s1, s2, (v - 0.30) / 0.38)
      : mix(s2, s3, (v - 0.68) / 0.32);

  float caustic = 0.5 + 0.5 * sin(rel.x * 0.075 - uTime * 4.6 + sin(rel.y * 0.14 + uTime * 2.1) * 1.4);
  liqCol = mix(liqCol, float3(0.90, 1.00, 0.52), pow(max(caustic, 0.0001), 2.2) * (uDark > 0.5 ? 0.22 : 0.16));

  float crest = exp(-pow((u - boundaryU) / 0.024, 2.0)) * step(0.01, fill) * (1.0 - smoothstep(0.92, 1.0, fill));
  liqCol += float3(0.95, 1.00, 0.75) * (crest * (uDark > 0.5 ? 0.62 : 0.45));

  float topGloss = exp(-pow((v - 0.10) * 5.2, 2.0));
  liqCol = mix(liqCol, float3(1.0), topGloss * (uDark > 0.5 ? 0.30 : 0.22));

  float burst = clamp(uBurst, 0.0, 1.0);
  float burstEnv = (1.0 - smoothstep(0.0, 1.0, burst)) * step(0.005, burst);
  float radialWave = exp(-pow((length(rel) - burst * uSize.x * 0.75) / 22.0, 2.0)) * burstEnv;

  float3 col = mix(restBg, liqCol, liquidCov);
  col += float3(0.88, 1.00, 0.58) * (burstEnv * 0.24 + radialWave * 0.42);
  col = clamp(col + (ign(p) - 0.5) / 255.0, float3(0.0), float3(1.0));
  return half4(half3(col * pillMask), half(pillMask));
}
`;

/**
 * SkSL shader for the voice dictation orb overlay: acoustic halo rings + horizontal `sminPoly`
 * cancel liquid bridge (3-stop Vidro Lima -> Warm Amber -> Coral Red) + vertical `sminPoly` lock fusion.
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
uniform float uDark;
uniform float uAlpha;

float sminPoly(float a, float b, float k) {
  float safeK = max(k, 0.001);
  float h = clamp(0.5 + 0.5 * (b - a) / safeK, 0.0, 1.0);
  return mix(b, a, h) - safeK * h * (1.0 - h);
}

half4 main(float2 p) {
  float alphaMaster = clamp(uAlpha, 0.0, 1.0);
  if (alphaMaster <= 0.004) return half4(0.0);

  // 3-stop perceptual warning shift: Vidro Lima -> Warm Amber -> Luminous Coral Red.
  float w1 = smoothstep(0.0, 0.5, clamp(uPullX, 0.0, 1.0));
  float w2 = smoothstep(0.5, 1.0, clamp(uPullX, 0.0, 1.0));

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
  float orbR = max(uOrbR, 6.0) * (1.0 + 0.08 * voice);
  float dOrb = length(p - uOrbCenter) - orbR;

  float d = dOrb;

  // Horizontal surface-tension anchor bridge gated strictly on left-drag pull (uPullX > 0.01).
  float pullX = clamp(uPullX, 0.0, 1.0);
  if (pullX > 0.01) {
    float snap = 1.0 - smoothstep(0.68, 0.95, pullX);
    float anchorR = max(4.0, orbR * (0.34 - 0.18 * pullX)) * snap;
    if (anchorR > 0.8) {
      float dAnchor = length(p - uRestCenter) - anchorR;
      d = sminPoly(d, dAnchor, 18.0 * snap);
    }
  }

  // Vertical upward surface-tension bridge fusing into LockPill (uPullY > 0.01).
  float pullY = clamp(uPullY, 0.0, 1.0);
  if (pullY > 0.01 && uLockR > 1.0) {
    float dLock = length(p - uLockCenter) - uLockR * (0.65 + 0.35 * pullY);
    d = sminPoly(d, dLock, 20.0 * smoothstep(0.02, 0.55, pullY));
  }

  // Expanding voice-reactive acoustic halo ring around the held orb.
  float halo = exp(-max(dOrb, 0.0) / (14.0 + 16.0 * voice)) * (0.32 + 0.46 * voice);
  float ringDist = abs(dOrb - (4.0 + 14.0 * voice));
  float pulseRing = exp(-pow(ringDist / 2.2, 2.0)) * (0.18 + 0.42 * voice);

  float bodyCov = 1.0 - smoothstep(-1.0, 1.0, d);
  float rimDepth = clamp(-d / max(orbR * 0.45, 4.0), 0.0, 1.0);
  float2 nRel = p - uOrbCenter;
  float nLen = max(length(nRel), 1e-4);
  float2 n = nRel / nLen;
  float vy = clamp(0.5 + n.y * 0.46, 0.0, 1.0);
  float3 bodyCol = vy < 0.45 ? mix(hi, md, vy / 0.45) : mix(md, lo, (vy - 0.45) / 0.55);

  float wetTop = pow(max(dot(n, normalize(float2(-0.56, -0.83))), 0.0001), uDark > 0.5 ? 2.8 : 4.0)
    * (1.0 - smoothstep(0.0, 0.65, rimDepth));
  bodyCol += float3(1.0) * (wetTop * (uDark > 0.5 ? 0.62 : 0.50));

  float edgeLine = smoothstep(-1.4, -0.15, d) * (1.0 - smoothstep(-0.15, 0.9, d));
  if (uDark > 0.5) {
    bodyCol += float3(0.92, 1.00, 0.72) * (edgeLine * 0.48);
  } else {
    float3 tirEdge = mix(float3(0.24, 0.56, 0.00), float3(1.0), wetTop * 0.7 + 0.2);
    bodyCol = mix(bodyCol, tirEdge, edgeLine * 0.72);
  }

  float outA = clamp(max(bodyCov, max(halo, pulseRing)), 0.0, 1.0) * alphaMaster;
  float3 outRgb = mix(md, clamp(bodyCol, float3(0.0), float3(1.0)), bodyCov);
  return half4(half3(outRgb * outA), half(outA));
}
`;

/**
 * SkSL shader for NoticeIsland's smoked obsidian bevel, bioluminescent Vidro Lima perimeter sweep,
 * and arrival/approval shockwave ripple. Keeps the center velvety dark for white text legibility.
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
  float bevelW = clamp(min(halfSz.x, halfSz.y) * 0.45, 6.0, 14.0);
  float rimCurve = pow(max(1.0 - smoothstep(0.0, bevelW, depth), 0.0001), 2.2);

  float eps = 0.75;
  float2 g = float2(
    sdRoundBox(rel + float2(eps, 0.0), halfSz, safeR) - sdRoundBox(rel - float2(eps, 0.0), halfSz, safeR),
    sdRoundBox(rel + float2(0.0, eps), halfSz, safeR) - sdRoundBox(rel - float2(0.0, eps), halfSz, safeR)
  );
  float gLen = length(g);
  float2 fn = gLen > 1e-4 ? g / gLen : float2(0.0, -1.0);

  // Obsidian smoked dark core in both Escuro and Claro for sharp white notice copy legibility.
  float3 obsidianCore = uDark > 0.5 ? float3(0.036, 0.048, 0.036) : float3(0.056, 0.076, 0.050);
  float3 bevelFrost = uDark > 0.5 ? float3(0.085, 0.115, 0.080) : float3(0.115, 0.155, 0.105);
  float3 glassCol = mix(obsidianCore, bevelFrost, rimCurve * 0.65);

  float wetTop = pow(max(dot(fn, normalize(float2(-0.52, -0.85))), 0.0001), 3.4) * smoothstep(0.26, 0.98, rimCurve);
  float innerBot = pow(max(dot(fn, normalize(float2(0.24, 0.97))), 0.0001), 2.0) * smoothstep(0.28, 0.98, rimCurve);
  glassCol += float3(0.612, 0.980, 0.020) * (innerBot * 0.24 * (0.4 + 0.6 * clamp(uGlow, 0.0, 1.0)));
  glassCol += float3(0.88, 1.00, 0.72) * (wetTop * (uDark > 0.5 ? 0.34 : 0.42));

  // One-shot bioluminescent Vidro Lima perimeter sweep on notice arrival/state change.
  float sw = clamp(uSweep, 0.0, 1.0);
  if (sw > 0.004 && sw < 0.996) {
    float sweepEnv = smoothstep(0.0, 0.15, sw) * (1.0 - smoothstep(0.75, 1.0, sw));
    float angle = atan(rel.y, rel.x);
    float phase = angle - (sw * 6.2831853 - 1.5707963);
    float biolum = pow(max(0.5 + 0.5 * cos(phase), 0.0001), 6.0) * smoothstep(0.32, 0.98, rimCurve) * sweepEnv;
    glassCol += float3(0.75, 1.00, 0.24) * (biolum * 0.48 * max(0.35, uActive));
  }

  // Expanding internal arrival/approval optical ripple wave.
  float rp = clamp(uRipple, 0.0, 1.0);
  if (rp > 0.004 && rp < 0.996) {
    float rippleEnv = smoothstep(0.0, 0.10, rp) * (1.0 - smoothstep(0.55, 1.0, rp));
    float maxDiag = max(length(halfSz), 24.0);
    float ringR = mix(10.0, maxDiag, 1.0 - pow(1.0 - rp, 3.0));
    float ringBand = exp(-pow((length(rel) - ringR) / 18.0, 2.0)) * rippleEnv;
    glassCol += float3(0.70, 1.00, 0.22) * (ringBand * 0.32);
  }

  float edgeLine = smoothstep(-1.5, -0.15, d) * (1.0 - smoothstep(-0.15, 0.9, d));
  float3 rimTint = mix(float3(0.48, 0.92, 0.04), float3(0.90, 1.00, 0.68), wetTop * 0.65 + 0.25);
  glassCol += rimTint * (edgeLine * (uDark > 0.5 ? 0.48 : 0.62));

  float outA = mix(uDark > 0.5 ? 0.55 : 0.68, uDark > 0.5 ? 0.88 : 0.90, clamp(uActive, 0.0, 1.0)) * cov;
  glassCol = clamp(glassCol + (ign(p) - 0.5) / 255.0, float3(0.0), float3(1.0));
  return half4(half3(glassCol * outA), half(outA));
}
`;
