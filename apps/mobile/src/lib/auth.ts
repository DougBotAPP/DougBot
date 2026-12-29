import { expoClient } from "@better-auth/expo/client";
import type { SignInProvider } from "@dougbot/client";
import { createAuthClient } from "better-auth/react";
import { getRandomBytes } from "expo-crypto";
import * as Linking from "expo-linking";
import * as WebBrowser from "expo-web-browser";
import i18n from "i18next";
import { Platform } from "react-native";
import { SCHEME } from "@/config";
import { APP_CLIENT_HEADERS } from "./app-client";
import { placeKey, prefixOf } from "./server";
import { cookieTo, serverOf } from "./server-choice";
import { challengeOf, newVerifier } from "./sign-in-proof";
import { cachedSecureStore } from "./storage";

interface CachedCookie {
  cookie: string;
  earliestExpiryMs: number;
}

const CHUNK_MARKER = " ba-chunks:";
const CHUNKED_COOKIE_TTL_MS = 5_000;
const cookieCache = new Map<string, CachedCookie>();
const cookieVersions = new Map<string, number>();

const cookieStorageKey = (storagePrefix: string) => `${storagePrefix}_cookie`.replace(/:/g, "_");

/** Invalidates the formatted cookie header cache for a place (or all places) after a session storage write. */
export function invalidateCookieCache(place?: string): void {
  if (place === undefined) {
    for (const key of cookieCache.keys()) {
      cookieVersions.set(key, (cookieVersions.get(key) ?? 0) + 1);
    }
    cookieCache.clear();
    return;
  }
  cookieVersions.set(place, (cookieVersions.get(place) ?? 0) + 1);
  cookieCache.delete(place);
}

/** Parses the earliest future expiry timestamp in `@better-auth/expo`'s stored cookie JSON. */
export function parseEarliestCookieExpiry(raw: string | null, now = Date.now()): number {
  if (!raw) return Number.POSITIVE_INFINITY;
  if (raw.startsWith(CHUNK_MARKER)) return now + CHUNKED_COOKIE_TTL_MS;
  try {
    const parsed = JSON.parse(raw) as Record<string, { expires?: string | null } | null> | null;
    if (!parsed || typeof parsed !== "object") return Number.POSITIVE_INFINITY;
    let earliest = Number.POSITIVE_INFINITY;
    for (const entry of Object.values(parsed)) {
      const expires = entry?.expires;
      if (typeof expires !== "string" || !expires) continue;
      const ms = Date.parse(expires);
      if (Number.isFinite(ms) && ms > now && ms < earliest) earliest = ms;
    }
    return earliest;
  } catch {
    return now + CHUNKED_COOKIE_TTL_MS;
  }
}

function cachedSecureStoreFor(place: string) {
  return {
    getItem: (storeKey: string) => cachedSecureStore.getItem(storeKey),
    getItemAsync: (storeKey: string) => cachedSecureStore.getItemAsync(storeKey),
    setItem: (storeKey: string, value: string) => {
      invalidateCookieCache(place);
      cachedSecureStore.setItem(storeKey, value);
    },
    setItemAsync: (storeKey: string, value: string) => {
      invalidateCookieCache(place);
      return cachedSecureStore.setItemAsync(storeKey, value);
    },
  };
}

/**
 * Better Auth for the app (ADR 0035 §3): the session cookie lives in SecureStore (Expo plugin), social
 * sign-in goes through the system browser and comes back on `dougbot://`. Every request says the app's
 * language in `Accept-Language`, as the web's does: an account made here keeps it, and its first emails come in it.
 */
const createClient = (place: string, server: string, storagePrefix: string) =>
  createAuthClient({
    baseURL: server,
    basePath: "/api/auth",
    fetchOptions: {
      headers: { ...APP_CLIENT_HEADERS },
      onRequest: (request) => {
        if (i18n.language) request.headers.set("accept-language", i18n.language);
      },
    },
    plugins: [
      expoClient({
        scheme: SCHEME,
        storagePrefix,
        storage: cachedSecureStoreFor(place),
        cookiePrefix: ["__Host-better-auth", "better-auth"],
      }),
    ],
  });

type AuthClient = ReturnType<typeof createClient>;

/**
 * One client per place (a server, or one of its accounts), each with its session under its own prefix (ADR 0154,
 * ADR 0183): every one stays signed in.
 */
const clients = new Map<string, AuthClient>();

/** A place's client (the current one's by default), talking to its server. */
export function authClient(place: string = placeKey()): AuthClient {
  let client = clients.get(place);
  if (!client) {
    client = createClient(place, serverOf(place), prefixOf(place));
    clients.set(place, client);
  }
  return client;
}

// A 307/308 must never replay a QR secret or Google verifier on another origin. RN's default fetch ignores redirect mode.
async function redeemFetch(url: string | URL | Request, init?: RequestInit) {
  const { fetch } = await import("expo/fetch");
  return fetch(url, { ...init, credentials: "omit", redirect: "error" });
}

/**
 * Trades a one-time sign-in for a session (a connect link's token, the claim of an approved request): false when it
 * was refused (expired or already used) or never reached the server. The session arrives a moment after the answer.
 */
export async function signInOneTime(token: string, place: string = placeKey()): Promise<boolean> {
  const res = await authClient(place)
    .$fetch("/sign-in/one-time-token", {
      method: "POST",
      body: { token },
      customFetchImpl: redeemFetch,
    })
    .catch(() => null);
  return Boolean(res && !res.error);
}

