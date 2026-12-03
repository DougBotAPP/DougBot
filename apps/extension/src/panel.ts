import { callOf, createAgents } from "./agents";
import { installAnnotator } from "./annotate-script";
import { type FrameworkProbeResult, probeFrameworkAtPoint } from "./framework-probe";
import {
  cleanAnnotation,
  cleanAnnotations,
  cleanRead,
  cleanViewport,
  originPattern,
  PAGE_MAX,
  type PageAnnotation,
  type PageViewport,
  siteMessage,
  TAG,
  tabInfo,
} from "./protocol";
import { readPage } from "./read-page";
import { el, followTheme, SERVER_KEY, savedServer, setupForm, t } from "./setup";

/*
 * The side panel (docs/adr/doug-0078-browser-extension.md, docs/adr/doug-0087-browser-annotation-mode.md):
 * the server's own app in a frame, signed in with the person's own session, and the tab beside it read or visually
 * annotated for the conversation when they ask.
 */

const root = document.getElementById("root") as HTMLElement;
document.documentElement.lang = chrome.i18n.getUILanguage();
followTheme();

let server: string | null = null;
let frame: HTMLIFrameElement | null = null;
let windowId: number | undefined;
let startSeq = 0;
/** Tabs opened from a link in the chat: read once they finish loading. */
const readOnLoad = new Set<number>();
/** This opening of the panel, for the server's link to it (docs/adr/doug-0079-person-browser.md). */
const linkId = crypto.randomUUID();
const agents = createAgents({
  bar: () => root.querySelector<HTMLElement>(".bar--agent"),
  windowId: () => windowId,
  changed: () => sendLink(),
});

// ── Visual annotation session state ──────────────────────────────────────────────────────────────────────────────────

const ANNOTATE_MSG_TAG = "__dougbotAnnotate";

interface AnnotateSession {
  tabId: number;
  url: string;
  title: string;
  viewport?: PageViewport;
  annotations: PageAnnotation[];
  capturing: boolean;
}

let annotating: AnnotateSession | null = null;

function sendLink() {
  toSite({ type: "tab-link", linkId, allowed: agents.allowed, mode: agents.mode });
}

function show(...nodes: Node[]) {
  // Leaving the conversations (sign-in, another server): no agent keeps acting or annotating with the app gone.
  if (frame && agents.allowed) void agents.stop();
  if (annotating) void stopAnnotating(false);
  frame = null;
  root.replaceChildren(...nodes);
}

const host = (url: string) => new URL(url).host;

async function start() {
  const seq = ++startSeq;
  windowId = (await chrome.windows.getCurrent()).id;
  if (seq !== startSeq) return;
  server = await savedServer();
  if (seq !== startSeq) return;
  if (!server) {
    show(setupForm(null, () => void start()));
    return;
  }
  if (!(await chrome.permissions.contains({ origins: [originPattern(server)] }))) {
    if (seq !== startSeq) return;
    show(setupForm(server, () => void start()));
    return;
  }
  if (seq !== startSeq) return;
  const session = await signedIn(server);
  if (seq !== startSeq) return;
  if (session === "offline") showOffline(server);
  else if (!session) showSignIn(server);
  else showApp(server);
}

