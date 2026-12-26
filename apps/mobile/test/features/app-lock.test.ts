import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  AUTH_TYPE,
  buildBiometricCapability,
  canUseBiometricOrDeviceAuth,
  effectiveUnlockMode,
  initialLockState,
  lockoutRemainingSeconds,
  needsNativePrivacyProtection,
  parseAppLockSettings,
  resolveNextLockoutUntil,
  SECURITY_LEVEL,
  serializeAppLockSettings,
  shouldAllowDeviceFallback,
  shouldLockAfterBackground,
  shouldLockOnLaunch,
  shouldLockOnSignInTransition,
  transitionAppState,
} from "../../src/features/app-lock/logic";
import {
  applyPinAttempt,
  constantTimeEqual,
  hashPinAsyncWith,
  hashPinWith,
  isValidPin,
  LOCKOUT_DURATIONS_MS,
  lockoutDurationForAttempts,
  lockoutRemainingMs,
  MAX_PIN_ATTEMPTS_BEFORE_LOCKOUT,
  parsePinRecord,
  serializePinRecord,
  verifyPinHash,
  verifyPinHashAsync,
} from "../../src/features/app-lock/pin";
import { createAppLockStore } from "../../src/features/app-lock/store-core";
import {
  type AppLockSettings,
  DEFAULT_APP_LOCK_SETTINGS,
  LOCK_TIMEOUT_MS,
  PIN_LENGTH,
} from "../../src/features/app-lock/types";

const MOBILE = join(import.meta.dir, "../..");

function seededRandom(seed: number) {
  let state = seed >>> 0;
  return (size: number) => {
    const out = new Uint8Array(size);
    for (let i = 0; i < size; i++) {
      state = (state * 1664525 + 1013904223) >>> 0;
      out[i] = (state >>> 24) & 0xff;
    }
    return out;
  };
}

describe("PIN validation, hashing and verification", () => {
  test("accepts only 6 ASCII digits", () => {
    expect(PIN_LENGTH).toBe(6);
    expect(isValidPin("000000")).toBe(true);
    expect(isValidPin("482910")).toBe(true);
    expect(isValidPin("12345")).toBe(false);
    expect(isValidPin("1234567")).toBe(false);
    expect(isValidPin("12345a")).toBe(false);
    expect(isValidPin("123 45")).toBe(false);
    expect(isValidPin("")).toBe(false);
  });

  test("hashes with per-PIN salt, never stores plaintext, and verifies sync + async", async () => {
    const recordA = hashPinWith(seededRandom(1), "258046", 500);
    const recordB = hashPinWith(seededRandom(2), "258046", 500);

    expect(recordA.salt).not.toBe(recordB.salt);
    expect(recordA.hash).not.toBe(recordB.hash);
    expect(serializePinRecord(recordA)).not.toContain("258046");

    expect(verifyPinHash(recordA, "258046")).toBe(true);
    expect(verifyPinHash(recordB, "258046")).toBe(true);
    expect(verifyPinHash(recordA, "258047")).toBe(false);
    expect(verifyPinHash(recordA, "000000")).toBe(false);
    expect(verifyPinHash(recordA, "short")).toBe(false);

    const asyncRecord = await hashPinAsyncWith(seededRandom(3), "901234", 500);
    expect(await verifyPinHashAsync(asyncRecord, "901234")).toBe(true);
    expect(await verifyPinHashAsync(asyncRecord, "901235")).toBe(false);
  });

  test("throws when asked to hash an invalid PIN", async () => {
    expect(() => hashPinWith(seededRandom(1), "1234")).toThrow("invalid_pin");
    await expect(hashPinAsyncWith(seededRandom(1), "abcdef")).rejects.toThrow("invalid_pin");
  });

  test("constantTimeEqual checks every byte and length", () => {
    expect(constantTimeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3]))).toBe(true);
    expect(constantTimeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 4]))).toBe(false);
    expect(constantTimeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2]))).toBe(false);
  });

  test("parsePinRecord rejects malformed or unknown-version records safely", () => {
    const valid = hashPinWith(seededRandom(9), "112233", 200);
    expect(parsePinRecord(serializePinRecord(valid))).toEqual(valid);
    expect(parsePinRecord(null)).toBeNull();
    expect(parsePinRecord("{not json")).toBeNull();
    expect(parsePinRecord(JSON.stringify({ ...valid, v: 2 }))).toBeNull();
    expect(parsePinRecord(JSON.stringify({ ...valid, salt: "not-hex!" }))).toBeNull();
    expect(parsePinRecord(JSON.stringify({ ...valid, iterations: 0 }))).toBeNull();
  });
});

