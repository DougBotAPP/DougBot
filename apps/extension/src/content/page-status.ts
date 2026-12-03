/**
 * In-page top-layer status & approval card for tabs controlled by DougBot agents.
 *
 * Design principles:
 * - Closed Shadow Root on a `popover="manual"` host (top layer, no `id` attribute) so page CSS and
 *   stacking contexts cannot cover or restyle it.
 * - Edge vignette lives in a separate non-top-layer fixed element (`pointer-events: none`) so
 *   password manager autofill menus remain accessible above it.
 * - System font stack only so a page's `@font-face` rules cannot hijack typography.
 * - Self-healing via `MutationObserver`, `toggle`, and `fullscreenchange` (rate-limited to 10/sec).
 * - Only `event.isTrusted` clicks on Aprovar / Não are forwarded to the service worker.
 * - Foreign extension iframes (e.g. password-manager popups) are gently hidden ONLY while an agent
 *   is actively executing steps, and immediately restored whenever waiting for user approval or idle.
 */

type PageStatusPayload =
  | { __dougbotPageStatus: 1; mode: "working"; agentName: string }
  | {
      __dougbotPageStatus: 1;
      mode: "approval";
      agentName: string;
      label: string;
      approveText: string;
      declineText: string;
    }
  | { __dougbotPageStatus: 1; mode: "clear" };

