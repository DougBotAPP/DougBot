/*
 * "Open it in my browser" (docs/adr/doug-0079-person-browser.md, addendum 2026-12-18): an agent's card in the DougBot
 * app has a button marked `data-dougbot-open`. On the server this extension is set to, a content script
 * (`content/doug-site.ts`) tells the app the extension is here and hands that button's click to the service worker,
 * which opens the site in a new tab with the panel beside it, bound to the agent's request (`ask`). Pure rules here,
 * shared by the content script, the service worker, the panel and the tests.
 */

/** The content script's registration id (`chrome.scripting.registerContentScripts`), on the server's origin only. */
export const OPEN_ASK_SCRIPT_ID = "dougbot-site";

/** The panel shown window-wide for the moment between the click and the new tab: "Abrindo…". */
export const OPENING_PAGE = "opening.html";

/** What the content script sends the service worker for a click on the card's button. */
export interface OpenAsk {
  /** The agent's request (`person_browser_open`), a uuid. */
  ask: string;
  /** The page to open: http or https. */
  url: string;
  org: string;
  agent: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Ids as the app gives them: uuids, or the like (letters, digits, `-` and `_`). */
const ID = /^[\w-]{8,64}$/;

/** A web address a tab may open: http or https, no credentials in it. Null for anything else. */
export function openableUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 2048) return null;
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username || url.password || !url.hostname) return null;
    return url.href;
  } catch {
    return null;
  }
}

/** The click's message, checked: null when any part isn't what the card's button carries. */
export function cleanOpenAsk(raw: unknown): OpenAsk | null {
  if (!raw || typeof raw !== "object") return null;
  const m = raw as Record<string, unknown>;
  const url = openableUrl(m.url);
  if (typeof m.ask !== "string" || !UUID.test(m.ask) || !url) return null;
  if (typeof m.org !== "string" || !ID.test(m.org) || typeof m.agent !== "string" || !ID.test(m.agent)) return null;
  return { ask: m.ask, url, org: m.org, agent: m.agent };
}

/** The button's attributes as the message the content script sends. */
export function openAskOf(el: { getAttribute(name: string): string | null }): OpenAsk | null {
  return cleanOpenAsk({
    ask: el.getAttribute("data-dougbot-open"),
    url: el.getAttribute("data-dougbot-url"),
    org: el.getAttribute("data-dougbot-org"),
    agent: el.getAttribute("data-dougbot-agent"),
  });
}

/** The panel of the new tab: bound to it, to the request, the workspace and the agent. */
export function openAskPanelPath(tabId: number, a: Pick<OpenAsk, "ask" | "org" | "agent">): string {
  const q = new URLSearchParams({ tab: String(tabId), ask: a.ask, org: a.org, agent: a.agent });
  return `panel.html?${q.toString()}`;
}

/** What a panel opened for a request reads from its address; null when it wasn't (or the address is off). */
export function panelAskOf(search: string): Pick<OpenAsk, "ask" | "org" | "agent"> | null {
  const q = new URLSearchParams(search);
  const ask = q.get("ask");
  const org = q.get("org");
  const agent = q.get("agent");
  if (!ask || !UUID.test(ask) || !org || !ID.test(org) || !agent || !ID.test(agent)) return null;
  return { ask, org, agent };
}

/** The click came from the server the extension is set to: the exact origin, port included. */
export function fromServer(senderUrl: string | undefined, server: string | null): boolean {
  if (!senderUrl || !server) return false;
  try {
    return new URL(senderUrl).origin === new URL(server).origin;
  } catch {
    return false;
  }
}
