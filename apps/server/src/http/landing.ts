import type { Database } from "@dougbot/db";
import { cachesEnabled } from "@dougbot/engine";
import { isAppLocale, readyLocales } from "@dougbot/i18n/locale";
import type { MiddlewareHandler } from "hono";
import { setCookie } from "hono/cookie";
import { firstRun, mayHaveSession, signupPolicy } from "../auth";
import type { AppDeps } from "../routes/app/context";
import { pageLocale } from "./error-page";
import { createPrecompressedStatic } from "./static-assets";

const BYPASS_KEYS = ["as", "open", "surface", "confirm", "lista", "delete"] as const;
const ELECTRON_RE = /Electron\//i;
/** Once at least one account exists, `firstRun` stays false for normal operation; re-check periodically. */
const FIRST_RUN_TTL_MS = 30_000;

interface FirstRunCache {
  notFirstRunUntil: number;
  pending: Promise<boolean> | null;
}

const firstRunByDb = new WeakMap<Database, FirstRunCache>();

function parseQuery(rawUrl: string): URLSearchParams | null {
  const qIndex = rawUrl.indexOf("?");
  if (qIndex < 0) return null;
  const hashIndex = rawUrl.indexOf("#", qIndex + 1);
  return new URLSearchParams(hashIndex >= 0 ? rawUrl.slice(qIndex + 1, hashIndex) : rawUrl.slice(qIndex + 1));
}

function hasBypassKey(query: URLSearchParams | null): boolean {
  if (!query) return false;
  for (let i = 0; i < BYPASS_KEYS.length; i++) {
    if (query.has(BYPASS_KEYS[i] as string)) return true;
  }
  return false;
}

async function isFirstRun(db: Database, config: AppDeps["config"]): Promise<boolean> {
  if (signupPolicy(config).ownerByLink) return false;
  if (!cachesEnabled()) return firstRun(db, config);
  let state = firstRunByDb.get(db);
  if (!state) {
    state = { notFirstRunUntil: 0, pending: null };
    firstRunByDb.set(db, state);
  }
  if (state.notFirstRunUntil > Date.now()) return false;
  if (state.pending) return state.pending;
  const check = firstRun(db, config);
  state.pending = check;
  try {
    const result = await check;
    // Only cache `false`: when no account exists yet, creating the first one must switch to the landing page at once.
    if (!result && cachesEnabled()) state.notFirstRunUntil = Date.now() + FIRST_RUN_TTL_MS;
    return result;
  } finally {
    if (state.pending === check) state.pending = null;
  }
}

export function publicLanding(root: string, { db, config }: AppDeps): MiddlewareHandler {
  const pages = new Map(
    readyLocales().map(({ code }) => [code, createPrecompressedStatic({ root, path: `.landing/${code}.html` })]),
  );
  return async (context, next) => {
    const request = context.req;
    const query = parseQuery(request.url);
    context.header("cache-control", "private, no-store");
    context.header("vary", "Cookie, Accept-Language, Authorization", { append: true });
    const ua = request.header("user-agent");
    if (
      mayHaveSession(request.raw.headers) ||
      (ua !== undefined && ELECTRON_RE.test(ua)) ||
      hasBypassKey(query) ||
      (request.path === "/" && (await isFirstRun(db, config)))
    ) {
      return next();
    }
    const rawChoice = query?.get("lang");
    const choice = isAppLocale(rawChoice) ? rawChoice : null;
    if (choice) {
      setCookie(context, "agentes_locale", choice, {
        path: "/",
        sameSite: "Lax",
        secure: config.PUBLIC_URL.startsWith("https:"),
        maxAge: 31536000,
      });
    }
    const page = pages.get(choice ?? pageLocale(context));
    return page ? page(context, next) : next();
  };
}