describe("PIN retry and stepped lockout policy", () => {
  test("engages stepped cooldowns starting at 5 failures and resets on success", () => {
    let record = hashPinWith(seededRandom(42), "654321", 200);
    const t0 = 1_700_000_000_000;

    // Attempts 1..4 fail without lockout.
    for (let attempt = 1; attempt < MAX_PIN_ATTEMPTS_BEFORE_LOCKOUT; attempt++) {
      const res = applyPinAttempt(record, false, t0 + attempt * 1000);
      expect(res.ok).toBe(false);
      expect(res.lockedOut).toBe(false);
      expect(res.lockoutRemainingMs).toBe(0);
      expect(res.attemptsUntilLockout).toBe(MAX_PIN_ATTEMPTS_BEFORE_LOCKOUT - attempt);
      record = res.nextRecord;
    }

    // 5th failure triggers 30s lockout.
    const fail5 = applyPinAttempt(record, false, t0 + 5_000);
    expect(fail5.lockedOut).toBe(true);
    expect(fail5.lockoutRemainingMs).toBe(LOCKOUT_DURATIONS_MS[0]);
    expect(fail5.nextRecord.lockoutUntil).toBe(t0 + 5_000 + LOCKOUT_DURATIONS_MS[0]);
    record = fail5.nextRecord;

    // Attempt during active lockout stays blocked without resetting lockoutUntil.
    const blocked = applyPinAttempt(record, true, t0 + 15_000);
    expect(blocked.ok).toBe(false);
    expect(blocked.lockedOut).toBe(true);
    expect(blocked.lockoutRemainingMs).toBe(20_000);
    expect(blocked.nextRecord).toEqual(record);

    // 6th failure after cooldown expires triggers 60s lockout; 7th triggers 5m; 8th+ triggers 15m.
    expect(lockoutDurationForAttempts(5)).toBe(30_000);
    expect(lockoutDurationForAttempts(6)).toBe(60_000);
    expect(lockoutDurationForAttempts(7)).toBe(300_000);
    expect(lockoutDurationForAttempts(8)).toBe(900_000);
    expect(lockoutDurationForAttempts(20)).toBe(900_000);

    const fail6 = applyPinAttempt(record, false, t0 + 40_000);
    expect(fail6.lockedOut).toBe(true);
    expect(fail6.lockoutRemainingMs).toBe(60_000);
    record = fail6.nextRecord;

    // Matching PIN after cooldown resets counter and lockout.
    const recovered = applyPinAttempt(record, true, t0 + 120_000);
    expect(recovered.ok).toBe(true);
    expect(recovered.lockedOut).toBe(false);
    expect(recovered.nextRecord.failedAttempts).toBe(0);
    expect(recovered.nextRecord.lockoutUntil).toBeNull();
    expect(lockoutRemainingMs(recovered.nextRecord, t0 + 120_000)).toBe(0);
    expect(lockoutRemainingSeconds(1200)).toBe(2);
    expect(lockoutRemainingSeconds(100)).toBe(1);
  });
});

