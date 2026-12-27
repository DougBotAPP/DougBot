import { createHash } from "node:crypto";
import { takeChars } from "../ids";

/**
 * Safe OS launcher naming & bundle identifiers for installed Mini-Apps.
 * Adapted from OpenMausBot (`electron/app-install/names.mjs`, Copyright 2026 Milind Soni and OpenMausBot
 * contributors, Apache-2.0).
 */

const UNSAFE_FS_CHARS = /[<>:"/\\|?*]/g;
const DOUBLE_DOTS = /\.\.+/g;
const TRAILING_DOTS = /\.+$/;
const MULTI_SPACE = /\s+/g;
const WINDOWS_RESERVED = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;

export const LAUNCHER_NAME_MAX = 64;

function stripControlChars(raw: string): string {
  let out = "";
  let start = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      out += `${raw.slice(start, i)} `;
      start = i + 1;
    }
  }
  return start === 0 ? raw : out + raw.slice(start);
}

export function sanitizeLauncherName(raw: string): string {
  let clean = stripControlChars(raw)
    .replace(UNSAFE_FS_CHARS, " ")
    .replace(DOUBLE_DOTS, " ")
    .replace(TRAILING_DOTS, "")
    .replace(MULTI_SPACE, " ")
    .trim();
  if (!clean || clean === "." || clean === "..") return "DougBot App";
  if (clean.length > LAUNCHER_NAME_MAX) clean = takeChars(clean, LAUNCHER_NAME_MAX).trim();
  if (clean.endsWith(".")) clean = clean.replace(TRAILING_DOTS, "");
  if (!clean) return "DougBot App";
  if (WINDOWS_RESERVED.test(clean)) clean = `${clean} App`;
  return clean;
}

export function appHash(orgId: string, appId: string): string {
  return createHash("sha256").update(`${orgId}:${appId}`).digest("hex").slice(0, 16);
}

export function appBundleId(orgId: string, appId: string): string {
  return `app.dougbot.desktop.localapp.${appHash(orgId, appId)}`;
}

export function desktopFileSlug(orgId: string, appId: string): string {
  return `dougbot-app-${appHash(orgId, appId)}`;
}
