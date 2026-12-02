import type { Scheme } from "./palette";

/** The three appearance choices, in the order shown in the account sheet and settings. */
export const THEME_PREFERENCES = ["system", "light", "dark"] as const;
export type ThemePreference = (typeof THEME_PREFERENCES)[number];

/** Normalizes a stored preference string; missing or unknown values follow the device. */
export function parseThemePreference(raw: string | null | undefined): ThemePreference {
  if (raw === "light" || raw === "dark" || raw === "system") return raw;
  return "system";
}

/** Resolves the effective light/dark scheme from the chosen preference and the OS color scheme. */
export function resolveThemeScheme(preference: ThemePreference, system: "light" | "dark" | null | undefined): Scheme {
  if (preference === "light" || preference === "dark") return preference;
  return system === "dark" ? "dark" : "light";
}

/**
 * The value to hand to React Native's `Appearance.setColorScheme`: `"auto"` clears any override so native
 * sheets, alerts, blur/Liquid Glass materials and keyboards follow the OS; `"light"` / `"dark"` pins them.
 */
export function nativeColorSchemeFor(preference: ThemePreference): "light" | "dark" | "auto" {
  return preference === "system" ? "auto" : preference;
}

/** Reads the saved preference synchronously so frame 0 renders in the right theme with no flash. */
export function readThemePreference(readSync: (key: string) => string | null, storageKey = "theme"): ThemePreference {
  return parseThemePreference(readSync(storageKey));
}

/** Saves the chosen preference synchronously (and optionally via async write for parity). */
export function saveThemePreference(
  next: ThemePreference,
  writeSync: (key: string, value: string) => void,
  writeAsync?: (key: string, value: string) => Promise<void>,
  storageKey = "theme",
): void {
  writeSync(storageKey, next);
  if (writeAsync) void writeAsync(storageKey, next);
}
