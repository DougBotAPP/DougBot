import { originPattern, serverCandidates } from "./protocol";

/**
 * Finding the person's DougBot server before it is saved (docs/adr/doug-0078-browser-extension.md, addendum
 * 2026-12-16): a self-hosted one on their own network as easily as dougbot.app. An address is saved only once it
 * answers as a DougBot server; a DougBot already open in one of their tabs is offered without typing.
 */

/** The names a DougBot server answers `/api/instance` with, today's and the project's old one (`packages/client`). */
const SERVER_NAMES = new Set(["dougbot", "agentes.chat"]);

export type ServerCheck = "ok" | "unreachable" | "not-dougbot";

/** Whether `origin` answers as a DougBot server. Its public `/api/instance`, without cookies. */
export async function checkServer(origin: string, timeoutMs = 8000): Promise<ServerCheck> {
  let res: Response;
  try {
    res = await fetch(`${origin}/api/instance`, { credentials: "omit", signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    return "unreachable";
  }
  const body = (await res.json().catch(() => null)) as { name?: unknown } | null;
  return res.ok && typeof body?.name === "string" && SERVER_NAMES.has(body.name) ? "ok" : "not-dougbot";
}

export type FoundServer =
  | { ok: true; origin: string }
  | { ok: false; why: "unreachable" | "not-dougbot"; host: string };

/** The first of the typed address's candidates that answers as DougBot, else why the likeliest one didn't. */
export async function findServer(candidates: string[], check = checkServer): Promise<FoundServer> {
  let notDougbot = false;
  for (const origin of candidates) {
    const answer = await check(origin);
    if (answer === "ok") return { ok: true, origin };
    if (answer === "not-dougbot") notDougbot = true;
  }
  const host = candidates[0] ? new URL(candidates[0]).host : "";
  return { ok: false, why: notDougbot ? "not-dougbot" : "unreachable", host };
}

/**
 * Asks Chrome for every candidate's access straight from the click (a request after an await is refused), then finds
 * the server. `null`: not an address. The extension asks for every site at install, so this only asks when the
 * person narrowed its access.
 */
export function connectTyped(typed: string): { candidates: string[]; found: Promise<FoundServer | "denied"> } | null {
  const candidates = serverCandidates(typed);
  if (candidates.length === 0) return null;
  const granted = chrome.permissions.request({ origins: [...new Set(candidates.map(originPattern))] });
  return {
    candidates,
    found: granted.then(
      (yes): Promise<FoundServer | "denied"> | "denied" => (yes ? findServer(candidates) : "denied"),
      () => "denied" as const,
    ),
  };
}

/** Whether a page is DougBot's app: run in the tab, it reads only the page's name in its `<head>`. */
function pageIsDougBot(): string | null {
  const name = (selector: string) => document.querySelector(selector)?.getAttribute("content") ?? "";
  const named = /^(dougbot|agentes)/i.test(name('meta[name="apple-mobile-web-app-title"]'));
  return named ? location.origin : null;
}

/**
 * DougBot servers open in the person's tabs, besides `except`: the tabs' own page names first (nothing leaves the
 * computer), then each such origin's `/api/instance`. At most `max`, in the tabs' order.
 */
export async function openServers(except: string | null, max = 3): Promise<string[]> {
  const tabs = await chrome.tabs.query({}).catch(() => [] as chrome.tabs.Tab[]);
  const seen = new Set<string>(except ? [except] : []);
  const looks: Promise<string | null>[] = [];
  for (const tab of tabs) {
    if (tab.id === undefined || !tab.url || !/^https?:/.test(tab.url)) continue;
    const origin = new URL(tab.url).origin;
    if (seen.has(origin)) continue;
    seen.add(origin);
    looks.push(
      chrome.scripting
        .executeScript({ target: { tabId: tab.id }, func: pageIsDougBot })
        .then((r) => (typeof r[0]?.result === "string" ? r[0].result : null))
        .catch(() => null),
    );
  }
  const named = (await Promise.all(looks)).filter((o): o is string => o !== null);
  const checked = await Promise.all(named.map(async (o) => ((await checkServer(o, 4000)) === "ok" ? o : null)));
  return checked.filter((o): o is string => o !== null).slice(0, max);
}