describe("Biometric capability resolution and fallback policy", () => {
  test("detects iOS Face ID, Touch ID, device passcode and none", () => {
    const faceId = buildBiometricCapability({
      hasHardware: true,
      enrolled: true,
      supportedTypes: [AUTH_TYPE.FACIAL_RECOGNITION],
      enrolledLevel: SECURITY_LEVEL.BIOMETRIC_STRONG,
      platform: "ios",
    });
    expect(faceId.kind).toBe("face");
    expect(canUseBiometricOrDeviceAuth(faceId)).toBe(true);

    const touchId = buildBiometricCapability({
      hasHardware: true,
      enrolled: true,
      supportedTypes: [AUTH_TYPE.FINGERPRINT],
      enrolledLevel: SECURITY_LEVEL.BIOMETRIC_STRONG,
      platform: "ios",
    });
    expect(touchId.kind).toBe("fingerprint");

    const passcodeOnly = buildBiometricCapability({
      hasHardware: true,
      enrolled: false,
      supportedTypes: [AUTH_TYPE.FACIAL_RECOGNITION],
      enrolledLevel: SECURITY_LEVEL.SECRET,
      platform: "ios",
    });
    expect(passcodeOnly.kind).toBe("device");
    expect(passcodeOnly.enrolled).toBe(false);
    expect(passcodeOnly.deviceCredentialEnrolled).toBe(true);
    expect(canUseBiometricOrDeviceAuth(passcodeOnly)).toBe(true);

    const none = buildBiometricCapability({
      hasHardware: false,
      enrolled: false,
      supportedTypes: [],
      enrolledLevel: SECURITY_LEVEL.NONE,
      platform: "ios",
    });
    expect(none.kind).toBe("none");
    expect(canUseBiometricOrDeviceAuth(none)).toBe(false);
  });

  test("detects Android single-modality and multi-modality biometrics", () => {
    const fpOnly = buildBiometricCapability({
      hasHardware: true,
      enrolled: true,
      supportedTypes: [AUTH_TYPE.FINGERPRINT],
      enrolledLevel: SECURITY_LEVEL.BIOMETRIC_STRONG,
      platform: "android",
    });
    expect(fpOnly.kind).toBe("fingerprint");

    const faceOnly = buildBiometricCapability({
      hasHardware: true,
      enrolled: true,
      supportedTypes: [AUTH_TYPE.FACIAL_RECOGNITION],
      enrolledLevel: SECURITY_LEVEL.BIOMETRIC_WEAK,
      platform: "android",
    });
    expect(faceOnly.kind).toBe("face");

    const multi = buildBiometricCapability({
      hasHardware: true,
      enrolled: true,
      supportedTypes: [AUTH_TYPE.FINGERPRINT, AUTH_TYPE.FACIAL_RECOGNITION],
      enrolledLevel: SECURITY_LEVEL.BIOMETRIC_STRONG,
      platform: "android",
    });
    expect(multi.kind).toBe("biometric");
    expect(multi.types).toEqual(["face", "fingerprint"]);
  });

  test("device fallback is enabled only when no custom in-app PIN is set", () => {
    const bioOnly: AppLockSettings = {
      enabled: true,
      biometricEnabled: true,
      hasPin: false,
      timeout: "1m",
      privacyScreen: true,
    };
    const bioAndPin: AppLockSettings = { ...bioOnly, hasPin: true };
    const pinOnly: AppLockSettings = { ...bioOnly, biometricEnabled: false, hasPin: true };

    expect(effectiveUnlockMode(bioOnly)).toBe("biometric");
    expect(shouldAllowDeviceFallback(bioOnly)).toBe(true);

    expect(effectiveUnlockMode(bioAndPin)).toBe("biometric_and_pin");
    expect(shouldAllowDeviceFallback(bioAndPin)).toBe(false);

    expect(effectiveUnlockMode(pinOnly)).toBe("pin");
    expect(shouldAllowDeviceFallback(pinOnly)).toBe(false);
  });
});

