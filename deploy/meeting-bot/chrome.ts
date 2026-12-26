import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACCOUNT_CHROME_FLAGS, keepAccount, lendAccount } from "./account";
import { PULSE_ENV } from "./audio";
import { MEDIA_PRELOAD } from "./media-preload";

/**
 * Chromium launcher & CDP client for `meeting-bot` (docs/adr/doug-0126-meeting-bot.md).
 *
 * Security & policy invariants:
 * - Explicit own flag list that NEVER includes `AutomationControlled` (zero disguise).
 * - Forces WebRTC non-proxied UDP disabled in both flags and Chrome `Preferences`.
 * - Optionally attaches the static 1 FPS DougBot logo `.y4m` virtual camera file.
 * - Handles COOP/COEP renderer swaps (Microsoft Teams v2) by re-attaching CDP automatically.
 * - Strictly enforces per-platform allowed navigation hosts (no `file:`, `data:`, `chrome:`, popups, or downloads).
 */

export const FORBIDDEN_CHROME_FLAGS = ["AutomationControlled"] as const;

export const ALLOWED_PLATFORM_HOSTS: Record<"google_meet" | "microsoft_teams" | "fixture", RegExp[]> = {
  google_meet: [/^meet\.google\.com$/i, /^accounts\.google\.com$/i],
  microsoft_teams: [
    /^teams\.live\.com$/i,
    /^teams\.microsoft\.com$/i,
    /^login\.microsoftonline\.com$/i,
    /^login\.live\.com$/i,
  ],
  fixture: [/^127\.0\.0\.1$/i, /^localhost$/i],
};

/**
 * Google auth/consent bounce hosts that Meet can transiently pass through when signing in or checking cookies before
 * returning to `meet.google.com`. Given a bounded grace window instead of an immediate `platform_changed` failure.
 */
const TRANSIENT_GOOGLE_AUTH_HOSTS = [
  /^consent\.google\.com$/i,
  /^gds\.google\.com$/i,
  /^accounts\.youtube\.com$/i,
  /^myaccount\.google\.com$/i,
  /^ogs\.google\.com$/i,
];

export function isTransientGoogleAuthUrl(rawUrl: string): boolean {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return false;
  }
  return u.protocol === "https:" && TRANSIENT_GOOGLE_AUTH_HOSTS.some((re) => re.test(u.hostname));
}

/** Chrome/browser internal network error pages (DNS/TLS/proxy glitches): network failures, never `platform_changed`. */
export function isBrowserErrorUrl(rawUrl: string): boolean {
  return /^chrome-error:\/\//i.test(rawUrl) || /^about:neterror/i.test(rawUrl);
}

/** Host-only diagnostic label (never path, query, meeting code, passcode, or names) safe for structured logs. */
export function safeHostOf(rawUrl: string): string | undefined {
  if (!rawUrl) return undefined;
  if (isBrowserErrorUrl(rawUrl)) return "chrome-error";
  if (rawUrl === "about:blank") return "about:blank";
  try {
    const u = new URL(rawUrl);
    return u.protocol === "https:" || u.protocol === "http:" ? u.hostname.toLowerCase() : u.protocol.replace(/:$/, "");
  } catch {
    return undefined;
  }
}

export function isAllowedNavigationUrl(
  platform: "google_meet" | "microsoft_teams" | "fixture",
  rawUrl: string,
): boolean {
  if (rawUrl === "about:blank") return true;
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return false;
  }
  const expectedProto = platform === "fixture" ? ["http:", "https:"] : ["https:"];
  if (!expectedProto.includes(u.protocol)) return false;
  return ALLOWED_PLATFORM_HOSTS[platform].some((re) => re.test(u.hostname));
}

/**
 * The language the platforms' pages are read in. Chrome ignored `--lang=pt-BR` in the container (no such system locale)
 * and Meet came in English anyway; asking for it makes the labels the drivers match the same on every server.
 */
