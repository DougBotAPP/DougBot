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
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const program = process.argv[2];

const failures: string[] = [];
const check = (ok: boolean, what: string, detail?: unknown) => {
  if (!ok) failures.push(detail === undefined ? what : `${what}: ${JSON.stringify(detail)}`);
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
};

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

interface Target {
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

async function waitFor<T>(what: string, find: () => Promise<T | null | false>, ms = 20_000): Promise<T | null> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const found = await find();
    if (found) return found;
    await sleep(250);
  }
  check(false, `${what} (timed out)`);
  return null;
}

/** Evaluates an expression in a page and returns its value. */
async function evaluate(target: Target, expression: string): Promise<unknown> {
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise<void>((open, fail) => {
    socket.onopen = () => open();
    socket.onerror = () => fail(new Error("socket"));
  });
  return await new Promise<unknown>((done) => {
    const timer = setTimeout(() => done("(timed out)"), 8000);
    socket.onmessage = (message) => {
      const answer = JSON.parse(String(message.data)) as {
        id: number;
        result?: {
          result?: { value?: unknown };
          exceptionDetails?: { text?: string; exception?: { description?: string } };
        };
      };
      if (answer.id !== 1) return;
      clearTimeout(timer);
      socket.close();
      const failed = answer.result?.exceptionDetails;
      done(failed ? `(exception) ${failed.exception?.description ?? failed.text}` : answer.result?.result?.value);
    };
    socket.send(
      JSON.stringify({
        id: 1,
        method: "Runtime.evaluate",
        params: { expression, awaitPromise: true, returnByValue: true },
      }),
    );
  });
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

/** Starts the app with its own empty home. `servers`: what the server list holds. */
async function start(servers: string[] | null): Promise<Run> {
  const home = mkdtempSync(join(tmpdir(), "dougbot-smoke-"));
  const config = join(home, ".config", "app.dougbot.desktop");
  mkdirSync(config, { recursive: true });
  if (servers) writeFileSync(join(config, "servers.json"), JSON.stringify({ current: servers[0], servers }));
  const port = await freePort();
  const env = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_CACHE_HOME: join(home, ".cache"),
    APPDATA: join(home, "AppData"),
  };
  const flags = ["--no-sandbox", "--disable-gpu", `--remote-debugging-port=${port}`];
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
  /Uncaught Exception|JavaScript error occurred in the main process|UnhandledPromiseRejection|App threw an error during load/.test(
    log,
  );

const APP_PAGE = "dougbot-desktop://app/index.html";
const COVER_PAGE = "dougbot-desktop://app/cover.html";

// ───────────────────────────── a first run ─────────────────────────────

console.log("first run: Welcome and the popover");
{
  const run = await start(null);
  try {
    const found = await waitFor("Welcome and the popover are up", async () => {
      const list = await pages(run.port);
      return list.filter((p) => p.url === APP_PAGE).length >= 2 ? list : null;
    });
    if (found) {
      const labels: string[] = [];
      for (const page of found.filter((p) => p.url === APP_PAGE)) {
        labels.push(String(await evaluate(page, "window.__dougbotElectron && window.__dougbotElectron.window")));
      }
      check(
        labels.sort().join() === "popover,welcome",
        "the pages are the popover and Welcome, each knowing its own label",
        labels,
      );
      const first = found.find((p) => p.url === APP_PAGE);
      if (first) {
        const body = await waitFor("the page renders its React tree", async () => {
          const length = await evaluate(
            first,
            "document.getElementById('root') ? document.getElementById('root').innerHTML.length : 0",
          );
          return typeof length === "number" && length > 100 ? length : null;
        });
        check(body !== null, "the page rendered its React tree");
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
    check(
      !crashed(run.log()),
      "nothing uncaught in the main process",
      run
        .log()
        .split("\n")
        .filter((l) => /Uncaught|Error/.test(l))
        .slice(0, 3),
    );
    check(
      run.child.exitCode === null,
      "the app is still running",
      run.child.exitCode === null ? undefined : { code: run.child.exitCode, log: run.log().slice(-1200) },
    );
  } finally {
    await run.stop();
  }
}

// ───────────────────────────── a server chosen ─────────────────────────────

console.log("a server chosen: the main window, its cover and its six calls");
{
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
  const run = await start([origin]);
  try {
    const main = await waitFor("the main window loads the server", async () => {
      const list = await pages(run.port);
      return list.find((p) => p.url.startsWith(origin)) ?? null;
    });
    if (main) {
      const cover = await waitFor(
        "the cover is over it",
        async () => (await pages(run.port)).find((p) => p.url === COVER_PAGE) ?? null,
      );
      await waitFor("the server's page is loaded", async () =>
        (await evaluate(main, "document.readyState")) === "complete" ? true : null,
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
      }
      await evaluate(
        main,
        "window.__TAURI_INTERNALS__.invoke('page_ready', { theme: 'dark' }).then(() => 'ok', (e) => String(e))",
      );
      const gone = await waitFor(
        "the cover goes once the site painted",
        async () => ((await pages(run.port)).some((p) => p.url === COVER_PAGE) ? null : true),
        10_000,
      );
      check(gone === true, "the cover is closed after it faded");
      // Where a link goes: out of the window for the sign-in and for the files it must never open.
      await evaluate(main, "location.href = 'file:///etc/passwd'; 1");
      await sleep(800);
      check(
        (await pages(run.port)).some((p) => p.url.startsWith(origin)),
        "a page can't send the window to a file",
      );
      const hasPopover = (await pages(run.port)).some((p) => p.url === APP_PAGE);
      check(hasPopover, "the popover was made (hidden) for the bridge");
    }
    check(
      !crashed(run.log()),
      "nothing uncaught in the main process",
      run
        .log()
        .split("\n")
        .filter((l) => /Uncaught|Error/.test(l))
        .slice(0, 3),
    );
    check(
      run.child.exitCode === null,
      "the app is still running",
      run.child.exitCode === null ? undefined : { code: run.child.exitCode, log: run.log().slice(-1200) },
    );
  } finally {
    await run.stop();
    await site.stop(true);
  }
}

console.log(
  failures.length === 0 ? "\nsmoke boot: all checks hold" : `\nsmoke boot FAILED:\n- ${failures.join("\n- ")}`,
);
process.exit(failures.length === 0 ? 0 : 1);
