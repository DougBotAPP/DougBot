import { getRandomValues } from "expo-crypto";
import { useSyncExternalStore } from "react";
import { readValueSync, STORED, writeValue } from "@/lib/storage";
import { nativeDerivePbkdf2 } from "./pbkdf2";
import { createAppLockStore } from "./store-core";
import type { AppLockSettings } from "./types";

export { type AppLockPersistence, type AppLockStore, createAppLockStore } from "./store-core";

export const appLockStore = createAppLockStore({
  readSettingsRaw: () => readValueSync(STORED.appLock),
  writeSettingsRaw: (value) => writeValue(STORED.appLock, value),
  readPinRaw: () => readValueSync(STORED.appLockPin),
  writePinRaw: (value) => writeValue(STORED.appLockPin, value),
  randomBytes: (size) => getRandomValues(new Uint8Array(size)),
  deriveKey: nativeDerivePbkdf2,
});

export function useAppLockSettings(): AppLockSettings {
  return useSyncExternalStore(appLockStore.subscribe, appLockStore.getSettings, appLockStore.getSettings);
}
