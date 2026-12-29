import { createSignal } from "@dougbot/client/lib/keyed-listeners";
import { voiceSpeedOf } from "@dougbot/client/lib/voice";
import { readValueSync, STORED, writeValue } from "@/lib/storage";

/** The speed voice messages play at, picked on any of them, for all of them, kept on this phone. */
let speed = voiceSpeedOf(readValueSync(STORED.voiceSpeed));
const listeners = createSignal();

export const voiceSpeed = () => speed;

export const subscribeVoiceSpeed = listeners.subscribe;

export function setVoiceSpeed(next: number) {
  speed = next;
  void writeValue(STORED.voiceSpeed, String(next));
  listeners.notify();
}
