/**
 * An element or region on the person's screen pointed at from the desktop floating overlay.
 * The server keeps it as `meta.screen`.
 */
export interface ScreenRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ScreenRefItem {
  app: string;
  bundleId?: string;
  windowTitle?: string;
  role?: string;
  label?: string;
  text?: string;
  selection?: string;
  surroundingText?: string;
  rect?: ScreenRect;
}

export interface ScreenRef extends ScreenRefItem {
  items?: ScreenRefItem[];
}

const nonEmpty = (value: unknown, max: number): string | undefined => {
  if (typeof value !== "string") return undefined;
  const v = value.trim();
  return v ? v.slice(0, max) : undefined;
};

function parseItem(raw: unknown): ScreenRefItem | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const s = raw as Record<string, unknown>;
  const app = nonEmpty(s.app, 120);
  if (!app) return null;
  const bundleId = nonEmpty(s.bundleId, 200);
  const windowTitle = nonEmpty(s.windowTitle, 300);
  const role = nonEmpty(s.role, 80);
  const label = nonEmpty(s.label, 300);
  const text = nonEmpty(s.text, 8_000);
  const selection = nonEmpty(s.selection, 4_000);
  const surroundingText = nonEmpty(s.surroundingText, 8_000);
  return {
    app,
    ...(bundleId ? { bundleId } : {}),
    ...(windowTitle ? { windowTitle } : {}),
    ...(role ? { role } : {}),
    ...(label ? { label } : {}),
    ...(text ? { text } : {}),
    ...(selection ? { selection } : {}),
    ...(surroundingText ? { surroundingText } : {}),
  };
}

/** `meta.screen` read back, or null. */
export function screenRefOf(meta: Record<string, unknown> | null | undefined): ScreenRef | null {
  const raw = meta?.screen;
  const base = parseItem(raw);
  if (!base || !raw || typeof raw !== "object") return null;
  const rawItems = (raw as Record<string, unknown>).items;
  const items = Array.isArray(rawItems)
    ? rawItems
        .slice(0, 5)
        .map(parseItem)
        .filter((x): x is ScreenRefItem => x !== null)
    : [];
  return {
    ...base,
    ...(items.length > 0 ? { items } : {}),
  };
}

function isSpace(code: number): boolean {
  if (code === 32) return true;
  if (code < 32) return code >= 9 && code <= 13;
  if (code < 0xa0) return false;
  return (
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

/** Short single-line snippet for chips and message badges. */
export function screenSnippet(ref: ScreenRef, max = 64): string {
  const raw = ref.selection || ref.label || ref.text || ref.windowTitle || "";
  if (!raw) return "";
  if (max <= 0) {
    const flat = raw.replace(/\s+/g, " ").trim();
    return flat ? `${flat.slice(0, max - 1)}…` : "";
  }
  let out = "";
  let space = false;
  for (let i = 0; i < raw.length; i++) {
    if (isSpace(raw.charCodeAt(i))) {
      if (out.length > 0) space = true;
      continue;
    }
    const need = max + 1 - out.length - (space ? 1 : 0);
    if (need <= 0) return `${out.slice(0, max - 1)}…`;
    let end = i + 1;
    const limit = Math.min(raw.length, i + need);
    while (end < limit && !isSpace(raw.charCodeAt(end))) end++;
    if (space) {
      out += " ";
      space = false;
    }
    out += raw.slice(i, end);
    if (out.length > max) return `${out.slice(0, max - 1)}…`;
    i = end - 1;
  }
  return out;
}
