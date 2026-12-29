/**
 * Starts the app for real on a display (a virtual one in CI: `xvfb-run -a bun apps/desktop/scripts/smoke-boot.ts`) and
 * checks what a person would see, through Chromium's own debugging port (nothing of the app is told it is tested):
 *
 *  - a first run (no server chosen) opens Welcome and makes the popover, both on `dougbot-desktop://app/index.html`
 *    with their own labels, and the app's pages are served by the scheme (security headers included);
 *  - with a server chosen, the main window loads it with the preload's six calls and nothing more, the cover (the app's
 *    page `cover.html`) sits over it until the site says it painted (`page_ready`), then goes, and the cover's calls are
 *    the cover's own;
 *  - the main process throws nothing uncaught and never stops answering.
 *
 *   bun apps/desktop/scripts/smoke-boot.ts [<the app's program>]
 *
 * Without an argument it runs the built app from `out/` with the Electron in `node_modules` (build first); with one it
 * runs that program (an unpacked build, an AppImage). `--no-sandbox` is passed because a CI container can't run the
 * Chromium sandbox. Exit 0 when every check holds.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

export interface Target {
  type: string;
  url: string;
  title: string;
  webSocketDebuggerUrl: string;
}

/** Pages of the app, as Chromium lists them. */
async function pages(port: number): Promise<Target[]> {
  try {
    const all = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as Target[];
    return all.filter((t) => t.type === "page");
  } catch {
    return [];
  }
}

interface CdpPending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface CdpConnection {
  socket: WebSocket;
  ready: Promise<void>;
  pending: Map<number, CdpPending>;
}

/**
 * Reuses one persistent CDP WebSocket per `webSocketDebuggerUrl` so polling loops don't open a new socket per eval.
 * Automatically reconnects once if a reused socket closes (e.g. across a page reload) and closes sockets on timeout or cleanup.
 */
export function createCdpClient(timeoutMs = 8000) {
  const pool = new Map<string, CdpConnection>();
  let nextId = 0;

  const drop = (url: string, conn: CdpConnection, reason?: Error) => {
    if (pool.get(url) === conn) pool.delete(url);
    for (const waiter of conn.pending.values()) {
      clearTimeout(waiter.timer);
      if (reason) waiter.reject(reason);
    }
    conn.pending.clear();
    try {
      conn.socket.close();
    } catch {
      // already closed
    }
  };

  const connect = (url: string): { conn: CdpConnection; reused: boolean } => {
    const existing = pool.get(url);
    if (
      existing &&
      (existing.socket.readyState === WebSocket.OPEN || existing.socket.readyState === WebSocket.CONNECTING)
    ) {
      return { conn: existing, reused: true };
    }
    if (existing) drop(url, existing, new Error("socket"));
    const socket = new WebSocket(url);
    const pending = new Map<number, CdpPending>();
    let openResolve!: () => void;
    let openReject!: (error: Error) => void;
    const ready = new Promise<void>((res, rej) => {
      openResolve = res;
      openReject = rej;
    });
    ready.catch(() => undefined);
    const conn: CdpConnection = { socket, ready, pending };
    pool.set(url, conn);
    let opened = false;
    socket.onopen = () => {
      opened = true;
      openResolve();
    };
    socket.onerror = () => {
      const err = new Error("socket");
      if (!opened) openReject(err);
      drop(url, conn, err);
    };
    socket.onclose = () => {
      const err = new Error("socket");
      if (!opened) openReject(err);
      drop(url, conn, err);
    };
    socket.onmessage = (message) => {
      let answer: {
        id?: number;
        result?: {
          result?: { value?: unknown };
          exceptionDetails?: { text?: string; exception?: { description?: string } };
        };
      };
      try {
        answer = JSON.parse(String(message.data)) as typeof answer;
      } catch {
        return;
      }
      if (typeof answer.id !== "number") return;
      const waiter = conn.pending.get(answer.id);
      if (!waiter) return;
      conn.pending.delete(answer.id);
      clearTimeout(waiter.timer);
      const failed = answer.result?.exceptionDetails;
      waiter.resolve(
        failed ? `(exception) ${failed.exception?.description ?? failed.text}` : answer.result?.result?.value,
      );
    };
    return { conn, reused: false };
  };

  const evaluateOnce = async (url: string, conn: CdpConnection, expression: string): Promise<unknown> => {
    await conn.ready;
    const id = ++nextId;
    return await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        conn.pending.delete(id);
        drop(url, conn, new Error("socket"));
        resolve("(timed out)");
      }, timeoutMs);
      conn.pending.set(id, { resolve, reject, timer });
      try {
        conn.socket.send(
          JSON.stringify({
            id,
            method: "Runtime.evaluate",
            params: { expression, awaitPromise: true, returnByValue: true },
          }),
        );
      } catch {
        conn.pending.delete(id);
        clearTimeout(timer);
        const err = new Error("socket");
        drop(url, conn, err);
        reject(err);
      }
    });
  };

  const evaluate = async (target: Pick<Target, "webSocketDebuggerUrl">, expression: string): Promise<unknown> => {
    const url = target.webSocketDebuggerUrl;
    const { conn, reused } = connect(url);
    try {
      return await evaluateOnce(url, conn, expression);
    } catch (error) {
      if (!reused) throw error;
      const fresh = connect(url);
      return await evaluateOnce(url, fresh.conn, expression);
    }
  };

  const closeAll = () => {
    for (const [url, conn] of [...pool]) drop(url, conn, new Error("socket"));
  };

  return { evaluate, closeAll };
}

