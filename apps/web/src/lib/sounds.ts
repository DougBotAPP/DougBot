import { type SoundName, setSoundPlayer } from "@dougbot/client/lib/sounds";
import { DEFAULT_SOUND_STYLE, isSoundStyle, SOUNDS, type SoundStyle } from "@dougbot/ui/sfx";
import { soundUrl } from "@dougbot/ui/sfx/urls";
import { STORAGE_KEYS, sessionStore, storage } from "./storage";

/**
 * The app's sounds on the web and in the desktop app (ADR 0070): each file read once, played through Web Audio,
 * low. The choice (a style, or off) belongs to this device, like the theme.
 */
export type SoundChoice = SoundStyle | "off";

const CHANGE_EVENT = "dougbot:sounds";
/** A cue under the conversation, never over it. */
const VOLUME = 0.35;
/** The same sound twice this close is one (a burst of events). */
const REPEAT_MS = 150;

const read = (): SoundChoice => {
  const saved = storage.get(STORAGE_KEYS.sounds);
  return saved === "off" || isSoundStyle(saved) ? saved : DEFAULT_SOUND_STYLE;
};
let choice: SoundChoice = read();

export const soundChoice = () => choice;
export const onSoundChoiceChange = (cb: () => void) => {
  window.addEventListener(CHANGE_EVENT, cb);
  return () => window.removeEventListener(CHANGE_EVENT, cb);
};
/** Saves the choice and lets the person hear the new style. */
export function setSoundChoice(next: SoundChoice) {
  choice = next;
  storage.set(STORAGE_KEYS.sounds, next);
  window.dispatchEvent(new Event(CHANGE_EVENT));
  play("mention");
  readAhead();
}

let ctx: AudioContext | null = null;
let out: GainNode | null = null;
const buffers = new Map<string, Promise<AudioBuffer>>();
const lastPlayed = new Map<SoundName, number>();
let unlocked = false;
/** Suspend the AudioContext this long after the last sound ends so idle tabs release audio hardware (ADR 0228). */
const RELEASE_MS = 1500;
/** Drop queued sounds if context resume takes longer than this (late cue is worse than none). */
const LATE_MS = 1000;
let releaseTimer: ReturnType<typeof setTimeout> | undefined;
let playingUntil = 0;

function releaseLater(c: AudioContext) {
  clearTimeout(releaseTimer);
  const left = Math.max(0, playingUntil - c.currentTime) * 1000;
  releaseTimer = setTimeout(() => {
    releaseTimer = undefined;
    if (c.state === "running") c.suspend().catch(() => {});
  }, left + RELEASE_MS);
}

function audio(): AudioContext | null {
  if (ctx) return ctx;
  if (typeof AudioContext === "undefined") return null;
  ctx = new AudioContext();
  out = ctx.createGain();
  out.gain.value = VOLUME;
  out.connect(ctx.destination);
  return ctx;
}

function buffer(c: AudioContext, style: SoundStyle, name: SoundName) {
  const key = `${style}/${name}`;
  let b = buffers.get(key);
  if (!b) {
    b = fetch(soundUrl(style, name)).then(async (file) => {
      if (!file.ok) throw new Error(`sound ${key}: ${file.status}`);
      return c.decodeAudioData(await file.arrayBuffer());
    });
    buffers.set(key, b);
    // One that didn't come (offline) is asked for again the next time it plays.
    b.catch(() => buffers.delete(key));
  }
  return b;
}

/** The chosen style's files read before they are needed, so the first of each isn't late. */
function readAhead() {
  if (choice === "off" || !ctx || !unlocked) return;
  for (const name of SOUNDS) buffer(ctx, choice, name).catch(() => {});
}

function play(name: SoundName) {
  if (choice === "off") return;
  const c = audio();
  // Before the first click or key the browser keeps audio off: nothing plays (late is worse than none).
  if (!c || !out || !unlocked) return;
  const now = performance.now();
  if (now - (lastPlayed.get(name) ?? -Infinity) < REPEAT_MS) return;
  lastPlayed.set(name, now);
  const start = (sound: AudioBuffer) => {
    if (!out || c.state !== "running" || performance.now() - now > LATE_MS) return;
    const source = c.createBufferSource();
    source.buffer = sound;
    source.connect(out);
    source.start();
    playingUntil = Math.max(playingUntil, c.currentTime + sound.duration);
    releaseLater(c);
  };
  const running = c.state === "running" ? undefined : c.resume();
  Promise.all([buffer(c, choice, name), running]).then(
    ([sound]) => start(sound),
    () => {},
  );
}

/**
 * The tab that had the person last: with the app open in several tabs, only that one plays what arrives while
 * hidden (each tab gets the same events).
 */
const TAB_ID = sessionStore.get(STORAGE_KEYS.soundTab) ?? Math.random().toString(36).slice(2);
sessionStore.set(STORAGE_KEYS.soundTab, TAB_ID);
const markActive = () => {
  if (document.visibilityState === "visible") storage.set(STORAGE_KEYS.soundTab, TAB_ID);
};

/** Whether a notification's sound is this tab's to play. */
export const notificationsAreMine = () =>
  document.visibilityState === "visible" || storage.get(STORAGE_KEYS.soundTab) === TAB_ID;

/** Once at start: the player for the shared code, and audio switched on by the person's first gesture. */
export function installSounds() {
  setSoundPlayer(play);
  markActive();
  document.addEventListener("visibilitychange", markActive);
  window.addEventListener("focus", markActive);
  // Defer AudioContext construction off the synchronous first-keystroke/pointerdown frame while staying inside
  // the browser's transient user-activation window so autoplay unlock semantics are preserved.
  let unlockScheduled = false;
  const doUnlock = () => {
    unlockScheduled = false;
    if (unlocked) return;
    const c = audio();
    if (!c) return;
    c.resume()
      .then(() => {
        if (c.state !== "running") return;
        unlocked = true;
        readAhead();
        window.removeEventListener("pointerdown", unlock, true);
        window.removeEventListener("keydown", unlock, true);
        // Suspend right away after unlock until a real cue needs audio output.
        releaseLater(c);
      })
      .catch(() => {});
  };
  const unlock = () => {
    if (unlocked || unlockScheduled) return;
    unlockScheduled = true;
    setTimeout(doUnlock, 0);
  };
  window.addEventListener("pointerdown", unlock, true);
  window.addEventListener("keydown", unlock, true);
}
