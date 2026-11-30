/*
 * The numbers of the pull past a conversation's end (`EndPull.tsx`), as plain worklets: how far before the ring
 * starts, how far until it is full, where it lets go again, and Android's band.
 */

/**
 * The distance pulled before the ring starts: iOS's own band takes the first points of any overscroll (a flick at the
 * end shows some), Android's starts from zero at the finger.
 */
export function pullDeadZone(ios: boolean): number {
  // A worklet: `pullTravel` calls it on the UI thread, where a plain function is a stand-in that throws when called
  // (an iOS pull past a conversation's end closed the app, ADR 0104's addendum of 2026-11-30).
  "worklet";
  return ios ? 37 : 56;
}
/** From the dead zone to a full ring. */
export const PULL_DISTANCE = 48;
/** The ring's ticks: one light tap each. */
export const PULL_STEPS = 12;
/** Once full, the ring lets go only under this share: a finger trembling on the line doesn't tap twice. */
export const DISARM_AT = 0.8;

const ANDROID_BAND = 320;
const ANDROID_BAND_FACTOR = 0.95;

/** The share of the ring a pull of `moved` points fills, 0 to 1. */
export function pullTravel(moved: number, ios: boolean): number {
  "worklet";
  return Math.min(1, Math.max(0, (moved - pullDeadZone(ios)) / PULL_DISTANCE));
}

/** The tick a share is on, and whether it is past the line (given whether it was a moment ago). */
export function pullStep(progress: number, wasArmed: boolean): { step: number; armed: boolean } {
  "worklet";
  return {
    step: Math.floor(progress * PULL_STEPS),
    armed: progress >= 1 || (wasArmed && progress >= DISARM_AT),
  };
}

/** Android's band: the list follows the finger less and less, never past `ANDROID_BAND`. */
export function rubberBand(travel: number): number {
  "worklet";
  return ANDROID_BAND * (1 - 1 / ((travel * ANDROID_BAND_FACTOR) / ANDROID_BAND + 1));
}
