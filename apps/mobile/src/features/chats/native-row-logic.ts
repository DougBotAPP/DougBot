import type { ConvoShape } from "@/ui";
import { CHROME_MAX_SCALE } from "@/ui/type-scale";

const CONVO_MAX_SCALE = 2;

const argbCache = new Map<string, number>();

/** Converts `#RGB`, `#RRGGBB`, `#RRGGBBAA`, `rgb(...)`, or `rgba(...)` strings into signed 32-bit Android ARGB ints. */
export function cssColorToArgb(css: string | null | undefined, fallback = 0): number {
  if (!css) return fallback;
  const hit = argbCache.get(css);
  if (hit !== undefined) return hit;

  const trimmed = css.trim();
  let parsed = fallback;

  if (trimmed === "transparent") {
    parsed = 0;
  } else if (trimmed.startsWith("#")) {
    const hex = trimmed.slice(1);
    if (hex.length === 3) {
      const r = Number.parseInt((hex[0] ?? "0") + (hex[0] ?? "0"), 16);
      const g = Number.parseInt((hex[1] ?? "0") + (hex[1] ?? "0"), 16);
      const b = Number.parseInt((hex[2] ?? "0") + (hex[2] ?? "0"), 16);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
        parsed = (0xff << 24) | (r << 16) | (g << 8) | b | 0;
      }
    } else if (hex.length === 6) {
      const rgb = Number.parseInt(hex, 16);
      if (Number.isFinite(rgb)) {
        parsed = (0xff << 24) | rgb | 0;
      }
    } else if (hex.length === 8) {
      const r = Number.parseInt(hex.slice(0, 2), 16);
      const g = Number.parseInt(hex.slice(2, 4), 16);
      const b = Number.parseInt(hex.slice(4, 6), 16);
      const a = Number.parseInt(hex.slice(6, 8), 16);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b) && Number.isFinite(a)) {
        parsed = (a << 24) | (r << 16) | (g << 8) | b | 0;
      }
    }
  } else if (trimmed.startsWith("rgb")) {
    const match = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/.exec(trimmed);
    if (match) {
      const r = Math.max(0, Math.min(255, Math.round(Number(match[1]))));
      const g = Math.max(0, Math.min(255, Math.round(Number(match[2]))));
      const b = Math.max(0, Math.min(255, Math.round(Number(match[3]))));
      const a = match[4] !== undefined ? Math.max(0, Math.min(255, Math.round(Number(match[4]) * 255))) : 255;
      parsed = (a << 24) | (r << 16) | (g << 8) | b | 0;
    }
  }

  if (argbCache.size < 256) argbCache.set(css, parsed);
  return parsed;
}

/** Computes scaled typography factors matching React Native's capped `maxFontSizeMultiplier` + app `textSize`. */
export function nativeRowTextScales(fontScale: number, appScale: number): { convoScale: number; chromeScale: number } {
  const safeFont = Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1;
  const safeApp = Number.isFinite(appScale) && appScale > 0 ? appScale : 1;
  return {
    convoScale: Math.min(safeFont, CONVO_MAX_SCALE) * safeApp,
    chromeScale: Math.min(safeFont, CHROME_MAX_SCALE) * safeApp,
  };
}

/** Deterministic native row height in dp so Yoga needs zero custom native measurement passes during list recycle. */
export function nativeRowHeight(params: { shape: ConvoShape; hasOver: boolean; convoScale: number }): number {
  const scale = Number.isFinite(params.convoScale) && params.convoScale > 1 ? params.convoScale : 1;
  // What `ListRow` draws: the words' lines and their air, never under the face and its own.
  if (params.shape === "direct") return Math.max(50, Math.round(22 * scale + 16));
  return Math.round(44 * scale + 18 + (params.hasOver ? 18 * scale : 0));
}

/** Uppercase two-letter initials fallback matching `PersonAvatar`. */
export function personInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return (parts[0]?.slice(0, 2) ?? "?").toUpperCase();
  return `${parts[0]?.[0] ?? ""}${parts[parts.length - 1]?.[0] ?? ""}`.toUpperCase() || "?";
}

/**
 * Gate deciding when a conversation row renders via the single-view native `AndroidChatRow` canvas vs falling back
 * to the multi-view React `<ListRow>` (iOS, unlinked dev binaries, 2-avatar channel pairs, or live Skia eye loops).
 */
export function isEligibleForNativeChatRow(params: {
  os: string;
  nativeLinked: boolean;
  hasLivingAgentFace: boolean;
  isChannelPairWithoutPhoto: boolean;
}): boolean {
  return (
    params.os === "android" && params.nativeLinked && !params.hasLivingAgentFace && !params.isChannelPairWithoutPhoto
  );
}
