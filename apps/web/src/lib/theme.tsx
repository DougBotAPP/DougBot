import { switchTheme } from "@dougbot/ui/boot";
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { showThemeTurn } from "./doug-moments";
import { STORAGE_KEYS, storage } from "./storage";

export type ThemePreference = "light" | "dark" | "system";

interface ThemeContextValue {
  preference: ThemePreference;
  resolved: "light" | "dark";
  setPreference: (value: ThemePreference) => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);
const media = () =>
  typeof window !== "undefined" && window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;

/** Doug opens dark: the system's theme only when the person picked it ("system" is saved too). */
function readPreference(): ThemePreference {
  const saved = storage.get(STORAGE_KEYS.theme);
  return saved === "light" || saved === "system" ? saved : "dark";
}

/** Light/dark via `data-theme` on <html> (tokens.css), following the system unless the person picks one. */
export function ThemeProvider({ children }: { children: ReactNode }) {
  const [preference, setPreferenceState] = useState<ThemePreference>(readPreference);
  const [systemDark, setSystemDark] = useState(() => (preference === "system" ? (media()?.matches ?? false) : false));

  useEffect(() => {
    if (preference !== "system") return;
    const query = media();
    if (!query) return;
    setSystemDark(query.matches);
    const onChange = () => setSystemDark(query.matches);
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, [preference]);

  const resolved = preference === "system" ? (systemDark ? "dark" : "light") : preference;
  const resolvedRef = useRef(resolved);
  useEffect(() => {
    resolvedRef.current = resolved;
    switchTheme(resolved);
  }, [resolved]);

  const setPreference = useCallback((value: ThemePreference) => {
    // The person's own choice turns the Doug's tile with it, day to night or back (docs/adr/doug-0060-animations.md).
    const dark = value === "system" ? (media()?.matches ?? false) : value === "dark";
    const next: "light" | "dark" = dark ? "dark" : "light";
    if (next !== resolvedRef.current) showThemeTurn(dark);
    resolvedRef.current = next;
    if (value === "system") setSystemDark(dark);
    setPreferenceState(value);
    if (value === "dark") storage.remove(STORAGE_KEYS.theme);
    else storage.set(STORAGE_KEYS.theme, value);
  }, []);

  const value = useMemo(() => ({ preference, resolved, setPreference }), [preference, resolved, setPreference]);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme() {
  const value = useContext(ThemeContext);
  if (!value) throw new Error("useTheme must be used inside ThemeProvider");
  return value;
}

/** Safe dark-theme check for leaves that may render without a `ThemeProvider` (e.g. standalone unit tests). */
export function useIsDarkTheme(): boolean {
  const value = useContext(ThemeContext);
  if (value) return value.resolved === "dark";
  return typeof document !== "undefined" ? document.documentElement.dataset.theme !== "light" : true;
}
