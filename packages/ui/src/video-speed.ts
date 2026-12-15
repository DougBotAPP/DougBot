/**
 * The speeds a video plays at, in the order its button goes through them, the same on the web and the phone: the
 * faster ones first, then half speed (to look at a cut closely), then back to normal.
 */
export const VIDEO_SPEEDS = [1, 1.5, 2, 0.5] as const;

/** The speed after `speed`; one picked elsewhere (the system's own full-screen controls) goes back to normal. */
export const nextVideoSpeed = (speed: number): number =>
  VIDEO_SPEEDS[(VIDEO_SPEEDS.indexOf(speed as (typeof VIDEO_SPEEDS)[number]) + 1) % VIDEO_SPEEDS.length] ?? 1;