describe("Auto-lock timeouts and AppState transitions", () => {
  const bioSettings: AppLockSettings = {
    enabled: true,
    biometricEnabled: true,
    hasPin: false,
    timeout: "1m",
    privacyScreen: true,
  };

  test("evaluates cold launch and every auto-lock interval boundary accurately", () => {
    expect(shouldLockOnLaunch(DEFAULT_APP_LOCK_SETTINGS, true)).toBe(false);
    expect(shouldLockOnLaunch(bioSettings, false)).toBe(false);
    expect(shouldLockOnLaunch(bioSettings, true)).toBe(true);

    const start = 10_000;
    expect(shouldLockAfterBackground({ ...bioSettings, timeout: "immediate" }, start, start)).toBe(true);
    expect(shouldLockAfterBackground({ ...bioSettings, timeout: "immediate" }, start, start + 1)).toBe(true);

    for (const timeout of ["1m", "5m", "15m", "1h"] as const) {
      const ms = LOCK_TIMEOUT_MS[timeout];
      expect(shouldLockAfterBackground({ ...bioSettings, timeout }, start, start + ms - 1)).toBe(false);
      expect(shouldLockAfterBackground({ ...bioSettings, timeout }, start, start + ms)).toBe(true);
      expect(shouldLockAfterBackground({ ...bioSettings, timeout }, start, start - 5_000)).toBe(false);
    }

    expect(shouldLockAfterBackground(bioSettings, null, start + 999_999)).toBe(false);
    expect(shouldLockAfterBackground(DEFAULT_APP_LOCK_SETTINGS, start, start + 999_999)).toBe(false);
  });

  test("transitions cleanly across inactive, background and active without locking early", () => {
    let state = { locked: false, backgroundedAt: null, privacyCurtain: false, authenticating: false };

    // Going inactive starts the background clock and raises the privacy curtain.
    const t1 = transitionAppState(state, "inactive", bioSettings, true, 1_000);
    expect(t1.state).toEqual({
      locked: false,
      backgroundedAt: 1_000,
      privacyCurtain: true,
      authenticating: false,
    });
    expect(t1.shouldPromptBiometric).toBe(false);
    state = t1.state;

    // Moving from inactive to background keeps the original timestamp.
    const t2 = transitionAppState(state, "background", bioSettings, true, 2_500);
    expect(t2.state.backgroundedAt).toBe(1_000);
    expect(t2.state.privacyCurtain).toBe(true);
    state = t2.state;

    // Returning before 1 minute keeps the app unlocked and lowers the privacy curtain.
    const t3 = transitionAppState(state, "active", bioSettings, true, 30_000);
    expect(t3.state).toEqual({
      locked: false,
      backgroundedAt: null,
      privacyCurtain: false,
      authenticating: false,
    });
    expect(t3.shouldPromptBiometric).toBe(false);
    state = t3.state;

    // Leaving again and returning after >= 1 minute engages lock and requests biometric prompt.
    const t4 = transitionAppState(state, "background", bioSettings, true, 40_000);
    const t5 = transitionAppState(t4.state, "active", bioSettings, true, 100_000);
    expect(t5.state.locked).toBe(true);
    expect(t5.state.privacyCurtain).toBe(false);
    expect(t5.shouldPromptBiometric).toBe(true);
  });

  test("PIN-only mode locks on timeout without prompting biometrics", () => {
    const pinSettings: AppLockSettings = {
      enabled: true,
      biometricEnabled: false,
      hasPin: true,
      timeout: "immediate",
      privacyScreen: false,
    };
    const initial = initialLockState(pinSettings, true);
    expect(initial.locked).toBe(true);

    const unlocked = { ...initial, locked: false };
    const bg = transitionAppState(unlocked, "background", pinSettings, true, 5_000);
    expect(bg.state.privacyCurtain).toBe(false);
    const fg = transitionAppState(bg.state, "active", pinSettings, true, 5_100);
    expect(fg.state.locked).toBe(true);
    expect(fg.shouldPromptBiometric).toBe(false);
  });

  test("ignores iOS inactive/active bounce while OS biometric prompt is authenticating", () => {
    const immediate: AppLockSettings = { ...bioSettings, timeout: "immediate" };
    const busy = { locked: false, backgroundedAt: null, privacyCurtain: false, authenticating: true };

    const inactive = transitionAppState(busy, "inactive", immediate, true, 10_000);
    expect(inactive.state).toEqual(busy);
    expect(inactive.shouldPromptBiometric).toBe(false);

    const backActive = transitionAppState(inactive.state, "active", immediate, true, 10_500);
    expect(backActive.state.locked).toBe(false);
    expect(backActive.state.privacyCurtain).toBe(false);
    expect(backActive.shouldPromptBiometric).toBe(false);
  });

  test("privacyScreen alone shows curtain in app switcher and enables native protection without lock", () => {
    const privacyOnly: AppLockSettings = {
      ...DEFAULT_APP_LOCK_SETTINGS,
      privacyScreen: true,
    };
    const state = initialLockState(privacyOnly, true);
    expect(state.locked).toBe(false);
    expect(needsNativePrivacyProtection(privacyOnly, false, true)).toBe(true);
    expect(needsNativePrivacyProtection(privacyOnly, false, false)).toBe(false);

    const inactive = transitionAppState(state, "inactive", privacyOnly, true, 1_000);
    expect(inactive.state.privacyCurtain).toBe(true);
    expect(inactive.state.locked).toBe(false);

    const active = transitionAppState(inactive.state, "active", privacyOnly, true, 500_000);
    expect(active.state.privacyCurtain).toBe(false);
    expect(active.state.locked).toBe(false);
  });
});