(() => {
  const g = window as unknown as { __dougbotPageStatusInstalled?: boolean };
  if (g.__dougbotPageStatusInstalled) return;
  g.__dougbotPageStatusInstalled = true;

  const SELF_ORIGIN = chrome.runtime.getURL("");
  const FOREIGN_FRAME_SELECTOR = 'iframe[src^="chrome-extension://"]';

  let currentMode: "idle" | "working" | "approval" = "idle";
  let host: HTMLDivElement | null = null;
  let vignette: HTMLDivElement | null = null;
  let shadow: ShadowRoot | null = null;
  let observer: MutationObserver | null = null;
  let evictObserver: MutationObserver | null = null;
  let healTimestamps: number[] = [];
  let hiddenFrames = new Map<HTMLIFrameElement, string>();

  const SYSTEM_FONT = 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';

  const CSS_TEXT = `
    :host {
      all: initial;
      font-family: ${SYSTEM_FONT};
      color-scheme: light dark;
    }
    *, *::before, *::after {
      box-sizing: border-box;
      font-family: ${SYSTEM_FONT};
    }
    .wrap {
      position: fixed;
      top: 14px;
      right: 14px;
      z-index: 2147483647;
      pointer-events: auto;
      animation: db-enter 180ms cubic-bezier(0.2, 0.8, 0.2, 1) both;
    }
    @keyframes db-enter {
      from { opacity: 0; transform: translateY(-6px) scale(0.98); }
      to { opacity: 1; transform: translateY(0) scale(1); }
    }
    @media (prefers-reduced-motion: reduce) {
      .wrap { animation: none; }
    }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 7px 12px;
      border-radius: 999px;
      background: #161616;
      color: #f4f4f5;
      border: 0.5px solid rgba(255, 255, 255, 0.14);
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28), 0 1px 2px rgba(0, 0, 0, 0.2);
      font-size: 12.5px;
      line-height: 1.3;
      font-weight: 500;
      user-select: none;
    }
    .dot {
      width: 7px;
      height: 7px;
      border-radius: 999px;
      background: #3b82f6;
      box-shadow: 0 0 0 3px rgba(59, 130, 246, 0.24);
      flex: none;
    }
    .dot--wait {
      background: #2563eb;
      box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.28);
    }
    .card {
      width: 320px;
      max-width: calc(100vw - 28px);
      padding: 14px 16px;
      border-radius: 12px;
      background: #161616;
      color: #f4f4f5;
      border: 0.5px solid rgba(255, 255, 255, 0.14);
      box-shadow: 0 14px 36px rgba(0, 0, 0, 0.34), 0 2px 6px rgba(0, 0, 0, 0.22);
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .head {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 12px;
      font-weight: 600;
      color: #a1a1aa;
      letter-spacing: 0.01em;
    }
    .body {
      margin: 0;
      font-size: 13.5px;
      line-height: 1.45;
      color: #f4f4f5;
      word-break: break-word;
    }
    .actions {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 8px;
      margin-top: 2px;
    }
    button {
      appearance: none;
      border: 0;
      height: 32px;
      padding: 0 13px;
      border-radius: 8px;
      font-size: 12.5px;
      font-weight: 600;
      cursor: pointer;
      transition: background-color 120ms ease, opacity 120ms ease;
    }
    .btn-primary {
      background: #2563eb;
      color: #ffffff;
    }
    .btn-primary:hover { background: #1d4ed8; }
    .btn-secondary {
      background: rgba(255, 255, 255, 0.1);
      color: #f4f4f5;
    }
    .btn-secondary:hover { background: rgba(255, 255, 255, 0.16); }
    button:focus-visible {
      outline: 2px solid #3b82f6;
      outline-offset: 2px;
    }
    @media (prefers-color-scheme: light) {
      .pill, .card {
        background: #ffffff;
        color: #18181b;
        border-color: rgba(0, 0, 0, 0.12);
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.14), 0 1px 3px rgba(0, 0, 0, 0.08);
      }
      .head { color: #52525b; }
      .body { color: #18181b; }
      .btn-secondary {
        background: rgba(0, 0, 0, 0.06);
        color: #18181b;
      }
      .btn-secondary:hover { background: rgba(0, 0, 0, 0.11); }
    }
  `;

  function showTopLayer(el: HTMLElement) {
    try {
      const p = el as HTMLElement & { showPopover?: () => void };
      p.showPopover?.();
    } catch {
      // Already open or popover unsupported; fixed positioning still keeps it visible.
    }
  }

  function ensureMounted() {
    const parent = document.documentElement || document.body;
    if (!parent) return;

    if (!vignette) {
      vignette = document.createElement("div");
      vignette.style.cssText =
        "all: initial !important; position: fixed !important; inset: 0 !important; z-index: 2147483640 !important; pointer-events: none !important; transition: box-shadow 180ms ease !important;";
    }
    if (!vignette.isConnected) parent.appendChild(vignette);

    if (!host) {
      host = document.createElement("div");
      host.setAttribute("popover", "manual");
      host.style.cssText =
        "all: initial !important; position: fixed !important; inset: 0 !important; width: 0 !important; height: 0 !important; overflow: visible !important; border: 0 !important; padding: 0 !important; margin: 0 !important; background: transparent !important; pointer-events: none !important; z-index: 2147483647 !important;";
      shadow = host.attachShadow({ mode: "closed" });
      const style = document.createElement("style");
      style.textContent = CSS_TEXT;
      shadow.appendChild(style);
      host.addEventListener("toggle", () => {
        if (currentMode !== "idle" && host) scheduleHeal();
      });
    }
    if (!host.isConnected) parent.appendChild(host);
    showTopLayer(host);

    if (!observer) {
      observer = new MutationObserver(() => {
        if (currentMode !== "idle" && (!host?.isConnected || !vignette?.isConnected)) {
          scheduleHeal();
        }
      });
      observer.observe(parent, { childList: true });
      document.addEventListener("fullscreenchange", onFullscreenChange);
    }
  }

  function onFullscreenChange() {
    if (currentMode !== "idle") scheduleHeal();
  }

  function scheduleHeal() {
    const now = Date.now();
    healTimestamps = healTimestamps.filter((t) => now - t < 1_000);
    if (healTimestamps.length >= 10) return;
    healTimestamps.push(now);
    queueMicrotask(() => {
      if (currentMode !== "idle") ensureMounted();
    });
  }

  function setVignetteTone(tone: "working" | "approval" | "none") {
    if (!vignette) return;
    if (tone === "working") {
      vignette.style.boxShadow = "inset 0 0 0 2px rgba(59, 130, 246, 0.55), inset 0 0 22px rgba(59, 130, 246, 0.16)";
    } else if (tone === "approval") {
      vignette.style.boxShadow = "inset 0 0 0 2.5px rgba(37, 99, 235, 0.8), inset 0 0 28px rgba(37, 99, 235, 0.22)";
    } else {
      vignette.style.boxShadow = "none";
    }
  }

  function evictForeignFrames() {
    const frames = document.querySelectorAll<HTMLIFrameElement>(FOREIGN_FRAME_SELECTOR);
    for (const frame of frames) {
      const src = frame.getAttribute("src") ?? "";
      if (!src || src.startsWith(SELF_ORIGIN)) continue;
      if (!hiddenFrames.has(frame)) {
        hiddenFrames.set(frame, frame.style.display);
        frame.style.setProperty("display", "none", "important");
      }
    }
    if (!evictObserver && document.documentElement) {
      evictObserver = new MutationObserver(() => {
        if (currentMode === "working") evictForeignFrames();
      });
      evictObserver.observe(document.documentElement, { childList: true, subtree: true });
    }
  }

  function restoreForeignFrames() {
    evictObserver?.disconnect();
    evictObserver = null;
    for (const [frame, prevDisplay] of hiddenFrames) {
      if (prevDisplay) frame.style.display = prevDisplay;
      else frame.style.removeProperty("display");
    }
    hiddenFrames = new Map();
  }

  function clearContent() {
    if (!shadow) return;
    const prev = shadow.querySelector(".wrap");
    if (prev) prev.remove();
  }

  function renderWorking(agentName: string) {
    currentMode = "working";
    ensureMounted();
    setVignetteTone("working");
    evictForeignFrames();
    if (!shadow) return;
    clearContent();
    const wrap = document.createElement("div");
    wrap.className = "wrap";
    const pill = document.createElement("div");
    pill.className = "pill";
    const dot = document.createElement("span");
    dot.className = "dot";
    const text = document.createElement("span");
    text.textContent = `DougBot · ${agentName}`;
    pill.append(dot, text);
    wrap.appendChild(pill);
    shadow.appendChild(wrap);
  }

  function renderApproval(agentName: string, label: string, approveText: string, declineText: string) {
    currentMode = "approval";
    restoreForeignFrames();
    ensureMounted();
    setVignetteTone("approval");
    if (!shadow) return;
    clearContent();
    const wrap = document.createElement("div");
    wrap.className = "wrap";
    const card = document.createElement("div");
    card.className = "card";
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-label", `DougBot · ${agentName}`);

    const head = document.createElement("div");
    head.className = "head";
    const dot = document.createElement("span");
    dot.className = "dot dot--wait";
    const title = document.createElement("span");
    title.textContent = `DougBot · ${agentName}`;
    head.append(dot, title);

    const body = document.createElement("p");
    body.className = "body";
    body.textContent = label;

    const actions = document.createElement("div");
    actions.className = "actions";

    const sendDecision = (approved: boolean) => {
      void chrome.runtime.sendMessage({ __dougbotPageStatusReply: 1, approved }).catch(() => undefined);
    };

    const declineBtn = document.createElement("button");
    declineBtn.type = "button";
    declineBtn.className = "btn-secondary";
    declineBtn.textContent = declineText;
    declineBtn.addEventListener("click", (ev) => {
      if (!ev.isTrusted) return;
      ev.preventDefault();
      ev.stopPropagation();
      sendDecision(false);
    });

    const approveBtn = document.createElement("button");
    approveBtn.type = "button";
    approveBtn.className = "btn-primary";
    approveBtn.textContent = approveText;
    approveBtn.addEventListener("click", (ev) => {
      if (!ev.isTrusted) return;
      ev.preventDefault();
      ev.stopPropagation();
      sendDecision(true);
    });

    actions.append(declineBtn, approveBtn);
    card.append(head, body, actions);
    wrap.appendChild(card);
    shadow.appendChild(wrap);
  }

  function unmount() {
    currentMode = "idle";
    restoreForeignFrames();
    observer?.disconnect();
    observer = null;
    document.removeEventListener("fullscreenchange", onFullscreenChange);
    clearContent();
    host?.remove();
    host = null;
    shadow = null;
    vignette?.remove();
    vignette = null;
  }

  chrome.runtime.onMessage.addListener((raw) => {
    if (!raw || typeof raw !== "object") return;
    const msg = raw as Partial<PageStatusPayload>;
    if (msg.__dougbotPageStatus !== 1) return;
    if (msg.mode === "working" && typeof msg.agentName === "string") {
      renderWorking(msg.agentName);
    } else if (msg.mode === "approval" && typeof msg.agentName === "string" && typeof msg.label === "string") {
      renderApproval(
        msg.agentName,
        msg.label,
        typeof msg.approveText === "string" ? msg.approveText : "Approve",
        typeof msg.declineText === "string" ? msg.declineText : "No",
      );
    } else if (msg.mode === "clear") {
      unmount();
    }
  });
})();
