import { type FromStatusPage, STATUS_PORT, type ToStatusPage, type WorkerSnapshot } from "./settings";
import { el } from "./setup";

/**
 * Shared UI primitives and live service-worker port connection for Onboarding & Settings pages.
 */

export const RECONNECT_BASE_MS = 300;
export const RECONNECT_MAX_MS = 10_000;

export interface StatusRelay {
  snapshot(): WorkerSnapshot | null;
  send(message: FromStatusPage): void;
  onMessage(listener: (message: ToStatusPage) => void): () => void;
  dispose(): void;
}

export function createStatusRelay(onSnapshot: (snapshot: WorkerSnapshot) => void): StatusRelay {
  let latest: WorkerSnapshot | null = null;
  let port: chrome.runtime.Port | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let backoffMs = RECONNECT_BASE_MS;
  let disposed = false;
  const listeners = new Set<(message: ToStatusPage) => void>();

  const clearReconnect = () => {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const scheduleReconnect = () => {
    if (disposed || reconnectTimer !== null || !chrome.runtime?.id) return;
    const delay = backoffMs;
    backoffMs = Math.min(RECONNECT_MAX_MS, backoffMs * 2);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  };

  const connect = () => {
    if (disposed || !chrome.runtime?.id) return;
    clearReconnect();
    let next: chrome.runtime.Port;
    try {
      next = chrome.runtime.connect({ name: STATUS_PORT });
    } catch {
      scheduleReconnect();
      return;
    }
    port = next;
    next.onMessage.addListener((raw) => {
      if (disposed) return;
      backoffMs = RECONNECT_BASE_MS;
      const message = raw as ToStatusPage;
      if (!message || typeof message !== "object") return;
      if (message.type === "snapshot") {
        latest = message.snapshot;
        onSnapshot(message.snapshot);
      }
      for (const listener of listeners) listener(message);
    });
    next.onDisconnect.addListener(() => {
      void chrome.runtime?.lastError;
      if (port !== next) return;
      port = null;
      scheduleReconnect();
    });
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearReconnect();
    const current = port;
    port = null;
    try {
      current?.disconnect();
    } catch {
      // Ignore already-disconnected port.
    }
    listeners.clear();
    globalThis.removeEventListener?.("pagehide", dispose);
    globalThis.removeEventListener?.("beforeunload", dispose);
  };

  globalThis.addEventListener?.("pagehide", dispose);
  globalThis.addEventListener?.("beforeunload", dispose);
  connect();

  return {
    snapshot: () => latest,
    send: (message) => {
      if (disposed) return;
      try {
        port?.postMessage(message);
      } catch {
        // Reconnect loop will pick up on next cycle.
      }
    },
    onMessage(listener) {
      if (disposed) return () => undefined;
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose,
  };
}

export function brandHeader(pageLabel: string, rightLink?: { label: string; href: string }): HTMLElement {
  const end = rightLink
    ? el(
        "span",
        { className: "brand__end" },
        el("a", { className: "brand__link", href: rightLink.href }, rightLink.label),
      )
    : el("span", { className: "brand__end" });

  return el(
    "header",
    { className: "brand" },
    el("img", { className: "brand__icon", src: "icons/icon-48.png", width: 24, height: 24, alt: "" }),
    el("span", { className: "brand__name" }, "DougBot"),
    el("span", { className: "brand__page" }, pageLabel),
    end,
  );
}

export interface SegmentedOption<T extends string | number> {
  value: T;
  label: string;
}

export function segmentedControl<T extends string | number>(
  ariaLabel: string,
  options: readonly SegmentedOption<T>[],
  current: T,
  onChange: (value: T) => void,
): HTMLElement {
  const group = el("div", { className: "segmented" });
  group.setAttribute("role", "radiogroup");
  group.setAttribute("aria-label", ariaLabel);

  for (const opt of options) {
    const btn = el(
      "button",
      {
        type: "button",
        className: "segmented__btn",
        onclick: () => onChange(opt.value),
      },
      opt.label,
    );
    btn.setAttribute("role", "radio");
    btn.setAttribute("aria-checked", String(opt.value === current));
    group.append(btn);
  }
  return group;
}

export function switchControl(
  ariaLabel: string,
  checked: boolean,
  onToggle: (next: boolean) => void,
): HTMLButtonElement {
  const btn = el("button", {
    type: "button",
    className: "switch",
    onclick: () => onToggle(!checked),
  });
  btn.setAttribute("role", "switch");
  btn.setAttribute("aria-label", ariaLabel);
  btn.setAttribute("aria-checked", String(checked));
  return btn;
}

export function settingRow(label: string, description: string, control: HTMLElement): HTMLElement {
  return el(
    "div",
    { className: "setting-row" },
    el(
      "div",
      { className: "setting-info" },
      el("span", { className: "setting-label" }, label),
      el("p", { className: "setting-desc" }, description),
    ),
    control,
  );
}

const flashTimers = new WeakMap<HTMLButtonElement, ReturnType<typeof setTimeout>>();

export function flashButtonLabel(button: HTMLButtonElement, doneLabel: string, restoreLabel: string) {
  const previous = flashTimers.get(button);
  if (previous !== undefined) clearTimeout(previous);
  button.textContent = doneLabel;
  const timer = setTimeout(() => {
    if (flashTimers.get(button) === timer) flashTimers.delete(button);
    button.textContent = restoreLabel;
  }, 1_600);
  flashTimers.set(button, timer);
}

/** The page's own tab id, resolved lazily on first use and cached for subsequent synchronous opens. */
let ownTabId: number | undefined;
let ownTabPending: Promise<number | undefined> | null = null;

function resolveOwnTabId(): Promise<number | undefined> {
  if (ownTabId !== undefined) return Promise.resolve(ownTabId);
  if (!ownTabPending) {
    ownTabPending =
      typeof chrome !== "undefined" && typeof chrome.tabs?.getCurrent === "function"
        ? chrome.tabs
            .getCurrent()
            .then((tab) => {
              ownTabId = tab?.id;
              return ownTabId;
            })
            .catch(() => undefined)
            .finally(() => {
              ownTabPending = null;
            })
        : Promise.resolve(undefined);
  }
  return ownTabPending;
}

/**
 * Opens the panel on this page's tab. Once the tab id is cached, opens synchronously without awaiting before
 * `chrome.sidePanel.open`; on first call, resolves `chrome.tabs.getCurrent()` lazily so importing this module
 * never triggers eager extension API calls.
 */
export function openSidePanelFromCurrentWindow(): Promise<boolean> {
  const openForTab = (tabId: number | undefined): Promise<boolean> => {
    if (tabId === undefined) return Promise.resolve(false);
    void chrome.sidePanel.setOptions({ tabId, path: `panel.html?tab=${tabId}`, enabled: true });
    return chrome.sidePanel.open({ tabId }).then(
      () => true,
      () => false,
    );
  };
  if (ownTabId !== undefined) return openForTab(ownTabId);
  return resolveOwnTabId().then(openForTab);
}

/** The caret of a field about to be drawn again; calling the result puts it, and the focus, on the new one. */
export function holdCaret(field: HTMLInputElement | null): (next: HTMLInputElement | null) => void {
  if (!field || document.activeElement !== field) return () => undefined;
  const { selectionStart, selectionEnd } = field;
  return (next) => {
    if (!next?.isConnected) return;
    next.focus();
    next.setSelectionRange(selectionStart, selectionEnd);
  };
}
