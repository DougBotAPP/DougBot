/**
 * Workspaces across servers: every server of the list, read with that server's own session (the cookies the main
 * window keeps for it), the way the phone app asks (no `Origin`, `X-DougBot-Client: mobile`): its workspaces
 * (`GET /api/app/me`) and their unread counts (`GET /api/app/me/unread`), every minute and when the window comes to
 * the front. The site's workspace menu lists them by server (`this_mac` `workspaces`), Preferences › Servers shows
 * them under each server, and a server not open in the window that has new unread notifications says so with the
 * system's notification, named after the workspace and server. A server the window is signed in to with several
 * accounts names them all with their workspaces (`GET /api/app/device-accounts`), and an account the window isn't on
 * tells its new notifications the same way.
 */

import type { Account, Org, ServerWorkspaces, SiteAnswer } from "../shared/types";
import { api } from "./api";
import { APP_CLIENT_HEADERS } from "./app-client";
import { cookiesHeaderFor } from "./cookies";
import { servedHere } from "./discover";
import { hooks } from "./hooks";
import { goodId, hasControl, takeChars } from "./ids";
import { homeDir } from "./paths";
import { agentsHere, CLOUD_SERVER, onServersChanged, get as serversGet } from "./servers";
import { emit } from "./windows";

/** How often every server is asked. */
export const EVERY_MS = 60_000;
/** The window coming to the front asks again, at most this often. */
export const FOCUS_GAP_MS = 15_000;
/** The site's menu asks for a fresh list when the last one is older than this. */
export const STALE_MS = 30_000;
const TIMEOUT_MS = 10_000;
/** Workspaces kept per server. */
const MAX_ORGS = 50;
/** A workspace's logo, as a data URL (larger ones show the workspace's mark instead). */
const LOGO_MAX = 256 * 1024;
/** Maximum cached logo entries kept across refreshes so rotated/removed org logos never accumulate in RAM. */
export const MAX_LOGOS = 64;
/** A JSON answer's size. */
const BODY_MAX = 2 * 1024 * 1024;
/** Accounts kept per server (a browser keeps five signed in). */
const MAX_ACCOUNTS = 8;
/** A request body's size (a device's rule with its people). */
const SITE_BODY_MAX = 64 * 1024;

/** The windows hear that the list changed (the popover offers this computer to a workspace it doesn't work for yet). */
export const CHANGED_EVENT = "workspaces://changed";

// ───────────────────────────── reading the answers ─────────────────────────────

type MeOrg = { id: string; name: string; logo: string | null; pair: boolean };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The workspaces of `GET /api/app/me`: those still being set up left out. */
export function parseMe(me: unknown): MeOrg[] {
  if (!isRecord(me) || !Array.isArray(me.organizations)) return [];
  const out: MeOrg[] = [];
  for (const o of me.organizations) {
    if (!isRecord(o)) continue;
    if (o.onboarding !== undefined && o.onboarding !== null) continue;
    if (typeof o.id !== "string" || typeof o.name !== "string") continue;
    const name = takeChars(o.name.trim(), 80);
    if (!goodId(o.id) || !name || hasControl(name)) continue;
    const logo = typeof o.logo === "string" && o.logo.length <= 1024 ? o.logo : null;
    const pair = Array.isArray(o.permissions) && o.permissions.some((k) => k === "pair_computers");
    out.push({ id: o.id, name, logo, pair });
    if (out.length >= MAX_ORGS) break;
  }
  return out;
}

export type Counts = Map<string, [number, number]>;

/** A list of `{ orgId, unread, waiting }` as counts by workspace. */
function countsOf(list: unknown): Counts {
  const counts: Counts = new Map();
  if (!Array.isArray(list)) return counts;
  for (const o of list) {
    if (!isRecord(o) || typeof o.orgId !== "string" || !goodId(o.orgId)) continue;
    const count = (key: string) => {
      const value = o[key];
      return typeof value === "number" && Number.isInteger(value) && value >= 0 ? Math.min(value, 100_000) : 0;
    };
    counts.set(o.orgId, [count("unread"), count("waiting")]);
  }
  return counts;
}