function createReporter() {
  const lines: string[] = [];
  const failures: string[] = [];
  const log = (line: string) => lines.push(line);
  const check = (ok: boolean, what: string, detail?: unknown) => {
    if (!ok) failures.push(detail === undefined ? what : `${what}: ${JSON.stringify(detail)}`);
    lines.push(`${ok ? "ok  " : "FAIL"} ${what}`);
  };
  return { lines, failures, log, check };
}

async function waitFor<T>(
  check: (ok: boolean, what: string, detail?: unknown) => void,
  what: string,
  find: () => Promise<T | null | false>,
  ms = 20_000,
): Promise<T | null> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const found = await find();
    if (found) return found;
    await sleep(250);
  }
  check(false, `${what} (timed out)`);
  return null;
}

async function freePort(): Promise<number> {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const port = probe.port ?? 0;
  await probe.stop(true);
  return port;
}

interface Run {
  child: ChildProcess;
  port: number;
  log: () => string;
  home: string;
  stop: () => Promise<void>;
}

function configDir(home: string): string {
  if (process.platform === "darwin") return join(home, "Library", "Application Support", "app.dougbot.desktop");
  if (process.platform === "win32") return join(home, "AppData", "Roaming", "app.dougbot.desktop");
  return join(home, ".config", "app.dougbot.desktop");
}

function windowLogPath(home: string): string {
  if (process.platform === "darwin") return join(home, "Library", "Logs", "app.dougbot.desktop", "window.log");
  if (process.platform === "win32") return join(home, "AppData", "Local", "app.dougbot.desktop", "logs", "window.log");
  return join(home, ".local", "share", "app.dougbot.desktop", "logs", "window.log");
}

function readWindowLog(home: string): string {
  try {
    return readFileSync(windowLogPath(home), "utf8");
  } catch {
    return "";
  }
}

/** Starts the app with its own empty home. `servers`: what the server list holds. */
async function start(servers: string[] | null, program: string | undefined): Promise<Run> {
  const home = mkdtempSync(join(tmpdir(), "dougbot-smoke-"));
  const config = configDir(home);
  mkdirSync(config, { recursive: true });
  if (servers) writeFileSync(join(config, "servers.json"), JSON.stringify({ current: servers[0], servers }));
  // The build runs from its output folder, outside Applications: a Mac app there offers to move with a system dialog
  // that takes the focus from the pages checked here (move-to-applications.ts). This home has said "Not now".
  if (process.platform === "darwin") {
    writeFileSync(join(config, "move-to-applications.json"), JSON.stringify({ notNowAt: Date.now() }));
  }
  const port = await freePort();
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_CACHE_HOME: join(home, ".cache"),
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
  };
  delete env.ELECTRON_RUN_AS_NODE;
  const flags =
    process.platform === "linux"
      ? ["--no-sandbox", "--disable-gpu", `--remote-debugging-port=${port}`]
      : process.platform === "darwin"
        ? ["--use-mock-keychain", `--remote-debugging-port=${port}`]
        : [`--remote-debugging-port=${port}`];
  const command = program ?? join(root, "node_modules", ".bin", "electron");
  const args = program ? flags : [...flags, join(root, "out", "main", "start.js")];
  const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"], cwd: root });
  let output = "";
  const collect = (chunk: Buffer) => {
    output += chunk.toString();
  };
  child.stdout?.on("data", collect);
  child.stderr?.on("data", collect);
  return {
    child,
    port,
    home,
    log: () => output,
    stop: async () => {
      child.kill("SIGTERM");
      await Promise.race([new Promise((done) => child.once("exit", done)), sleep(5000)]);
      if (child.exitCode === null) child.kill("SIGKILL");
      rmSync(home, { recursive: true, force: true });
    },
  };
}

