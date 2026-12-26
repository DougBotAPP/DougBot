import { parseAppLockSettings, serializeAppLockSettings } from "./logic";
import {
  applyPinAttempt,
  hashPinAsyncWith,
  lockoutRemainingMs,
  type Pbkdf2DeriveFn,
  PIN_PBKDF2_ITERATIONS,
  type PinAttemptOutcome,
  parsePinRecord,
  serializePinRecord,
  verifyPinHashAsync,
} from "./pin";
import { type AppLockSettings, DEFAULT_APP_LOCK_SETTINGS, type StoredPinRecord } from "./types";

/**
 * Pure reactive store factory for App Lock settings and hashed PIN records.
 * Kept free of Expo / React Native imports so unit tests exercise the exact store logic directly.
 */

export interface AppLockPersistence {
  readSettingsRaw: () => string | null;
  writeSettingsRaw: (value: string | null) => Promise<void>;
  readPinRaw: () => string | null;
  writePinRaw: (value: string | null) => Promise<void>;
  randomBytes: (size: number) => Uint8Array;
  deriveKey?: Pbkdf2DeriveFn | undefined;
  now?: () => number;
}

export interface AppLockStore {
  getSettings: () => AppLockSettings;
  subscribe: (listener: () => void) => () => void;
  saveSettings: (next: AppLockSettings) => Promise<AppLockSettings>;
  getPinRecord: () => StoredPinRecord | null;
  setPin: (pin: string) => Promise<StoredPinRecord>;
  clearPin: () => Promise<void>;
  verifyPin: (pin: string) => Promise<PinAttemptOutcome | null>;
  resetAll: () => Promise<void>;
  /** Reloads cached snapshot from backing persistence (e.g. after sign-out clears SecureStore). */
  refresh: () => void;
}

export function createAppLockStore(persistence: AppLockPersistence): AppLockStore {
  const listeners = new Set<() => void>();
  const now = persistence.now ?? (() => Date.now());

  const loadSnapshot = (): AppLockSettings => {
    const parsed = parseAppLockSettings(persistence.readSettingsRaw());
    const hasStoredPin = parsePinRecord(persistence.readPinRaw()) !== null;
    if (parsed.hasPin && !hasStoredPin) {
      // Repair inconsistent state if the PIN entry was wiped without updating settings.
      return {
        ...parsed,
        hasPin: false,
        enabled: parsed.enabled && parsed.biometricEnabled,
      };
    }
    return parsed;
  };

  let snapshot: AppLockSettings = loadSnapshot();

  const emit = () => {
    for (const listener of listeners) listener();
  };

  const commitSettings = async (next: AppLockSettings): Promise<AppLockSettings> => {
    const normalized = parseAppLockSettings(serializeAppLockSettings(next));
    snapshot = normalized;
    emit();
    await persistence.writeSettingsRaw(serializeAppLockSettings(normalized));
    return normalized;
  };

  return {
    getSettings: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async saveSettings(next) {
      return commitSettings(next);
    },
    getPinRecord() {
      return parsePinRecord(persistence.readPinRaw());
    },
    async setPin(pin) {
      const record = await hashPinAsyncWith(persistence.randomBytes, pin, PIN_PBKDF2_ITERATIONS, persistence.deriveKey);
      await persistence.writePinRaw(serializePinRecord(record));
      return record;
    },
    async clearPin() {
      await persistence.writePinRaw(null);
    },
    async verifyPin(pin) {
      const record = parsePinRecord(persistence.readPinRaw());
      if (!record) return null;
      const ts = now();
      if (lockoutRemainingMs(record, ts) > 0) {
        return applyPinAttempt(record, false, ts);
      }
      const matched = await verifyPinHashAsync(record, pin, persistence.deriveKey);
      const outcome = applyPinAttempt(record, matched, ts);
      await persistence.writePinRaw(serializePinRecord(outcome.nextRecord));
      return outcome;
    },
    async resetAll() {
      snapshot = DEFAULT_APP_LOCK_SETTINGS;
      emit();
      await Promise.all([persistence.writeSettingsRaw(null), persistence.writePinRaw(null)]);
    },
    refresh() {
      const next = loadSnapshot();
      if (serializeAppLockSettings(next) !== serializeAppLockSettings(snapshot)) {
        snapshot = next;
        emit();
      }
    },
  };
}
