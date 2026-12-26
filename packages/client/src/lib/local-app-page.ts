import type { AppEnvironment, AppLibrary } from "../local-apps/types";
import { appPageCsp, isolatedPage, PAGE_SANDBOX } from "./isolated-page";
import { appLibraryTags } from "./local-app-libs";

/**
 * Sandboxed runtime HTML & bridge injected into installed Mini-Apps (docs/adr/doug-0133-mini-apps.md).
 * Adapted from OpenMausBot (`shared/app-frame/bridge.ts` & `document.ts`, Copyright 2026 Milind Soni and OpenMausBot
 * contributors, Apache-2.0) and layered over DougBot's `isolatedPage` (`PAGE_CSP`, `PAGE_SANDBOX`).
 */

export const LOCAL_APP_FRAME_SANDBOX = PAGE_SANDBOX;
/** A published app's frame: a game may hold the pointer. Never `allow-same-origin`, `allow-popups` or any navigation. */
export const HOSTED_APP_FRAME_SANDBOX = `${PAGE_SANDBOX} allow-pointer-lock`;

export interface LocalAppHostConfig {
  appId: string;
  theme: "light" | "dark";
  locale: string;
  token: string;
  can: {
    state: boolean;
    connectors: boolean;
  };
  fontFace?: string;
  env?: AppEnvironment;
  /** The app's path to open at. */
  route?: string;
  libs?: AppLibrary[];
  /** This server's library shelf, `<PUBLIC_URL>/_doug/lib`. */
  libBaseUrl?: string;
}

export type LocalAppFrameMessage =
  | { type: "ready" }
  | { type: "engaged" }
  | {
      type: "rpc";
      id: string;
      method: string;
      params: Record<string, unknown>;
      engaged: boolean;
    };

const THEME_CSS = `:root{--ink:#151514;--muted:#5c5c58;--raised:#fff;--line:rgba(23,23,22,.1);color-scheme:light}
html[data-theme=dark]{--ink:#efefec;--muted:#a3a39e;--raised:#1c1c1b;--line:rgba(255,255,255,.12);color-scheme:dark}`;

/**
 * The guest SDK: `window.doug` (and `window.dougbot`, the same object) inside an app's page, one for the preview and the
 * published app (docs/adr/doug-0191-published-apps.md). It holds no key and decides nothing: every call is a message the
 * host checks. Where the page is served by address, its token, theme and path come in the fragment, which no server sees.
 */