/** What the main process says when it breaks (Chromium's own `ERROR:` lines are not it). */
const crashed = (log: string) =>
  /Uncaught Exception|JavaScript error occurred in the main process|UnhandledPromiseRejection|uncaughtException|unhandledRejection|child-process-gone|App threw an error during load/.test(
    log,
  );

const APP_PAGE = "dougbot-desktop://app/index.html";
const COVER_PAGE = "dougbot-desktop://app/cover.html";

// ───────────────────────────── a first run ─────────────────────────────

async function runFirstRun(program: string | undefined) {
  const reporter = createReporter();
  const { check, log } = reporter;
  const cdp = createCdpClient(8000);
  const evaluate = (target: Target, expression: string) => cdp.evaluate(target, expression);
  log("first run: Welcome and the popover");
  const run = await start(null, program);
  try {
    const found = await waitFor(check, "Welcome and the popover are up", async () => {
      const list = await pages(run.port);
      return list.filter((p) => p.url === APP_PAGE).length >= 2 ? list : null;
    });
    if (found) {
      const appPages = found.filter((p) => p.url === APP_PAGE);
      const labeled: Array<{ page: Target; label: string }> = [];
      for (const page of appPages) {
        const label = String(await evaluate(page, "window.__dougbotElectron && window.__dougbotElectron.window"));
        labeled.push({ page, label });
      }
      const labels = labeled.map((item) => item.label);
      check(
        labels.sort().join() === "popover,welcome",
        "the pages are the popover and Welcome, each knowing its own label",
        labels,
      );
      const first = labeled.find((item) => item.label === "popover")?.page ?? appPages[0];
      if (first) {
        const body = await waitFor(check, "the page renders its React tree", async () => {
          const length = await evaluate(
            first,
            "document.getElementById('root') ? document.getElementById('root').innerHTML.length : 0",
          );
          return typeof length === "number" && length > 100 ? length : null;
        });
        check(body !== null, "the page rendered its React tree");
        const nativeChecks = (await evaluate(
          first,
          "Promise.all([window.__dougbotElectron.invoke('app_info'), window.__dougbotElectron.invoke('screen_access'), window.__dougbotElectron.invoke('accessibility_access'), window.__dougbotElectron.invoke('disk_access'), window.__dougbotElectron.invoke('notch_set', { on: true }).then(() => 'ok'), window.__dougbotElectron.invoke('notch_set', { on: false }).then(() => 'ok')])",
        )) as [
          { version?: string; os?: string; details?: string } | undefined,
          unknown,
          unknown,
          unknown,
          unknown,
          unknown,
        ];
        check(
          Array.isArray(nativeChecks) &&
            Boolean(nativeChecks[0]?.version && nativeChecks[0]?.os && nativeChecks[0]?.details) &&
            typeof nativeChecks[1] === "boolean" &&
            typeof nativeChecks[2] === "boolean" &&
            typeof nativeChecks[3] === "boolean" &&
            nativeChecks[4] === "ok" &&
            nativeChecks[5] === "ok",
          "app_info, native permissions and notch setup answer cleanly",
          nativeChecks,
        );
        const headers = await evaluate(
          first,
          "fetch('dougbot-desktop://app/index.html').then(r => ({ csp: r.headers.get('content-security-policy'), cache: r.headers.get('cache-control'), sniff: r.headers.get('x-content-type-options') }))",
        );
        const h = headers as { csp?: string; cache?: string; sniff?: string };
        check(
          Boolean(h.csp?.includes("script-src 'self'")) && h.cache === "no-store" && h.sniff === "nosniff",
          "the scheme's answers carry the strict CSP",
          h,
        );
        const other = await evaluate(
          first,
          "fetch('dougbot-desktop://evil/index.html').then(r => r.status, () => 'refused')",
        );
        check(other === "refused" || other === 403, "another host of the scheme is refused", other);
        const forbidden = await evaluate(
          first,
          "window.__dougbotElectron.invoke('shell_exec', {}).then(() => 'allowed', (e) => String(e && e.message || e))",
        );
        check(forbidden === "forbidden_command", "a command no window lists is refused by the preload", forbidden);
      }
    }
    await sleep(500);
    const firstLog = `${run.log()}\n${readWindowLog(run.home)}`;
    check(
      !crashed(firstLog),
      "nothing uncaught in the main process",
      firstLog
        .split("\n")
        .filter((l) => /Uncaught|Error|uncaughtException|unhandledRejection|child-process-gone/.test(l))
        .slice(0, 5),
    );
    check(
      run.child.exitCode === null,
      "the app is still running",
      run.child.exitCode === null ? undefined : { code: run.child.exitCode, log: run.log().slice(-1200) },
    );
  } catch (error) {
    check(false, "first run threw unexpectedly", error instanceof Error ? error.message : String(error));
  } finally {
    cdp.closeAll();
    if (reporter.failures.length > 0) {
      const logTail = run.log().slice(-2000);
      const wlogTail = readWindowLog(run.home).slice(-2000);
      if (logTail) log(`--- first run stderr/stdout ---\n${logTail}`);
      if (wlogTail) log(`--- first run window.log ---\n${wlogTail}`);
    }
    await run.stop();
  }
  return reporter;
}