export const MEETING_PAGE_LANG = "en-US";

export function buildMeetingChromeFlags(opts: {
  userDataDir: string;
  debugPort: number;
  proxyUrl: string;
  logoY4mPath?: string | null;
  silenceWavPath?: string | null;
  interactive?: boolean;
  lang?: string;
  /** Test-only for local loopback RTCPeerConnection fixture without TURN. Never true in production. */
  allowLocalUdpForTest?: boolean;
}): string[] {
  const flags = [
    `--user-data-dir=${opts.userDataDir}`,
    `--remote-debugging-port=${opts.debugPort}`,
    `--proxy-server=${opts.proxyUrl}`,
    "--proxy-bypass-list=<-loopback>",
    ...(opts.allowLocalUdpForTest ? [] : ["--force-webrtc-ip-handling-policy=disable_non_proxied_udp"]),
    "--no-sandbox",
    ...ACCOUNT_CHROME_FLAGS,
    "--disable-dev-shm-usage",
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
    ...(opts.silenceWavPath ? [`--use-file-for-fake-audio-capture=${opts.silenceWavPath}`] : []),
    ...(opts.logoY4mPath ? [`--use-file-for-fake-video-capture=${opts.logoY4mPath}`] : []),
    "--autoplay-policy=no-user-gesture-required",
    "--disable-notifications",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    `--lang=${opts.lang ?? MEETING_PAGE_LANG}`,
    "--window-size=1280,720",
    "about:blank",
  ];

  for (const flag of flags) {
    for (const forbidden of FORBIDDEN_CHROME_FLAGS) {
      if (flag.includes(forbidden)) {
        throw new Error(`Forbidden stealth flag in meeting-bot: ${flag}`);
      }
    }
  }
  return flags;
}

/** Longer than any page script the drivers run. */
const CDP_TIMEOUT_MS = 30_000;

export class CdpClient {
  private ws: WebSocket;
  private id = 0;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private listeners = new Map<string, Set<(params: unknown) => void>>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        result?: unknown;
        error?: { message?: string };
        method?: string;
        params?: unknown;
      };
      if (msg.id !== undefined) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message ?? "CDP error"));
        else p.resolve(msg.result);
      } else if (msg.method) {
        for (const fn of this.listeners.get(msg.method) ?? []) fn(msg.params);
      }
    });
    // A page or a Chrome that goes away never answers: what was waiting on it fails now, or the bot stays busy for good.
    ws.addEventListener("close", () => this.fail());
  }

  private fail() {
    for (const p of this.pending.values()) p.reject(new Error("CDP closed"));
    this.pending.clear();
  }

  static async connect(wsUrl: string): Promise<CdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("CDP websocket error")), { once: true });
    });
    return new CdpClient(ws);
  }

  send<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = ++this.id;
    return new Promise<T>((resolve, reject) => {
      if (this.ws.readyState !== WebSocket.OPEN) return reject(new Error("CDP closed"));
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, CDP_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v as T);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(method: string, fn: (params: unknown) => void) {
    let set = this.listeners.get(method);
    if (!set) {
      set = new Set();
      this.listeners.set(method, set);
    }
    set.add(fn);
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const res = await this.send<{ result?: { value?: T }; exceptionDetails?: { text?: string } }>("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Page eval error: ${res.exceptionDetails.text ?? "exception"}`);
    }
    return res.result?.value as T;
  }

  close() {
    try {
      this.ws.close();
    } catch {}
    this.fail();
  }
}

async function childPidsOf(pid: number): Promise<number[]> {
  let tids: string[];
  try {
    tids = await readdir(`/proc/${pid}/task`);
  } catch {
    return [];
  }
  const texts = await Promise.all(
    tids.map((tid) => readFile(`/proc/${pid}/task/${tid}/children`, "utf8").catch(() => "")),
  );
  const out: number[] = [];
  for (const text of texts) {
    if (!text) continue;
    for (const tok of text.trim().split(/\s+/)) {
      const n = Number(tok);
      if (n > 0) out.push(n);
    }
  }
  return out;
}

