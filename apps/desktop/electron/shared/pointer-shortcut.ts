export const SHORTCUT_POINT = "Control+Shift+Space";
export const SHORTCUT_QUICK = "Control+Shift+D";
export const LEGACY_SHORTCUT_POINT = "Alt+Shift+Space";
export const LEGACY_SHORTCUT_QUICK = "Alt+Space";

export type PointerShortcutKind = "point" | "quick";

export const holdKeys = ["RightAlt", "Mouse4", "Mouse5", "F6", "F7", "F8", "F9", "F10", "F11", "F12"] as const;
export const holdDelays = [140, 250, 400, 600] as const;

export interface HoldControl {
  key: (typeof holdKeys)[number];
  delay: (typeof holdDelays)[number];
  toggle: boolean;
}
export const defaultHold: HoldControl = { key: "RightAlt", delay: 140, toggle: false };

export function parseHold(value: unknown): HoldControl | undefined {
  if (!value || typeof value !== "object") return;
  const input = value as Partial<HoldControl>;
  const key = holdKeys.find((k) => k === input.key);
  const delay = holdDelays.find((ms) => ms === input.delay);
  if (key && delay && typeof input.toggle === "boolean") return { key, delay, toggle: input.toggle };
}

export function conflictsWithHold(control: HoldControl, accelerator: string) {
  const idx = accelerator.lastIndexOf("+");
  return (idx < 0 ? accelerator : accelerator.slice(idx + 1)) === control.key;
}

export interface PointerShortcutSettings {
  holdControl?: HoldControl;
  on: boolean;
  accelerator: string;
  quickAccelerator: string;
  holdToPoint: boolean;
  configured: boolean;
  registered: boolean;
  quickRegistered: boolean;
}

export interface PointerShortcutUpdate {
  holdControl?: HoldControl;
  on?: boolean;
  accelerator?: string;
  quickAccelerator?: string;
  holdToPoint?: boolean;
  configured?: boolean;
}

const functionKey = /^F(?:[1-9]|1\d|2[0-4])$/;
const ordinaryKey = /^(?:[A-Z0-9]|Space|Up|Down|Left|Right|Home|End|PageUp|PageDown)$/;
const modifiers = /^(?:Control\+)?(?:Alt\+)?(?:Shift\+)?(?:Super\+)?$/;
const reservedShortcut = /^(Control|Super)\+(?:Q|W|X|C|V|A|Z)$/;
const modifierKey = /^(Control|Alt|Shift|Meta|AltGraph)$/;
const asciiLetter = /^[a-zA-Z]$/;
const codePrefix = /^(Key|Digit|Arrow)/;

export function validPointShortcut(value: unknown, other?: string | null): value is string {
  if (typeof value !== "string" || value.length > 40) return false;
  if (other && value === other) return false;
  const parts = value.split("+");
  const key = parts.pop() ?? "";
  if (!modifiers.test(value.slice(0, value.length - key.length))) return false;
  if (value === "Alt+F4" || reservedShortcut.test(value)) return false;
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
  if (modifierKey.test(event.key)) return null;
  const code = event.code || event.key;
  const logical = asciiLetter.test(event.key) ? event.key.toUpperCase() : null;
  const key = logical ?? (code === " " ? "Space" : code.replace(codePrefix, ""));
  return [...shortcutModifiers(event), key].join("+");
}
