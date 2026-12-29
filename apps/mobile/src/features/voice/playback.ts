import { type AudioPlayer, type AudioSource, createAudioPlayer, setAudioModeAsync } from "expo-audio";
import { claimSound, releaseSound } from "./one-sound";
import { isOver, loadOutcome } from "./playback-rules";

/**
 * One voice plays at a time, in the whole app: a single player that rows take turns on, so a list scrolling past
 * never holds one per message. Position goes to the row's `onProgress` on a timer, outside React.
 */
export interface PlayRequest {
  id: string;
  source: AudioSource;
  durationMs: number;
  from: number;
  speed: number;
  /** Where it is, 0 to 1, and the source's own length in seconds (0 while unknown). */
  onProgress: (fraction: number, totalSeconds: number) => void;
  onEnd: () => void;
  /** It didn't load or play: playback stopped, and the row says so. */
  onError: () => void;
  /** What the lock screen shows while it plays (iOS): who sent it. */
  title?: string;
}

const TICK_MS = 50;
/**
 * The lock screen's controls only on an iPhone: on Android they start a media service the app doesn't declare
 * (app.config.ts keeps expo-audio's background playback off there). Read from Expo's build (`EXPO_OS`), so this file
 * stays free of React Native for its tests.
 */
const ON_IOS = process.env.EXPO_OS === "ios";
let player: AudioPlayer | null = null;
let now: PlayRequest | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
/** Goes up with every stop (each start begins with one): a start that waited sees it was overtaken. */
let turn = 0;
/** The turn whose source the player said it couldn't load. */
let failedTurn = -1;
const listeners = new Set<() => void>();
const say = () => {
  for (const listener of listeners) listener();
};

export const subscribePlayback = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
export const playingId = () => now?.id ?? null;

const totalOf = (p: AudioPlayer, durationMs: number) => (p.duration > 0 ? p.duration : durationMs / 1000);

export function stopPlayback() {
  turn++;
  releaseSound(stopPlayback);
  if (timer) clearInterval(timer);
  timer = null;
  player?.pause();
  if (ON_IOS) {
    try {
      player?.setActiveForLockScreen(false);
    } catch {}
  }
  if (!now) return;
  now = null;
  say();
}

function makePlayer() {
  const p = createAudioPlayer(null, { updateInterval: 100 });
  // A source that fails says so only in this event: `currentStatus`, which the timer reads, never carries the error
  // (expo-audio 58). Without it a row would stay on pause with its wave still.
  p.addListener("playbackStatusUpdate", (status) => {
    if (!status.error) return;
    // While a source loads, the start waiting on it reads this (`loaded`).
    failedTurn = turn;
    if (!now) return;
    const { onError } = now;
    stopPlayback();
    onError();
  });
  return p;
}

/**
 * Waits until the player has loaded what it was handed, as a seek before that is dropped (the voice started from the
 * top whatever the wave said), and a source that never loads would leave the row on pause forever: past
 * `LOAD_WAIT_MS` it is a failure the row says, with Retry.
 */
async function loaded(p: AudioPlayer, mine: number): Promise<"loaded" | "failed" | "overtaken"> {
  const started = Date.now();
  for (;;) {
    const outcome = loadOutcome({
      loaded: p.isLoaded,
      error: failedTurn === mine,
      overtaken: mine !== turn,
      waitedMs: Date.now() - started,
    });
    if (outcome !== "waiting") return outcome;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

export async function startPlayback(request: PlayRequest) {
  stopPlayback();
  claimSound(stopPlayback);
  const mine = turn;
  // Goes on with the screen locked or the app behind another (iOS's `audio` background mode, in app.config.ts; on
  // Android for a few minutes, which a voice message is), and never under another app's sound.
  await setAudioModeAsync({
    allowsRecording: false,
    playsInSilentMode: true,
    interruptionMode: "doNotMix",
    shouldPlayInBackground: true,
  });
  // Stopped, or another one started, while this waited: that one has the player (and the one timer).
  if (mine !== turn) return;
  const p = player ?? makePlayer();
  player = p;
  p.replace(request.source);
  p.setPlaybackRate(request.speed);
  const state = await loaded(p, mine);
  if (state === "overtaken") return;
  if (state === "failed") {
    request.onError();
    return;
  }
  const total = totalOf(p, request.durationMs);
  if (request.from > 0 && total > 0) await p.seekTo(request.from * total);
  if (mine !== turn) return;
  p.play();
  if (ON_IOS && request.title) {
    try {
      p.setActiveForLockScreen(true, { title: request.title });
    } catch {}
  }
  now = request;
  say();
  timer = setInterval(() => {
    if (!now) return;
    const done = p.currentStatus.didJustFinish;
    const total = totalOf(p, now.durationMs);
    const at = total > 0 ? Math.min(1, p.currentTime / total) : 0;
    if (isOver({ fraction: at, leftSeconds: total - p.currentTime, finished: done })) {
      const { onEnd } = now;
      stopPlayback();
      onEnd();
      return;
    }
    now.onProgress(at, p.duration);
  }, TICK_MS);
}

export function seekPlayback(id: string, at: number) {
  if (now?.id !== id || !player) return;
  const total = totalOf(player, now.durationMs);
  void player.seekTo(at * total);
}

export function setPlaybackSpeed(id: string, speed: number) {
  if (now?.id === id) player?.setPlaybackRate(speed);
}

/** Lengths are read one file at a time: a conversation full of sounds opens no more than one extra player. */
let reading: Promise<unknown> = Promise.resolve();

/** A sound file's length in seconds before it plays (its header, not the whole file); 0 when it can't be read. */
export function soundLength(source: AudioSource): Promise<number> {
  const read = async () => {
    const p = createAudioPlayer(source);
    let error = false;
    const heard = p.addListener("playbackStatusUpdate", (status) => {
      if (status.error) error = true;
    });
    const started = Date.now();
    try {
      for (;;) {
        const waitedMs = Date.now() - started;
        const outcome = loadOutcome({ loaded: p.isLoaded && p.duration > 0, error, overtaken: false, waitedMs });
        if (outcome !== "waiting") return outcome === "loaded" ? p.duration : 0;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    } finally {
      heard.remove();
      p.remove();
    }
  };
  const mine = reading.then(read).catch(() => 0);
  reading = mine;
  return mine;
}
