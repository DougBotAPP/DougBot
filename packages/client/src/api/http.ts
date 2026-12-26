import { withoutTrailingSlashes } from "../lib/server";

/**
 * Fetch wrapper for the private app API. The web app calls it on the same
 * origin with its cookie session; the phone app passes `baseUrl` and sends its
 * own session headers (`headers`). Errors come back as
 * `{ error: { code, message } }` and are thrown as `ApiError`. Writes are
 * always JSON: the API refuses anything else (CSRF).
 */

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  /** Details for the translated text (`{ error: { params } }`), e.g. who can't see a range. */
  readonly params?: Record<string, unknown>;
  constructor(status: number, code: string, message: string, params?: Record<string, unknown>) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    if (params) this.params = params;
  }
}

/**
 * A request that got no answer at all: `fetch` threw (no network, the address out of reach, the connection cut).
 * Still the `TypeError` that `fetch` throws, so what reads one as "no network" keeps working.
 */
export class NetworkError extends TypeError {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "NetworkError";
  }
}

export type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface RequestOptions {
  method?: Method;
  json?: unknown;
  query?: Record<string, string | number | undefined | null>;
  /**
   * A read people are looking at (a conversation's messages): still with no answer at each of these waits (ms), it is
   * asked once more beside the ones before, and the first answer is the read's. A request lost on a dead connection
   * costs the first wait instead of the whole deadline, and a slow one is never thrown away.
   */
  askAgainAfterMs?: readonly number[];
  /** This request's own, such as the bot check's token. */
  headers?: Record<string, string>;
  /** Stops a read and its retries or a write the caller can cancel. */
  signal?: AbortSignal;
  /** The share of the body sent so far, 0 to 1. Sends by `XMLHttpRequest` where there is one: `fetch` can't tell. */
  onUploadProgress?: (sent: number) => void;
}

/** A large write's Cancel and progress (`RequestOptions.signal`, `onUploadProgress`). */
export interface UploadOptions {
  signal?: AbortSignal;
  onProgress?: (sent: number) => void;
}

/** Headers added to every request (the phone app's session cookie and client marker). */
export type HeadersSource = () => Record<string, string> | Promise<Record<string, string>>;

/**
 * How long a read (`GET`) waits for its whole answer. A browser can keep a request on a dead connection for minutes
 * (after a sleep or a network change): the screen waiting on it stayed old and its loading bar never ended. Past this
 * it fails as a `NetworkError`, which the query client tries again.
 */
export const READ_TIMEOUT_MS = 30_000;

/** The waits of `askAgainAfterMs` for what opens a conversation: past a slow phone network, well short of the deadline. */
export const ASK_AGAIN_MS: readonly number[] = [2000, 6000];

// React Native has no DOMException. Preserve the caller's reason when available.
const abortError = (signal?: AbortSignal) =>
  signal?.reason ?? Object.assign(new Error("The operation was aborted."), { name: "AbortError" });

/** Bounded per-requester LRU cache for conditional GETs (`If-None-Match` → `304 Not Modified`). */
const MAX_ETAG_ENTRIES = 64;
const MAX_ETAG_ENTRY_CHARS = 1024 * 1024;
const MAX_ETAG_TOTAL_CHARS = 4 * 1024 * 1024;

/**
 * Module-wide invalidation epoch bumped by `clearEtagCache()` on sign-out, account switch, or workspace reset so
 * every live requester (including auth/session flows that bypass `createRequester`) drops cached payloads immediately.
 */
let globalEtagEpoch = 0;

/** Clears every active requester's conditional-GET ETag cache (use on sign-out, account switch, or workspace reset). */
export function clearEtagCache(): void {
  globalEtagEpoch++;
}

interface EtagEntry {
  etag: string;
  data: unknown;
  chars: number;
}

