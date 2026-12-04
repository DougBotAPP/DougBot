/**
 * In-page top-layer notch (status, Parar and approvals) and green edge glow for tabs controlled by DougBot agents.
 *
 * Design principles:
 * - Closed Shadow Root on a `popover="manual"` host (top layer, no `id` attribute) so page CSS and
 *   stacking contexts cannot cover or restyle it.
 * - Edge vignette lives in a separate non-top-layer fixed element (`pointer-events: none`) so
 *   password manager autofill menus remain accessible above it.
 * - System font stack only so a page's `@font-face` rules cannot hijack typography.
 * - Self-healing via `MutationObserver`, `toggle`, and `fullscreenchange` (rate-limited to 10/sec).
 * - Only `event.isTrusted` clicks on Aprovar / Não / Parar are forwarded to the service worker.
 * - Foreign extension iframes (e.g. password-manager popups) are gently hidden ONLY while an agent
 *   is actively executing steps, and immediately restored whenever waiting for user approval or idle.
 */

type PageStatusPayload =
  | { __dougbotPageStatus: 1; mode: "working"; agentName: string; statusText?: string; stopText?: string }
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
  let glow: HTMLDivElement | null = null;
  let shadow: ShadowRoot | null = null;
  let observer: MutationObserver | null = null;
  let evictObserver: MutationObserver | null = null;
  let healTimestamps: number[] = [];
  let hiddenFrames = new Map<HTMLIFrameElement, string>();

  const SYSTEM_FONT = 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';

  // DougBot's green (`--db-verde`, packages/ui/src/styles/dougbot-tokens.css): the notch and the glow say "an agent is
  // here" in the product's own color. The notch is always dark, like the hardware it borrows its shape from.
  const GREEN = "156, 250, 5";

  const CSS_TEXT = `
    :host {
      all: initial;
      font-family: ${SYSTEM_FONT};
    }
    *, *::before, *::after {
      box-sizing: border-box;
      font-family: ${SYSTEM_FONT};
    }
    .wrap {
      position: fixed;
      top: 0;
      left: 50%;
      transform: translateX(-50%);
      z-index: 2147483647;
      pointer-events: auto;
      max-width: calc(100vw - 24px);
      animation: db-drop 260ms cubic-bezier(0.2, 0.9, 0.25, 1) both;
    }
    @keyframes db-drop {
      from { opacity: 0; transform: translate(-50%, -100%); }
      to { opacity: 1; transform: translate(-50%, 0); }
    }
    .notch {
      display: flex;
      flex-direction: column;
      min-width: 300px;
      max-width: 440px;
      padding: 8px 8px 8px 16px;
      border-radius: 0 0 22px 22px;
      background: #0a0a0a;
      color: #f4f4f5;
      border: 1px solid rgba(255, 255, 255, 0.08);
      border-top: 0;
      box-shadow:
        0 10px 30px rgba(0, 0, 0, 0.35),
        0 8px 40px rgba(${GREEN}, 0.35),
        inset 0 -1px 0 rgba(${GREEN}, 0.22);
      user-select: none;
    }
    .row {
      display: flex;
      align-items: center;
      gap: 10px;
      min-height: 32px;
    }
    .mark {
      flex: none;
      width: 22px;
      height: 22px;
      border-radius: 7px;
      background: rgb(${GREEN});
      box-shadow: 0 0 12px rgba(${GREEN}, 0.55);
      display: grid;
      place-items: center;
    }
    .mark svg { display: block; }
    .brand {
      flex: none;
      font-size: 13px;
      font-weight: 700;
      color: #ffffff;
    }
    .status {
      flex: 1 1 auto;
      min-width: 0;
      font-size: 13px;
      line-height: 1.3;
      color: #a1a1aa;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .dot {
      flex: none;
      width: 7px;
      height: 7px;
      border-radius: 999px;
      background: rgb(${GREEN});
      box-shadow: 0 0 0 3px rgba(${GREEN}, 0.2), 0 0 10px rgba(${GREEN}, 0.8);
      animation: db-breathe 1.6s ease-in-out infinite alternate;
    }
    @keyframes db-breathe {
      from { opacity: 0.45; }
      to { opacity: 1; }
    }
    .ask {
      margin: 10px 8px 4px 0;
      font-size: 14px;
      line-height: 1.45;
      color: #f4f4f5;
      word-break: break-word;
    }
    .actions {
      display: flex;
      justify-content: flex-end;
      gap: 8px;
      margin: 8px 0 0;
    }
    button {
      appearance: none;
      border: 0;
      height: 32px;
      padding: 0 14px;
      border-radius: 999px;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      transition: background-color 120ms ease, box-shadow 120ms ease;
    }
    .btn-primary {
      background: linear-gradient(180deg, #c5ff52, #9cfa05 55%, #84e407);
      color: #0a0a0a;
      box-shadow: 0 0 16px rgba(${GREEN}, 0.4);
    }
    .btn-primary:hover { box-shadow: 0 0 22px rgba(${GREEN}, 0.6); }
    .btn-secondary {
      background: rgba(255, 255, 255, 0.1);
      color: #f4f4f5;
    }
    .btn-secondary:hover { background: rgba(255, 255, 255, 0.17); }
    .btn-stop {
      flex: none;
      height: 28px;
      padding: 0 12px;
    }
    button:focus-visible {
      outline: 2px solid rgb(${GREEN});
      outline-offset: 2px;
    }
    @media (prefers-reduced-motion: reduce) {
      .wrap, .dot { animation: none; }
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
        "all: initial !important; position: fixed !important; inset: 0 !important; z-index: 2147483640 !important; pointer-events: none !important;";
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

  // The glow is drawn inside the vignette's own closed shadow root: the host's `all: initial !important` keeps a
  // page's CSS off it, and would also beat any inline `box-shadow` or animation set on the host itself.
  const GLOW_CSS = `
    .glow {
      position: fixed;
      inset: 0;
      pointer-events: none;
      transition: box-shadow 180ms ease;
      animation: db-glow 1.8s ease-in-out infinite alternate;
    }
    .glow--working {
      box-shadow:
        inset 0 0 0 1.5px rgba(${GREEN}, 0.8),
        inset 0 0 34px rgba(${GREEN}, 0.45),
        inset 0 0 120px rgba(${GREEN}, 0.18);
    }
    .glow--approval {
      animation-duration: 0.9s;
      box-shadow:
        inset 0 0 0 2px rgba(${GREEN}, 0.95),
        inset 0 0 44px rgba(${GREEN}, 0.55),
        inset 0 0 150px rgba(${GREEN}, 0.24);
    }
    @keyframes db-glow {
      from { opacity: 0.6; }
      to { opacity: 1; }
    }
    @media (prefers-reduced-motion: reduce) {
      .glow { animation: none; }
    }
  `;

  function setVignetteTone(tone: "working" | "approval" | "none") {
    if (!vignette) return;
    if (!glow) {
      const root = vignette.attachShadow({ mode: "closed" });
      const style = document.createElement("style");
      style.textContent = GLOW_CSS;
      glow = document.createElement("div");
      root.append(style, glow);
    }
    glow.className = tone === "none" ? "" : `glow glow--${tone}`;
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

  const send = (reply: { approved: boolean } | { stop: true }) => {
    void chrome.runtime.sendMessage({ __dougbotPageStatusReply: 1, ...reply }).catch(() => undefined);
  };

  /** A button that answers only to the person's own click. */
  function button(className: string, text: string, onClick: () => void) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = className;
    btn.textContent = text;
    btn.addEventListener("click", (ev) => {
      if (!ev.isTrusted) return;
      ev.preventDefault();
      ev.stopPropagation();
      onClick();
    });
    return btn;
  }

  /** The DougBot mark: the app icon's face, drawn here so a page's CSS and network can't touch it. */
  function mark() {
    const box = document.createElement("span");
    box.className = "mark";
    box.innerHTML =
      '<svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><rect x="3" y="4" width="2.6" height="5.2" rx="1.3" fill="#0a0a0a"/><rect x="8.4" y="4" width="2.6" height="5.2" rx="1.3" fill="#0a0a0a"/></svg>';
    return box;
  }

  /** The notch's top line: the mark, DougBot, a breathing dot and what is happening, then one control. */
  function topRow(status: string, control?: HTMLElement) {
    const row = document.createElement("div");
    row.className = "row";
    const brand = document.createElement("span");
    brand.className = "brand";
    brand.textContent = "DougBot";
    const dot = document.createElement("span");
    dot.className = "dot";
    const text = document.createElement("span");
    text.className = "status";
    text.textContent = status;
    row.append(mark(), brand, dot, text);
    if (control) row.appendChild(control);
    return row;
  }

  function mountNotch(notch: HTMLElement) {
    if (!shadow) return;
    clearContent();
    const wrap = document.createElement("div");
    wrap.className = "wrap";
    wrap.appendChild(notch);
    shadow.appendChild(wrap);
  }

  function renderWorking(agentName: string, statusText: string, stopText: string) {
    currentMode = "working";
    ensureMounted();
    setVignetteTone("working");
    evictForeignFrames();
    const notch = document.createElement("div");
    notch.className = "notch";
    notch.setAttribute("role", "status");
    notch.setAttribute("aria-label", `DougBot · ${agentName}`);
    notch.appendChild(
      topRow(
        statusText,
        button("btn-secondary btn-stop", stopText, () => send({ stop: true })),
      ),
    );
    mountNotch(notch);
  }

  function renderApproval(agentName: string, label: string, approveText: string, declineText: string) {
    currentMode = "approval";
    restoreForeignFrames();
    ensureMounted();
    setVignetteTone("approval");
    const notch = document.createElement("div");
    notch.className = "notch";
    notch.setAttribute("role", "dialog");
    notch.setAttribute("aria-label", `DougBot · ${agentName}`);
    const ask = document.createElement("p");
    ask.className = "ask";
    ask.textContent = label;
    const actions = document.createElement("div");
    actions.className = "actions";
    actions.append(
      button("btn-secondary", declineText, () => send({ approved: false })),
      button("btn-primary", approveText, () => send({ approved: true })),
    );
    notch.append(topRow(agentName), ask, actions);
    notch.style.paddingRight = "16px";
    notch.style.paddingBottom = "14px";
    mountNotch(notch);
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
    glow = null;
    vignette?.remove();
    vignette = null;
  }

  chrome.runtime.onMessage.addListener((raw) => {
    if (!raw || typeof raw !== "object") return;
    const msg = raw as Partial<PageStatusPayload>;
    if (msg.__dougbotPageStatus !== 1) return;
    if (msg.mode === "working" && typeof msg.agentName === "string") {
      renderWorking(
        msg.agentName,
        typeof msg.statusText === "string" ? msg.statusText : msg.agentName,
        typeof msg.stopText === "string" ? msg.stopText : "Stop",
      );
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
