/*
 * What the tab's DevTools would show an agent testing it (docs/adr/doug-0079-person-browser.md, addendum 2026-12-09):
 * console errors and warnings, uncaught exceptions, and the page's requests with their status, time and failure, read
 * from Chrome's debugger (`Runtime.*`, `Log.*`, `Network.*`) while an agent works in the tab. Kept in memory per tab,
 * the newest few hundred; secrets are masked before anything leaves the panel (`maskSecrets`).
 */

export interface ConsoleEntry {
  level: "error" | "warning" | "info" | "log";
  text: string;
  source?: string;
  at: number;
}

export interface RequestEntry {
  id: string;
  method: string;
  url: string;
  type: string;
  status: number | null;
  failed?: string;
  ms?: number;
  bytes?: number;
  mime?: string;
  sent?: string;
  body?: string;
  at: number;
}

export interface DevtoolsRead {
  console: ConsoleEntry[];
  requests: RequestEntry[];
  /** When the tab began to be watched: nothing older is known. */
  since: number;
}

const MAX_CONSOLE = 200;
const MAX_REQUESTS = 300;
const TEXT_MAX = 600;
export const BODY_MAX = 2000;
const SENT_MAX = 1000;
/** Requests that carry data an app's code asked for, the ones whose answers are worth reading. */
export const DATA_TYPES = new Set(["XHR", "Fetch", "Document", "EventSource", "WebSocket"]);

const SECRET_KEY = /pass(word)?|senha|token|secret|authori[sz]ation|cookie|session|api[-_]?key|card|cvv|cvc|cpf/i;
/** Fast pre-check covering every key matched by `SECRET_KEY` plus `Bearer`/`Basic` auth headers. */
const SECRET_HINT =
  /pass|senha|token|secret|authori[sz]ation|cookie|session|api[-_]?key|card|cvv|cvc|cpf|\b(?:bearer|basic)\s/i;
