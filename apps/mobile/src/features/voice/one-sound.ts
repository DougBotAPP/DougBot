/**
 * One thing sounds at a time in the whole app: a voice message, a sound file or a video. Starting one stops the one
 * before. Pure, so the players of two libraries (expo-audio's and expo-video's) share it and tests need neither.
 */
let current: (() => void) | null = null;

/** `stop` is about to sound: stops whatever else was. */
export function claimSound(stop: () => void) {
  const before = current;
  current = stop;
  if (before && before !== stop) before();
}

/** `stop` stopped by itself (paused, ended, gone): nothing to stop anymore. */
export function releaseSound(stop: () => void) {
  if (current === stop) current = null;
}
