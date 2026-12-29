import { type AgentColorName, bodyTones, mixHex } from "@dougbot/ui/agent/engine";

/** The 3×3 ring the orbit walks, clockwise from the top-left. */
export const RING: readonly (readonly [number, number])[] = [
  [0, 0],
  [1, 0],
  [2, 0],
  [2, 1],
  [2, 2],
  [1, 2],
  [0, 2],
  [0, 1],
];

/** Which ring cell leads at time `ms` (one step every 110 ms; 0 when still). */
export const orbitHead = (ms: number, still = false) => (still ? 0 : Math.floor(ms / 110) % 8);

interface OrbitCell {
  readonly x: number;
  readonly y: number;
  readonly color: string;
  readonly opacity: number;
}

interface InkOrbitCell {
  readonly x: number;
  readonly y: number;
  readonly opacity: number;
}

/** Maximum `(color, surface)` orbit palettes cached (8 precomputed frames each). */
const MAX_ORBIT_PALETTES = 32;
const orbitPaletteCache = new Map<string, readonly (readonly OrbitCell[])[]>();

function buildOrbitFrames(color: AgentColorName, surface: string): readonly (readonly OrbitCell[])[] {
  const tn = bodyTones(color);
  const faint = mixHex(tn[tn.length - 1] ?? "#999999", surface, 0.55);
  const frames: (readonly OrbitCell[])[] = new Array(8);
  for (let head = 0; head < 8; head++) {
    frames[head] = RING.map(([x, y], k) => {
      const age = (head - k + 8) % 8;
      const fill = age === 0 ? tn[0] : age === 1 ? tn[1] : age === 2 ? tn[2] : faint;
      return { x, y, color: fill ?? faint, opacity: age <= 2 ? 1 : 0.5 };
    });
  }
  return frames;
}

/** Each ring cell's color and opacity for a head position, in the agent's body tones over `surface`. */
export function orbitCells(color: AgentColorName, surface: string, head: number): readonly OrbitCell[] {
  const key = `${color}|${surface}`;
  let frames = orbitPaletteCache.get(key);
  if (!frames) {
    frames = buildOrbitFrames(color, surface);
    if (orbitPaletteCache.size >= MAX_ORBIT_PALETTES) {
      const oldest = orbitPaletteCache.keys().next();
      if (!oldest.done) orbitPaletteCache.delete(oldest.value);
    }
    orbitPaletteCache.set(key, frames);
  }
  const idx = head >= 0 && head < 8 && (head | 0) === head ? head : ((Math.trunc(head) % 8) + 8) % 8;
  return frames[idx] as readonly OrbitCell[];
}

/** The neutral orbit's ink opacities by age (head, trail, trail, rest): "enviando", "lê na próxima pausa". */
export const INK_ALPHAS = [1, 0.62, 0.38, 0.16] as const;

const INK_ORBIT_FRAMES: readonly (readonly InkOrbitCell[])[] = Array.from({ length: 8 }, (_, head) =>
  RING.map(([x, y], k) => {
    const age = Math.min(3, (head - k + 8) % 8);
    return { x, y, opacity: INK_ALPHAS[age] ?? 0.16 };
  }),
);

/** Each ring cell's ink opacity for a head position (the neutral orbit, no agent color). */
export const inkOrbitCells = (head: number): readonly InkOrbitCell[] => {
  const idx = head >= 0 && head < 8 && (head | 0) === head ? head : ((Math.trunc(head) % 8) + 8) % 8;
  return INK_ORBIT_FRAMES[idx] as readonly InkOrbitCell[];
};

/** The stop square's opacity: it breathes 1 → 0.6 → 1 every 1.6 s (solid when still). */
export const stopBreath = (ms: number, still = false) => {
  "worklet";
  return still ? 1 : 0.8 + 0.2 * Math.cos((2 * Math.PI * (ms % 1600)) / 1600);
};

/** One breath of the stop square, in ms (`useLoop`'s round for it). */
export const BREATH_MS = 1600;