const BRIDGE_JS = `(() => {
  const b = window.__dougbotBoot || {};
  let frag = new URLSearchParams();
  if (!b.token) { try { frag = new URLSearchParams(location.hash.slice(1)); } catch {} }
  const token = String(b.token || frag.get("t") || "");
  const dark = (b.theme || frag.get("theme")) === "dark";
  const locale = String(b.locale || frag.get("l") || "en");
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  if (!document.documentElement.lang) document.documentElement.lang = locale;
  let lastEngaged = 0;
  let seq = 0;
  const pending = new Map();
  const call = (fns, value) => { for (const fn of [...fns]) { try { fn(value); } catch (e) { setTimeout(() => { throw e; }); } } };
  const listen = (fns, fn) => {
    if (typeof fn !== "function") return () => {};
    fns.add(fn);
    return () => { fns.delete(fn); };
  };
  const themeListeners = new Set();
  const authListeners = new Set();
  const routeListeners = new Set();
  const changeListeners = new Map();

  // An opaque origin has no storage, and touching it throws: pages written for a common one keep working, for a visit.
  const memoryStorage = () => {
    const kept = new Map();
    const own = {
      getItem: (k) => (kept.has(String(k)) ? kept.get(String(k)) : null),
      setItem: (k, v) => { kept.set(String(k), String(v)); },
      removeItem: (k) => { kept.delete(String(k)); },
      clear: () => { kept.clear(); },
      key: (i) => [...kept.keys()][i] ?? null,
    };
    return new Proxy(own, {
      get: (t, k) => (k === "length" ? kept.size : k in t ? t[k] : typeof k === "string" && kept.has(k) ? kept.get(k) : undefined),
      set: (t, k, v) => { kept.set(String(k), String(v)); return true; },
      deleteProperty: (t, k) => { kept.delete(String(k)); return true; },
      has: (t, k) => k in t || kept.has(String(k)),
      ownKeys: () => [...kept.keys()],
      getOwnPropertyDescriptor: (t, k) => (kept.has(String(k)) ? { value: kept.get(String(k)), writable: true, enumerable: true, configurable: true } : undefined),
    });
  };
  for (const name of ["localStorage", "sessionStorage"]) {
    try { Object.defineProperty(window, name, { value: memoryStorage(), configurable: true }); } catch {}
  }

  const post = (message) => { parent.postMessage({ dougbotApp: 1, token, ...message }, "*"); };
  // Only a nudge: the host looks at its own sign of a person's touch, never at this one.
  const noteEngaged = () => {
    lastEngaged = Date.now();
    try { post({ type: "engaged" }); } catch {}
  };
  for (const name of ["pointerdown", "pointerup", "keydown"]) window.addEventListener(name, noteEngaged, true);

  const routeOf = (path) => {
    const p = String(path == null ? "/" : path);
    return (p.startsWith("/") ? p : "/" + p).slice(0, 512);
  };
  let route = routeOf(b.route || frag.get("r") || "/");

  window.addEventListener("message", (ev) => {
    const m = ev.data;
    if (ev.source !== parent || !m || typeof m !== "object" || m.dougbotAppHost !== 1 || m.token !== token) return;
    if (m.type === "theme" && (m.theme === "light" || m.theme === "dark")) {
      document.documentElement.dataset.theme = m.theme;
      call(themeListeners, m.theme);
      return;
    }
    if (m.type === "route" && typeof m.path === "string") {
      route = routeOf(m.path);
      call(routeListeners, route);
      return;
    }
    if (m.type === "event" && m.event && typeof m.event.collection === "string") {
      const fns = changeListeners.get(m.event.collection);
      if (fns) call(fns, { collection: m.event.collection });
      return;
    }
    if (m.type === "rpc:res" && typeof m.id === "string") {
      const entry = pending.get(m.id);
      if (!entry) return;
      pending.delete(m.id);
      if (m.ok) return entry.resolve(m.result);
      const failed = new Error((m.error && m.error.message) || "RPC failed");
      failed.code = (m.error && m.error.code) || "rpc_error";
      entry.reject(failed);
    }
  });

  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = "rpc_" + (++seq);
    const engaged = Date.now() - lastEngaged < 10000;
    pending.set(id, { resolve, reject });
    try {
      post({ type: "rpc", id, method, params: params || {}, engaged });
    } catch (e) {
      pending.delete(id);
      reject(e);
    }
  });

  // The version each record was last seen at: an update that names none is made over what the page shows.
  const versions = new Map();
  const seen = (name, record) => {
    if (record && typeof record.id === "string" && typeof record.version === "number") {
      if (versions.size > 5000) versions.clear();
      versions.set(name + "/" + record.id, record.version);
    }
    return record;
  };
  const versionGiven = (v) => (typeof v === "number" ? v : v && typeof v.ifVersion === "number" ? v.ifVersion : undefined);
  const collection = (raw) => {
    const name = String(raw);
    const at = (extra) => ({ ...extra, collection: name });
    const self = Object.freeze({
      name,
      list: (query) => rpc("doug/db/list", at(query)).then((r) => { for (const x of (r && r.records) || []) seen(name, x); return r; }),
      get: (id) => rpc("doug/db/get", at({ id })).then((r) => seen(name, r)),
      create: (data) => rpc("doug/db/create", at({ data })).then((r) => seen(name, r)),
      update: async (id, data, version) => {
        const ifVersion = versionGiven(version) ?? versions.get(name + "/" + id) ?? (await self.get(id)).version;
        return seen(name, await rpc("doug/db/update", at({ id, data, ifVersion })));
      },
      delete: (id, version) => rpc("doug/db/delete", at({ id, ifVersion: versionGiven(version) })).then((r) => { versions.delete(name + "/" + id); return r; }),
      aggregate: (query) => rpc("doug/db/aggregate", at(query)),
      onChange(fn) {
        if (typeof fn !== "function") return () => {};
        let fns = changeListeners.get(name);
        if (!fns) {
          changeListeners.set(name, (fns = new Set()));
          rpc("doug/db/subscribe", at({})).catch(() => {});
        }
        fns.add(fn);
        return () => {
          if (!fns.delete(fn) || fns.size > 0 || changeListeners.get(name) !== fns) return;
          changeListeners.delete(name);
          rpc("doug/db/unsubscribe", at({})).catch(() => {});
        };
      },
    });
    return self;
  };

  const person = (p) => (p && typeof p === "object" ? p : null);
  const go = (method) => (path) => {
    route = routeOf(path);
    call(routeListeners, route);
    return rpc(method, { path: route }).then(() => route);
  };
  const base64 = (blob) => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] || "");
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });

  const api = Object.freeze({
    appId: String(b.appId || ""),
    env: b.env === "live" ? "live" : "draft",
    locale,
    libs: Object.freeze(Array.isArray(b.libs) ? b.libs.map(String) : []),
    get theme() { return document.documentElement.dataset.theme === "dark" ? "dark" : "light"; },
    onTheme: (fn) => listen(themeListeners, fn),
    ready() {
      try { post({ type: "ready" }); } catch {}
    },
    state: Object.freeze({
      get: (key) => rpc("dougbot/state/get", { key }).then((r) => (r ? r.value : null)),
      set: (key, value) => rpc("dougbot/state/set", { key, value }),
      keys: () => rpc("dougbot/state/keys", {}).then((r) => (r && Array.isArray(r.keys) ? r.keys : [])),
    }),
    connectors: Object.freeze({
      list: () => rpc("dougbot/connectors/list", {}).then((r) => (r && Array.isArray(r.connectors) ? r.connectors : [])),
      call: (connector, tool, args) => rpc("dougbot/connectors/call", { connector, tool, args: args || {} }),
    }),
    db: Object.freeze({ collection }),
    auth: Object.freeze({
      user: () => rpc("doug/auth/me", {}).then(person),
      signIn: () => rpc("doug/auth/signIn", {}).then((p) => { const user = person(p); call(authListeners, user); return user; }),
      signOut: () => rpc("doug/auth/signOut", {}).then(() => { call(authListeners, null); }),
      onChange: (fn) => listen(authListeners, fn),
    }),
    route: Object.freeze({
      get: () => route,
      set: go("doug/route/set"),
      push: go("doug/route/push"),
      replace: go("doug/route/replace"),
      onChange: (fn) => listen(routeListeners, fn),
    }),
    async download(filename, content, mimeType) {
      const text = typeof content === "string";
      const blob = text || content instanceof Blob ? content : new Blob([content]);
      return rpc("doug/download", {
        filename: String(filename || "file"),
        content: text ? content : await base64(blob),
        encoding: text ? "text" : "base64",
        mimeType: String(mimeType || (text ? "text/plain" : blob.type) || "application/octet-stream"),
      });
    },
    agent: Object.freeze({
      trigger: (action, payload) => rpc("doug/agent/trigger", { action: String(action), payload: payload ?? null }),
      propose: (ask) => rpc("doug/agent/propose", {
        text: String((ask && ask.text) || "").slice(0, 2000),
        ...(ask && ask.recordId ? { recordId: String(ask.recordId) } : {}),
      }),
    }),
  });
  for (const name of ["doug", "dougbot"]) Object.defineProperty(window, name, { value: api, enumerable: true, configurable: false });

  // The app's own failures, so whoever made it can have them fixed: short, few, and with what looks private taken out.
  let told = 0;
  const scrubEmails = (s) => {
    if (!s.includes("@")) return s;
    return s.replace(/\\S+/g, (tok) => {
      if (!tok.includes("@")) return tok;
      const parts = tok.split("@");
      let out = "";
      for (let i = 0; i < parts.length; i++) {
        const a = parts[i], b = parts[i + 1];
        const dot = b ? b.indexOf(".", 1) : -1;
        if (a && b && dot > 0 && dot < b.length - 1) {
          out += "[email]";
          i++;
        } else {
          out += a;
        }
        if (i < parts.length - 1) out += "@";
      }
      return out;
    });
  };
  const clean = (text, limit) => scrubEmails(String(text || "").slice(0, limit * 2))
    .replace(/(?:https?|blob|data):[^\\s)]+/g, "[url]")
    .replace(/[A-Za-z0-9_-]{32,}/g, "[value]")
    .slice(0, limit);
  const tell = (message, stack) => {
    if (told >= 10) return;
    told += 1;
    rpc("doug/error", { message: clean(message, 512) || "Error", stack: clean(stack, 2048) || null }).catch(() => {});
  };
  window.addEventListener("error", (ev) => { if (ev.message) tell(ev.message, ev.error && ev.error.stack); });
  window.addEventListener("unhandledrejection", (ev) => {
    const why = ev.reason;
    tell((why && why.message) || why, why && why.stack);
  });

  if (!window.agentes) {
    const listeners = new Set();
    let localState = {};
    Object.defineProperty(window, "agentes", {
      value: Object.freeze({
        set(name, value) { localState = { ...localState, [name]: value }; for (const fn of listeners) try { fn(localState); } catch {} },
        on(fn) { if (typeof fn === "function") { listeners.add(fn); fn(localState); } return () => listeners.delete(fn); },
        draw(name, opts) { if (Array.isArray(opts) && opts.length) this.set(name, opts[0]); },
      }),
      enumerable: true,
      configurable: false,
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => api.ready(), { once: true });
  } else {
    queueMicrotask(() => api.ready());
  }
})();`;

