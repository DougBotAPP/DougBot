import { switchTheme } from "@dougbot/ui/boot";
import { useCallback, useEffect, useState } from "react";
import { STORAGE_KEYS, storage } from "@/lib/storage";

export type PortalThemePreference = "light" | "dark" | "system";

const darkMedia = () =>
  typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-color-scheme: dark)")
    : null;

/** The client portal opens dark by default and persists its own choice separately from the team app. */
export function readPortalTheme(): PortalThemePreference {
  const saved = storage.get(STORAGE_KEYS.portalTheme);
  return saved === "light" || saved === "system" ? saved : "dark";
}

export function resolvePortalTheme(pref: PortalThemePreference, systemDark: boolean): "light" | "dark" {
  return pref === "system" ? (systemDark ? "dark" : "light") : pref;
}

export function savePortalTheme(pref: PortalThemePreference) {
  if (pref === "dark") storage.remove(STORAGE_KEYS.portalTheme);
  else storage.set(STORAGE_KEYS.portalTheme, pref);
}

/** Manages the client portal's light/dark/system theme preference and keeps `<html data-theme>` in sync. */
export function usePortalTheme() {
  const [preference, setPreferenceState] = useState<PortalThemePreference>(readPortalTheme);
  const [systemDark, setSystemDark] = useState(() => darkMedia()?.matches ?? false);

  useEffect(() => {
    const query = darkMedia();
    if (!query) return;
    const onChange = () => setSystemDark(query.matches);
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);

  const resolved = resolvePortalTheme(preference, systemDark);
  useEffect(() => {
    switchTheme(resolved);
  }, [resolved]);

  const setPreference = useCallback((next: PortalThemePreference) => {
    setPreferenceState(next);
    savePortalTheme(next);
  }, []);

  const toggle = useCallback(() => {
    setPreference(resolved === "dark" ? "light" : "dark");
  }, [resolved, setPreference]);

  return { preference, resolved, setPreference, toggle };
}
