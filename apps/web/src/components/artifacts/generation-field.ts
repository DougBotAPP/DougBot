/**
 * The generation loader's field of dots (`GenerationLoader`): a grid of faint dots and two glows drifting through it,
 * growing with `progress`. Drawn on a 2D canvas, no React, so it can be drawn by itself.
 */
const GRID_GAP = 40 / 3;
const BASE_DOT_RADIUS = 1.1;
const BASE_ALPHA = 0.2;
const ORB_RADIUS_SCALE = 0.5;
const MIN_DOT = 2;
const MAX_DOT = 7;
const FULL_SIZE_PROGRESS = 0.7;
const PROGRESS_NORMALIZER = 0.82;
export const FRAME_MS = 1000 / 30;

export const clamp = (v: number) => Math.min(1, Math.max(0, v));
const smoothstep = (v: number) => {
  const c = clamp(v);
  return c * c * (3 - 2 * c);
};
/** From `from` to `to` and back over `duration` seconds, eased at both ends. */
function pingPong(from: number, to: number, duration: number, elapsed: number) {
  const phase = (elapsed / duration) % 2;
  const tri = phase <= 1 ? phase : 2 - phase;
  return from + ((to - from) * (1 - Math.cos(tri * Math.PI))) / 2;
}
function falloff(radius: number, distance: number) {
  const inner = radius * 0.14;
  const broad = (distance - inner) / Math.max(radius - inner, 0.001);
  const core = (distance - inner) / Math.max(radius * 0.32, 0.001);
  return (1 - smoothstep(broad)) * (1 - smoothstep(core) * 0.12);
}

export function drawField(
  ctx: CanvasRenderingContext2D,
  o: { color: string; ms: number; width: number; height: number; progress: number; still: boolean },
) {
  const { width, height, progress } = o;
  ctx.clearRect(0, 0, width, height);
  if (width < GRID_GAP || height < GRID_GAP) return;
  const columns = Math.floor(width / GRID_GAP);
  const rows = Math.floor(height / GRID_GAP);
  const offX = (width - (columns - 1) * GRID_GAP) / 2;
  const offY = (height - (rows - 1) * GRID_GAP) / 2;
  const t = o.still ? 0 : Math.max(0, o.ms) / 1000;
  const corner = (c: number, r: number) => (c === 0 || c === columns - 1) && (r === 0 || r === rows - 1);
  ctx.save();
  ctx.fillStyle = o.color;
  ctx.globalAlpha = BASE_ALPHA;
  ctx.beginPath();
  for (let c = 0; c < columns; c += 1)
    for (let r = 0; r < rows; r += 1) {
      if (corner(c, r)) continue;
      const x = offX + c * GRID_GAP;
      const y = offY + r * GRID_GAP;
      ctx.moveTo(x + BASE_DOT_RADIUS, y);
      ctx.arc(x, y, BASE_DOT_RADIUS, 0, Math.PI * 2);
    }
  ctx.fill();
  const pf = clamp(progress / PROGRESS_NORMALIZER) ** 1.28;
  const growth = pf * (0.72 - 0.08 * smoothstep((pf - 0.5) / 0.5));
  const ax = pingPong(0.18, 0.82, 3.46, t);
  const ay = pingPong(0.18, 0.82, 4.87, t);
  const bx = pingPong(0.82, 0.18, 4.31, t);
  const by = pingPong(0.82, 0.18, 4.42, t);
  const ar = pingPong(0.35, 0.6, 3.6, t) * ORB_RADIUS_SCALE + growth;
  const br = pingPong(0.43, 0.7, 2.4, t) * ORB_RADIUS_SCALE + growth;
  const strength = o.still ? 0.234 : pingPong(0.105, 0.234, 2.25, t);
  const floor = pingPong(0.58, 0.82, 2.1, t);
  const maxDot = MIN_DOT + (MAX_DOT - MIN_DOT) * smoothstep(progress / FULL_SIZE_PROGRESS);
  const maxR = Math.min(GRID_GAP * 0.48, maxDot / 2);
  for (let c = 0; c < columns; c += 1)
    for (let r = 0; r < rows; r += 1) {
      if (corner(c, r)) continue;
      const nx = columns === 1 ? 0.5 : c / (columns - 1);
      const ny = rows === 1 ? 0.5 : r / (rows - 1);
      const field = Math.max(falloff(ar, Math.hypot(nx - ax, ny - ay)), falloff(br, Math.hypot(nx - bx, ny - by)));
      const radius = maxR * field ** 1.15 * (strength / 0.234);
      if (radius <= 0.2) continue;
      ctx.globalAlpha = floor + (1 - floor) * pf * field ** (0.85 + pf * 1.1) * 0.64;
      ctx.beginPath();
      ctx.arc(offX + c * GRID_GAP, offY + r * GRID_GAP, radius, 0, Math.PI * 2);
      ctx.fill();
    }
  ctx.restore();
}
