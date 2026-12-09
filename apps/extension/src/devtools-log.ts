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

/** Masks secrets in a URL's query and in JSON or form text: a key that names one keeps its name, never its value. */
export function maskSecrets(text: string): string {
  return text
    .replace(/("([^"\\]{1,60})"\s*:\s*)("(?:[^"\\]|\\.)*"|-?\d[\d.]*)/g, (whole, head: string, key: string) =>
      SECRET_KEY.test(key) ? `${head}"•••"` : whole,
    )
    .replace(/([?&;\s]|^)([\w.-]{1,60})=([^&;\s]*)/g, (whole, lead: string, key: string) =>
      SECRET_KEY.test(key) ? `${lead}${key}=•••` : whole,
    )
    .replace(/\b(Bearer|Basic)\s+[\w\-.~+/=]{8,}/gi, "$1 •••");
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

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
    t.console.push({ ...entry, text: clip(maskSecrets(entry.text), TEXT_MAX), at: now });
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
          url: clip(maskSecrets(r.url), 500),
          type: typeof p.type === "string" ? p.type : "Other",
          status: null,
          ...(r.postData ? { sent: clip(maskSecrets(r.postData), SENT_MAX) } : {}),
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
      if (r) r.body = clip(maskSecrets(body), BODY_MAX);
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
