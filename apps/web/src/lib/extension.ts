import type { SocketFactory, SocketLike } from "@dougbot/client";
import type { PageAnnotation, PageRef, PageViewport } from "@dougbot/client/lib/page-ref";
import { useSyncExternalStore } from "react";
import { extensionOrigin, inExtension } from "./extension-env";

/**
 * The site inside the DougBot browser extension's side panel (docs/adr/doug-0078-browser-extension.md). The panel
 * loads the site with `?surface=extension` in a frame; the site remembers it for the frame's life and talks to the
 * panel with `postMessage`, only with its parent and only when that parent is an extension page. The heavy message and
 * tab-link bridge lives in `./extension-bridge.ts` and only loads when running inside the extension frame.
 */

const TAG = "doug-extension";

export { inExtension };

export interface BesideTab {
  title: string;
  url: string;
}

export interface ExtensionPage {
  /** The tab beside the panel, when the panel knows it (an http or https page). */
  tab: BesideTab | null;
  /** `reading` while the panel reads it; `ready` with `page` once it came, until sent or dropped. */
  status: "idle" | "reading" | "ready";
  page: PageRef | null;
  /** The panel couldn't read the page the last time it was asked. */
  failed: boolean;
}

export interface ExtensionAnnotating {
  active: boolean;
  capturing: boolean;
  annotations: PageAnnotation[];
  viewport?: PageViewport;
  failed: boolean;
}

export interface TabLinkState {
  linkId: string;
  allowed: boolean;
  /** "Aprovar envios" (`approve`, the default) or "Automático" (`auto`): chosen in the panel. */
  mode: "approve" | "auto";
}

let state: ExtensionPage = { tab: null, status: "idle", page: null, failed: false };
let annotateState: ExtensionAnnotating = { active: false, capturing: false, annotations: [], failed: false };
const listeners = new Set<() => void>();
const annotateListeners = new Set<() => void>();
const set = (next: Partial<ExtensionPage>) => {
  state = { ...state, ...next };
  for (const l of listeners) l();
};
const setAnnotate = (next: Partial<ExtensionAnnotating>) => {
  annotateState = { ...annotateState, ...next };
  for (const l of annotateListeners) l();
};

function post(message: Record<string, unknown>): boolean {
  const origin = inExtension() ? extensionOrigin() : null;
  if (!origin) return false;
  window.parent.postMessage({ [TAG]: 1, ...message }, origin);
  return true;
}

let started = false;

/** Listens to the panel and tells it the site is ready; nothing outside the extension. Called once at boot. */
export function startExtensionBridge() {
  if (started || !inExtension()) return;
  started = true;
  document.documentElement.dataset.surface = "extension";
  void import("./extension-bridge").then((m) =>
    m.mountExtensionBridge({
      getState: () => state,
      setState: set,
      getAnnotate: () => annotateState,
      setAnnotate,
      post,
    }),
  );
}

/** Asks the panel for the tab beside it; the page comes back as `page` (or `failed`). */
export function readBesidePage() {
  if (post({ type: "read-page" })) set({ status: "reading", failed: false });
}

/** The page attached to the next message: gone once sent, or by its ×. */
export function dropBesidePage() {
  set({ status: "idle", page: null, failed: false });
}

/** Starts visual annotation mode on the active tab beside the side panel (docs/adr/doug-0087-browser-annotation-mode.md). */
export function startBesideAnnotate() {
  if (post({ type: "annotate-start" })) setAnnotate({ failed: false });
}

/** Exits visual annotation mode without attaching. */
export function stopBesideAnnotate() {
  if (post({ type: "annotate-stop" })) setAnnotate({ active: false, capturing: false, annotations: [], failed: false });
}

/** Removes a single pin (`1..10`) while annotating in the beside tab. */
export function removeBesidePin(index: number) {
  post({ type: "annotate-remove", index });
}

