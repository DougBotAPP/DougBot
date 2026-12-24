import { cutText, pgSafeText } from "@dougbot/tokens/text";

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

export const SCREEN_LIMITS = {
  app: 120,
  bundleId: 200,
  windowTitle: 300,
  role: 80,
  label: 300,
  text: 8_000,
  selection: 4_000,
  surroundingText: 8_000,
  maxItems: 5,
} as const;

const cut = (value: unknown, max: number): string | undefined => {
  if (typeof value !== "string") return undefined;
  const v = pgSafeText(value).trim();
  return v ? cutText(v, max) : undefined;
};

const optionalFields = ["bundleId", "windowTitle", "role", "label", "text", "selection", "surroundingText"] as const;

/** Only the listed text fields cross the desktop/server boundary. Each side validates its own rectangle. */
export function screenTextFields(raw: ScreenRefItem | Record<string, unknown>) {
  const item: Omit<ScreenRefItem, "rect"> = { app: cut(raw.app, SCREEN_LIMITS.app) ?? "" };
  for (const key of optionalFields) {
    const value = cut(raw[key], SCREEN_LIMITS[key]);
    if (value) item[key] = value;
  }
  return item;
}