interface EtagStore {
  epoch: () => number;
  clear: () => void;
  syncAuth: (headers: Record<string, string>) => void;
  get: (key: string) => EtagEntry | undefined;
  set: (key: string, etag: string, data: unknown, chars: number) => void;
  noteMe: (data: unknown) => void;
}

function headerValue(headers: Record<string, string> | undefined, target: string): string | undefined {
  if (!headers) return undefined;
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return v;
  }
  return undefined;
}

function authFingerprint(headers: Record<string, string>): string {
  const cookie = headerValue(headers, "cookie") ?? "";
  const auth = headerValue(headers, "authorization") ?? "";
  const apiKey = headerValue(headers, "x-api-key") ?? "";
  const csrf = headerValue(headers, "x-csrf-token") ?? headerValue(headers, "x-xsrf-token") ?? "";
  return `${cookie}\0${auth}\0${apiKey}\0${csrf}`;
}

function etagKeyOf(url: string, headers: Record<string, string>): string {
  const lang = headerValue(headers, "accept-language") ?? "";
  const client = headerValue(headers, "x-dougbot-client") ?? headerValue(headers, "x-agentes-client") ?? "";
  return `${url}\0${lang}\0${client}`;
}

function createEtagStore(): EtagStore {
  const entries = new Map<string, EtagEntry>();
  let totalChars = 0;
  let cacheEpoch = 0;
  let seenGlobalEpoch = globalEtagEpoch;
  let lastAuth: string | null = null;
  let lastUserId: string | null = null;

  const clear = () => {
    cacheEpoch++;
    entries.clear();
    totalChars = 0;
    lastUserId = null;
  };

  const syncGlobal = () => {
    if (seenGlobalEpoch !== globalEtagEpoch) {
      seenGlobalEpoch = globalEtagEpoch;
      clear();
    }
  };

  const evict = () => {
    for (const [k, v] of entries) {
      if (entries.size <= MAX_ETAG_ENTRIES && totalChars <= MAX_ETAG_TOTAL_CHARS) break;
      entries.delete(k);
      totalChars -= v.chars;
    }
  };

  return {
    epoch: () => {
      syncGlobal();
      return cacheEpoch;
    },
    clear,
    syncAuth(headers) {
      syncGlobal();
      const fp = authFingerprint(headers);
      if (lastAuth !== null && fp !== lastAuth) clear();
      lastAuth = fp;
    },
    get(key) {
      syncGlobal();
      const hit = entries.get(key);
      if (!hit) return undefined;
      entries.delete(key);
      entries.set(key, hit);
      return hit;
    },
    set(key, etag, data, chars) {
      syncGlobal();
      if (chars > MAX_ETAG_ENTRY_CHARS) return;
      const old = entries.get(key);
      if (old) {
        entries.delete(key);
        totalChars -= old.chars;
      }
      entries.set(key, { etag, data, chars });
      totalChars += chars;
      evict();
    },
    noteMe(data) {
      syncGlobal();
      const id =
        data && typeof data === "object" && "user" in data && (data as { user?: { id?: unknown } }).user?.id
          ? String((data as { user: { id: unknown } }).user.id)
          : null;
      if (lastUserId !== null && id !== lastUserId) clear();
      lastUserId = id;
    },
  };
}

const isAuthChangePath = (path: string) =>
  path.startsWith("/api/auth/") ||
  path.startsWith("/api/app/device-accounts/") ||
  path === "/api/app/account" ||
  /^\/api\/app\/organizations\/[^/]+\/(?:reset|deletion)(?:\/|$)/.test(path);

/**
 * One deadline for session headers, the first complete answer and all concurrent attempts.
 * Neither a stalled header source nor a transport ignoring abort may hold the caller open.
 * A server refusal is an answer. A network failure leaves any live attempts in the race.
 */
