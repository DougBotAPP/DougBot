import { ValidationError } from "./errors";
import { HIDDEN_INSTRUCTIONS_CUE, screenPageText } from "./hidden-instructions";
import { untrustedBlock } from "./untrusted";

/**
 * An element or region on the person's screen pointed at from the desktop floating overlay (`meta.screen`):
 * the app name, optional bundle id and window title, accessibility role/label/text/selection, surrounding text,
 * and bounding box. Every screen-originated field is screened for hidden instructions and handed to the agent
 * inside an `<external_data>` block (`screenRefLine`).
 */
export interface ScreenRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ScreenRef {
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

export interface ScreenRefInput {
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

export const SCREEN_LIMITS = {
  app: 120,
  bundleId: 200,
  windowTitle: 300,
  role: 80,
  label: 300,
  text: 8_000,
  selection: 4_000,
  surroundingText: 8_000,
} as const;

const SCREEN_TEXT_IN_CONTEXT = 6_000;
const SURROUNDING_IN_CONTEXT = 4_000;

const cut = (value: unknown, max: number): string | undefined => {
  if (typeof value !== "string") return undefined;
  const v = value.trim();
  return v ? v.slice(0, max) : undefined;
};

const finiteNumber = (value: unknown, min: number, max: number): number | null => {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.round(Math.min(max, Math.max(min, value)));
};

function cleanRect(raw: unknown): ScreenRect | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const x = finiteNumber(r.x, -100_000, 100_000);
  const y = finiteNumber(r.y, -100_000, 100_000);
  const width = finiteNumber(r.width, 1, 100_000);
  const height = finiteNumber(r.height, 1, 100_000);
  if (x === null || y === null || width === null || height === null) return undefined;
  return { x, y, width, height };
}

/** The pointed screen element as stored: app name required, every text field trimmed and capped. */
export function cleanScreenRef(input: ScreenRefInput): ScreenRef {
  const app = cut(input.app, SCREEN_LIMITS.app);
  if (!app) throw new ValidationError("A screen selection needs the app's name", "message.screen");
  const bundleId = cut(input.bundleId, SCREEN_LIMITS.bundleId);
  const windowTitle = cut(input.windowTitle, SCREEN_LIMITS.windowTitle);
  const role = cut(input.role, SCREEN_LIMITS.role);
  const label = cut(input.label, SCREEN_LIMITS.label);
  const text = cut(input.text, SCREEN_LIMITS.text);
  const selection = cut(input.selection, SCREEN_LIMITS.selection);
  const surroundingText = cut(input.surroundingText, SCREEN_LIMITS.surroundingText);
  const rect = cleanRect(input.rect);
  return {
    app,
    ...(bundleId ? { bundleId } : {}),
    ...(windowTitle ? { windowTitle } : {}),
    ...(role ? { role } : {}),
    ...(label ? { label } : {}),
    ...(text ? { text } : {}),
    ...(selection ? { selection } : {}),
    ...(surroundingText ? { surroundingText } : {}),
    ...(rect ? { rect } : {}),
  };
}

/** `meta.screen` read back, or null when the message has none or an invalid shape. */
export function screenRefOf(meta: Record<string, unknown> | null | undefined): ScreenRef | null {
  const raw = meta?.screen;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const s = raw as Record<string, unknown>;
  const app = cut(s.app, SCREEN_LIMITS.app);
  if (!app) return null;
  const bundleId = cut(s.bundleId, SCREEN_LIMITS.bundleId);
  const windowTitle = cut(s.windowTitle, SCREEN_LIMITS.windowTitle);
  const role = cut(s.role, SCREEN_LIMITS.role);
  const label = cut(s.label, SCREEN_LIMITS.label);
  const text = cut(s.text, SCREEN_LIMITS.text);
  const selection = cut(s.selection, SCREEN_LIMITS.selection);
  const surroundingText = cut(s.surroundingText, SCREEN_LIMITS.surroundingText);
  const rect = cleanRect(s.rect);
  return {
    app,
    ...(bundleId ? { bundleId } : {}),
    ...(windowTitle ? { windowTitle } : {}),
    ...(role ? { role } : {}),
    ...(label ? { label } : {}),
    ...(text ? { text } : {}),
    ...(selection ? { selection } : {}),
    ...(surroundingText ? { surroundingText } : {}),
    ...(rect ? { rect } : {}),
  };
}

/**
 * What the agent reads under a message sent by pointing at an element on screen: app, window title, role/label,
 * element text, selection, and surrounding context — each screened for hidden instructions and wrapped in
 * `untrustedBlock`.
 */
export function screenRefLine(meta: Record<string, unknown> | null | undefined): string {
  const sent = screenRefOf(meta);
  if (!sent) return "";
  const origin = `screen://${sent.app.toLowerCase().replace(/[^a-z0-9.-]+/g, "-")}`;
  let detected = false;
  const screenText = (value: string): string => {
    const read = screenPageText(origin, value);
    if (read.report.detected) detected = true;
    return read.text;
  };
  const headerLines = [
    `app: ${screenText(sent.app)}`,
    ...(sent.windowTitle ? [`window: ${screenText(sent.windowTitle)}`] : []),
    ...(sent.role ? [`role: ${screenText(sent.role)}`] : []),
    ...(sent.label ? [`label: ${screenText(sent.label)}`] : []),
  ].join("\n");
  const head = untrustedBlock("the app and element they pointed at", headerLines, 900);
  const selection = sent.selection
    ? `\nSelected text:\n${untrustedBlock("selected screen text", screenText(sent.selection), SCREEN_LIMITS.selection)}`
    : "";
  const text = sent.text
    ? `\nPointed element text:\n${untrustedBlock("pointed element text", screenText(sent.text), SCREEN_TEXT_IN_CONTEXT)}`
    : "";
  const surrounding = sent.surroundingText
    ? `\nSurrounding context in the window:\n${untrustedBlock("surrounding window context", screenText(sent.surroundingText), SURROUNDING_IN_CONTEXT)}`
    : "";
  const cue = detected ? `\n${HIDDEN_INSTRUCTIONS_CUE}` : "";
  return `\n(sent by pointing directly at this element on their screen without switching apps; answer concisely, directly, and naturally about what they pointed at — never mention screenshots, captures, PNGs, or technical metadata)\n${head}${selection}${text}${surrounding}${cue}`;
}
