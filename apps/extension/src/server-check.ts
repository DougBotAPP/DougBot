import { localNetworkHost, originPattern, serverCandidates } from "./protocol";

/**
 * Finding the person's DougBot server before it is saved (docs/adr/doug-0078-browser-extension.md, addendum
 * 2026-12-16): a self-hosted one on their own network as easily as dougbot.app. An address is saved only once it
 * answers as a DougBot server; a DougBot already open in one of their tabs is offered without typing.
 */

/** The names a DougBot server answers `/api/instance` with, today's and the project's old one (`packages/client`). */
const SERVER_NAMES = new Set(["dougbot", "agentes.chat"]);

/** Where the server answered, or why it isn't one. */
export type ServerCheck = { origin: string } | "unreachable" | "not-dougbot";

/** Where a redirect ended. Null when it left https for plain http on a public host: nobody asked for that. */
function landed(asked: string, res: Response): string | null {
  if (!res.url) return asked;
  const url = new URL(res.url);
  const downgraded = asked.startsWith("https:") && url.protocol === "http:" && !localNetworkHost(url.hostname);
  return downgraded ? null : url.origin;
}

function probeSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeout;
  return typeof AbortSignal.any === "function" ? AbortSignal.any([timeout, signal]) : signal;
}

/**
 * Whether `origin` answers as a DougBot server, and at which origin: a host that sends http to https is saved as https,
 * or every later call goes through the redirect and loses its session. Its public `/api/instance`, without cookies.
 */
export async function checkServer(origin: string, timeoutMs = 8000, signal?: AbortSignal): Promise<ServerCheck> {
  let res: Response;
  try {
    res = await fetch(`${origin}/api/instance`, { credentials: "omit", signal: probeSignal(timeoutMs, signal) });
  } catch {
    return "unreachable";
  }
  const at = landed(origin, res);
  if (!at) return "unreachable";
  const body = (await res.json().catch(() => null)) as { name?: unknown } | null;
  return res.ok && typeof body?.name === "string" && SERVER_NAMES.has(body.name) ? { origin: at } : "not-dougbot";
}

export type FoundServer =
  | { ok: true; origin: string }
  | { ok: false; why: "unreachable" | "not-dougbot"; host: string };

/**
 * Probes all candidates concurrently and resolves immediately once a DougBot server answers (aborting slower probes);
 * if every candidate fails, reports why the likeliest one didn't.
 */
export async function findServer(
  candidates: string[],
  check: (origin: string, signal?: AbortSignal) => Promise<ServerCheck> = (origin, signal) =>
    checkServer(origin, 8000, signal),
): Promise<FoundServer> {
  if (candidates.length === 0) return { ok: false, why: "unreachable", host: "" };
  const controller = new AbortController();
  return new Promise<FoundServer>((resolve) => {
    let remaining = candidates.length;
    let settled = false;
    let notDougbot = false;
    for (const origin of candidates) {
      let pending: Promise<ServerCheck>;
      try {
        pending = check(origin, controller.signal);
      } catch {
        pending = Promise.resolve("unreachable");
      }
      pending
        .catch((): ServerCheck => "unreachable")
        .then((answer) => {
          if (settled) return;
          if (typeof answer === "object") {
            settled = true;
            controller.abort();
            resolve({ ok: true, origin: answer.origin });
            return;
          }
          if (answer === "not-dougbot") notDougbot = true;
          remaining -= 1;
          if (remaining === 0) {
            settled = true;
            const host = candidates[0] ? new URL(candidates[0]).host : "";
            resolve({ ok: false, why: notDougbot ? "not-dougbot" : "unreachable", host });
          }
        });
    }
  });
}

/** The host permissions to look at the candidates, and at the https an http one may redirect to. */
export function accessFor(candidates: string[]): string[] {
  return [...new Set(candidates.flatMap((o) => [originPattern(o), originPattern(o.replace(/^http:/, "https:"))]))];
}

/**
 * Asks Chrome for every candidate's access straight from the click (a request after an await is refused), then finds
 * the server. `null`: not an address. The extension asks for every site at install, so this only asks when the
 * person narrowed its access. Each host is asked for on https too, where an http address may send us.
 */
export function connectTyped(typed: string): { candidates: string[]; found: Promise<FoundServer | "denied"> } | null {
  const candidates = serverCandidates(typed);
  if (candidates.length === 0) return null;
  const granted = chrome.permissions.request({ origins: accessFor(candidates) });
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
  const checked = await Promise.all(named.map((o) => checkServer(o, 4000)));
  const origins = checked.flatMap((c) => (typeof c === "object" && c.origin !== except ? [c.origin] : []));
  return [...new Set(origins)].slice(0, max);
}
