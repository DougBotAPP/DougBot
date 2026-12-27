/**
 * HTTP calls made for the desktop widget surfaces. App routes use the main window's session cookies and the phone's
 * header (`X-DougBot-Client: mobile`, no Origin), the same rule Preferences and the welcome window use. Runtime routes
 * use only the per-widget installation token, never cookies. No token or response content is logged.
 */

import { APP_CLIENT_HEADERS } from "../app-client";
import { cookiesHeaderFor } from "../cookies";

export interface RemoteAnswer {
  status: number;
  body: unknown;
  etag: string | null;
}

export class RemoteError extends Error {
  readonly status: number;
  readonly code: string;
  readonly params: Record<string, unknown>;
  constructor(message: string, status: number, code: string, params: Record<string, unknown> = {}) {
    super(message);
    this.name = "RemoteError";
    this.status = status;
    this.code = code;
    this.params = params;
  }
}

export interface RemoteOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
}

function parseBody(raw: string): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

const RUNTIME_URL_CACHE_MAX = 64;
const runtimeUrlCache = new Map<string, string>();

function runtimeUrl(origin: string, path: string): string {
  const key = `${origin}\0${path}`;
  const cached = runtimeUrlCache.get(key);
  if (cached !== undefined) return cached;
  const href = new URL(path, origin).href;
  if (runtimeUrlCache.size >= RUNTIME_URL_CACHE_MAX) runtimeUrlCache.clear();
  runtimeUrlCache.set(key, href);
  return href;
}

async function request(
  url: URL | string,
  init: RequestInit,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<RemoteAnswer> {
  let response: Response;
  try {
    response = await fetchImpl(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    const timeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    throw new RemoteError(timeout ? "Tempo esgotado" : "Sem conexão", 0, timeout ? "timeout" : "network");
  }
  const etag = response.headers.get("etag");
  if (response.status === 204 || response.status === 304) {
    if (response.body) void response.body.cancel().catch(() => {});
    return { status: response.status, body: null, etag };
  }
  const text = await response.text().catch(() => "");
  const body = parseBody(text);
  return { status: response.status, body, etag };
}

function errorOf(answer: RemoteAnswer): { code: string; message: string; params: Record<string, unknown> } {
  const raw = answer.body && typeof answer.body === "object" ? (answer.body as Record<string, unknown>).error : null;
  const error = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return {
    code: typeof error.code === "string" ? error.code : `http_${answer.status}`,
    message: typeof error.message === "string" ? error.message : `HTTP ${answer.status}`,
    params:
      error.params && typeof error.params === "object" && !Array.isArray(error.params)
        ? (error.params as Record<string, unknown>)
        : {},
  };
}

/** A call to the authenticated app API on `origin` with the main window's cookies. */
export async function appRequest(
  origin: string,
  method: string,
  path: string,
  body?: unknown,
  options: RemoteOptions = {},
): Promise<RemoteAnswer> {
  const url = new URL(path, origin);
  const cookie = await cookiesHeaderFor(url);
  const headers: Record<string, string> = { Accept: "application/json", ...APP_CLIENT_HEADERS };
  if (cookie) headers.Cookie = cookie;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return request(
    url,
    { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined },
    options.timeoutMs ?? 10_000,
    options.fetch ?? fetch,
  );
}

/** A call to the runtime API authenticated by the widget's installation token. */
export async function runtimeRequest(
  origin: string,
  method: string,
  path: string,
  body?: unknown,
  etag?: string | null,
  options: RemoteOptions = {},
): Promise<RemoteAnswer> {
  const url = runtimeUrl(origin, path);
  const headers: Record<string, string> = { Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (etag) headers["If-None-Match"] = etag;
  return request(
    url,
    {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      // The token goes in the path, never in a log line.
    },
    options.timeoutMs ?? 10_000,
    options.fetch ?? fetch,
  );
}

export { errorOf as remoteErrorOf };
