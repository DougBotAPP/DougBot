/** The app's existing Electron profile keeps the previous keys. New writes always win, including false and null. */
export const prefKey = (key: string) => `dougbot.desktop.${key}`;

export function readPref<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(prefKey(key)) ?? localStorage.getItem(`agentes.desktop.${key}`);
    return raw === null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}

export function writePref<T>(key: string, value: T): void {
  try {
    localStorage.setItem(prefKey(key), JSON.stringify(value));
  } catch {
    // No storage: still applies in this window.
  }
}
