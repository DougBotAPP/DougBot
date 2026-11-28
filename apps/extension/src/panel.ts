import { callOf, createAgents } from "./agents";
import { cleanRead, originPattern, PAGE_MAX, siteMessage, TAG, tabInfo } from "./protocol";
import { readPage } from "./read-page";
import { el, followTheme, SERVER_KEY, savedServer, setupForm, t } from "./setup";

/*
 * The side panel (docs/adr/doug-0078-browser-extension.md): the server's own app in a frame, signed in with the
 * person's own session, and the tab beside it read for the conversation when they ask (or when a link from the chat
 * opens there). The only UI of its own: connecting a server, signing in, and the bar that asks to read a site.
 */

const root = document.getElementById("root") as HTMLElement;
document.documentElement.lang = chrome.i18n.getUILanguage();
followTheme();

let server: string | null = null;
let frame: HTMLIFrameElement | null = null;
let windowId: number | undefined;
/** Tabs opened from a link in the chat: read once they finish loading. */
const readOnLoad = new Set<number>();
/** This opening of the panel, for the server's link to it (docs/adr/doug-0079-person-browser.md). */
const linkId = crypto.randomUUID();
const agents = createAgents({
  bar: () => root.querySelector<HTMLElement>(".bar--agent"),
  windowId: () => windowId,
  changed: () => sendLink(),
});

function sendLink() {
  toSite({ type: "tab-link", linkId, allowed: agents.allowed, mode: agents.mode });
}

function show(...nodes: Node[]) {
  // Leaving the conversations (sign-in, another server): no agent keeps acting with the app gone.
  if (frame && agents.allowed) void agents.stop();
  frame = null;
  root.replaceChildren(...nodes);
}

const host = (url: string) => new URL(url).host;

async function start() {
  windowId = (await chrome.windows.getCurrent()).id;
  server = await savedServer();
  if (!server) {
    show(setupForm(null, () => void start()));
    return;
  }
  if (!(await chrome.permissions.contains({ origins: [originPattern(server)] }))) {
    show(setupForm(server, () => void start()));
    return;
  }
  const session = await signedIn(server);
  if (session === "offline") showOffline(server);
  else if (!session) showSignIn(server);
  else showApp(server);
}

/** Whether the person is signed in to the server here (the browser's own cookie); "offline" when it can't be reached. */
async function signedIn(origin: string): Promise<boolean | "offline"> {
  try {
    const res = await fetch(`${origin}/api/auth/get-session`, { credentials: "include" });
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

function showOffline(origin: string) {
  show(
    el(
      "div",
      { className: "view" },
      el("p", { className: "lead" }, t("offline", host(origin))),
      el("button", { type: "button", className: "primary", onclick: () => void start() }, t("retry")),
      changeServer(),
    ),
  );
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
    ),
  );
}

function showApp(origin: string) {
  const bar = el("div", { className: "bar", hidden: true } as Partial<HTMLDivElement>);
  const agentBar = el("div", { className: "bar bar--agent", hidden: true } as Partial<HTMLDivElement>);
  const app = el("iframe", {
    src: `${origin}/?surface=extension`,
    title: "DougBot",
    allow: "clipboard-read; clipboard-write; microphone",
  });
  show(agentBar, bar, app);
  frame = app;
}

function toSite(message: Record<string, unknown>) {
  if (frame?.contentWindow && server) frame.contentWindow.postMessage({ [TAG]: 1, ...message }, server);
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

function askToRead(tabId: number, url: string) {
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
          void chrome.permissions.request({ origins: [pattern] }).then((granted) => {
            hideBar();
            if (granted) void readTab(tabId);
          }),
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
  if (info.windowId === windowId) void sendTab();
});

chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (tab.windowId !== windowId) return;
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
