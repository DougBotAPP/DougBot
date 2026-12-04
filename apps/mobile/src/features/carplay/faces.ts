import type { CarState } from "./logic";

/**
 * How the Doug looks in each state on the car's voice screen (docs/adr/doug-0130-carplay-voice.md): his eyes say the
 * state, and the frames move him. Read by scripts/carplay-faces.ts, which draws them, and by the native side, which
 * plays them over `seconds` (Apple takes 0.3 to 5). Pure data, so a test holds them to Apple's numbers.
 */
interface Frame {
  scale: number;
  dx: number;
  glow: number;
  look?: { estado?: string; olhar?: string };
}
export interface CarFace {
  look: { estado?: string; olhar?: string };
  seconds: number;
  frames: Frame[];
}

const breath = (n: number, glow: [number, number], grow: number) =>
  Array.from({ length: n }, (_, i) => {
    const t = (1 - Math.cos((i / n) * 2 * Math.PI)) / 2;
    return { scale: 1 + grow * t, dx: 0, glow: glow[0] + (glow[1] - glow[0]) * t };
  });

export const CAR_FACES: Record<CarState | "notice", CarFace> = {
  // Calling: eyes open, a slow light.
  connecting: { look: { olhar: "atento" }, seconds: 2, frames: breath(6, [0.08, 0.3], 0) },
  // Listening: breathing, and a blink now and then.
  listening: {
    look: { olhar: "atento" },
    seconds: 3,
    frames: breath(6, [0.18, 0.42], 0.03).map((f, i) => (i === 3 ? { ...f, look: { olhar: "dormindo" } } : f)),
  },
  // Working: looking aside at the work, swaying a little.
  thinking: {
    look: { olhar: "trabalhando" },
    seconds: 2.4,
    frames: Array.from({ length: 6 }, (_, i) => ({ scale: 1, dx: 3 * Math.sin((i / 6) * 2 * Math.PI), glow: 0.16 })),
  },
  // Speaking: smiling eyes, a quick pulse.
  speaking: { look: { olhar: "feliz" }, seconds: 0.6, frames: breath(4, [0.35, 0.62], 0.06) },
  // Microphone off: eyes closed, no light.
  muted: { look: { estado: "dormindo" }, seconds: 1, frames: [{ scale: 1, dx: 0, glow: 0 }] },
  // A notice or ready to talk: still, eyes open.
  notice: { look: { olhar: "atento" }, seconds: 1, frames: [{ scale: 1, dx: 0, glow: 0.14 }] },
};
