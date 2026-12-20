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
    send: require("@dougbot/ui/sfx/files/drop-send.mp3"),
    reply: require("@dougbot/ui/sfx/files/drop-reply.mp3"),
    done: require("@dougbot/ui/sfx/files/drop-done.mp3"),
    attention: require("@dougbot/ui/sfx/files/drop-attention.mp3"),
    approved: require("@dougbot/ui/sfx/files/drop-approved.mp3"),
    error: require("@dougbot/ui/sfx/files/drop-error.mp3"),
    stop: require("@dougbot/ui/sfx/files/drop-stop.mp3"),
    mention: require("@dougbot/ui/sfx/files/drop-mention.mp3"),
  },
  harp: {
    send: require("@dougbot/ui/sfx/files/harp-send.mp3"),
    reply: require("@dougbot/ui/sfx/files/harp-reply.mp3"),
    done: require("@dougbot/ui/sfx/files/harp-done.mp3"),
    attention: require("@dougbot/ui/sfx/files/harp-attention.mp3"),
    approved: require("@dougbot/ui/sfx/files/harp-approved.mp3"),
    error: require("@dougbot/ui/sfx/files/harp-error.mp3"),
    stop: require("@dougbot/ui/sfx/files/harp-stop.mp3"),
    mention: require("@dougbot/ui/sfx/files/harp-mention.mp3"),
  },
  kalimba: {
    send: require("@dougbot/ui/sfx/files/kalimba-send.mp3"),
    reply: require("@dougbot/ui/sfx/files/kalimba-reply.mp3"),
    done: require("@dougbot/ui/sfx/files/kalimba-done.mp3"),
    attention: require("@dougbot/ui/sfx/files/kalimba-attention.mp3"),
    approved: require("@dougbot/ui/sfx/files/kalimba-approved.mp3"),
    error: require("@dougbot/ui/sfx/files/kalimba-error.mp3"),
    stop: require("@dougbot/ui/sfx/files/kalimba-stop.mp3"),
    mention: require("@dougbot/ui/sfx/files/kalimba-mention.mp3"),
  },
  crystal: {
    send: require("@dougbot/ui/sfx/files/crystal-send.mp3"),
    reply: require("@dougbot/ui/sfx/files/crystal-reply.mp3"),
    done: require("@dougbot/ui/sfx/files/crystal-done.mp3"),
    attention: require("@dougbot/ui/sfx/files/crystal-attention.mp3"),
    approved: require("@dougbot/ui/sfx/files/crystal-approved.mp3"),
    error: require("@dougbot/ui/sfx/files/crystal-error.mp3"),
    stop: require("@dougbot/ui/sfx/files/crystal-stop.mp3"),
    mention: require("@dougbot/ui/sfx/files/crystal-mention.mp3"),
  },
  breeze: {
    send: require("@dougbot/ui/sfx/files/breeze-send.mp3"),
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

/** Saves the choice and lets the person hear the new style. */
export function setSoundChoice(next: SoundChoice) {
  choice = next;
  void writeValue(STORED.sounds, next);
  for (const cb of listeners) cb();
  play("mention");
}

const players = new Map<string, AudioPlayer>();
const lastPlayed = new Map<SoundName, number>();

function playerFor(style: SoundStyle, name: SoundName) {
  const key = `${style}/${name}`;
  let player = players.get(key);
  if (!player) {
    player = createAudioPlayer(FILES[style][name]);
    player.volume = VOLUME;
    players.set(key, player);
  }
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
    return () => setSoundPlayer(null);
  }, []);
}
