import { voiceSpeedOf } from "@dougbot/client/lib/voice";
import { readValueSync, STORED, writeValue } from "@/lib/storage";

/** The speed voice messages play at, picked on any of them, for all of them, kept on this phone. */
let speed: number | null = null;
const listeners = new Set<() => void>();

export const voiceSpeed = (): number => {
  speed ??= voiceSpeedOf(readValueSync(STORED.voiceSpeed));
  return speed;
};

export const subscribeVoiceSpeed = (cb: () => void) => {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
};

export function setVoiceSpeed(next: number) {
  speed = next;
  void writeValue(STORED.voiceSpeed, String(next));
  for (const cb of listeners) cb();
}