describe("Settings parsing and persistent store", () => {
  test("parseAppLockSettings handles corrupt data and enforces enabled invariant", () => {
    expect(parseAppLockSettings(null)).toEqual(DEFAULT_APP_LOCK_SETTINGS);
    expect(parseAppLockSettings("bad-json")).toEqual(DEFAULT_APP_LOCK_SETTINGS);
    expect(
      parseAppLockSettings(
        JSON.stringify({ enabled: true, biometricEnabled: false, hasPin: false, timeout: "invalid" }),
      ),
    ).toEqual(DEFAULT_APP_LOCK_SETTINGS);

    const valid: AppLockSettings = {
      enabled: true,
      biometricEnabled: true,
      hasPin: true,
      timeout: "15m",
      privacyScreen: true,
    };
    expect(parseAppLockSettings(serializeAppLockSettings(valid))).toEqual(valid);
  });

  test("createAppLockStore persists settings, verifies hashed PIN, tracks lockout and resets cleanly", async () => {
    let settingsRaw: string | null = null;
    let pinRaw: string | null = null;
    let clock = 1_700_000_000_000;
    let notifications = 0;

    const store = createAppLockStore({
      readSettingsRaw: () => settingsRaw,
      writeSettingsRaw: async (v) => {
        settingsRaw = v;
      },
      readPinRaw: () => pinRaw,
      writePinRaw: async (v) => {
        pinRaw = v;
      },
      randomBytes: seededRandom(77),
      now: () => clock,
    });

    const unsub = store.subscribe(() => {
      notifications++;
    });

    expect(store.getSettings()).toEqual(DEFAULT_APP_LOCK_SETTINGS);
    expect(store.getPinRecord()).toBeNull();

    await store.setPin("314159");
    expect(pinRaw).not.toBeNull();
    expect(pinRaw).not.toContain("314159");

    await store.saveSettings({
      enabled: true,
      biometricEnabled: false,
      hasPin: true,
      timeout: "5m",
      privacyScreen: true,
    });
    expect(store.getSettings()).toEqual({
      enabled: true,
      biometricEnabled: false,
      hasPin: true,
      timeout: "5m",
      privacyScreen: true,
    });
    expect(notifications).toBe(1);

    // Wrong PIN increments failedAttempts; right PIN succeeds and resets.
    const wrong = await store.verifyPin("000000");
    expect(wrong?.ok).toBe(false);
    expect(wrong?.nextRecord.failedAttempts).toBe(1);

    const right = await store.verifyPin("314159");
    expect(right?.ok).toBe(true);
    expect(right?.nextRecord.failedAttempts).toBe(0);

    // Reset clears everything and notifies subscribers.
    await store.resetAll();
    expect(store.getSettings()).toEqual(DEFAULT_APP_LOCK_SETTINGS);
    expect(settingsRaw).toBeNull();
    expect(pinRaw).toBeNull();
    expect(notifications).toBe(2);

    // Self-healing: if settings claim hasPin=true without a PIN record, refresh repairs it.
    settingsRaw = JSON.stringify({
      enabled: true,
      biometricEnabled: false,
      hasPin: true,
      timeout: "1m",
      privacyScreen: false,
    });
    clock += 1000;
    store.refresh();
    expect(store.getSettings().hasPin).toBe(false);
    expect(store.getSettings().enabled).toBe(false);
    unsub();
  });
});

