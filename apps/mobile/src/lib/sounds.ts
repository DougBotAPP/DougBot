import { type SoundName, setSoundPlayer } from "@dougbot/client/lib/sounds";
import { DEFAULT_SOUND_STYLE, isSoundStyle, type SoundStyle } from "@dougbot/ui/sfx";
import { type AudioPlayer, createAudioPlayer, setAudioModeAsync } from "expo-audio";
import { useEffect, useSyncExternalStore } from "react";
import { readValueSync, STORED, writeValue } from "./storage";

/**
 * The app's sounds on the phone (ADR 0070): the files of `@dougbot/ui/sfx`, bundled with the app,
 * played low, mixed with the person's music and silent in silent mode. The choice (a style, or off) belongs to this phone.
 */
export type SoundChoice = SoundStyle | "off";

/** Each sound's file, named one by one: Metro bundles only what a `require` names in full. */
const FILES: Record<SoundStyle, Record<SoundName, number>> = {
  drop: {
    reply: require("@dougbot/ui/sfx/files/drop-reply.mp3"),
    done: require("@dougbot/ui/sfx/files/drop-done.mp3"),
    attention: require("@dougbot/ui/sfx/files/drop-attention.mp3"),
    approved: require("@dougbot/ui/sfx/files/drop-approved.mp3"),
    error: require("@dougbot/ui/sfx/files/drop-error.mp3"),
    stop: require("@dougbot/ui/sfx/files/drop-stop.mp3"),
    mention: require("@dougbot/ui/sfx/files/drop-mention.mp3"),
  },
  harp: {
    reply: require("@dougbot/ui/sfx/files/harp-reply.mp3"),
    done: require("@dougbot/ui/sfx/files/harp-done.mp3"),
    attention: require("@dougbot/ui/sfx/files/harp-attention.mp3"),
    approved: require("@dougbot/ui/sfx/files/harp-approved.mp3"),
    error: require("@dougbot/ui/sfx/files/harp-error.mp3"),
    stop: require("@dougbot/ui/sfx/files/harp-stop.mp3"),
    mention: require("@dougbot/ui/sfx/files/harp-mention.mp3"),
  },
  kalimba: {
    reply: require("@dougbot/ui/sfx/files/kalimba-reply.mp3"),
    done: require("@dougbot/ui/sfx/files/kalimba-done.mp3"),
    attention: require("@dougbot/ui/sfx/files/kalimba-attention.mp3"),
    approved: require("@dougbot/ui/sfx/files/kalimba-approved.mp3"),
    error: require("@dougbot/ui/sfx/files/kalimba-error.mp3"),
    stop: require("@dougbot/ui/sfx/files/kalimba-stop.mp3"),
    mention: require("@dougbot/ui/sfx/files/kalimba-mention.mp3"),
  },
  crystal: {
    reply: require("@dougbot/ui/sfx/files/crystal-reply.mp3"),
    done: require("@dougbot/ui/sfx/files/crystal-done.mp3"),
    attention: require("@dougbot/ui/sfx/files/crystal-attention.mp3"),
    approved: require("@dougbot/ui/sfx/files/crystal-approved.mp3"),
    error: require("@dougbot/ui/sfx/files/crystal-error.mp3"),
    stop: require("@dougbot/ui/sfx/files/crystal-stop.mp3"),
    mention: require("@dougbot/ui/sfx/files/crystal-mention.mp3"),
  },
  breeze: {
    reply: require("@dougbot/ui/sfx/files/breeze-reply.mp3"),
    done: require("@dougbot/ui/sfx/files/breeze-done.mp3"),
    attention: require("@dougbot/ui/sfx/files/breeze-attention.mp3"),
    approved: require("@dougbot/ui/sfx/files/breeze-approved.mp3"),
    error: require("@dougbot/ui/sfx/files/breeze-error.mp3"),
    stop: require("@dougbot/ui/sfx/files/breeze-stop.mp3"),
    mention: require("@dougbot/ui/sfx/files/breeze-mention.mp3"),
  },
};

const VOLUME = 0.45;
const REPEAT_MS = 150;
/** At most one active style's sound cues (7 cues) live at once; switching styles or turning sounds off releases prior native players. */
export const MAX_SOUND_PLAYERS = 7;

const read = (): SoundChoice => {
  const saved = readValueSync(STORED.sounds);
  return saved === "off" || isSoundStyle(saved) ? saved : DEFAULT_SOUND_STYLE;
};
let choice: SoundChoice = read();
const listeners = new Set<() => void>();
const subscribe = (cb: () => void) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};
const current = () => choice;

export const useSoundChoice = () => useSyncExternalStore(subscribe, current, current);

const players = new Map<string, AudioPlayer>();
const lastPlayed = new Map<SoundName, number>();

function disposePlayer(player: AudioPlayer) {
  try {
    player.remove();
  } catch {
    // Player already disposed natively.
  }
}

function releasePlayers(keepPrefix?: string) {
  for (const [key, player] of players) {
    if (keepPrefix && key.startsWith(keepPrefix)) continue;
    disposePlayer(player);
    players.delete(key);
  }
}

/** Saves the choice, releases native players from any previous style (or all when off), and lets the person hear it. */
export function setSoundChoice(next: SoundChoice) {
  choice = next;
  releasePlayers(next === "off" ? undefined : `${next}/`);
  void writeValue(STORED.sounds, next);
  for (const cb of listeners) cb();
  play("mention");
}

function playerFor(style: SoundStyle, name: SoundName) {
  const prefix = `${style}/`;
  const key = `${prefix}${name}`;
  let player = players.get(key);
  if (player) {
    players.delete(key);
    players.set(key, player);
    return player;
  }
  releasePlayers(prefix);
  while (players.size >= MAX_SOUND_PLAYERS) {
    const oldest = players.entries().next();
    if (oldest.done) break;
    disposePlayer(oldest.value[1]);
    players.delete(oldest.value[0]);
  }
  player = createAudioPlayer(FILES[style][name]);
  player.volume = VOLUME;
  players.set(key, player);
  return player;
}

function play(name: SoundName) {
  if (choice === "off") return;
  const now = Date.now();
  if (now - (lastPlayed.get(name) ?? 0) < REPEAT_MS) return;
  lastPlayed.set(name, now);
  try {
    const player = playerFor(choice, name);
    void player.seekTo(0).catch(() => {});
    player.play();
  } catch {
    // No file or no audio: silence, never an error.
  }
}

/** In the signed-in app: the player for the shared code, the audio session. */
export function useSounds() {
  useEffect(() => {
    void setAudioModeAsync({
      playsInSilentMode: false,
      interruptionMode: "mixWithOthers",
      shouldPlayInBackground: false,
    }).catch(() => {});
    setSoundPlayer(play);
    return () => {
      setSoundPlayer(null);
      releasePlayers();
    };
  }, []);
}
