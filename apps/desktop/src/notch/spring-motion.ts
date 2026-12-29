export interface Spring {
  response: number;
  dampingFraction: number;
}

export const EASE_OUT = "cubic-bezier(0.23, 1, 0.32, 1)";

export function mix(start: number, end: number, progress: number): number {
  return start + (end - start) * progress;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
    : false;
}

export function springProgress(time: number, spring: Spring): number {
  const angularFrequency = (2 * Math.PI) / spring.response;
  const damping = spring.dampingFraction;
  if (damping === 1) {
    const phase = angularFrequency * time;
    return 1 - Math.exp(-phase) * (1 + phase);
  }

  const dampedFrequency = angularFrequency * Math.sqrt(1 - damping * damping);
  const envelope = Math.exp(-damping * angularFrequency * time);
  const phase = dampedFrequency * time;
  return 1 - envelope * (Math.cos(phase) + (damping * Math.sin(phase)) / Math.sqrt(1 - damping * damping));
}

const springCurveCache = new Map<string, Float64Array>();
const MAX_CURVE_CACHE = 64;
const MATRIX_SCALE_RE = /^matrix\(([^,]+)/;
const BLUR_PX_RE = /blur\(([-\d.]+)px\)/;

function normalizedSpringCurve(spring: Spring, sampleCount: number): Float64Array {
  const key = `${spring.response}:${spring.dampingFraction}:${sampleCount}`;
  let curve = springCurveCache.get(key);
  if (curve) return curve;
  curve = new Float64Array(sampleCount + 1);
  const finalProgress = springProgress(spring.response, spring);
  for (let index = 0; index <= sampleCount; index++) {
    curve[index] =
      index === sampleCount ? 1 : springProgress((index / sampleCount) * spring.response, spring) / finalProgress;
  }
  if (springCurveCache.size >= MAX_CURVE_CACHE) springCurveCache.clear();
  springCurveCache.set(key, curve);
  return curve;
}

export function springKeyframes(spring: Spring, frame: (progress: number) => Keyframe, sampleCount = 32): Keyframe[] {
  const curve = normalizedSpringCurve(spring, sampleCount);
  const keyframes = new Array<Keyframe>(sampleCount + 1);
  const inv = 1 / sampleCount;
  for (let index = 0; index <= sampleCount; index++) {
    keyframes[index] = { ...frame(curve[index] ?? 1), offset: index * inv };
  }
  return keyframes;
}

export function computedScale(transform: string): number {
  if (!transform || transform === "none") return 1;
  const match = MATRIX_SCALE_RE.exec(transform);
  const scale = Number.parseFloat(match?.[1] ?? "");
  return Number.isFinite(scale) ? scale : 1;
}

export function computedBlur(filter: string): number {
  if (!filter || filter === "none") return 0;
  const match = BLUR_PX_RE.exec(filter);
  const blur = Number.parseFloat(match?.[1] ?? "");
  return Number.isFinite(blur) ? blur : 0;
}
