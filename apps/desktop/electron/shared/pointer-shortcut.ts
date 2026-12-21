export const SHORTCUT_AUTO = "Control+F8";
export const SHORTCUT_STOP = "CommandOrControl+Alt+Shift+Space";
export const SHORTCUT_POINT = "Control+Shift+Space";
export const SHORTCUT_QUICK = "Control+Shift+D";
export const LEGACY_SHORTCUT_POINT = "Alt+Shift+Space";
export const LEGACY_SHORTCUT_QUICK = "Alt+Space";

export type PointerShortcutKind = "point" | "quick";

export interface PointerShortcutSettings {
  on: boolean;
  accelerator: string;
  quickAccelerator: string;
  holdToPoint: boolean;
  configured: boolean;
  registered: boolean;
  stopRegistered?: boolean;
  autoRegistered?: boolean;
  quickRegistered: boolean;
}

export interface PointerShortcutUpdate {
  on?: boolean;
  accelerator?: string;
  quickAccelerator?: string;
  holdToPoint?: boolean;
  configured?: boolean;
}

const functionKey = /^F(?:[1-9]|1\d|2[0-4])$/;
const ordinaryKey = /^(?:[A-Z0-9]|Space|Up|Down|Left|Right|Home|End|PageUp|PageDown)$/;
const modifiers = /^(?:Control\+)?(?:Alt\+)?(?:Shift\+)?(?:Super\+)?$/;

export function validPointShortcut(value: unknown, other?: string | null): value is string {
  if (typeof value !== "string" || value.length > 40) return false;
  if (value === "Control+Alt+Shift+Space" || value === "Alt+Shift+Super+Space") return false;
  if (other && value === other) return false;
  const parts = value.split("+");
  const key = parts.pop() ?? "";
  if (!modifiers.test(value.slice(0, value.length - key.length))) return false;
  if (value === "Alt+F4" || /^(Control|Super)\+(?:Q|W|X|C|V|A|Z)$/.test(value)) return false;
  return functionKey.test(key) || (ordinaryKey.test(key) && parts.some((part) => part !== "Shift"));
}

type KeyStroke = Pick<KeyboardEvent, "code" | "key" | "altKey" | "ctrlKey" | "shiftKey" | "metaKey">;

export function shortcutModifiers(event: KeyStroke): string[] {
  return [
    event.ctrlKey && "Control",
    event.altKey && "Alt",
    event.shiftKey && "Shift",
    event.metaKey && "Super",
  ].filter((part): part is string => !!part);
}

export function pointShortcutFromKey(event: KeyStroke): string | null {
  if (/^(Control|Alt|Shift|Meta|AltGraph)$/.test(event.key)) return null;
  const code = event.code || event.key;
  const logical = /^[a-zA-Z]$/.test(event.key) ? event.key.toUpperCase() : null;
  const key = logical ?? (code === " " ? "Space" : code.replace(/^(Key|Digit|Arrow)/, ""));
  return [...shortcutModifiers(event), key].join("+");
}