/**
 * A provider's sign-in through the system browser. The app keeps a verifier and sends its challenge with the request;
 * the browser comes back with a code in place of the session, and the two together get the session here. A link that
 * brings a code this app didn't ask for signs in nobody, and the code alone is worth nothing to whoever sees the link.
 * A server from before this sends the session in the link itself, as it always did, and has nothing to trade.
 */
export async function signInWithBrowser(
  request: {
    provider: SignInProvider;
    callbackURL: string;
    errorCallbackURL?: string;
    additionalData?: Record<string, unknown>;
  },
  place: string = placeKey(),
) {
  const client = authClient(place);
  const verifier = newVerifier(getRandomBytes);
  const res = await client.signIn.social({
    ...request,
    additionalData: { ...request.additionalData, challenge: challengeOf(verifier) },
  });
  if (res.error) return res;
  const redeemed = await client
    .$fetch<{ signedIn: boolean; error?: string }>("/phone/redeem", {
      customFetchImpl: redeemFetch,
      method: "POST",
      body: { verifier },
    })
    .catch(() => null);
  // Refused at the provider's return (an account this server doesn't make): the server's code, which the Expo plugin
  // drops from the link, so the screen says why instead of "it didn't finish".
  const refused = redeemed?.data?.error;
  return refused ? { ...res, error: { status: 403, code: refused, message: "", statusText: "" } } : res;
}

/**
 * "Continue with Google" on a server with no Google client of its own, through DougBot's relay (docs/adr/
 * doug-0061-google-relay.md, addendum 2026-12-07). The system browser opens the server's relay start with this app's
 * challenge and a link back into it; the server leaves no session in that browser and comes back with a one-time code
 * (`phone_code`), traded here with the verifier as `signInWithBrowser`'s is. The answer's cookie is the session, kept
 * by the Expo plugin as any other. `access`: an early-access link's token, for the sign-up it opens.
 */
export async function signInWithGoogleRelay(
  request: { callbackURL: string; access?: string },
  place: string = placeKey(),
): Promise<{ error: { status: number; code: string; message: string; statusText: string } | null }> {
  const verifier = newVerifier(getRandomBytes);
  const back = request.callbackURL.startsWith("/") ? Linking.createURL(request.callbackURL) : request.callbackURL;
  const params = new URLSearchParams({ redirect: back, challenge: challengeOf(verifier) });
  if (request.access) params.set("access", request.access);
  // As the Expo plugin does before its own: a sheet left open on Android takes the next one's answer.
  if (Platform.OS === "android") {
    try {
      WebBrowser.dismissAuthSession();
    } catch {}
  }
  const start = `${serverOf(place)}/api/auth/google-relay/start?${params}`;
  const opened = await WebBrowser.openAuthSessionAsync(start, back);
  // Closed before the end: nothing to trade, the screen says the sign-in didn't finish.
  const code = opened.type === "success" ? new URL(opened.url).searchParams.get("phone_code") : null;
  if (!code) return { error: null };
  const redeemed = await authClient(place)
    .$fetch<{ signedIn: boolean; error?: string }>("/phone/redeem", {
      customFetchImpl: redeemFetch,
      method: "POST",
      body: { verifier, code },
    })
    .catch(() => null);
  const refused = redeemed?.data?.error;
  return { error: refused ? { status: 403, code: refused, message: "", statusText: "" } : null };
}

const cookies = new Map<string, string>();

/** Returns the cached formatted cookie header synchronously if still valid before `earliestExpiryMs`, else `null`. */
export function peekCachedCookie(place: string = placeKey(), now = Date.now()): string | null {
  const entry = cookieCache.get(place);
  if (entry && now < entry.earliestExpiryMs) return entry.cookie;
  return null;
}

/** A server's session cookie (the current one's by default), cached until expiry or a session storage write. */
export async function readCookie(place: string = placeKey()): Promise<string> {
  const cached = peekCachedCookie(place);
  if (cached !== null) return cached;
  const version = cookieVersions.get(place) ?? 0;
  let cookie = "";
  try {
    cookie = await authClient(place).getCookie();
  } catch {
    cookie = "";
  }
  cookies.set(place, cookie);
  if ((cookieVersions.get(place) ?? 0) === version) {
    const raw = cachedSecureStore.getItem(cookieStorageKey(prefixOf(place)));
    cookieCache.set(place, { cookie, earliestExpiryMs: parseEarliestCookieExpiry(raw) });
  }
  return cookie;
}

/** The last cookie read for a server (the WebSocket factory is synchronous). */
export const lastCookie = (place: string = placeKey()) => cookies.get(place) ?? "";

/** Headers every app request carries (ADR 0035 §3: no `Origin`, the app header and the cookie). */
export function appHeaders(currentCookie: string): Record<string, string> {
  const headers: Record<string, string> = { ...APP_CLIENT_HEADERS };
  if (currentCookie) headers.Cookie = currentCookie;
  return headers;
}

/**
 * `fetch` with a server's session (the current one's by default): the cookie goes in a header and
 * `credentials: "omit"`, so the platform's own cookie jar never interferes (Better Auth's Expo guide). A session
 * only goes to its own server: an address anywhere else is fetched without it.
 */
export async function authedFetch(
  input: string,
  init: RequestInit = {},
  place: string = placeKey(),
): Promise<Response> {
  const headers = new Headers(init.headers);
  const rawCookie = peekCachedCookie(place) ?? (await readCookie(place));
  const cookie = cookieTo(input, serverOf(place), rawCookie);
  for (const [name, value] of Object.entries(appHeaders(cookie))) headers.set(name, value);
  return fetch(input, { ...init, headers, credentials: "omit" });
}