function appPage(html: string, boot: object, options: { fontFace?: string; libs?: AppLibrary[]; libBaseUrl?: string }) {
  const { fontFace, libs = [], libBaseUrl } = options;
  const json = JSON.stringify(boot).replace(/</g, "\\u003c");
  // The SDK first, then the libraries: their own failure to load is one the app's maker hears about.
  const shelf = libBaseUrl ? appLibraryTags(libs, libBaseUrl) : "";
  const head = `<meta name="viewport" content="width=device-width,initial-scale=1"><style>${fontFace ?? ""}${THEME_CSS}</style><script>window.__dougbotBoot=${json};</script><script>${BRIDGE_JS}</script>${shelf}`;
  return isolatedPage(html, head, libBaseUrl ? appPageCsp(libBaseUrl) : undefined);
}

/**
 * Builds the complete sandboxed HTML document for an installed Mini-App iframe. `libs` (the manifest's) come from
 * `libBaseUrl`, this server's `/_doug/lib`: without it the page gets none.
 */
export function localAppPage(html: string, host: LocalAppHostConfig): string {
  const { fontFace, libBaseUrl, ...boot } = host;
  return appPage(html, boot, { fontFace, libs: host.libs, libBaseUrl });
}

/**
 * The same document as a published app's frame is served it. The token, the theme, the language and the path belong to
 * one visit, so they come in the frame address's fragment (`hostedAppFrameHash`), and the page itself is the release's.
 */