/** Whether the person is signed in to the server here (the browser's own cookie); "offline" when it can't be reached. */
async function signedIn(origin: string): Promise<boolean | "offline"> {
  try {
    const res = await fetch(`${origin}/api/auth/get-session`, {
      credentials: "include",
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return false;
    const body = (await res.json().catch(() => null)) as { user?: unknown } | null;
    return Boolean(body?.user);
  } catch {
    return "offline";
  }
}

function changeServer() {
  return el(
    "button",
    { type: "button", className: "link", onclick: () => show(setupForm(server, () => void start())) },
    t("changeServer"),
  );
}

function openSettingsLink() {
  return el(
    "button",
    { type: "button", className: "link", onclick: () => void chrome.runtime.openOptionsPage() },
    t("settingsPage"),
  );
}

function showOffline(origin: string) {
  const lead = el("p", { className: "lead" }, t("offline", host(origin)));
  lead.setAttribute("role", "alert");
  const retryBtn = el(
    "button",
    {
      type: "button",
      className: "primary",
      onclick: () => {
        retryBtn.disabled = true;
        void start().finally(() => {
          if (retryBtn.isConnected) retryBtn.disabled = false;
        });
      },
    },
    t("retry"),
  ) as HTMLButtonElement;
  show(el("div", { className: "view" }, lead, retryBtn, changeServer(), openSettingsLink()));
}

/**
 * Signing in happens in a tab of its own: Google and Apple refuse to show their pages in a frame. The panel opens the
 * conversations once a page of the server loads past the sign-in, or on "Já entrei".
 */
function showSignIn(origin: string) {
  show(
    el(
      "div",
      { className: "view" },
      el("h1", {}, t("signInTitle")),
      el("p", { className: "lead" }, t("signInLead")),
      el(
        "button",
        { type: "button", className: "primary", onclick: () => void chrome.tabs.create({ url: `${origin}/login` }) },
        t("signInOpen"),
      ),
      el("button", { type: "button", className: "secondary", onclick: () => void start() }, t("signInDone")),
      changeServer(),
      openSettingsLink(),
    ),
  );
}

function showApp(origin: string) {
  const bar = el("div", { className: "bar", hidden: true } as Partial<HTMLDivElement>);
  bar.setAttribute("role", "status");
  bar.setAttribute("aria-live", "polite");
  const agentBar = el("div", { className: "bar bar--agent", hidden: true } as Partial<HTMLDivElement>);
  agentBar.setAttribute("role", "status");
  agentBar.setAttribute("aria-live", "polite");
  const app = el("iframe", {
    src: `${origin}/?surface=extension`,
    title: "DougBot",
    allow: "clipboard-read; clipboard-write; microphone",
  });
  show(agentBar, bar, app);
  frame = app;
}

function toSite(message: Record<string, unknown>, transfer?: Transferable[]) {
  if (!frame?.contentWindow || !server) return;
  if (transfer?.length) frame.contentWindow.postMessage({ [TAG]: 1, ...message }, server, transfer);
  else frame.contentWindow.postMessage({ [TAG]: 1, ...message }, server);
}

async function besideTab(): Promise<chrome.tabs.Tab | undefined> {
  const [tab] = await chrome.tabs.query({ active: true, windowId });
  return tab;
}

async function sendTab() {
  toSite({ type: "tab", tab: tabInfo(await besideTab()) });
}

// ── The bar: asking to read a site, or saying a page can't be read ──────────────────────────────────────────────────

function bar(): HTMLElement | null {
  return root.querySelector<HTMLElement>(".bar:not(.bar--agent)");
}

function hideBar() {
  const b = bar();
  if (b) {
    b.hidden = true;
    b.replaceChildren();
  }
}

function showBar(text: string, ...actions: HTMLElement[]) {
  const b = bar();
  if (!b) return;
  b.replaceChildren(el("span", { className: "bar__text" }, text), ...actions);
  b.hidden = false;
}

function askToRead(tabId: number, url: string, onGranted: () => void = () => void readTab(tabId)) {
  const pattern = originPattern(url);
  showBar(
    t("allowRead", host(url)),
    el(
      "button",
      {
        type: "button",
        className: "primary small",
        // Asked straight from the click (a request after an await is refused).
        onclick: () =>
          void chrome.permissions
            .request({ origins: [pattern] })
            .then((granted) => {
              hideBar();
              if (granted) onGranted();
            })
            .catch(() => hideBar()),
      },
      t("allow"),
    ),
    el("button", { type: "button", className: "secondary small", onclick: hideBar }, t("notNow")),
  );
}

// ── Reading a tab ────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Reads the tab in the person's browser and hands the page to the site. Where the extension may not read that site
 * yet, the bar asks (the site hears `page-error` and says so over the composer); a page Chrome keeps from extensions
 * (the Web Store, `chrome://`) is said in the bar.
 */
async function readTab(tabId: number) {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  const info = tabInfo(tab);
  if (!info) {
    toSite({ type: "page-error", reason: "unreadable" });
    showBar(
      t("unreadable"),
      el("button", { type: "button", className: "secondary small", onclick: hideBar }, t("dismiss")),
    );
    return;
  }
  try {
    const [out] = await chrome.scripting.executeScript({ target: { tabId }, func: readPage, args: [PAGE_MAX.text] });
    const page = cleanRead(out?.result);
    if (!page) throw new Error("unreadable");
    hideBar();
    toSite({ type: "page", page });
  } catch {
    const allowed = await chrome.permissions.contains({ origins: [originPattern(info.url)] });
    toSite({ type: "page-error", reason: allowed ? "unreadable" : "permission" });
    if (allowed)
      showBar(
        t("unreadable"),
        el("button", { type: "button", className: "secondary small", onclick: hideBar }, t("dismiss")),
      );
    else askToRead(tabId, info.url);
  }
}

// ── Visual annotation mode (docs/adr/doug-0087-browser-annotation-mode.md) ───────────────────────────────────────────

function annotatorLabels() {
  return {
    banner: t("annotateBanner") || "Modo de anotação",
    done: t("annotateDone") || "Concluir",
    clear: t("annotateClear") || "Limpar",
    exit: t("annotateExit") || "Sair",
    notePlaceholder: t("annotateNotePlaceholder") || "O que mudar aqui? (Enter)",
    save: t("annotateSave") || "Salvar",
    remove: t("annotateRemove") || "Remover",
    limitReached: t("annotateLimit") || "Máximo de 10 anotações",
  };
}

/** Merge newly reported pins with previously probed framework metadata (preserved by selector+index). */
function mergePins(existing: PageAnnotation[], incoming: PageAnnotation[]): PageAnnotation[] {
  return incoming.map((pin, idx) => {
    const prev =
      existing[idx]?.selector === pin.selector
        ? existing[idx]
        : existing.find((e) => e.selector === pin.selector && e.rect.x === pin.rect.x && e.rect.y === pin.rect.y);
    return {
      ...pin,
      index: idx + 1,
      ...(!pin.dataTestId && prev?.dataTestId ? { dataTestId: prev.dataTestId } : {}),
      ...(!pin.framework && prev?.framework ? { framework: prev.framework } : {}),
    };
  });
}

async function startAnnotating(tabId: number) {
  if (annotating) await stopAnnotating(false);
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  const info = tabInfo(tab);
  if (!info) {
    toSite({ type: "annotate-state", active: false, reason: "unreadable" });
    showBar(
      t("unreadable"),
      el("button", { type: "button", className: "secondary small", onclick: hideBar }, t("dismiss")),
    );
    return;
  }
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      world: "ISOLATED",
      func: installAnnotator,
      args: [{ maxPins: PAGE_MAX.maxAnnotations, labels: annotatorLabels() }],
    });
    hideBar();
    annotating = { tabId, url: info.url, title: info.title, annotations: [], capturing: false };
    agents.setAnnotateState(tabId, 0);
    toSite({ type: "annotate-state", active: true, tab: info, annotations: [] });
  } catch {
    const allowed = await chrome.permissions.contains({ origins: [originPattern(info.url)] });
    toSite({ type: "annotate-state", active: false, reason: allowed ? "unreadable" : "permission" });
    if (allowed) {
      showBar(
        t("unreadable"),
        el("button", { type: "button", className: "secondary small", onclick: hideBar }, t("dismiss")),
      );
    } else {
      askToRead(tabId, info.url, () => void startAnnotating(tabId));
    }
  }
}

