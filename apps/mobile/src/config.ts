import Constants from "expo-constants";

/** Removes trailing slashes: "https://app.dougbot.app/" → "https://app.dougbot.app". */
export const trimBase = (url: string) => url.replace(/\/+$/, "");

/** DougBot's own server (dougbot.app), the default when the build names none. */
export const DOUGBOT_SERVER = "https://dougbot.app";

const extra = (Constants.expoConfig?.extra ?? {}) as { apiUrl?: string; variant?: string };

/**
 * The build's server: `extra.apiUrl` from app.config.ts (env `EXPO_PUBLIC_API_URL` at build time). The person
 * can choose another one ("Seu servidor"); read the current one with `serverUrl()` (src/lib/server.ts).
 */
export const API_URL = trimBase(extra.apiUrl ?? process.env.EXPO_PUBLIC_API_URL ?? DOUGBOT_SERVER);

/** "development" | "preview" | "production". */
export const APP_VARIANT = extra.variant ?? "production";

/**
 * The app's own deep-link scheme, the first of app.config.ts `scheme`: what its sign-in says it comes back on
 * (`expo-origin`), trusted by every server since 2026-11-26. The app still answers an older version's `agenteschat://`
 * for older servers and printed QR codes (docs/adr/doug-0207-dougbot-link-scheme.md).
 */
export const SCHEME = "dougbot";

/** Prefix for everything the app keeps in SecureStore (keys allow only letters, digits, ".", "-" and "_"). */
export const STORAGE_PREFIX = "agenteschat";