export function hostedAppPage(
  html: string,
  app: { appId: string; libs?: AppLibrary[]; libBaseUrl: string; fontFace?: string },
): string {
  const { appId, libs = [], libBaseUrl, fontFace } = app;
  return appPage(html, { appId, env: "live", libs }, { fontFace, libs, libBaseUrl });
}

/** What the frame's address carries after `#` (read by the SDK above). */
export function hostedAppFrameHash(visit: { token: string; theme: "light" | "dark"; locale: string; route: string }) {
  return new URLSearchParams({ t: visit.token, theme: visit.theme, l: visit.locale, r: visit.route }).toString();
}

/** Validates and parses a `postMessage` payload from a Mini-App sandboxed iframe matching `token`. */
export function parseLocalAppMessage(raw: unknown, token: string): LocalAppFrameMessage | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const m = raw as Record<string, unknown>;
  if (m.dougbotApp !== 1 || m.token !== token) return null;
  if (m.type === "ready") return { type: "ready" };
  if (m.type === "engaged") return { type: "engaged" };
  if (m.type === "rpc") {
    if (typeof m.id !== "string" || !m.id || m.id.length > 64) return null;
    if (typeof m.method !== "string" || !m.method || m.method.length > 120) return null;
    const params =
      m.params && typeof m.params === "object" && !Array.isArray(m.params) ? (m.params as Record<string, unknown>) : {};
    return {
      type: "rpc",
      id: m.id,
      method: m.method,
      params,
      engaged: m.engaged === true,
    };
  }
  return null;
}