/** Updates a pin's user note while annotating in the beside tab. */
export function updateBesidePinNote(index: number, note: string) {
  setAnnotate({
    annotations: annotateState.annotations.map((pin) => (pin.index === index ? { ...pin, note } : pin)),
  });
  post({ type: "annotate-note", index, note });
}

/** Captures the annotated screenshot + DOM/framework pins and attaches them to the composer. */
export function captureBesideAnnotate() {
  if (post({ type: "annotate-capture" })) setAnnotate({ capturing: true, failed: false });
}

const subscribeAnnotate = (listener: () => void) => {
  annotateListeners.add(listener);
  return () => annotateListeners.delete(listener);
};
const snapshotAnnotate = () => annotateState;

export function useExtensionAnnotate(): ExtensionAnnotating {
  return useSyncExternalStore(subscribeAnnotate, snapshotAnnotate, snapshotAnnotate);
}

/**
 * A link opened in a tab beside the panel, which then reads it for the conversation (where the person let it read
 * that site). False outside the extension: the link opens as it always did.
 */
export function openBeside(url: string): boolean {
  if (!/^https?:\/\//i.test(url)) return false;
  return post({ type: "open", url });
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const snapshot = () => state;

export function useExtensionPage(): ExtensionPage {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** A link's plain click in the side panel: opened beside (`openBeside`); a modified click left to the browser. */
export function besideClick(
  e: { button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; preventDefault(): void },
  href: string,
) {
  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  if (openBeside(href)) e.preventDefault();
}

/**
 * The realtime socket in the side panel: Chrome sends no cookie with a WebSocket handshake from the panel's frame, so
 * each (re)connection first asks for a one-use ticket with an ordinary request, which carries the cookie
 * (`POST /api/app/realtime/ticket`), and opens `/api/ws` with it. Any other socket is opened as it is.
 */
export function ticketedSocket(open: SocketFactory): SocketFactory {
  return (url) => {
    const at = new URL(url);
    const orgId = at.searchParams.get("orgId");
    if (at.pathname !== "/api/ws" || !orgId) return open(url);
    let inner: SocketLike | null = null;
    let closed = false;
    const proxy: SocketLike = {
      get readyState() {
        return inner ? inner.readyState : closed ? 3 : 0;
      },
      get binaryType() {
        return inner?.binaryType;
      },
      send: (data) => inner?.send(data),
      close: (code, reason) => {
        closed = true;
        inner?.close(code, reason);
      },
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
    };
    const fail = () => {
      if (closed) return;
      closed = true;
      proxy.onclose?.({ code: 1006 });
    };
    fetch("/api/app/realtime/ticket", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orgId }),
    })
      .then((res) => (res.ok ? (res.json() as Promise<{ ticket: string }>) : null))
      .then((out) => {
        if (closed || !out?.ticket) return fail();
        at.searchParams.set("ticket", out.ticket);
        const socket = open(at.toString());
        inner = socket;
        socket.onopen = (ev) => proxy.onopen?.(ev);
        socket.onmessage = (ev) => proxy.onmessage?.(ev);
        socket.onerror = (ev) => proxy.onerror?.(ev);
        socket.onclose = (ev) => {
          closed = true;
          proxy.onclose?.(ev);
        };
      })
      .catch(fail);
    return proxy;
  };
}

/**
 * In the side panel only: keeps the panel's link alive in this workspace and relays agents' calls to the panel.
 * `onUserEvent`: the realtime connection's user events.
 */
export function startTabLinkBridge(
  orgId: string,
  onUserEvent: (listener: (event: { type: string }) => void) => () => void,
): () => void {
  if (!inExtension()) return () => undefined;
  let disposed = false;
  let cleanup: (() => void) | null = null;
  void import("./extension-bridge").then((m) => {
    if (disposed) return;
    cleanup = m.mountTabLinkBridge({ post }, orgId, onUserEvent);
  });
  return () => {
    disposed = true;
    cleanup?.();
    cleanup = null;
  };
}