function firstAnswer<T>(
  t: Transport,
  path: string,
  url: string,
  options: RequestOptions,
  timeoutMs: number,
  etags: EtagStore,
): Promise<T> {
  const { signal, askAgainAfterMs = [] } = options;
  const callerConditional = headerValue(options.headers, "if-none-match") !== undefined;
  const isMePath = path === "/api/app/me";
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted) return reject(abortError(signal));
    const active = new Set<AbortController>();
    const timers: ReturnType<typeof setTimeout>[] = [];
    let over = false;
    const end = (settle: () => void) => {
      if (over) return;
      over = true;
      for (const timer of timers) clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      settle();
      for (const stop of active) stop.abort();
    };
    const fail = (error: unknown) => end(() => reject(error));
    const cancel = () => fail(abortError(signal));
    signal?.addEventListener("abort", cancel);
    timers.push(setTimeout(() => fail(new NetworkError(new Error("Network request timed out"))), timeoutMs));

    const begin = async () => {
      const baseHeaders: Record<string, string> = {
        ...(t.headers ? await t.headers() : {}),
        ...options.headers,
        accept: "application/json",
      };
      if (over) return;
      etags.syncAuth(baseHeaders);
      const cacheKey = etagKeyOf(url, baseHeaders);
      const sentEpoch = etags.epoch();
      const cached = callerConditional ? undefined : etags.get(cacheKey);
      const headers = cached ? { ...baseHeaders, "if-none-match": cached.etag } : baseHeaders;
      const start = async () => {
        if (over) return;
        const stop = new AbortController();
        active.add(stop);
        try {
          let res = await t.fetch(url, { method: "GET", headers, credentials: t.credentials, signal: stop.signal });
          if (res.status === 304 && cached) {
            if (etags.epoch() === sentEpoch) {
              const nextTag = res.headers.get("etag");
              if (nextTag) cached.etag = nextTag;
              active.delete(stop);
              end(() => resolve(cached.data as T));
              return;
            }
            // Auth/account changed while this conditional read was in flight: refresh headers and re-fetch unconditionally.
            const freshHeaders: Record<string, string> = {
              ...(t.headers ? await t.headers() : {}),
              ...options.headers,
              accept: "application/json",
            };
            if (over) return;
            etags.syncAuth(freshHeaders);
            res = await t.fetch(url, {
              method: "GET",
              headers: freshHeaders,
              credentials: t.credentials,
              signal: stop.signal,
            });
          }
          if (res.status === 401 || res.status === 403) etags.clear();
          const { data, chars } = await parseResponseWithSize<T>(res);
          const epochBeforeNote = etags.epoch();
          if (isMePath) etags.noteMe(data);
          const etag = res.status === 200 ? res.headers.get("etag") : null;
          if (etag && !callerConditional && epochBeforeNote === sentEpoch) {
            etags.set(cacheKey, etag, data, chars);
          }
          active.delete(stop);
          end(() => resolve(data));
        } catch (error) {
          active.delete(stop);
          if (!active.size || error instanceof ApiError) fail(error);
        }
      };
      for (const wait of askAgainAfterMs) timers.push(setTimeout(start, wait));
      void start();
    };
    void begin().catch(fail);
  });
}

/** Where requests go and how. Defaults: same origin, the global `fetch`, the browser's cookie. */
export interface TransportOptions {
  /** e.g. "https://app.agentes.chat" (no trailing slash needed); "" or absent = same origin. */
  baseUrl?: string;
  fetch?: FetchLike;
  headers?: HeadersSource;
  /** `READ_TIMEOUT_MS` unless given. */
  readTimeoutMs?: number;
}

interface Transport {
  fetch: FetchLike;
  /** The caller gave its own `fetch`: everything goes through it. */
  ownFetch: boolean;
  base: string;
  /** Same origin sends the browser cookie; another origin sends only what `headers` gives. */
  credentials: "omit" | "same-origin";
  /** The caller's headers; absent on the web (no extra tick before `fetch`). */
  headers?: HeadersSource;
}