export async function getProcessTreePssMb(rootPid: number): Promise<number> {
  const seen = new Set<number>([rootPid]);
  let frontier = [rootPid];
  while (frontier.length > 0) {
    const nested = await Promise.all(frontier.map(childPidsOf));
    const next: number[] = [];
    for (const children of nested) {
      for (const c of children) {
        if (!seen.has(c)) {
          seen.add(c);
          next.push(c);
        }
      }
    }
    frontier = next;
  }
  const pssKbList = await Promise.all(
    [...seen].map(async (p) => {
      try {
        const smaps = await readFile(`/proc/${p}/smaps_rollup`, "utf8");
        const m = /^Pss:\s+(\d+)\s+kB/m.exec(smaps);
        return m?.[1] ? Number(m[1]) : 0;
      } catch {
        return 0;
      }
    }),
  );
  let totalPssKb = 0;
  for (const kb of pssKbList) totalPssKb += kb;
  return Math.round((totalPssKb / 1024) * 10) / 10;
}

/** How long Chrome gets to write its cookies and go before it is ended. */
const CLOSE_MS = 5000;

export interface BrowserHandle {
  /** Whether it opened with the bot's own Google account. */
  signedIn?: boolean;
  eval<T = unknown>(expression: string): Promise<T>;
  callOnPage<T>(fnSource: string, args: unknown[]): Promise<T>;
  navigate(url: string): Promise<void>;
  reload(): Promise<void>;
  pssMb(): Promise<number>;
  close(): Promise<void>;
}

async function waitForXvfb(displayNum: number, xvfb: Bun.Subprocess, timeoutMs = 5_000): Promise<void> {
  const socketPath = `/tmp/.X11-unix/X${displayNum}`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (xvfb.exitCode !== null || xvfb.signalCode !== null) {
      throw new Error(`Xvfb :${displayNum} exited before becoming ready`);
    }
    if (existsSync(socketPath)) return;
    await Bun.sleep(50);
  }
  throw new Error(`Timed out waiting for Xvfb :${displayNum}`);
}

async function waitForPageWs(port: number, chrome?: Bun.Subprocess, timeoutMs = 15_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (chrome && (chrome.exitCode !== null || chrome.signalCode !== null)) {
      throw new Error("Chrome exited before DevTools became ready");
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const targets = (await res.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
        const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
        if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
      }
    } catch {}
    await Bun.sleep(150);
  }
  throw new Error("Timed out waiting for Chrome DevTools");
}