// ───────────────────────────── a server chosen ─────────────────────────────

async function runServerChosen(program: string | undefined) {
  const reporter = createReporter();
  const { check, log } = reporter;
  const cdp = createCdpClient(8000);
  const evaluate = (target: Target, expression: string) => cdp.evaluate(target, expression);
  log("a server chosen: the main window, its cover and its six calls");
  const site = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/api/instance") return Response.json({ name: "smoke" });
      return new Response(
        '<!doctype html><html><head><title>DougBot · Smoke</title></head><body style="background:#123"><h1 id="h" data-tauri-drag-region>site</h1></body></html>',
        { headers: { "content-type": "text/html" } },
      );
    },
  });
  const origin = `http://127.0.0.1:${site.port}`;
  const run = await start([origin], program);
  try {
    const main = await waitFor(check, "the main window loads the server", async () => {
      const list = await pages(run.port);
      return list.find((p) => p.url.startsWith(origin)) ?? null;
    });
    if (main) {
      const cover = await waitFor(
        check,
        "the cover is over it",
        async () => (await pages(run.port)).find((p) => p.url === COVER_PAGE) ?? null,
      );
      await waitFor(check, "the server's page is loaded", async () =>
        (await evaluate(main, "document.readyState === 'complete' && Boolean(document.getElementById('h'))")) === true
          ? true
          : null,
      );
      const facts = (await evaluate(
        main,
        "({ desktop: window.__agentesDesktop && { platform: window.__agentesDesktop.platform, engine: window.__agentesDesktop.engine, workspaces: window.__agentesDesktop.workspaces }, tauri: typeof window.__TAURI_INTERNALS__, node: typeof require + typeof process + typeof Buffer, region: getComputedStyle(document.getElementById('h')).getPropertyValue('-webkit-app-region') })",
      )) as { desktop?: { engine?: string; workspaces?: boolean }; tauri?: string; node?: string; region?: string };
      if (typeof facts !== "object" || facts === null) check(false, "the page answers", facts);
      check(
        facts.desktop?.engine === "electron" && facts.desktop?.workspaces === true,
        "the page knows the app",
        facts.desktop,
      );
      check(facts.tauri === "object", "and has its six calls under the name the site uses", facts.tauri);
      check(facts.node === "undefinedundefinedundefined", "and nothing of Node", facts.node);
      check(facts.region === "drag", "an older server's drag regions drag", facts.region);
      const refused = await evaluate(
        main,
        "window.__TAURI_INTERNALS__.invoke('quit_app').then(() => 'allowed', (e) => String(e && e.message || e))",
      );
      check(refused === "forbidden_command", "any other call is refused before it leaves the page", refused);
      const files = await evaluate(
        main,
        "window.__TAURI_INTERNALS__.invoke('this_mac', { request: { kind: 'files' } }).then(() => 'allowed', (e) => String(e))",
      );
      check(files === "not_here", "this_mac answers (the folder is the server here's alone)", files);
      const badge = await evaluate(
        main,
        "window.__TAURI_INTERNALS__.invoke('this_mac', { request: { kind: 'badge', waiting: 2, unread: 1 } }).then(() => 'ok', (e) => String(e))",
      );
      check(badge === "ok", "this_mac takes a badge", badge);
      if (cover) {
        const coverCalls = await evaluate(
          cover,
          "Promise.all([window.__dougbotCover.invoke('cover_server'), window.__dougbotCover.invoke('quit_app').then(() => 'allowed', (e) => String(e && e.message || e))])",
        );
        check(
          JSON.stringify(coverCalls) === JSON.stringify([origin, "forbidden_command"]),
          "the cover asks its own commands and no other",
          coverCalls,
        );
        const stageReady = await waitFor(
          check,
          "the cover renders its Doug SVG stage",
          async () => {
            const state = (await evaluate(
              cover,
              "({ images: document.querySelectorAll('.cover__doug image').length, stage: getComputedStyle(document.querySelector('.cover')).getPropertyValue('--l-stage').trim() })",
            )) as { images?: number; stage?: string };
            return typeof state?.images === "number" && state.images >= 3 && state.stage === "1.000" ? state : null;
          },
          5000,
        );
        check(stageReady !== null, "the cover renders the Doug stage opaque before page_ready", stageReady);
      }
      await evaluate(
        main,
        "window.__TAURI_INTERNALS__.invoke('page_ready', { theme: 'dark' }).then(() => 'ok', (e) => String(e))",
      );
      const gone = await waitFor(
        check,
        "the cover goes once the site painted",
        async () => ((await pages(run.port)).some((p) => p.url === COVER_PAGE) ? null : true),
        10_000,
      );
      check(gone === true, "the cover is closed after it faded");
      // Reload cycle: the cover re-attaches cleanly and closes a second time without leaving a broken view behind.
      await evaluate(main, "location.reload(); 1");
      const returned = await waitFor(
        check,
        "the cover returns on reload",
        async () => (await pages(run.port)).find((p) => p.url === COVER_PAGE) ?? null,
        10_000,
      );
      check(returned !== null, "the cover returns on reload");
      const reloadedMain =
        (await waitFor(check, "the reloaded main page is available", async () => {
          const list = await pages(run.port);
          const candidate = list.find((p) => p.url.startsWith(origin));
          if (!candidate) return null;
          return (await evaluate(
            candidate,
            "document.readyState === 'complete' && Boolean(document.getElementById('h'))",
          )) === true
            ? candidate
            : null;
        })) ?? main;
      await evaluate(
        reloadedMain,
        "window.__TAURI_INTERNALS__.invoke('page_ready', { theme: 'dark' }).then(() => 'ok', (e) => String(e))",
      );
      const goneAgain = await waitFor(
        check,
        "the cover closes again after reload",
        async () => ((await pages(run.port)).some((p) => p.url === COVER_PAGE) ? null : true),
        10_000,
      );
      check(goneAgain === true, "the cover closes cleanly a second time");
      // Where a link goes: out of the window for the sign-in and for the files it must never open.
      await evaluate(reloadedMain, "location.href = 'file:///etc/passwd'; 1");
      await sleep(800);
      check(
        (await pages(run.port)).some((p) => p.url.startsWith(origin)),
        "a page can't send the window to a file",
      );
      const hasPopover = await waitFor(
        check,
        "the popover was made (hidden) for the bridge",
        async () => ((await pages(run.port)).some((p) => p.url === APP_PAGE) ? true : null),
        8_000,
      );
      check(hasPopover === true, "the popover was made (hidden) for the bridge");
    }
    const serverLog = `${run.log()}\n${readWindowLog(run.home)}`;
    check(
      !crashed(serverLog),
      "nothing uncaught in the main process",
      serverLog
        .split("\n")
        .filter((l) => /Uncaught|Error|uncaughtException|unhandledRejection|child-process-gone/.test(l))
        .slice(0, 5),
    );
    check(
      run.child.exitCode === null,
      "the app is still running",
      run.child.exitCode === null ? undefined : { code: run.child.exitCode, log: run.log().slice(-1200) },
    );
  } catch (error) {
    check(false, "server run threw unexpectedly", error instanceof Error ? error.message : String(error));
  } finally {
    cdp.closeAll();
    if (reporter.failures.length > 0) {
      const logTail = run.log().slice(-2000);
      const wlogTail = readWindowLog(run.home).slice(-2000);
      if (logTail) log(`--- server chosen stderr/stdout ---\n${logTail}`);
      if (wlogTail) log(`--- server chosen window.log ---\n${wlogTail}`);
    }
    await run.stop();
    await site.stop(true);
  }
  return reporter;
}

if (import.meta.main) {
  const program = process.argv[2] ? resolve(process.argv[2]) : undefined;
  const [firstRun, serverRun] = await Promise.all([runFirstRun(program), runServerChosen(program)]);
  for (const line of [...firstRun.lines, ...serverRun.lines]) console.log(line);
  const failures = [...firstRun.failures, ...serverRun.failures];
  console.log(
    failures.length === 0 ? "\nsmoke boot: all checks hold" : `\nsmoke boot FAILED:\n- ${failures.join("\n- ")}`,
  );
  process.exit(failures.length === 0 ? 0 : 1);
}