describe("App Lock wiring invariants", () => {
  test("root layout mounts AppLockProvider, AppLockOverlay and hides covered screens from accessibility", () => {
    const root = readFileSync(join(MOBILE, "app/_layout.tsx"), "utf8");
    expect(root).toContain("<AppLockProvider");
    expect(root).toContain("<AppLockOverlay />");
    expect(root).toContain("appLock.locked || appLock.privacyCurtain");
  });

  test("LockScreen blocks Android hardware back button while locked", () => {
    const lockScreen = readFileSync(join(MOBILE, "src/features/app-lock/LockScreen.tsx"), "utf8");
    expect(lockScreen).toContain('BackHandler.addEventListener("hardwareBackPress", () => true)');
  });

  test("MeScreen and SettingsSheet both expose navigation to /me/app-lock", () => {
    const me = readFileSync(join(MOBILE, "src/features/me/MeScreen.tsx"), "utf8");
    const sheet = readFileSync(join(MOBILE, "src/features/shell/SettingsSheet.tsx"), "utf8");
    expect(me).toContain('open("/me/app-lock")');
    expect(sheet).toContain('open("/me/app-lock")');
  });

  test("locks when cold-launch session hydrates asynchronously, but not after a fresh sign-in", () => {
    const enabled: AppLockSettings = {
      enabled: true,
      biometricEnabled: true,
      hasPin: true,
      timeout: "1m",
      privacyScreen: true,
    };
    expect(
      shouldLockOnSignInTransition({
        wasSignedIn: false,
        signedIn: true,
        sawSignedOutReady: false,
        settings: enabled,
      }),
    ).toBe(true);
    expect(
      shouldLockOnSignInTransition({
        wasSignedIn: false,
        signedIn: true,
        sawSignedOutReady: true,
        settings: enabled,
      }),
    ).toBe(false);
    expect(
      shouldLockOnSignInTransition({
        wasSignedIn: true,
        signedIn: true,
        sawSignedOutReady: false,
        settings: enabled,
      }),
    ).toBe(false);
    expect(
      shouldLockOnSignInTransition({
        wasSignedIn: false,
        signedIn: true,
        sawSignedOutReady: false,
        settings: DEFAULT_APP_LOCK_SETTINGS,
      }),
    ).toBe(false);
  });

  test("lockout deadline never regresses on a stale pinRecord prop", () => {
    expect(resolveNextLockoutUntil(null, null)).toBeNull();
    expect(resolveNextLockoutUntil(null, 50_000)).toBe(50_000);
    expect(resolveNextLockoutUntil(50_000, null)).toBe(50_000);
    expect(resolveNextLockoutUntil(50_000, 40_000)).toBe(50_000);
    expect(resolveNextLockoutUntil(50_000, 80_000)).toBe(80_000);
  });

  test("AppLockProvider reads live store settings and AppLockPage falls back to PIN when biometrics are unavailable", () => {
    const provider = readFileSync(join(MOBILE, "src/features/app-lock/AppLockProvider.tsx"), "utf8");
    expect(provider).toContain("shouldLockOnSignInTransition(");
    expect(provider).not.toContain("settingsRef.current");
    const page = readFileSync(join(MOBILE, "src/features/app-lock/AppLockPage.tsx"), "utf8");
    expect(page).toContain('res.reason === "not_available"');
    expect(page).toContain("const switched = await setBiometricEnabled(false)");
  });

  test("LockScreen tracks wall-clock lockoutUntil instead of resetting against stale pinRecord", () => {
    const lockScreen = readFileSync(join(MOBILE, "src/features/app-lock/LockScreen.tsx"), "utf8");
    expect(lockScreen).toContain("setLockoutUntil(Date.now() + result.lockoutRemainingMs)");
    expect(lockScreen).toContain("resolveNextLockoutUntil");
    expect(lockScreen).not.toContain("pinRecord ? lockoutRemainingMs(pinRecord, Date.now())");
  });
});