export async function launchMeetingBrowser(opts: {
  chromeBin?: string;
  proxyUrl: string;
  proxyUser: string;
  proxyPass: string;
  displayNum: number;
  debugPort: number;
  pulseSink?: string;
  logoY4mPath?: string | null;
  silenceWavPath?: string | null;
  interactive?: boolean;
  preloadScript?: string;
  /** The bot's Google sign-in, for a Meet call. A file that isn't there or has expired leaves the bot a guest. */
  accountFile?: string;
  allowLocalUdpForTest?: boolean;
  /** Test-only: the page to answer a URL with, so a fixture runs at the platform's own address. Never in production. */
  fixturePages?: (url: string) => string | null;
}): Promise<BrowserHandle> {
  const userDataDir = mkdtempSync(join(tmpdir(), "dougbot-meeting-"));
  const defaultProfile = join(userDataDir, "Default");
  mkdirSync(defaultProfile, { recursive: true });
  writeFileSync(
    join(defaultProfile, "Preferences"),
    JSON.stringify({
      ...(opts.allowLocalUdpForTest
        ? {}
        : {
            webrtc: {
              ip_handling_policy: "disable_non_proxied_udp",
              multiple_routes_enabled: false,
              nonproxied_udp_enabled: false,
            },
          }),
      intl: { accept_languages: `${MEETING_PAGE_LANG},en`, selected_languages: `${MEETING_PAGE_LANG},en` },
      download: { prompt_for_download: false, directory_upgrade: false },
      protocol_handler: { excluded_schemes: { msteams: true, ms_teams: true } },
    }),
  );

  const signedIn = opts.accountFile ? lendAccount(userDataDir, opts.accountFile) : false;

  const xvfb = Bun.spawn(["Xvfb", `:${opts.displayNum}`, "-screen", "0", "1280x720x24", "-nolisten", "tcp"], {
    stdout: "ignore",
    stderr: "ignore",
  });
  try {
    // Wait for the X11 UNIX socket instead of a blind sleep so Chrome never starts before Xvfb under heavy CPU load.
    await waitForXvfb(opts.displayNum, xvfb);
  } catch (err) {
    try {
      xvfb.kill();
    } catch {}
    rmSync(userDataDir, { recursive: true, force: true });
    throw err;
  }

  const chromeBin = opts.chromeBin || process.env.CHROME_BIN || "google-chrome";
  const flags = buildMeetingChromeFlags({
    userDataDir,
    debugPort: opts.debugPort,
    proxyUrl: opts.proxyUrl,
    logoY4mPath: opts.logoY4mPath,
    silenceWavPath: opts.silenceWavPath,
    interactive: opts.interactive,
    allowLocalUdpForTest: opts.allowLocalUdpForTest,
  });

  const chrome = Bun.spawn([chromeBin, ...flags], {
    env: {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: userDataDir,
      DISPLAY: `:${opts.displayNum}`,
      LANG: "C.UTF-8",
      XDG_CONFIG_HOME: join(userDataDir, "config"),
      XDG_CACHE_HOME: join(userDataDir, "cache"),
      ...(opts.pulseSink ? { ...PULSE_ENV, PULSE_SINK: opts.pulseSink } : {}),
    },
    stdout: "ignore",
    stderr: "ignore",
  });

  let cdp: CdpClient | null = null;
  let context: string | undefined;
  let closed = false;
  const preloadScript = [opts.interactive ? MEDIA_PRELOAD : "", opts.preloadScript].filter(Boolean).join("\n");
  const attach = async () => {
    if (closed) throw new Error("CDP closed");
    cdp?.close();
    const wsUrl = await waitForPageWs(opts.debugPort, chrome);
    const client = await CdpClient.connect(wsUrl);
    await client.send("Page.enable");
    const { frameTree } = await client.send<{ frameTree: { frame: { id: string } } }>("Page.getFrameTree");
    context = undefined;
    client.on("Runtime.executionContextCreated", (raw) => {
      const { context: created } = raw as {
        context: { uniqueId: string; auxData?: { isDefault: boolean; frameId: string } };
      };
      if (created.auxData?.isDefault && created.auxData.frameId === frameTree.frame.id) context = created.uniqueId;
    });
    client.on("Runtime.executionContextsCleared", () => {
      context = undefined;
    });
    await client.send("Runtime.enable");
    await client.send("Page.setDownloadBehavior", { behavior: "deny" }).catch(() => {});
    // Register Fetch handlers BEFORE enabling interception so re-attach never drops paused requests.
    // A request the page gave up on meanwhile has no answer to take: nothing to do about it, and nothing to crash for.
    const answer = (method: string, params: Record<string, unknown>) =>
      void client.send(method, params).catch(() => {});
    client.on("Fetch.authRequired", (params) => {
      const p = params as { requestId: string; authChallenge?: { source?: string } };
      if (p.authChallenge?.source === "Proxy") {
        answer("Fetch.continueWithAuth", {
          requestId: p.requestId,
          authChallengeResponse: { response: "ProvideCredentials", username: opts.proxyUser, password: opts.proxyPass },
        });
      } else {
        answer("Fetch.continueWithAuth", {
          requestId: p.requestId,
          authChallengeResponse: { response: "CancelAuth" },
        });
      }
    });
    client.on("Fetch.requestPaused", (params) => {
      const p = params as { requestId: string; request: { url: string } };
      if (opts.fixturePages) {
        const page = opts.fixturePages(p.request.url);
        answer("Fetch.fulfillRequest", {
          requestId: p.requestId,
          responseCode: page === null ? 404 : 200,
          responseHeaders: [{ name: "content-type", value: "text/html; charset=utf-8" }],
          body: Buffer.from(page ?? "").toString("base64"),
        });
        return;
      }
      answer("Fetch.continueRequest", { requestId: p.requestId });
    });
    await client.send(
      "Fetch.enable",
      opts.fixturePages
        ? { handleAuthRequests: true }
        : { handleAuthRequests: true, patterns: [{ resourceType: "Document" }] },
    );
    if (preloadScript) {
      await client.send("Page.addScriptToEvaluateOnNewDocument", { source: preloadScript, runImmediately: true });
    }
    cdp = client;
    return client;
  };

  try {
    await attach();
  } catch (err) {
    closed = true;
    cdp?.close();
    try {
      chrome.kill();
    } catch {}
    try {
      xvfb.kill();
    } catch {}
    rmSync(userDataDir, { recursive: true, force: true });
    throw err;
  }

  return {
    signedIn,
    async eval<T = unknown>(expression: string): Promise<T> {
      try {
        return await cdp!.eval<T>(expression);
      } catch (err) {
        if (!closed && (String(err).includes("Not attached") || String(err).includes("closed"))) {
          await attach();
          return await cdp!.eval<T>(expression);
        }
        throw err;
      }
    },
    async callOnPage<T>(fnSource: string, args: unknown[]): Promise<T> {
      // A context id can be reused after a renderer swap. A uniqueContextId cannot.
      const pinned = context;
      if (!pinned) throw new Error("No page context");
      const reply = await cdp!.send<{ result: { value: T }; exceptionDetails?: unknown }>("Runtime.callFunctionOn", {
        uniqueContextId: pinned,
        functionDeclaration: fnSource,
        arguments: args.map((value) => ({ value })),
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
      });
      if (reply.exceptionDetails || pinned !== context) throw new Error("Page call failed or document changed");
      return reply.result.value;
    },
    async navigate(url: string) {
      await cdp!.send("Page.navigate", { url });
    },
    async reload() {
      await cdp!.send("Page.reload", { ignoreCache: true });
    },
    async pssMb() {
      return getProcessTreePssMb(chrome.pid);
    },
    async close() {
      if (closed) return;
      closed = true;
      // Asked to close, Chrome writes its cookies down first. Told to end, it doesn't.
      if (signedIn) {
        await Promise.race([cdp?.send("Browser.close").catch(() => {}), Bun.sleep(CLOSE_MS)]);
        await Promise.race([chrome.exited, Bun.sleep(CLOSE_MS)]);
      }
      cdp?.close();
      try {
        chrome.kill();
        await Promise.race([chrome.exited, Bun.sleep(CLOSE_MS)]);
        if (chrome.exitCode === null && chrome.signalCode === null) chrome.kill("SIGKILL");
      } catch {}
      try {
        xvfb.kill();
        await Promise.race([xvfb.exited, Bun.sleep(1_000)]);
        if (xvfb.exitCode === null && xvfb.signalCode === null) xvfb.kill("SIGKILL");
      } catch {}
      if (signedIn) {
        try {
          keepAccount(userDataDir, opts.accountFile);
        } catch (error) {
          console.error(
            `meeting-bot: the account's sign-in wasn't kept (${(error as { code?: string }).code ?? "error"})`,
          );
        }
      }
      await Bun.sleep(250);
      rmSync(userDataDir, { recursive: true, force: true });
    },
  };
}