/** `GET /api/app/me/unread`: unread and waiting by workspace. */
export const parseUnread = (body: unknown): Counts => countsOf(isRecord(body) ? body.organizations : undefined);

export interface ListedAccount {
  userId: string;
  name: string;
  email: string;
  current: boolean;
  orgs: MeOrg[];
  counts: Counts;
}

/** The accounts of `GET /api/app/device-accounts`: one with a bad id, no name or no address is left out. */
export function parseAccounts(body: unknown): ListedAccount[] {
  if (!isRecord(body) || !Array.isArray(body.accounts)) return [];
  const out: ListedAccount[] = [];
  const clean = (text: string) => text.length > 0 && !hasControl(text);
  for (const a of body.accounts) {
    if (!isRecord(a) || !isRecord(a.user)) continue;
    const { id, name, email } = a.user;
    if (typeof id !== "string" || typeof name !== "string" || typeof email !== "string") continue;
    const shownName = takeChars(name.trim(), 80);
    const shownEmail = takeChars(email.trim(), 254);
    if (!goodId(id) || !clean(shownName) || !clean(shownEmail) || /\s/.test(shownEmail)) continue;
    out.push({
      userId: id,
      name: shownName,
      email: shownEmail,
      current: a.current === true,
      orgs: parseMe(a),
      counts: countsOf(a.unread),
    });
    if (out.length >= MAX_ACCOUNTS) break;
  }
  return out;
}

// ───────────────────────────── what is new ─────────────────────────────

/**
 * What's new since the last check, to tell: on a server other than the one open in the window (`open`; with no page,
 * none is told), each workspace whose unread count grew, with how many more. A workspace or server seen for the first
 * time tells nothing (its count isn't news).
 */
export function news(
  before: readonly ServerWorkspaces[],
  after: readonly ServerWorkspaces[],
  open: string | ReadonlySet<string> | null,
): Array<[string, Org, number]> {
  // The servers some window shows (each window's page tells its own news): none open, nothing is told.
  const shown: ReadonlySet<string> = typeof open === "string" ? new Set([open]) : (open ?? new Set());
  if (shown.size === 0) return [];
  const told: Array<[string, Org, number]> = [];
  // The account the window is on at a server; null from a server that names none.
  const on = (s: ServerWorkspaces) => s.accounts?.find((a) => a.current)?.userId ?? null;
  for (const now of after.filter((s) => !shown.has(s.server) && s.signedIn)) {
    const then = before.find((s) => s.server === now.server && s.signedIn);
    if (!then) continue;
    // The window moved to another account there: its workspaces are another person's, not news.
    if (on(now) !== on(then)) continue;
    for (const org of now.orgs) {
      const old = then.orgs.find((o) => o.id === org.id);
      if (old && org.unread > old.unread) told.push([now.server, org, org.unread - old.unread]);
    }
  }
  return told;
}

/**
 * What's new on the accounts the window isn't on, on any server, the one open included: each workspace whose unread
 * count grew, with whose account it is and how many more. An account or workspace seen for the first time tells
 * nothing. The account the window is on at a server is `news`'s (or the page's own, on the one open).
 */
export function accountNews(
  before: readonly ServerWorkspaces[],
  after: readonly ServerWorkspaces[],
): Array<[string, string, Org, number]> {
  const told: Array<[string, string, Org, number]> = [];
  for (const now of after.filter((s) => s.signedIn)) {
    const then = before.find((s) => s.server === now.server && s.signedIn);
    if (!then) continue;
    for (const account of (now.accounts ?? []).filter((a) => !a.current)) {
      const oldAccount = then.accounts?.find((a) => a.userId === account.userId);
      if (!oldAccount) continue;
      for (const org of account.orgs) {
        const old = oldAccount.orgs.find((o) => o.id === org.id);
        if (old && org.unread > old.unread) told.push([now.server, account.userId, org, org.unread - old.unread]);
      }
    }
  }
  return told;
}