const JSON_KV_RE = /("([^"\\]{1,60})"\s*:\s*)("(?:[^"\\]|\\.)*"|-?\d[\d.]*)/g;
const QUERY_KV_RE = /([?&;\s]|^)([\w.-]{1,60})=([^&;\s]*)/g;
const AUTH_SCHEME_RE = /\b(Bearer|Basic)\s+[\w\-.~+/=]{8,}/gi;

const MASK_WINDOW_EXTRA = 2048;
const MASK_SAFE_MARGIN = 128;
const MASK_UNCLOSED_SCAN_MAX = 2048;

/** Masks secrets in a URL's query and in JSON or form text: a key that names one keeps its name, never its value. */
export function maskSecrets(text: string): string {
  if (!SECRET_HINT.test(text)) return text;
  return text
    .replace(JSON_KV_RE, (whole, head: string, key: string) => (SECRET_KEY.test(key) ? `${head}"•••"` : whole))
    .replace(QUERY_KV_RE, (whole, lead: string, key: string) => (SECRET_KEY.test(key) ? `${lead}${key}=•••` : whole))
    .replace(AUTH_SCHEME_RE, "$1 •••");
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** Whether `text[pos]` is preceded by an even number of backslashes (i.e. not escaped). */
function isUnescaped(text: string, pos: number): boolean {
  let slashes = 0;
  for (let i = pos - 1; i >= 0 && text.charCodeAt(i) === 92; i--) slashes++;
  return (slashes & 1) === 0;
}

/**
 * Checks whether `text.slice(0, end)` may end inside an unclosed `"secret_key": "...` JSON string value.
 * Any such value's opening quote is the last unescaped `"` before `end`; false positives are harmless (they only
 * widen the scan window), while false negatives are impossible.
 */
function hasTrailingUnclosedSecretQuote(text: string, end: number): boolean {
  let q = end - 1;
  while (q >= 0) {
    q = text.lastIndexOf('"', q);
    if (q < 0) return false;
    if (isUnescaped(text, q)) break;
    q--;
  }
  if (q <= 2) return false;
  let i = q - 1;
  while (i >= 0 && /\s/.test(text[i] ?? "")) i--;
  if (i < 0 || text.charCodeAt(i) !== 58) return false; // ':'
  i--;
  while (i >= 0 && /\s/.test(text[i] ?? "")) i--;
  if (i < 1 || text.charCodeAt(i) !== 34) return false; // '"'
  const keyEnd = i;
  const keyMin = Math.max(0, keyEnd - 61);
  let keyStart = -1;
  for (let j = keyEnd - 1; j >= keyMin; j--) {
    const ch = text.charCodeAt(j);
    if (ch === 92) return false; // '\'
    if (ch === 34) {
      keyStart = j;
      break;
    }
  }
  if (keyStart < 0 || keyEnd - keyStart - 1 < 1) return false;
  return SECRET_KEY.test(text.slice(keyStart + 1, keyEnd));
}

/** Finds the closing unescaped `"` at or after `from` within `maxScan` chars (`-1` if not found within cap). */
function findClosingQuoteWithin(text: string, from: number, maxScan: number): number {
  const limit = Math.min(text.length, from + maxScan);
  let pos = from;
  while (pos < limit) {
    const idx = text.indexOf('"', pos);
    if (idx < 0 || idx >= limit) return -1;
    if (isUnescaped(text, idx)) return idx;
    pos = idx + 1;
  }
  return -1;
}

/**
 * Masks secrets and clips to `max` characters with byte-identical output to `clip(maskSecrets(text), max)`,
 * scanning only an adaptive quote-/token-safe prefix window when `text` is much larger than `max`.
 */
export function maskAndClip(text: string, max: number): string {
  const safeMax = Math.max(0, max);
  if (text.length <= safeMax + MASK_WINDOW_EXTRA) return clip(maskSecrets(text), safeMax);
  // Any Pass 1/2 key is at most 60 chars (+1 delimiter) and Pass 3 scheme prefix is at most 7 chars:
  // if no secret hint appears within `safeMax + 64`, no replacement can start at or before `safeMax`.
  if (!SECRET_HINT.test(text.slice(0, safeMax + 64))) {
    return `${text.slice(0, safeMax)}…`;
  }
  let extra = MASK_WINDOW_EXTRA;
  while (true) {
    let end = Math.min(text.length, safeMax + extra);
    if (end < text.length) {
      if (hasTrailingUnclosedSecretQuote(text, end)) {
        const closeIdx = findClosingQuoteWithin(text, end, MASK_UNCLOSED_SCAN_MAX);
        if (closeIdx < 0) return clip(maskSecrets(text), safeMax);
        end = closeIdx + 1;
      }
      const tokenLimit = Math.min(text.length, end + 128);
      while (end < tokenLimit && /[\w\-.~+/=]/.test(text[end] ?? "")) end++;
    }
    const masked = maskSecrets(end < text.length ? text.slice(0, end) : text);
    if (end >= text.length) return clip(masked, safeMax);
    if (masked.length > safeMax + MASK_SAFE_MARGIN) return `${masked.slice(0, safeMax)}…`;
    extra *= 4;
  }
}

function textOfArgs(args: unknown): string {
  if (!Array.isArray(args)) return "";
  return args
    .map((a) => {
      const v = a as { value?: unknown; description?: unknown; unserializableValue?: unknown };
      if (typeof v.value === "string") return v.value;
      if (v.value !== undefined) return JSON.stringify(v.value);
      if (typeof v.description === "string") return v.description;
      return typeof v.unserializableValue === "string" ? v.unserializableValue : "";
    })
    .join(" ");
}

export interface DevtoolsLog {
  event(tabId: number, method: string, params: unknown, now: number): void;
  read(tabId: number, filter?: string): DevtoolsRead;
  setBody(tabId: number, requestId: string, body: string): void;
  watched(tabId: number, now: number): void;
  forget(tabId: number): void;
}

export function createDevtoolsLog(): DevtoolsLog {
  const tabs = new Map<number, { since: number; console: ConsoleEntry[]; requests: Map<string, RequestEntry> }>();
  const tab = (tabId: number, now: number) => {
    let t = tabs.get(tabId);
    if (!t) {
      t = { since: now, console: [], requests: new Map() };
      tabs.set(tabId, t);
    }
    return t;
  };
  const log = (tabId: number, now: number, entry: Omit<ConsoleEntry, "at">) => {
    const t = tab(tabId, now);
    t.console.push({ ...entry, text: maskAndClip(entry.text, TEXT_MAX), at: now });
    if (t.console.length > MAX_CONSOLE) t.console.splice(0, t.console.length - MAX_CONSOLE);
  };
  return {
    watched(tabId, now) {
      tab(tabId, now);
    },
    event(tabId, method, params, now) {
      const p = (params ?? {}) as Record<string, unknown>;
      if (method === "Runtime.consoleAPICalled") {
        const type = String(p.type ?? "log");
        const level = type === "error" || type === "assert" ? "error" : type === "warning" ? "warning" : null;
        if (!level) return;
        const frame = (p.stackTrace as { callFrames?: { url?: string; lineNumber?: number }[] } | undefined)
          ?.callFrames?.[0];
        log(tabId, now, {
          level,
          text: textOfArgs(p.args),
          ...(frame?.url ? { source: `${frame.url}:${(frame.lineNumber ?? 0) + 1}` } : {}),
        });
      } else if (method === "Runtime.exceptionThrown") {
        const d = (p.exceptionDetails ?? {}) as {
          text?: string;
          url?: string;
          lineNumber?: number;
          exception?: { description?: string };
        };
        log(tabId, now, {
          level: "error",
          text: `Uncaught ${d.exception?.description ?? d.text ?? "exception"}`,
          ...(d.url ? { source: `${d.url}:${(d.lineNumber ?? 0) + 1}` } : {}),
        });
      } else if (method === "Log.entryAdded") {
        const e = (p.entry ?? {}) as { level?: string; text?: string; url?: string; source?: string };
        if (e.level !== "error" && e.level !== "warning") return;
        log(tabId, now, {
          level: e.level,
          text: `${e.source ? `[${e.source}] ` : ""}${e.text ?? ""}`,
          ...(e.url ? { source: e.url } : {}),
        });
      } else if (method === "Network.requestWillBeSent") {
        const id = typeof p.requestId === "string" ? p.requestId : null;
        const r = (p.request ?? {}) as { url?: string; method?: string; postData?: string };
        if (!id || !r.url || /^data:|^blob:/.test(r.url)) return;
        const t = tab(tabId, now);
        if (t.requests.has(id)) return;
        t.requests.set(id, {
          id,
          method: r.method ?? "GET",
          url: maskAndClip(r.url, 500),
          type: typeof p.type === "string" ? p.type : "Other",
          status: null,
          ...(r.postData ? { sent: maskAndClip(r.postData, SENT_MAX) } : {}),
          at: now,
        });
        if (t.requests.size > MAX_REQUESTS) {
          const oldest = t.requests.keys().next().value;
          if (oldest !== undefined) t.requests.delete(oldest);
        }
      } else if (method === "Network.responseReceived") {
        const r = tabs.get(tabId)?.requests.get(String(p.requestId));
        const res = (p.response ?? {}) as { status?: number; mimeType?: string };
        if (r) {
          r.status = typeof res.status === "number" ? res.status : null;
          if (res.mimeType) r.mime = res.mimeType;
        }
      } else if (method === "Network.loadingFinished") {
        const r = tabs.get(tabId)?.requests.get(String(p.requestId));
        if (r) {
          r.ms = Math.round(now - r.at);
          if (typeof p.encodedDataLength === "number") r.bytes = p.encodedDataLength;
        }
      } else if (method === "Network.loadingFailed") {
        const r = tabs.get(tabId)?.requests.get(String(p.requestId));
        if (r) {
          r.ms = Math.round(now - r.at);
          r.failed = p.canceled === true ? "canceled" : String(p.errorText ?? "failed");
        }
      }
    },
    setBody(tabId, requestId, body) {
      const r = tabs.get(tabId)?.requests.get(requestId);
      if (r) r.body = maskAndClip(body, BODY_MAX);
    },
    read(tabId, filter) {
      const t = tabs.get(tabId);
      if (!t) return { console: [], requests: [], since: 0 };
      const f = filter?.trim().toLowerCase();
      const requests = [...t.requests.values()].filter((r) => !f || r.url.toLowerCase().includes(f));
      const consoleEntries = t.console.filter(
        (c) => !f || c.text.toLowerCase().includes(f) || (c.source ?? "").toLowerCase().includes(f),
      );
      return { console: consoleEntries, requests, since: t.since };
    },
    forget(tabId) {
      tabs.delete(tabId);
    },
  };
}