async function stopAnnotating(notifySite = true) {
  const current = annotating;
  annotating = null;
  agents.setAnnotateState(null, 0);
  if (current) {
    await chrome.tabs.sendMessage(current.tabId, { [ANNOTATE_MSG_TAG]: 1, type: "stop" }).catch(() => undefined);
  }
  if (notifySite) toSite({ type: "annotate-state", active: false });
}

/**
 * Composites bounding boxes and numbered badges `#1..#N` over a captured tab screenshot inside the panel's canvas
 * and returns a JPEG ArrayBuffer suitable for zero-copy `postMessage` transfer to the app frame.
 */
async function compositeAnnotatedScreenshot(
  dataUrl: string,
  viewport: PageViewport,
  annotations: PageAnnotation[],
): Promise<ArrayBuffer> {
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error("image decode failed"));
    el.src = dataUrl;
  });

  const maxSide = 1600;
  const rawW = img.naturalWidth || viewport.width;
  const rawH = img.naturalHeight || viewport.height;
  const down = Math.min(1, maxSide / Math.max(rawW, rawH));
  const cw = Math.max(1, Math.round(rawW * down));
  const ch = Math.max(1, Math.round(rawH * down));

  const canvas = document.createElement("canvas");
  canvas.width = cw;
  canvas.height = ch;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("canvas unavailable");

  ctx.drawImage(img, 0, 0, cw, ch);
  const sx = cw / Math.max(1, viewport.width);
  const sy = ch / Math.max(1, viewport.height);
  const scale = Math.max(0.75, Math.min(2, (sx + sy) / 2));

  for (const pin of annotations) {
    const x = pin.rect.x * sx;
    const y = pin.rect.y * sy;
    const w = pin.rect.width * sx;
    const h = pin.rect.height * sy;
    if (w <= 0 || h <= 0) continue;

    // Highlight box
    ctx.save();
    ctx.fillStyle = "rgba(224, 79, 51, 0.13)";
    ctx.strokeStyle = "#e04f33";
    ctx.lineWidth = Math.max(2, 2.25 * scale);
    ctx.fillRect(x, y, w, h);
    ctx.strokeRect(x, y, w, h);

    // Numbered circular badge at top-left corner (clamped inside canvas)
    const radius = Math.round(13 * scale);
    const bx = Math.max(radius + 3, Math.min(cw - radius - 3, x));
    const by = Math.max(radius + 3, Math.min(ch - radius - 3, y));
    ctx.beginPath();
    ctx.arc(bx, by, radius, 0, Math.PI * 2);
    ctx.fillStyle = "#e04f33";
    ctx.fill();
    ctx.lineWidth = Math.max(2, 2 * scale);
    ctx.strokeStyle = "#ffffff";
    ctx.stroke();

    ctx.fillStyle = "#ffffff";
    ctx.font = `700 ${Math.round(12 * scale)}px Inter, -apple-system, BlinkMacSystemFont, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(String(pin.index), bx, by + 0.5);
    ctx.restore();
  }

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("canvas export failed"))), "image/jpeg", 0.82);
  });
  return blob.arrayBuffer();
}

async function captureAnnotationSession() {
  const session = annotating;
  if (!session || session.capturing) return;
  session.capturing = true;
  try {
    const prepared = (await chrome.tabs
      .sendMessage(session.tabId, { [ANNOTATE_MSG_TAG]: 1, type: "prepare-capture" })
      .catch(() => null)) as {
      ok?: boolean;
      url?: unknown;
      title?: unknown;
      viewport?: unknown;
      annotations?: unknown;
    } | null;

    const freshAnnotations = prepared?.annotations ? cleanAnnotations(prepared.annotations) : undefined;
    const annotations = freshAnnotations ? mergePins(session.annotations, freshAnnotations) : session.annotations;
    const viewport = cleanViewport(prepared?.viewport) ?? session.viewport ?? { width: 1280, height: 720, dpr: 1 };

    // Wait one tick after the content script hid the overlay so Chrome paints the clean page before capture.
    await new Promise((r) => setTimeout(r, 40));

    let screenshot: ArrayBuffer | null = null;
    try {
      const dataUrl = await chrome.tabs.captureVisibleTab(windowId, { format: "jpeg", quality: 75 });
      if (dataUrl) screenshot = await compositeAnnotatedScreenshot(dataUrl, viewport, annotations);
    } catch {
      screenshot = null;
    }

    const page = cleanRead({
      url: prepared?.url ?? session.url,
      title: prepared?.title ?? session.title,
      viewport,
      annotations,
    });

    await stopAnnotating(false);
    if (!page) {
      toSite({ type: "annotate-state", active: false, reason: "unreadable" });
      return;
    }
    if (screenshot) {
      toSite({ type: "annotate-captured", page, screenshot, mimeType: "image/jpeg" }, [screenshot]);
    } else {
      toSite({ type: "annotate-captured", page });
    }
  } catch {
    if (annotating === session) {
      session.capturing = false;
      await chrome.tabs
        .sendMessage(session.tabId, { [ANNOTATE_MSG_TAG]: 1, type: "restore-after-capture" })
        .catch(() => undefined);
    }
    toSite({ type: "annotate-state", active: Boolean(annotating), reason: "capture-failed" });
  }
}

async function probePinFramework(tabId: number, x: number, y: number): Promise<FrameworkProbeResult | null> {
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: probeFrameworkAtPoint,
      args: [x, y],
    });
    return (res?.result as FrameworkProbeResult | null | undefined) ?? null;
  } catch {
    return null;
  }
}

chrome.runtime.onMessage.addListener((raw, sender) => {
  if (!annotating || !raw || typeof raw !== "object") return;
  if (sender.tab?.id !== annotating.tabId) return;
  const msg = raw as Record<string, unknown>;
  if (msg[ANNOTATE_MSG_TAG] !== 1) return;

  if (msg.type === "exited") {
    annotating = null;
    agents.setAnnotateState(null, 0);
    toSite({ type: "annotate-state", active: false });
    return;
  }
  if (msg.type === "request-capture") {
    void captureAnnotationSession();
    return;
  }
  const vp = cleanViewport(msg.viewport);
  if (vp) annotating.viewport = vp;

  if (msg.type === "pin-added") {
    const incoming = cleanAnnotations(msg.annotations) ?? [];
    annotating.annotations = mergePins(annotating.annotations, incoming);
    agents.setAnnotateState(annotating.tabId, annotating.annotations.length);
    const addedIndex = typeof msg.index === "number" ? msg.index : annotating.annotations.length;
    const pt = msg.point as { x?: unknown; y?: unknown } | undefined;
    toSite({ type: "annotate-update", annotations: annotating.annotations, viewport: annotating.viewport });
    if (pt && typeof pt.x === "number" && typeof pt.y === "number") {
      const tabId = annotating.tabId;
      const sessionRef = annotating;
      void probePinFramework(tabId, pt.x, pt.y).then((probed) => {
        if (!probed || annotating !== sessionRef) return;
        const target = sessionRef.annotations[addedIndex - 1];
        if (!target) return;
        const enriched = cleanAnnotation(
          {
            ...target,
            ...(probed.dataTestId && !target.dataTestId ? { dataTestId: probed.dataTestId } : {}),
            ...(probed.framework ? { framework: probed.framework } : {}),
          },
          addedIndex,
        );
        if (!enriched) return;
        sessionRef.annotations[addedIndex - 1] = enriched;
        toSite({ type: "annotate-update", annotations: sessionRef.annotations, viewport: sessionRef.viewport });
      });
    }
    return;
  }

  if (msg.type === "pin-updated" || msg.type === "pin-removed" || msg.type === "pins-cleared") {
    const incoming = cleanAnnotations(msg.annotations) ?? [];
    annotating.annotations = mergePins(annotating.annotations, incoming);
    agents.setAnnotateState(annotating.tabId, annotating.annotations.length);
    toSite({ type: "annotate-update", annotations: annotating.annotations, viewport: annotating.viewport });
  }
});

// ── The site's messages ──────────────────────────────────────────────────────────────────────────────────────────────

window.addEventListener("message", (event) => {
  if (!server || !frame || event.origin !== server || event.source !== frame.contentWindow) return;
  const message = siteMessage(event.data);
  if (!message) return;
  if (message.type === "ready") {
    void sendTab();
    sendLink();
  } else if (message.type === "tab-link?") sendLink();
  else if (message.type === "tab-call") {
    const call = callOf(message.call);
    const id = message.id;
    if (!call) toSite({ type: "tab-reply", id, reply: { ok: false, error: "the panel didn't understand the call" } });
    else void agents.answer(call).then((reply) => toSite({ type: "tab-reply", id, reply }));
  } else if (message.type === "read-page") {
    void besideTab().then((tab) => {
      if (tab?.id !== undefined) void readTab(tab.id);
      else toSite({ type: "page-error", reason: "unreadable" });
    });
  } else if (message.type === "annotate-start") {
    void besideTab().then((tab) => {
      if (tab?.id !== undefined) void startAnnotating(tab.id);
      else toSite({ type: "annotate-state", active: false, reason: "unreadable" });
    });
  } else if (message.type === "annotate-stop") {
    void stopAnnotating(true);
  } else if (message.type === "annotate-remove") {
    if (!annotating) return;
    const sessionRef = annotating;
    void chrome.tabs
      .sendMessage(sessionRef.tabId, { [ANNOTATE_MSG_TAG]: 1, type: "remove-pin", index: message.index })
      .catch(() => undefined);
  } else if (message.type === "annotate-note") {
    if (!annotating) return;
    const sessionRef = annotating;
    const pin = sessionRef.annotations[message.index - 1];
    if (pin) {
      pin.note = message.note;
      toSite({ type: "annotate-update", annotations: sessionRef.annotations, viewport: sessionRef.viewport });
    }
    void chrome.tabs
      .sendMessage(sessionRef.tabId, {
        [ANNOTATE_MSG_TAG]: 1,
        type: "update-note",
        index: message.index,
        note: message.note,
      })
      .catch(() => undefined);
  } else if (message.type === "annotate-capture") {
    void captureAnnotationSession();
  } else if (message.type === "open") {
    // A link from the chat opens in a tab right beside the one in front, and is read for the conversation once it
    // loads (where the person lets the extension read that site).
    void besideTab().then(async (active) => {
      const tab = await chrome.tabs.create({
        url: message.url,
        windowId,
        active: true,
        ...(active ? { index: active.index + 1 } : {}),
        ...(active?.id !== undefined ? { openerTabId: active.id } : {}),
      });
      if (tab.id !== undefined) readOnLoad.add(tab.id);
    });
  }
});

chrome.tabs.onActivated.addListener((info) => {
  if (info.windowId !== windowId) return;
  if (annotating && annotating.tabId !== info.tabId) void stopAnnotating(true);
  void sendTab();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (annotating && annotating.tabId === tabId) {
    annotating = null;
    agents.setAnnotateState(null, 0);
    toSite({ type: "annotate-state", active: false });
  }
});

chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (tab.windowId !== windowId) return;
  if (annotating && annotating.tabId === tabId && change.url && change.url !== annotating.url) {
    annotating = null;
    agents.setAnnotateState(null, 0);
    toSite({ type: "annotate-state", active: false });
  }
  if (tab.active && (change.url || change.title || change.status === "complete")) void sendTab();
  // Signed in in a tab of the server: the panel opens the conversations.
  if (server && change.status === "complete" && !frame && tab.url?.startsWith(`${server}/`)) {
    const path = new URL(tab.url).pathname;
    if (!/^\/(login|signup|sign-up|register)/.test(path)) void start();
  }
  if (change.status === "complete" && readOnLoad.delete(tabId)) void readTab(tabId);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && SERVER_KEY in changes) void start();
});

void start();