/** A server that didn't answer: its last answer, offline since the first time it didn't. */
export function unreachable(last: ServerWorkspaces, now: number): ServerWorkspaces {
  return { ...last, offlineSince: last.offlineSince ?? now };
}

/** How a server is named to people: the Cloud's name, the app's own server by what it is, its host and port otherwise. */
export function serverName(server: string, cloudName: string, hereName: string | null): string {
  if (server === CLOUD_SERVER) return cloudName;
  if (hereName !== null) return hereName;
  try {
    return new URL(server).host || server;
  } catch {
    return server;
  }
}

/**
 * The notification's words: "Workspace · server" and "1 new notification" / "3 new notifications" (the popover's
 * labels, in the app's language; nothing is told before they arrived). `here`: the app's own server.
 */
export function noticeText(
  labels: Readonly<Record<string, string>>,
  server: string,
  here: boolean,
  org: string,
  count: number,
): [string, string] | null {
  const cloud = labels.serversCloud;
  const body = count === 1 ? labels.workspaceNewsOne : labels.workspaceNewsMany;
  const hereName = here ? labels.serverTitle : null;
  if (cloud === undefined || body === undefined || (here && hereName === undefined)) return null;
  const title = takeChars(`${org} · ${serverName(server, cloud, hereName ?? null)}`, 80);
  return [title, body.replaceAll("{count}", String(count))];
}

/**
 * What the app's own windows may ask a server with its session (`siteFetch`): this computer's devices and who can use
 * them, a phone's Stop, the workspace's people and roles for the rule's picker, and confirming the code of this
 * computer's own runner. Nothing else.
 */