function transport(options: TransportOptions): Transport {
  const base = withoutTrailingSlashes(options.baseUrl ?? "");
  const send = options.fetch ?? ((input, init) => fetch(input, init));
  return {
    fetch: async (input, init) => {
      try {
        return await send(input, init);
      } catch (error) {
        throw error instanceof TypeError ? new NetworkError(error) : error;
      }
    },
    ownFetch: Boolean(options.fetch),
    base,
    credentials: base ? "omit" : "same-origin",
    headers: options.headers,
  };
}

/** What an upload uses of the platform's `XMLHttpRequest`, the browser's or React Native's: this package has no DOM. */
interface Xhr {
  open(method: string, url: string): void;
  setRequestHeader(name: string, value: string): void;
  send(body: string | FormData): void;
  abort(): void;
  withCredentials: boolean;
  readonly status: number;
  readonly statusText: string;
  readonly responseText: string;
  readonly upload: { onprogress: ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null };
  onload: (() => void) | null;
  onerror: (() => void) | null;
  onabort: (() => void) | null;
}
const platformXhr = () => (globalThis as { XMLHttpRequest?: new () => Xhr }).XMLHttpRequest;

/** A `POST` with the share of its body sent so far, as the platform's `XMLHttpRequest` reports it. */
function sendWithProgress(
  Request: new () => Xhr,
  url: string,
  init: {
    headers: Record<string, string>;
    body: string | FormData;
    credentials: Transport["credentials"];
    signal?: AbortSignal;
  },
  onProgress: (sent: number) => void,
): Promise<Response> {
  const xhr = new Request();
  const cancel = () => xhr.abort();
  return new Promise<Response>((resolve, reject) => {
    xhr.open("POST", url);
    xhr.withCredentials = init.credentials !== "omit";
    for (const [k, v] of Object.entries(init.headers)) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && e.total > 0) onProgress(e.loaded / e.total);
    };
    xhr.onload = () =>
      resolve(
        new Response(xhr.status === 204 ? null : xhr.responseText, { status: xhr.status, statusText: xhr.statusText }),
      );
    xhr.onerror = () => reject(new NetworkError(new TypeError("Network request failed")));
    xhr.onabort = () => reject(abortError(init.signal));
    if (init.signal?.aborted) return xhr.onabort();
    init.signal?.addEventListener("abort", cancel, { once: true });
    xhr.send(init.body);
  }).finally(() => init.signal?.removeEventListener("abort", cancel));
}

function withQuery(url: string, query: RequestOptions["query"]) {
  if (!query) return url;
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null) params.set(k, String(v));
  const qs = params.toString();
  return qs ? `${url}?${qs}` : url;
}

export function createRequester(options: TransportOptions = {}) {
  const t = transport(options);
  const readTimeoutMs = options.readTimeoutMs ?? READ_TIMEOUT_MS;
  const etags = createEtagStore();
  return async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const method = options.method ?? (options.json === undefined ? "GET" : "POST");
    const url = withQuery(t.base + path, options.query);
    // Only reads: a write cut short may still have happened on the server.
    if (method === "GET") return firstAnswer<T>(t, path, url, options, readTimeoutMs, etags);
    const { signal, onUploadProgress } = options;
    if (signal?.aborted) throw abortError(signal);
    const headers: Record<string, string> = {
      ...(t.headers ? await t.headers() : {}),
      ...options.headers,
      accept: "application/json",
    };
    if (signal?.aborted) throw abortError(signal);
    const authChange = isAuthChangePath(path);
    if (authChange) etags.clear();
    // A DELETE goes bare unless it carries something (the proof that deletes an account).
    const hasBody = method !== "DELETE" || options.json !== undefined;
    if (hasBody) headers["content-type"] = "application/json";
    const body = hasBody ? JSON.stringify(options.json ?? {}) : undefined;
    const init = { headers, credentials: t.credentials, ...(signal ? { signal } : {}) };
    const xhr = onUploadProgress && method === "POST" && !t.ownFetch ? platformXhr() : undefined;
    try {
      const res =
        onUploadProgress && xhr && body !== undefined
          ? await sendWithProgress(xhr, url, { ...init, body }, onUploadProgress)
          : await t.fetch(url, { ...init, method, body });
      if (res.status === 401 || res.status === 403) etags.clear();
      return await parseResponse<T>(res);
    } finally {
      if (authChange) etags.clear();
    }
  };
}

