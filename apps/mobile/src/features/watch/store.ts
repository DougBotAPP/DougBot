import { useSyncExternalStore } from "react";
import { readValueSync, STORED, writeValue, writeValueSync } from "@/lib/storage";
import {
  DEFAULT_WATCH_SETTINGS,
  payloadFingerprint,
  signedOutWatchPayload,
  type WatchSettings,
  watchSettingsFrom,
} from "./logic";
import { watchBridge } from "./native";

/**
 * The Apple Watch on this phone: the person's choices for it (kept under `STORED.watch`), what was last sent to it,
 * and a way for any screen to ask for a sync now.
 */
let settings: WatchSettings | null = null;
const listeners = new Set<() => void>();
const syncAsks = new Set<() => void>();
/** The fingerprint of the last payload the watch took: the same one isn't sent again. */
let lastSent: string | null = null;

export const watchSettings = (): WatchSettings => {
  settings ??= watchSettingsFrom(readValueSync(STORED.watch));
  return settings;
};

export function setWatchSettings(patch: Partial<WatchSettings>): void {
  settings = { ...watchSettings(), ...patch };
  writeValueSync(STORED.watch, JSON.stringify(settings));
  for (const fn of listeners) fn();
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};

export const useWatchSettings = () => useSyncExternalStore(subscribe, watchSettings, watchSettings);

/** Sends the payload unless the watch already has it (`force`: send anyway). True: the watch has it now. */
export function sendToWatch(json: string, fingerprint: string, force = false): boolean {
  if (!force && fingerprint === lastSent) return true;
  const sent = watchBridge.syncContext(json);
  lastSent = sent ? fingerprint : null;
  return sent;
}

/** Asks the mounted `WatchInbox` to send the state again now, even unchanged. */
export function requestWatchSync(): void {
  for (const fn of syncAsks) fn();
}

export function onWatchSyncRequest(fn: () => void): () => void {
  syncAsks.add(fn);
  return () => {
    syncAsks.delete(fn);
  };
}

/** Nobody is signed in on this phone any more: the watch forgets the session and every name, and the choices go. */
export function clearWatchSession(): void {
  settings = DEFAULT_WATCH_SETTINGS;
  void writeValue(STORED.watch, null);
  const payload = signedOutWatchPayload();
  sendToWatch(JSON.stringify(payload), payloadFingerprint(payload));
  for (const fn of listeners) fn();
}