export function sitePathAllowed(method: string, path: string): boolean {
  if (path.length > 512 || /[?#%\\]/.test(path)) return false;
  // Whether the person has a password (Preferences' "Add a password" note on the server here).
  if (method === "GET" && path === "/api/app/me") return true;
  const parts = path.split("/");
  if (parts.length < 6 || parts[0] !== "" || parts[1] !== "api" || parts[2] !== "app" || parts[3] !== "organizations")
    return false;
  const org = parts[4] ?? "";
  const rest = parts.slice(5);
  if (!goodId(org)) return false;
  const [a, b, c, d] = rest;
  if (method === "GET" && rest.length === 1 && (a === "devices" || a === "members" || a === "roles")) return true;
  // The notch's island and the floating screen pointer: notifications, agents, DMs, messages and live agent status,
  // inline replies/answers and run cancellation.
  if (method === "GET" && rest.length === 1 && (a === "notifications" || a === "agents" || a === "agent-status"))
    return true;
  if (method === "POST" && rest.length === 1 && (a === "dms" || a === "issues")) return true;
  if ((method === "POST" || method === "GET") && rest.length === 3 && a === "channels" && c === "messages")
    return goodId(b ?? "");
  if (method === "POST" && rest.length === 3 && a === "questions" && c === "answer") return goodId(b ?? "");
  if (method === "POST" && rest.length === 3 && a === "runs" && c === "cancel") return goodId(b ?? "");
  if (method === "GET" && rest.length === 2 && a === "approvals") return goodId(b ?? "");
  if (method === "POST" && rest.length === 2 && a === "approvals" && b === "decide") return true;
  if (method === "PATCH" && rest.length === 3 && a === "devices" && (b === "computers" || b === "phones"))
    return goodId(c ?? "");
  if (method === "POST" && rest.length === 4 && a === "devices" && b === "phones" && d === "stop")
    return goodId(c ?? "");
  if (method === "POST" && rest.length === 4 && a === "machines" && b === "device" && d === "confirm") {
    const code = c ?? "";
    return code.length >= 4 && code.length <= 16 && /^[A-Za-z0-9]+$/.test(code);
  }
  return false;
}

// ───────────────────────────── asking the servers ─────────────────────────────

/** Reads a response's body up to `max` bytes. */
async function readLimited(response: Response, max: number): Promise<Buffer> {
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let size = 0;
  while (size < max) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
    size += value.length;
  }
  await reader.cancel().catch(() => {});
  return Buffer.concat(chunks).subarray(0, max);
}

const phoneHeaders = (cookie: string): Record<string, string> => ({
  Cookie: cookie,
  ...APP_CLIENT_HEADERS,
  Accept: "application/json",
});

/** The answer as JSON; `signedOut` when the session isn't (any longer) signed in there; `error` when it couldn't be read. */
type Read = { kind: "ok"; value: unknown } | { kind: "signedOut" } | { kind: "error" };

async function getJson(url: string, cookie: string): Promise<Read> {
  try {
    // No `Origin` (as the phone asks), no redirect followed: a session never leaves the server it belongs to.
    const response = await fetch(url, {
      headers: phoneHeaders(cookie),
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.status === 401 || response.status === 403) return { kind: "signedOut" };
    if (response.status >= 400) return { kind: "error" };
    const text = (await readLimited(response, BODY_MAX)).toString("utf8");
    return { kind: "ok", value: JSON.parse(text) as unknown };
  } catch {
    return { kind: "error" };
  }
}

/** Drops cached logo entries no longer referenced by active workspaces and enforces an upper cap. */
export function pruneLogos(
  logos: ReadonlyMap<string, string | null>,
  referenced: ReadonlySet<string>,
  max: number = MAX_LOGOS,
): Map<string, string | null> {
  const kept = new Map<string, string | null>();
  for (const href of referenced) {
    if (kept.size >= max) break;
    if (logos.has(href)) kept.set(href, logos.get(href) ?? null);
  }
  return kept;
}

/** A workspace's logo from its own server, as a data URL, read once per address. */
async function logoData(
  server: string,
  path: string,
  cookie: string,
  logos: Map<string, string | null>,
  referenced?: Set<string>,
): Promise<string | null> {
  let base: URL;
  let url: URL;
  try {
    base = new URL(server);
    url = new URL(path, base);
  } catch {
    return null;
  }
  // Only from that server: a logo address never sends its cookies anywhere else.
  if (url.origin !== base.origin) return null;
  referenced?.add(url.href);
  const known = logos.get(url.href);
  if (known !== undefined) return known;
  const read = async (): Promise<string | null> => {
    try {
      const response = await fetch(url, {
        headers: { Cookie: cookie, ...APP_CLIENT_HEADERS },
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (response.status >= 400 || response.status < 200) return null;
      const kind = (response.headers.get("content-type") ?? "").split(";")[0]?.trim() ?? "";
      if (!kind.startsWith("image/") || kind.includes('"')) return null;
      const bytes = await readLimited(response, LOGO_MAX + 1);
      if (bytes.length > LOGO_MAX) return null;
      return `data:${kind};base64,${bytes.toString("base64")}`;
    } catch {
      return null;
    }
  };
  const logo = await read();
  logos.set(url.href, logo);
  return logo;
}

/** The server's answer as the windows read it. `accounts` is left out when the server names none. */
function compose(
  server: string,
  signedIn: boolean,
  orgs: Org[],
  accounts: Account[],
  here: boolean,
  hereAgents: boolean,
  offlineSince?: number,
): ServerWorkspaces {
  const answer: ServerWorkspaces = { server, signedIn, orgs, here, agentsHere: hereAgents };
  if (accounts.length > 0) answer.accounts = accounts;
  if (offlineSince !== undefined) answer.offlineSince = offlineSince;
  return answer;
}

/** One server: signed out (no session, or it refused it) lists nothing; null when it couldn't be reached. */
async function ask(
  server: string,
  cookie: string,
  logos: Map<string, string | null>,
  referenced: Set<string>,
): Promise<ServerWorkspaces | null> {
  const signedOut = compose(server, false, [], [], false, false);
  if (!cookie) return signedOut;
  const me = await getJson(`${server}/api/app/me`, cookie);
  if (me.kind === "signedOut") return signedOut;
  if (me.kind === "error") return null;
  // A server from before the unread counts has no `/me/unread`: its workspaces show without counts.
  const unreadRead = await getJson(`${server}/api/app/me/unread`, cookie);
  const counts = unreadRead.kind === "ok" ? parseUnread(unreadRead.value) : (new Map() as Counts);
  const orgs: Org[] = [];
  for (const o of parseMe(me.value)) {
    const [unread, waiting] = counts.get(o.id) ?? [0, 0];
    const logo = o.logo ? await logoData(server, o.logo, cookie, logos, referenced) : null;
    orgs.push({ id: o.id, name: o.name, logo, unread, waiting, pair: o.pair });
  }
  // A server from before several accounts has no `/device-accounts`: only the window's own account is known there.
  const listed = await getJson(`${server}/api/app/device-accounts`, cookie);
  const accounts: Account[] = (listed.kind === "ok" ? parseAccounts(listed.value) : []).map((a) => ({
    userId: a.userId,
    name: a.name,
    email: a.email,
    current: a.current,
    // The window's own account: its workspaces as read above, logos included. Another one's logos are its own
    // session's to read, so they show the workspace's mark.
    orgs: a.current
      ? orgs
      : a.orgs.map((o) => {
          const [unread, waiting] = a.counts.get(o.id) ?? [0, 0];
          return { id: o.id, name: o.name, logo: null, unread, waiting, pair: o.pair };
        }),
  }));
  return compose(server, true, orgs, accounts, false, false);
}

// ───────────────────────────── the loop ─────────────────────────────

interface State {
  list: ServerWorkspaces[];
  logos: Map<string, string | null>;
  checked: number | null;
  askedOnFocus: number | null;
  wake: (() => void) | null;
}

const state: State = { list: [], logos: new Map(), checked: null, askedOnFocus: null, wake: null };
let isHereProbe: (origin: string) => boolean = () => false;
let waitingForTunnel: (origin: string) => boolean = () => false;
let inFlight: Promise<void> | null = null;
let stopped = false;
let powerPaused = false;
let loopGen = 0;
let watchingServers = false;
let stopPowerWatch: (() => void) | null = null;

function getPowerMonitor(): NodeJS.EventEmitter | null {
  try {
    const pm = (api() as { powerMonitor?: Partial<NodeJS.EventEmitter> }).powerMonitor;
    return typeof pm?.on === "function" && typeof pm?.removeListener === "function"
      ? (pm as NodeJS.EventEmitter)
      : null;
  } catch {
    return null;
  }
}

/** Number of cached workspace logo entries currently retained in memory. */
export const logoCacheSize = (): number => state.logos.size;

/** The server here's check (`local-server`'s `isHere`), set once at start: this module never imports it. */
export function setIsHere(
  probe: (origin: string) => boolean,
  waiting: (origin: string) => boolean = () => false,
): void {
  isHereProbe = probe;
  waitingForTunnel = waiting;
}

/** The workspaces of every server, as last read (the site's own server included). */
export const list = (): ServerWorkspaces[] => state.list.map((s) => ({ ...s }));

/** The last list is older than `STALE_MS` (or there's none yet). */
export const stale = (now: number = Date.now()): boolean => state.checked === null || now - state.checked > STALE_MS;

/** No server read yet. */
export const neverRead = (): boolean => state.checked === null;

/** Asks every server again now (the loop does it). */
export function trigger(): void {
  if (!powerPaused) state.wake?.();
}

/** The window came to the front: the servers are asked again, at most every 15 seconds. */
export function onFocus(now: number = Date.now()): void {
  if (state.askedOnFocus !== null && now - state.askedOnFocus < FOCUS_GAP_MS) return;
  state.askedOnFocus = now;
  trigger();
}

/** Every server read now, and done when it has been (one read at a time). */
export function refreshNow(): Promise<void> {
  inFlight ??= refresh().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

/** The loop: every minute, or when woken; paused while the OS screen is locked or suspended. */
export function start(everyMs: number = EVERY_MS): void {
  stop();
  stopped = false;
  powerPaused = false;
  const gen = ++loopGen;
  if (!watchingServers) {
    watchingServers = true;
    onServersChanged(trigger);
  }
  const pm = getPowerMonitor();
  if (pm) {
    const onPause = () => {
      powerPaused = true;
      state.wake?.();
    };
    const onResume = () => {
      powerPaused = false;
      trigger();
    };
    pm.on("lock-screen", onPause);
    pm.on("suspend", onPause);
    pm.on("unlock-screen", onResume);
    pm.on("resume", onResume);
    stopPowerWatch = () => {
      pm.removeListener("lock-screen", onPause);
      pm.removeListener("suspend", onPause);
      pm.removeListener("unlock-screen", onResume);
      pm.removeListener("resume", onResume);
    };
  }
  void (async () => {
    try {
      while (!stopped && loopGen === gen) {
        if (powerPaused) {
          await new Promise<void>((resolve) => {
            state.wake = () => {
              state.wake = null;
              resolve();
            };
          });
          continue;
        }
        await refreshNow().catch(() => {});
        if (stopped || loopGen !== gen || powerPaused) continue;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(done, everyMs);
          timer.unref?.();
          function done() {
            clearTimeout(timer);
            state.wake = null;
            resolve();
          }
          state.wake = done;
        });
      }
    } finally {
      if (loopGen === gen) {
        stopPowerWatch?.();
        stopPowerWatch = null;
      }
    }
  })();
}

export function stop(): void {
  stopped = true;
  powerPaused = false;
  stopPowerWatch?.();
  stopPowerWatch = null;
  state.wake?.();
}

/**
 * The servers whose news their own window tells (its page, notifications included): every server some window shows
 * (docs/adr/doug-0156-desktop-multi-server-windows.md), and the page of the window in front.
 */
export function shownServers(openOrigins: readonly string[], page: string | null): Set<string> {
  const shown = new Set(openOrigins);
  if (page) {
    try {
      shown.add(new URL(page).origin);
    } catch {
      // Not an address: nothing more.
    }
  }
  return shown;
}

function sameOrgList(a: readonly Org[], b: readonly Org[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (!x || !y) return false;
    if (
      x.id !== y.id ||
      x.name !== y.name ||
      x.unread !== y.unread ||
      x.waiting !== y.waiting ||
      x.pair !== y.pair ||
      x.logo !== y.logo
    ) {
      return false;
    }
  }
  return true;
}

function sameAccounts(a: readonly Account[] | undefined, b: readonly Account[] | undefined): boolean {
  const listA = a ?? [];
  const listB = b ?? [];
  if (listA.length !== listB.length) return false;
  for (let i = 0; i < listA.length; i += 1) {
    const x = listA[i];
    const y = listB[i];
    if (!x || !y) return false;
    if (
      x.userId !== y.userId ||
      x.name !== y.name ||
      x.email !== y.email ||
      x.current !== y.current ||
      !sameOrgList(x.orgs, y.orgs)
    ) {
      return false;
    }
  }
  return true;
}

function sameWorkspaces(a: readonly ServerWorkspaces[], b: readonly ServerWorkspaces[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (!x || !y) return false;
    if (
      x.server !== y.server ||
      x.signedIn !== y.signedIn ||
      x.here !== y.here ||
      x.agentsHere !== y.agentsHere ||
      x.offlineSince !== y.offlineSince ||
      !sameOrgList(x.orgs, y.orgs) ||
      !sameAccounts(x.accounts, y.accounts)
    ) {
      return false;
    }
  }
  return true;
}

/** Every server of the list asked in parallel; new unread notifications on a server no window shows are told. */
async function refresh(): Promise<void> {
  const file = serversGet();
  const open = shownServers(hooks.openOrigins(), hooks.mainPageUrl());
  const logos = new Map(state.logos);
  const referenced = new Set<string>();
  const before = list();
  const queried = await Promise.all(
    file.servers.map(async (server): Promise<ServerWorkspaces | null> => {
      let url: URL;
      try {
        url = new URL(server);
      } catch {
        return null;
      }
      const cookie = await cookiesHeaderFor(url);
      const here = isHereProbe(server);
      const agentsPromise = agentsHere(server, here)
        ? servedHere(homeDir(), server).then((served) => !served)
        : Promise.resolve(false);
      const [agents, answer] = await Promise.all([
        agentsPromise,
        waitingForTunnel(server) ? null : ask(server, cookie, logos, referenced),
      ]);
      if (answer) return compose(server, answer.signedIn, answer.orgs, answer.accounts ?? [], here, agents);
      // Not reached (offline, an error): what it said last stays, marked since when.
      const old = before.find((s) => s.server === server);
      if (!old) return null;
      const oldLogos = new Set(old.orgs.map((o) => o.logo).filter((l): l is string => l !== null));
      if (oldLogos.size > 0) {
        for (const [href, data] of state.logos) {
          if (data !== null && oldLogos.has(data)) {
            try {
              if (new URL(href).origin === url.origin) referenced.add(href);
            } catch {
              // Ignore malformed cached URL.
            }
          }
        }
      }
      return { ...unreachable(old, Date.now()), here, agentsHere: agents };
    }),
  );
  const next = queried.filter((entry): entry is ServerWorkspaces => entry !== null);
  const changed = !sameWorkspaces(next, before);
  const told = news(before, next, open);
  const toldAccounts = accountNews(before, next);
  state.list = next;
  state.logos = pruneLogos(logos, referenced, MAX_LOGOS);
  state.checked = Date.now();
  for (const [server, org, count] of told) tell(server, org, count, null);
  for (const [server, account, org, count] of toldAccounts) tell(server, org, count, account);
  if (changed) emit(CHANGED_EVENT, null);
  hooks.islandTell(before, list());
}

/** `account`: the account it belongs to, when the window isn't on it (the address says which, `?as=`). */
function tell(server: string, org: Org, count: number, account: string | null): void {
  const here = isHereProbe(server);
  const words = noticeText(hooks.menuLabels(), server, here, org.name, count);
  if (!words) return;
  const query = account ? `?as=${account}` : "";
  try {
    hooks.workspaceNotice(words[0], words[1], new URL(`${server}/org/${org.id}/notifications${query}`).toString());
  } catch {
    // An address that doesn't parse tells nothing.
  }
}

// ───────────────────────────── asking as the window ─────────────────────────────

/** Who the main window is signed in as on `server` (the account's id); null when signed out there or it didn't answer. */
export async function windowUser(server: string): Promise<string | null> {
  if (waitingForTunnel(server)) return null;
  let url: URL;
  try {
    url = new URL(server);
  } catch {
    return null;
  }
  const cookie = await cookiesHeaderFor(url);
  if (!cookie) return null;
  const me = await getJson(`${server}/api/app/me`, cookie);
  if (me.kind !== "ok" || !isRecord(me.value) || !isRecord(me.value.user)) return null;
  return typeof me.value.user.id === "string" ? me.value.user.id : null;
}

/**
 * One request to `server` (a server of the app's list) with the main window's session for it, the way the phone app
 * asks. Rejects with `signed_out` when the window has no session there, `not allowed` for anything off the list.
 */
export async function withSession(
  server: string,
  method: string,
  path: string,
  body: string | null,
): Promise<SiteAnswer> {
  if (!serversGet().servers.includes(server)) throw "not a server of this app";
  if (waitingForTunnel(server)) throw "not_ready";
  if (!sitePathAllowed(method, path) || (body !== null && Buffer.byteLength(body) > SITE_BODY_MAX)) throw "not allowed";
  let url: URL;
  try {
    url = new URL(`${server}${path}`);
  } catch {
    throw "bad address";
  }
  const cookie = await cookiesHeaderFor(url);
  if (!cookie) throw "signed_out";
  const headers: Record<string, string> = phoneHeaders(cookie);
  if (body !== null) headers["Content-Type"] = "application/json";
  try {
    const response = await fetch(url, {
      method,
      headers,
      body: body ?? undefined,
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = (await readLimited(response, BODY_MAX)).toString("utf8");
    return { status: response.status, body: text };
  } catch (error) {
    throw error instanceof Error ? error.message : String(error);
  }
}

/** Uploads a single file (e.g. a cropped screen capture PNG) to a conversation with the server's session. */
export async function uploadArtifactWithSession(
  server: string,
  orgId: string,
  channelId: string,
  filename: string,
  contentType: string,
  bytes: Buffer,
): Promise<string | null> {
  if (!serversGet().servers.includes(server) || waitingForTunnel(server) || !goodId(orgId) || !goodId(channelId))
    return null;
  let url: URL;
  try {
    url = new URL(`${server}/api/app/organizations/${orgId}/artifacts/files`);
  } catch {
    return null;
  }
  const cookie = await cookiesHeaderFor(url);
  if (!cookie) return null;
  const form = new FormData();
  form.append("channelId", channelId);
  form.append("file", new Blob([new Uint8Array(bytes)], { type: contentType }), filename);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: phoneHeaders(cookie),
      body: form,
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status < 200 || response.status >= 300) return null;
    const text = (await readLimited(response, 64 * 1024)).toString("utf8");
    const parsed = JSON.parse(text) as { id?: unknown; artifact?: { id?: unknown } };
    const id =
      typeof parsed.id === "string" ? parsed.id : typeof parsed.artifact?.id === "string" ? parsed.artifact.id : null;
    return id && goodId(id) ? id : null;
  } catch {
    return null;
  }
}

/** Uploads a short voice clip to the server's dictation route and returns the transcribed text. */
export async function dictateVoiceWithSession(
  server: string,
  orgId: string,
  channelId: string,
  audioBytes: Buffer,
  contentType: string,
  durationMs: number,
  language?: string,
): Promise<{ text: string } | { error: string }> {
  if (!serversGet().servers.includes(server) || waitingForTunnel(server) || !goodId(orgId) || !goodId(channelId)) {
    return { error: "bad_target" };
  }
  let url: URL;
  try {
    url = new URL(`${server}/api/app/organizations/${orgId}/channels/${channelId}/voice/dictate`);
  } catch {
    return { error: "bad_address" };
  }
  const cookie = await cookiesHeaderFor(url);
  if (!cookie) return { error: "signed_out" };
  const ext =
    contentType.includes("mp4") || contentType.includes("m4a") ? "m4a" : contentType.includes("ogg") ? "ogg" : "webm";
  const form = new FormData();
  form.append(
    "file",
    new Blob([new Uint8Array(audioBytes)], { type: contentType || "audio/webm" }),
    `dictation.${ext}`,
  );
  form.append("durationMs", String(Math.max(200, Math.round(durationMs))));
  if (language) form.append("language", language.slice(0, 8));
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: phoneHeaders(cookie),
      body: form,
      redirect: "manual",
      signal: AbortSignal.timeout(20_000),
    });
    const text = (await readLimited(response, 64 * 1024)).toString("utf8");
    if (response.status < 200 || response.status >= 300) {
      return { error: `dictate_failed_${response.status}` };
    }
    const parsed = JSON.parse(text) as { text?: unknown };
    return { text: typeof parsed.text === "string" ? parsed.text.trim() : "" };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

// ───────────────────────────── the welcome window's way in ─────────────────────────────

let welcomeMode: "add" | "owner" | null = null;

/** How the welcome window opens next, taken once: `add` when the site's "Add a workspace" opened it. */
export function setWelcomeMode(mode: "add" | "owner" | null): void {
  welcomeMode = mode;
}

export function takeWelcomeMode(): "add" | "owner" | null {
  const mode = welcomeMode;
  welcomeMode = null;
  return mode;
}

/** For tests: forget everything read. */
export function resetWorkspaces(): void {
  stop();
  state.list = [];
  state.logos = new Map();
  state.checked = null;
  state.askedOnFocus = null;
  state.wake = null;
  inFlight = null;
  welcomeMode = null;
}