/** JSON body with raw character length, or `ApiError` from `{ error: { code, message } }`. */
async function parseResponseWithSize<T>(res: Response): Promise<{ data: T; chars: number }> {
  if (res.status === 204) return { data: undefined as T, chars: 0 };
  const text = await res.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    data = undefined;
  }
  if (!res.ok) {
    const raw = (
      data as { error?: string | { code?: string; message?: string; params?: Record<string, unknown> } } | undefined
    )?.error;
    // Some routes answer `{ error: "auth" }`: the string is the code.
    const error = typeof raw === "string" ? { code: raw, message: raw, params: undefined } : raw;
    throw new ApiError(
      res.status,
      error?.code ?? `http_${res.status}`,
      error?.message ?? (res.statusText || `HTTP ${res.status}`),
      error?.params && typeof error.params === "object" ? error.params : undefined,
    );
  }
  return { data: data as T, chars: text.length };
}

/** JSON body, or `ApiError` from `{ error: { code, message } }`. */
async function parseResponse<T>(res: Response): Promise<T> {
  return (await parseResponseWithSize<T>(res)).data;
}

export type Requester = ReturnType<typeof createRequester>;

/**
 * Multipart uploads (the routes in the server's `MULTIPART_PATHS`) and raw
 * downloads (file previews). Same origin, cookie and headers as the JSON requests.
 */
export function createFileRequester(options: TransportOptions = {}) {
  const t = transport(options);
  return {
    /**
     * `POST` (or `PUT`) a form; the platform sets the multipart boundary. With `onProgress`, a `POST` goes by
     * `XMLHttpRequest` where there is one, so a large file shows how much went.
     */
    async upload<T>(
      path: string,
      form: FormData,
      method: "POST" | "PUT" = "POST",
      options: UploadOptions = {},
    ): Promise<T> {
      const { signal, onProgress } = options;
      if (signal?.aborted) throw abortError(signal);
      const headers = { ...(t.headers ? await t.headers() : {}), accept: "application/json" };
      if (signal?.aborted) throw abortError(signal);
      const init = { headers, body: form, credentials: t.credentials, ...(signal ? { signal } : {}) };
      const xhr = onProgress && method === "POST" && !t.ownFetch ? platformXhr() : undefined;
      const res =
        onProgress && xhr
          ? await sendWithProgress(xhr, t.base + path, init, onProgress)
          : await t.fetch(t.base + path, { ...init, method });
      return parseResponse<T>(res);
    },
    /** The bytes of a download. */
    async blob(path: string): Promise<Blob> {
      const res = await t.fetch(t.base + path, {
        method: "GET",
        headers: t.headers ? await t.headers() : {},
        credentials: t.credentials,
      });
      if (!res.ok) await parseResponse<never>(res);
      // Bun's and React Native's Blob types differ from the DOM's; the value is the platform's Blob.
      return (await res.blob()) as unknown as Blob;
    },
    /** UTF-8 text download (CSV exports). */
    async text(path: string, query?: RequestOptions["query"]): Promise<string> {
      const url = withQuery(t.base + path, query);
      const res = await t.fetch(url, {
        method: "GET",
        headers: t.headers ? await t.headers() : {},
        credentials: t.credentials,
      });
      if (!res.ok) await parseResponse<never>(res);
      return res.text();
    },
  };
}

export type FileRequester = ReturnType<typeof createFileRequester>;

export const enc = encodeURIComponent;
