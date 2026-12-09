/**
 * QA da primeira execução do app Windows, depois do setup (apps/desktop/scripts/setup-check.ts): o app empacotado abre
 * na sua própria home, o "Rodar o DougBot neste computador" vai até o fim, e o app fica aberto. A partir daí os cenários
 * são executados pelo próprio app, pela porta de depuração do Chromium (`--remote-debugging-port`), como um usuário
 * faria: a primeira abertura, a segunda abertura (servidor deixado da última vez), o título e seus botões, as telas do
 * espaço de trabalho, um download, o menu da conta.
 *
 * Cada passo tira uma foto (`Page.captureScreenshot`) das janelas do app, junta os erros de console
 * (`Runtime.consoleAPICalled`, `Runtime.exceptionThrown`, `Log.entryAdded`) e os tempos, e escreve tudo em `qa-out/`:
 * os PNGs e um `results.json` (id do cenário, passou ou não, o que foi visto, tempos, os arquivos).
 *
 *   bun apps/desktop/scripts/qa-windows.ts <o programa do app> [--home-name <nome>]
 *
 * Sai 0 quando todos os cenários correram (o que cada um viu está no results.json).
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

const args = process.argv.slice(2);
const programArg = args[0];
if (!programArg) {
  console.error("usage: bun apps/desktop/scripts/qa-windows.ts <app program> [--home-name <name>]");
  process.exit(2);
}
const program = resolve(programArg);
const nameAt = args.indexOf("--home-name");
const homeName = nameAt >= 0 ? args[nameAt + 1] : undefined;

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const outDir = resolve("qa-out");
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

// ───────────────────────────── o que é visto ─────────────────────────────

interface Shot {
  file: string;
  at: string;
  width: number;
  height: number;
  note?: string;
}
interface ConsoleLine {
  level: string;
  text: string;
  url?: string;
  at: string;
}
interface Result {
  id: string;
  pass: boolean;
  seen: string;
  startedAt: string;
  ms: number;
  timings?: Record<string, number>;
  shots: string[];
  console: ConsoleLine[];
  data?: unknown;
}
const results: Result[] = [];
const startedAt = new Date().toISOString();

let current: Pick<Result, "shots" | "console"> | null = null;
function begin(id: string): Result {
  const r: Result = { id, pass: false, seen: "", startedAt: new Date().toISOString(), ms: 0, shots: [], console: [] };
  current = r;
  return r;
}
function end(r: Result, pass: boolean, seen: string, data?: unknown): void {
  r.pass = pass;
  r.seen = seen;
  r.ms = Date.now() - new Date(r.startedAt).getTime();
  if (data !== undefined) r.data = data;
  results.push(r);
  current = null;
  console.log(`${pass ? "ok  " : "FAIL"} ${r.id}: ${seen} (${r.ms} ms)`);
}

// ───────────────────────────── os alvos do Chromium ─────────────────────────────

interface Target {
  id: string;
  type: string;
  url: string;
  title: string;
  webSocketDebuggerUrl: string;
}

async function pages(port: number): Promise<Target[]> {
  try {
    return ((await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as Target[]).filter((t) => t.type === "page");
  } catch {
    return [];
  }
}

/** Uma sessão CDP por alvo: comandos com id e os eventos que chegam enquanto ela está aberta. */
class Session {
  private socket: WebSocket | null = null;
  private nextId = 1;
  private readonly waiting = new Map<number, (v: unknown) => void>();
  private readonly events: Array<{ method: string; params: Record<string, unknown> }> = [];

  constructor(readonly target: Target) {}

  async open(): Promise<void> {
    const socket = new WebSocket(this.target.webSocketDebuggerUrl);
    await new Promise<void>((ok, bad) => {
      socket.onopen = () => ok();
      socket.onerror = () => bad(new Error("socket"));
    });
    this.socket = socket;
    socket.onmessage = (m) => {
      const answer = JSON.parse(String(m.data)) as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
        result?: unknown;
      };
      if (answer.id !== undefined) {
        const done = this.waiting.get(answer.id);
        if (done) {
          this.waiting.delete(answer.id);
          done(answer.result);
        }
        return;
      }
      if (answer.method) {
        this.events.push({ method: answer.method, params: answer.params ?? {} });
        // Só os eventos que interessam ficam guardados: linha de console, exceção, log do navegador.
      }
    };
  }

  send(method: string, params: Record<string, unknown> = {}, timeoutMs = 20_000): Promise<unknown> {
    const socket = this.socket;
    if (!socket) return Promise.reject(new Error("no socket"));
    const id = this.nextId++;
    return new Promise((done, bad) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        bad(new Error(`${method} timed out`));
      }, timeoutMs);
      this.waiting.set(id, (v) => {
        clearTimeout(timer);
        done(v);
      });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression: string, timeoutMs = 20_000): Promise<unknown> {
    const answer = (await this.send(
      "Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true },
      timeoutMs,
    )) as { result?: { value?: unknown }; exceptionDetails?: { text?: string; exception?: { description?: string } } };
    if (answer.exceptionDetails) {
      throw new Error(answer.exceptionDetails.exception?.description ?? answer.exceptionDetails.text ?? "exception");
    }
    return answer.result?.value;
  }

  /** Os erros de console que chegaram desde a última leitura: consumidos. */
  takeConsole(): ConsoleLine[] {
    const lines: ConsoleLine[] = [];
    while (this.events.length > 0) {
      const event = this.events.shift();
      if (!event) break;
      if (event.method === "Runtime.consoleAPICalled") {
        const level = String(event.params.type ?? "log");
        if (level !== "error" && level !== "warning" && level !== "assert") continue;
        const args = (event.params.args as Array<{ value?: unknown; description?: string }> | undefined) ?? [];
        const text = args
          .map((a) => (typeof a.value === "string" ? a.value : (a.description ?? JSON.stringify(a.value))))
          .join(" ");
        lines.push({ level, text: text.slice(0, 500), at: new Date().toISOString() });
      } else if (event.method === "Runtime.exceptionThrown") {
        const details = event.params.exceptionDetails as
          | { text?: string; exception?: { description?: string } }
          | undefined;
        lines.push({
          level: "exception",
          text: (details?.exception?.description ?? details?.text ?? "exception").slice(0, 500),
          at: new Date().toISOString(),
        });
      } else if (event.method === "Log.entryAdded") {
        const entry = event.params.entry as { level?: string; text?: string; url?: string } | undefined;
        if (!entry || (entry.level !== "error" && entry.level !== "warning")) continue;
        lines.push({
          level: `log:${entry.level}`,
          text: String(entry.text ?? "").slice(0, 500),
          url: entry.url,
          at: new Date().toISOString(),
        });
      }
    }
    return lines;
  }

  close(): void {
    try {
      this.socket?.close();
    } catch {
      // Já fechado.
    }
    this.socket = null;
  }
}

/** Liga os eventos de console antes de qualquer coisa: nada do que a página disser se perde. */
async function watch(session: Session): Promise<void> {
  await session.send("Runtime.enable");
  await session.send("Log.enable").catch(() => {});
}

let shotSeq = 0;
async function shoot(session: Session, name: string, note?: string): Promise<Shot | null> {
  try {
    const answer = (await session.send(
      "Page.captureScreenshot",
      { format: "png", captureBeyondViewport: false },
      15_000,
    )) as { data?: string } | undefined;
    if (!answer?.data) return null;
    shotSeq += 1;
    const file = `${String(shotSeq).padStart(2, "0")}-${name}.png`;
    writeFileSync(join(outDir, file), Buffer.from(answer.data, "base64"));
    const shot: Shot = {
      file,
      at: new Date().toISOString(),
      width: 0,
      height: 0,
      ...(note ? { note } : {}),
    };
    if (current) current.shots.push(file);
    return shot;
  } catch {
    return null;
  }
}

/** Mede a janela: `window.innerWidth`/`innerHeight` da página. */
async function viewport(session: Session): Promise<{ width: number; height: number; dpr: number } | null> {
  const answer = await session
    .evaluate("({ width: innerWidth, height: innerHeight, dpr: devicePixelRatio })")
    .catch(() => null);
  return (answer as { width: number; height: number; dpr: number } | null) ?? null;
}

/** Redimensiona a janela pelo próprio navegador (só funciona em janelas que o sistema deixa; registra e segue). */
async function resize(session: Session, width: number, height: number): Promise<void> {
  await session.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
}

async function clearSize(session: Session): Promise<void> {
  await session.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
}

async function freePort(): Promise<number> {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const port = probe.port ?? 0;
  await probe.stop(true);
  return port;
}

// ───────────────────────────── as janelas do app ─────────────────────────────

interface WindowInfo {
  label: string | null;
  url: string;
  target: Target;
}

/**
 * Cada janela do app por rótulo: o site (main:ID) e a capa (main-cover:ID) dizem `__agentesDesktop`/`__dougbotCover`;
 * as janelas do próprio app (welcome, popover, prefs) dizem `__dougbotElectron.window`.
 */
async function windowsOf(port: number): Promise<WindowInfo[]> {
  const list: WindowInfo[] = [];
  for (const target of await pages(port)) {
    const session = new Session(target);
    try {
      await session.open();
      const label = await session.evaluate(
        "(() => { const e = window.__dougbotElectron; if (e && e.window) return 'app:' + e.window; if (window.__dougbotCover) return 'cover'; if (window.__agentesDesktop) return 'site'; return null; })()",
        5_000,
      );
      if (typeof label === "string") list.push({ label, url: target.url, target });
    } catch {
      // Página ainda carregando, ou não é do app.
    } finally {
      session.close();
    }
  }
  return list;
}

// ───────────────────────────── a home do app ─────────────────────────────

const base = homeName ? join(tmpdir(), homeName) : tmpdir();
mkdirSync(base, { recursive: true });
const home = mkdtempSync(join(base, "dougbot-qa-"));
console.log(`home: ${home}`);

function windowLogPath(): string {
  if (process.platform === "darwin") return join(home, "Library", "Logs", "app.dougbot.desktop", "window.log");
  if (process.platform === "win32") return join(home, "AppData", "Local", "app.dougbot.desktop", "logs", "window.log");
  return join(home, ".local", "share", "app.dougbot.desktop", "logs", "window.log");
}
function readWindowLog(): string {
  try {
    return readFileSync(windowLogPath(), "utf8");
  } catch {
    return "";
  }
}
/** O endereço do servidor daqui: `PUBLIC_URL` do `.env` da pasta, ou `PORT` (server-folder.ts). */
function serverHere(): string | null {
  const env = join(home, ".agentes", ".env");
  try {
    const text = readFileSync(env, "utf8");
    const pub = /^PUBLIC_URL=(.+)$/m.exec(text)?.[1]?.trim();
    if (pub) return pub.replace(/\/+$/, "");
    const port = /^PORT=(\d+)$/m.exec(text)?.[1];
    return port ? `http://127.0.0.1:${port}` : null;
  } catch {
    return null;
  }
}

interface Run {
  child: ChildProcess;
  port: number;
  log: () => string;
  startedAt: number;
  exited: Promise<number | null>;
}

function launch(): Promise<Run> {
  return (async () => {
    const port = await freePort();
    const env: Record<string, string | undefined> = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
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
    const startedAtMs = Date.now();
    const child = spawn(program, flags, { env, stdio: ["ignore", "pipe", "pipe"], cwd: dirname(program) });
    let output = "";
    for (const stream of [child.stdout, child.stderr])
      stream?.on("data", (chunk: Buffer) => (output += chunk.toString()));
    const exited = new Promise<number | null>((done) => child.once("exit", (code) => done(code)));
    return { child, port, log: () => output, startedAt: startedAtMs, exited };
  })();
}

/** O texto do "Copiar os detalhes" do app (notas do servidor daqui: reinícios, sobras, saídas). */
async function appNotes(port: number): Promise<string> {
  for (const win of await windowsOf(port)) {
    if (win.label !== "app:popover" && win.label !== "app:prefs") continue;
    const session = new Session(win.target);
    try {
      await session.open();
      const text = await session.evaluate(
        "window.__dougbotElectron.invoke('local_server_diagnostics').catch((e) => '(refused) ' + e)",
        15_000,
      );
      if (typeof text === "string") return text;
    } catch {
      // Segue.
    } finally {
      session.close();
    }
  }
  return "";
}

/** Fecha o app como o menu faria (`quit_app`), com SIGTERM se o popover não responder. */
async function quit(run: Run): Promise<boolean> {
  const gone = new Promise<boolean>((done) => run.child.once("exit", () => done(true)));
  let asked = false;
  for (let attempt = 0; attempt < 30 && !asked; attempt += 1) {
    for (const win of await windowsOf(run.port)) {
      if (win.label !== "app:popover") continue;
      const session = new Session(win.target);
      try {
        await session.open();
        const answer = await session.evaluate(
          "window.__dougbotElectron.invoke('quit_app').then(() => 'ok', (e) => 'refused ' + (e && e.message || e))",
          10_000,
        );
        console.log(`  quit_app: ${String(answer)}`);
        asked = true;
      } catch {
        // Tentar de novo.
      } finally {
        session.close();
      }
      if (asked) break;
    }
    if (!asked) await sleep(500);
  }
  if (!asked) run.child.kill("SIGTERM");
  const ended = await Promise.race([gone, sleep(45_000).then(() => false)]);
  if (!ended) {
    console.log(run.log().slice(-1500));
    run.child.kill("SIGKILL");
    await sleep(500);
  }
  return ended;
}

function killRunner(): void {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/IM", "agentes-runner.exe", "/T", "/F"], { stdio: "ignore" });
  } else {
    spawnSync("pkill", ["-f", "agentes-runner"], { stdio: "ignore" });
  }
}

/** Um resumo de uma página: o que é, onde está, se mostra o app, e o texto visível (recortado). */
const LOOK = `(() => {
  const root = document.getElementById('root');
  const body = (document.body && document.body.innerText) || '';
  return {
    href: location.href,
    path: location.pathname,
    ready: document.readyState,
    hasRoot: !!root,
    rootChildren: root ? root.childElementCount : 0,
    app: !!window.__agentesDesktop,
    bridge: !!window.__TAURI_INTERNALS__,
    desktop: document.documentElement.getAttribute('data-desktop'),
    theme: document.documentElement.getAttribute('data-theme'),
    bodyLength: body.length,
    text: body.replace(/\\s+/g, ' ').trim().slice(0, 400),
    fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--font-sans').trim(),
    innerWidth, innerHeight, dpr: devicePixelRatio,
    scrollX: window.scrollX, scrollY: window.scrollY,
    documentScrollWidth: document.documentElement.scrollWidth,
    fontsReady: document.fonts ? document.fonts.status : 'n/a',
  };
})()`;

// ───────────────────────────── o setup ─────────────────────────────

interface SetupOutcome {
  ok: boolean;
  why: string;
  ms: number;
  details: string;
  output: string;
}

async function runSetup(run: Run): Promise<SetupOutcome> {
  const started = Date.now();
  let welcome: WindowInfo | null = null;
  for (let until = Date.now() + 120_000; !welcome && Date.now() < until; ) {
    welcome = (await windowsOf(run.port)).find((w) => w.label === "app:welcome") ?? null;
    if (!welcome) await sleep(500);
  }
  if (!welcome) {
    return {
      ok: false,
      why: "no welcome window",
      ms: Date.now() - started,
      details: "",
      output: run.log(),
    };
  }
  const session = new Session(welcome.target);
  await session.open();
  await watch(session);
  await session.evaluate(
    `(() => {
      window.__setupCheck = { state: 'running' };
      window.__dougbotElectron
        .invoke('local_server_install', { choice: { name: 'QA Windows', email: 'qa-windows@example.com', reach: false, usage: false } })
        .then(() => { window.__setupCheck = { state: 'done' }; },
              (e) => { window.__setupCheck = { state: 'failed', why: String(e && e.message || e) }; });
      return 'asked';
    })()`,
  );
  let state: { state: string; why?: string } = { state: "running" };
  while (state.state === "running" && Date.now() - started < 8 * 60_000) {
    await sleep(2000);
    const read = await session.evaluate("window.__setupCheck").catch(() => null);
    if (read && typeof read === "object") state = read as typeof state;
  }
  let details = "";
  const sites = await windowsOf(run.port);
  for (const win of sites) {
    const s = new Session(win.target);
    try {
      await s.open();
      const text = await s.evaluate(
        "window.__dougbotElectron ? window.__dougbotElectron.invoke('local_server_diagnostics').catch((e) => '(refused) ' + e) : null",
        15_000,
      );
      if (typeof text === "string") {
        details = text;
        break;
      }
    } catch {
      // Segue.
    } finally {
      s.close();
    }
  }
  session.close();
  return {
    ok: state.state === "done",
    why: state.why ?? "",
    ms: Date.now() - started,
    details,
    output: run.log(),
  };
}

// ───────────────────────────── os cenários ─────────────────────────────

/** A página do site (main:ID), a que importa depois do setup. */
async function siteWindow(port: number, timeoutMs = 90_000): Promise<WindowInfo | null> {
  for (let until = Date.now() + timeoutMs; Date.now() < until; ) {
    const found = (await windowsOf(port)).find((w) => w.label === "site");
    if (found) return found;
    await sleep(500);
  }
  return null;
}

/**
 * O "page_ready" como o app o recebe: a página diz que pintou (apps/web `pageReady`, lib/desktop-env.ts). A capa sai
 * quando a mensagem chega; medir só `#root` com filhos mede o app, não a capa. Uma tela que aparece sem dizer que
 * pintou (o `cover_check_page` a levanta por cima) também conta, marcada como tal. Devolve o que aconteceu.
 */
async function waitPainted(
  session: Session,
  from: number,
  timeoutMs = 90_000,
): Promise<{ ms: number; how: "page_ready" | "shows-without-ready" } | null> {
  for (let until = Date.now() + timeoutMs; Date.now() < until; ) {
    const answer = (await session
      .evaluate(
        `(() => {
          const held = document.querySelector('.boot:not([data-held])');
          const root = document.getElementById('root');
          if (held) return 'boot';
          if (!root || !root.childElementCount) return 'empty';
          // O app pintou: a barra de ações nas páginas do espaço, ou o onboarding com o seu título.
          const appDrawn = !!document.querySelector('.titlebar, .titlebar-strip, .frun, .onb, .auth, .page');
          return appDrawn ? 'painted' : 'no-chrome';
        })()`,
        5_000,
      )
      .catch(() => "error")) as string;
    if (answer === "painted") return { ms: Date.now() - from, how: "page_ready" };
    await sleep(250);
  }
  return null;
}

/** Mede o que o usuário vê na linha de cima: os botões da janela e o que eles cobrem. */
const TOP_STRIP = `(() => {
  const buttons = [...document.querySelectorAll('.winbtns__btn')].map((b) => {
    const box = b.getBoundingClientRect();
    return { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.width), h: Math.round(box.height), label: b.getAttribute('aria-label') };
  });
  // O que está embaixo dos três botões: o elemento no centro de cada botão, o de baixo, e o de baixo de novo.
  const under = buttons.map((b) => {
    const cx = b.x + b.w / 2;
    const cy = b.y + b.h / 2;
    const at = document.elementFromPoint(cx, cy);
    const label = at ? (at.closest('[aria-label]')?.getAttribute('aria-label') ?? (at.textContent || '').trim()) : '';
    return { label: String(label).slice(0, 40), tag: at ? at.tagName : null, cls: at ? String(at.className).slice(0, 60) : null };
  });
  // Elementos interativos visíveis dentro da faixa dos botões (a linha de cima).
  const strip = document.querySelector('.titlebar-strip');
  const buttonsFirst = strip ? getComputedStyle(strip).zIndex : null;
  const interactive = [...document.querySelectorAll('button, a, [role=button], input, select')]
    .filter((el) => {
      const box = el.getBoundingClientRect();
      return box.width > 0 && box.height > 0 && box.y < 48 && box.x + box.width > innerWidth - 200;
    })
    .map((el) => {
      const box = el.getBoundingClientRect();
      return {
        tag: el.tagName,
        label: (el.getAttribute('aria-label') || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 40),
        x: Math.round(box.x),
        y: Math.round(box.y),
        w: Math.round(box.width),
        h: Math.round(box.height),
      };
    });
  // Sobreposição ao pixel entre os controles da página e os três botões da janela.
  const overlap = interactive
    .map((it) => {
      let covered = 0;
      for (const b of buttons) {
        const w = Math.max(0, Math.min(it.x + it.w, b.x + b.w) - Math.max(it.x, b.x));
        const h = Math.max(0, Math.min(it.y + it.h, b.y + b.h) - Math.max(it.y, b.y));
        covered += w * h;
      }
      return { label: it.label, coveredPct: Math.round((covered / Math.max(1, it.w * it.h)) * 100) };
    })
    .filter((o) => o.coveredPct > 0);
  // A faixa morta: a barra de arrasto cobre os 48px do topo na largura toda; um ponto longe dos botoes ainda acha a
  // faixa em vez da pagina?
  const samples = [120, 320, 520, 720].map((x) => {
    const at = document.elementFromPoint(x, 24);
    return { x, tag: at ? at.tagName : null, cls: at ? String(at.className).slice(0, 60) : null };
  });
  const stripBox = strip ? strip.getBoundingClientRect() : null;
  return {
    buttons,
    under,
    strip: {
      display: strip ? getComputedStyle(strip).display : null,
      zIndex: buttonsFirst,
      pointerEvents: strip ? getComputedStyle(strip).pointerEvents : null,
      box: stripBox ? { x: Math.round(stripBox.x), y: Math.round(stripBox.y), w: Math.round(stripBox.width), h: Math.round(stripBox.height) } : null,
    },
    interactive,
    overlap,
    samples,
    innerWidth,
    innerHeight,
  };
})()`;

/** Roda um cenário; se ele lançar, fica registrado como falha com o erro, e os outros seguem. */
async function step(id: string, run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
  } catch (error) {
    const why = error instanceof Error ? error.message || error.name : String(error);
    if (results.some((r) => r.id === id)) {
      // Já começou e morreu no meio: fecha como falha com o porquê.
      const half = results.find((r) => r.id === id);
      if (half && !half.seen) half.seen = `(quebrou) ${why}`;
      return;
    }
    const r = begin(id);
    end(r, false, `quebrou: ${why}`);
  }
}

/**
 * O sign-in que o app oferece no servidor de casa: `/login`, que traz "Continue on this Mac" (`auth.desktopOwner`).
 * Só a tela: entrar sem senha é o `this_mac.signIn` do app, que a página faz no clique; o teste fotografa e mede onde
 * os controles caem na janela pequena do runner.
 */
async function scenarioSignIn(site: WindowInfo): Promise<void> {
  const r = begin("sign-in");
  const session = new Session(site.target);
  await session.open();
  await watch(session);
  await visit(session, "/login", "signin-1280", 12_000);
  const look = (await session.evaluate(LOOK).catch(() => null)) as Record<string, unknown> | null;
  const top = (await session.evaluate(TOP_STRIP).catch(() => null)) as Record<string, unknown> | null;
  const owner = await session
    .evaluate(
      `(() => {
        const buttons = [...document.querySelectorAll('button, a')];
        const hit = buttons.find((b) => /Continue on this Mac|Continuar neste/i.test(b.textContent || ''));
        if (!hit) return null;
        const box = hit.getBoundingClientRect();
        return { text: (hit.textContent || '').trim().slice(0, 60), x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.width), h: Math.round(box.height) };
      })()`,
      8_000,
    )
    .catch(() => null);
  await shoot(session, "signin", "a tela de entrada que o app oferece");
  r.console.push(...session.takeConsole());
  session.close();
  end(
    r,
    Boolean(look),
    look
      ? `sign-in em ${String(look.path)}; "Continue on this Mac": ${owner ? "presente" : "não achei"}; embaixo dos botões: ${((top?.under as Array<{ label: string }> | undefined) ?? []).map((u) => u.label).join(", ") || "nada"}`
      : "a tela de entrada não abriu",
    { look, owner, top },
  );
}

async function scenarioFirstOpen(run: Run, site: WindowInfo, setup: SetupOutcome): Promise<void> {
  const r = begin("first-open");
  const session = new Session(site.target);
  await session.open();
  await watch(session);
  const painted = await waitPainted(session, run.startedAt, 60_000);
  const paintedAt = painted?.ms ?? null;
  // A capa sai de cima do site depois do `page_ready`, com a sua transição: espera a janela de capa sumir.
  let coverGoneAt: number | null = null;
  for (let until = Date.now() + 10_000; Date.now() < until && coverGoneAt === null; ) {
    if (!(await windowsOf(run.port)).some((w) => w.label === "cover")) coverGoneAt = Date.now() - run.startedAt;
    else await sleep(200);
  }
  await sleep(600);
  const look = (await session.evaluate(LOOK).catch(() => null)) as Record<string, unknown> | null;
  const top = (await session.evaluate(TOP_STRIP).catch(() => null)) as Record<string, unknown> | null;
  const shot = await shoot(session, "first-open-site", "o site logo depois do setup");
  const consoleLines = session.takeConsole();
  // A capa: ela some quando o site pinta. Se ainda houver uma capa, mede.
  const coverGone = !(await windowsOf(run.port)).some((w) => w.label === "cover");
  const stuck = readWindowLog().includes("the page shows but never said it painted");
  const saidNotOpen = /the page never painted|didn't open|não abriu/i.test(readWindowLog());
  const data = {
    launchToSetup: setup.ms,
    setupDone: setup.ok,
    launchToFirstPaint: paintedAt,
    paintedHow: painted?.how ?? null,
    coverGoneAt,
    coverGone,
    stuckLift: stuck,
    saidNotOpen,
    top,
    look,
    windowLogLines: readWindowLog().split("\n").filter(Boolean).slice(-12),
    copyDetails: setup.details.split("\n").slice(0, 6),
  };
  end(
    r,
    Boolean(paintedAt) && setup.ok,
    `setup ${setup.ok ? "concluído" : "falhou"} em ${(setup.ms / 1000).toFixed(1)} s, primeiro paint em ${paintedAt === null ? "?" : (paintedAt / 1000).toFixed(1)} s, capa ${coverGone ? `saiu em ${((coverGoneAt ?? 0) / 1000).toFixed(1)} s` : "ficou"}`,
    data,
  );
  for (const line of consoleLines) r.console.push(line);
  if (shot) r.shots.push(shot.file);
}

async function scenarioTitleBar(site: Target): Promise<void> {
  const r = begin("titlebar");
  const session = new Session(site);
  await session.open();
  await watch(session);
  const vp = await viewport(session);
  // Onde ficam os botões da janela (DesktopWindow.tsx `.winbtns__btn`), o arrasto (`data-tauri-drag-region`) e o
  // desfoque do título.
  const look = (await session
    .evaluate(`(() => {
      const buttons = [...document.querySelectorAll('.winbtns__btn')].map((b) => {
        const box = b.getBoundingClientRect();
        const style = getComputedStyle(b);
        return { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.width), h: Math.round(box.height),
                 label: b.getAttribute('aria-label'), display: style.display, visibility: style.visibility,
                 region: style.webkitAppRegion || style.getPropertyValue('-webkit-app-region') };
      });
      const bar = document.querySelector('.titlebar');
      const barBox = bar ? bar.getBoundingClientRect() : null;
      const strip = document.querySelector('.titlebar-strip');
      return {
        buttons,
        winbtnsPresent: !!document.querySelector('.winbtns'),
        bar: barBox ? { x: Math.round(barBox.x), y: Math.round(barBox.y), w: Math.round(barBox.width), h: Math.round(barBox.height) } : null,
        strip: strip ? { display: getComputedStyle(strip).display } : null,
        dragRegions: document.querySelectorAll('[data-tauri-drag-region]').length,
        platform: document.documentElement.getAttribute('data-desktop'),
        innerWidth, innerHeight,
      };
    })()`)
    .catch(() => null)) as Record<string, unknown> | null;
  const top = (await session.evaluate(TOP_STRIP).catch(() => null)) as Record<string, unknown> | null;
  await shoot(session, "titlebar", "a barra no topo com os botões do Windows");
  r.console.push(...session.takeConsole());
  session.close();

  const buttons = ((look?.buttons as Array<Record<string, unknown>> | undefined) ?? []).slice();
  const under = (top?.under as Array<{ label: string; tag: string | null }> | undefined) ?? [];
  const covered = under.filter((u) => u.tag !== "svg" && u.tag !== "BUTTON" && (u.label || "").trim() !== "");
  const width = Number(look?.innerWidth ?? vp?.width ?? 0);
  const inCorner = buttons.length === 3 && buttons.every((b) => Number(b.x) >= width - 160 && Number(b.y) < 60);
  const order = buttons.map((b) => String(b.label ?? "")).join(",");
  const overlaps = (top?.overlap as Array<{ label: string; coveredPct: number }> | undefined) ?? [];
  const overlapText = overlaps.map((o) => `"${o.label}" ${o.coveredPct}%`).join(", ") || "nenhuma";
  const stripSamples = (top?.samples as Array<{ x: number; tag: string | null; cls: string | null }> | undefined) ?? [];
  const samplesText = stripSamples.map((sm) => `${sm.x}px→${sm.tag}:${sm.cls}`).join(", ") || "?";
  end(
    r,
    buttons.length === 3 && inCorner,
    buttons.length === 3
      ? `3 botões (${order}) ${inCorner ? "no canto direito" : "fora do canto direito"}; ${String(look?.dragRegions ?? 0)} áreas de arrasto; embaixo: ${covered.map((u) => `${u.tag}"${u.label}"`).join(", ") || "nada"}; sobreposição: ${overlapText}; faixa morta: ${samplesText}`
      : `${buttons.length} botão(ões) da janela; winbtns ${String(look?.winbtnsPresent)}`,
    { look, top, covered },
  );
}

/** Abre o app de novo e mede o que se vê; a janela do site é devolvida para fechar depois. */
async function reopen(
  label: string,
  scenarios: { id: string; run: "second-open" | "crash-open" },
  before: Record<string, unknown> = {},
): Promise<void> {
  const r = begin(scenarios.id);
  const again = await launch();
  const startedAtMs = again.startedAt;
  const site = await siteWindow(again.port, 120_000);
  if (!site) {
    await quit(again);
    end(r, false, `a abertura (${label}) não chegou ao site`, before);
    return;
  }
  const session = new Session(site.target);
  await session.open();
  await watch(session);
  const paintedSecond = await waitPainted(session, startedAtMs, 90_000);
  const painted = paintedSecond?.ms ?? null;
  const look = (await session.evaluate(LOOK).catch(() => null)) as Record<string, unknown> | null;
  const top = (await session.evaluate(TOP_STRIP).catch(() => null)) as Record<string, unknown> | null;
  await shoot(session, scenarios.id, `abertura: ${label}`);
  r.console.push(...session.takeConsole());
  const log = readWindowLog().split("\n").filter(Boolean);
  const notes = await appNotes(again.port);
  const tookOver = /stopping a server left running from this folder/.test(notes);
  const data = {
    ...before,
    notes,
    launchToFirstPaint: painted,
    paintedHow: paintedSecond?.how ?? null,
    tookOverLeftover: tookOver,
    top,
    look,
    windowLog: log.slice(-12),
    serverHere: serverHere(),
  };
  session.close();
  await quit(again);
  end(
    r,
    Boolean(painted),
    `${label}: pintou em ${painted === null ? "?" : (painted / 1000).toFixed(1)} s, ${tookOver ? "assumiu o servidor deixado" : "sem servidor deixado"}`,
    data,
  );
}

async function scenarioSecondOpen(run: Run): Promise<void> {
  // 1. Um encerramento normal, como o menu faz (`quit_app`), e a abertura de novo: o servidor é dela ainda.
  const r = begin("second-open-quit");
  const quitOk = await quit(run);
  const here = serverHere();
  const afterQuit = await fetch(`${here ?? "http://127.0.0.1:1"}/api/health`)
    .then((res) => res.status)
    .catch(() => -1);
  end(r, quitOk, `quit_app fechou o app (${quitOk}); o servidor daqui respondeu ${afterQuit} depois do encerramento`, {
    quitOk,
    serverHere: here,
    serverAfterQuit: afterQuit,
  });
  await reopen("depois do quit_app", { id: "second-open", run: "second-open" });
}

async function scenarioCrashOpen(run: Run): Promise<void> {
  // 2. Uma queda: o app é morto à força, o servidor dele fica de pé (no Windows com `--until-stdin-ends` só cai quando o
  // stdin fecha, que a queda fecha). A abertura seguinte acha o servidor da ÚLTIMA VEZ e o para ou o assume
  // (`stopLeftover`), sem abrir uma segunda instância em cima.
  const here = serverHere();
  const alive = await fetch(`${here ?? "http://127.0.0.1:1"}/api/health`)
    .then((res) => res.status)
    .catch(() => -1);
  run.child.kill("SIGKILL");
  await Promise.race([run.exited, sleep(15_000)]);
  await sleep(2500);
  const survived = await fetch(`${here ?? "http://127.0.0.1:1"}/api/health`)
    .then((res) => res.status)
    .catch(() => -1);
  await reopen(
    "depois de uma queda",
    { id: "crash-open", run: "crash-open" },
    {
      serverHere: here,
      serverBeforeCrash: alive,
      serverAfterCrash: survived,
    },
  );
}

/**
 * Fecha o que estiver por cima da página (o aviso BETA da chegada, um menu aberto, um diálogo): Escape, e um clique nos
 * botões de fechar/continuar. Devolve o que fechou. Sem isso toda foto do espaço sairia com o BETA em cima.
 */
async function dismissOverlays(session: Session): Promise<string> {
  const before = (await session
    .evaluate(
      `(() => {
        const beta = document.querySelector('.arrival-beta, .arrival [role=dialog], .arrival-beta__word');
        const dialog = document.querySelector('[role=dialog]:not([aria-hidden=true]), .ac-dialog, .menu, .profile-menu');
        return { beta: !!beta, dialog: dialog ? String(dialog.className).slice(0, 60) : null };
      })()`,
      5_000,
    )
    .catch(() => null)) as { beta: boolean; dialog: string | null } | null;
  if (!before?.beta && !before?.dialog) return "nothing open";
  const closed: string[] = [];
  // 1. O "Continue" do BETA.
  for (const word of ["Continue", "Continuar"]) {
    const hit = await clickInside(session, word);
    if (hit !== "none") {
      closed.push(`button "${word}"`);
      break;
    }
  }
  await sleep(600);
  // 2. O × de qualquer diálogo, e Escape para um menu.
  await session
    .evaluate(
      `(() => {
        const close = document.querySelector('[aria-label="Close"], [aria-label="Fechar"], .ac-dialog__close, .dialog__close');
        if (close) { close.click(); return 'x'; }
        return 'none';
      })()`,
      5_000,
    )
    .catch(() => "none")
    .then((r) => {
      if (r !== "none") closed.push("close button");
    });
  await session
    .send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 })
    .catch(() => {});
  await session
    .send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 })
    .catch(() => {});
  await sleep(700);
  const after = (await session
    .evaluate(
      `(() => {
        const beta = document.querySelector('.arrival-beta, .arrival [role=dialog], .arrival-beta__word');
        return { beta: !!beta };
      })()`,
      5_000,
    )
    .catch(() => null)) as { beta: boolean } | null;
  return `${closed.join(", ") || "Escape"}${after?.beta ? " (BETA ainda aberto)" : ""}`;
}

/** O que a página mostra: vazio, esqueleto (os `<i>` do `Skeleton`), conteúdo, ou um erro do próprio app. */
const CONTENT = `(() => {
  const skeleton = document.querySelectorAll('.ac-skeleton, [class*="skeleton"], .boot__ghost i, .sk').length;
  const errorBox = document.querySelector('.boot__box, [role="alert"], .error-state, .ac-empty--error');
  const root = document.getElementById('root');
  const text = (document.body && document.body.innerText || '').replace(/\\s+/g, ' ').trim();
  return {
    href: location.href,
    path: location.pathname,
    rootChildren: root ? root.childElementCount : 0,
    textLength: text.length,
    text: text.slice(0, 300),
    skeleton,
    error: errorBox ? (errorBox.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 200) : null,
    hasTitlebar: !!document.querySelector('.titlebar'),
    hasShell: !!document.querySelector('.shell'),
  };
})()`;

/** Uma rota do site, visitada pela navegação interna (`__agentesNavigate`), com foto e o que se vê. */
async function visit(session: Session, path: string, name: string, waitMs = 12_000): Promise<Record<string, unknown>> {
  session.takeConsole();
  await session
    .evaluate(`(window.__agentesNavigate || ((p) => { location.assign(p); }))(${JSON.stringify(path)})`)
    .catch(() => {});
  const started = Date.now();
  let content: Record<string, unknown> | null = null;
  let settled = false;
  for (; Date.now() - started < waitMs; ) {
    await sleep(400);
    content = (await session.evaluate(CONTENT).catch(() => null)) as Record<string, unknown> | null;
    // Conteúdo = texto de verdade (não só esqueleto) e o shell da página; ou um erro do app, que também é resposta.
    if (content && (Number(content.textLength ?? 0) > 80 || content.error)) settled = true;
    if (settled) break;
  }
  // Um instante a mais para o que chega logo depois de pintar (uma lista, uma tabela).
  await sleep(700);
  content = (await session.evaluate(CONTENT).catch(() => null)) as Record<string, unknown> | null;
  const consoleLines = session.takeConsole();
  const shot = await shoot(session, name, path);
  return {
    path,
    ms: Date.now() - started,
    settled,
    content,
    console: consoleLines,
    shot: shot?.file ?? null,
  };
}

/** Espera a tela mostrar o texto `text` (qualquer nó com esse trecho) e devolve se apareceu. */
async function waitText(session: Session, text: string, timeoutMs = 15_000): Promise<boolean> {
  for (let until = Date.now() + timeoutMs; Date.now() < until; ) {
    const found = await session
      .evaluate(`(() => document.body.innerText.includes(${JSON.stringify(text)}))()`, 5_000)
      .catch(() => false);
    if (found === true) return true;
    await sleep(400);
  }
  return false;
}

/** Clica no primeiro botão/opção visível cujo texto é (ou contém) `text`; devolve o que clicou. */
async function clickText(session: Session, text: string, exact = false): Promise<string> {
  return (await session
    .evaluate(
      `(() => {
        const nodes = [...document.querySelectorAll('button, a, [role=button], [role=menuitem], label')];
        const want = ${JSON.stringify(text)};
        const hit = nodes.find((n) => {
          const t = (n.textContent || '').replace(/\\s+/g, ' ').trim();
          const box = n.getBoundingClientRect();
          return (${exact ? "t === want" : "t.includes(want)"}) && box.width > 0 && box.height > 0 && !n.disabled;
        });
        if (!hit) return 'none';
        hit.click();
        return (hit.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
      })()`,
      10_000,
    )
    .catch(() => "error")) as string;
}

/**
 * Clica no botão que CONTÉM `text` em qualquer nó seu — os cartões do onboarding ("Personal / Just you and Doug") são
 * um <button> com <b> e <span> dentro, e o texto do botão inteiro não começa pelo rótulo. Devolve o texto do botão
 * que clicou, ou 'none'.
 */
async function clickInside(session: Session, text: string): Promise<string> {
  return (await session
    .evaluate(
      `(() => {
        const want = ${JSON.stringify(text)};
        // O nó mínimo que tem o texto; sobe até um botão/link clicável.
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
          if (!(node.textContent || '').includes(want)) continue;
          const host = node.parentElement && node.parentElement.closest('button, a, [role=button], [role=menuitem], label');
          if (!host) continue;
          const box = host.getBoundingClientRect();
          if (box.width <= 0 || box.height <= 0 || host.disabled) continue;
          host.click();
          return (host.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
        }
        return 'none';
      })()`,
      10_000,
    )
    .catch(() => "error")) as string;
}

/**
 * O onboarding: a primeira tela depois do setup. Um usuário vê "Pessoal" ou "Profissional", segue, pula o time e
 * escolhe "Conectar depois" — é assim que a home fica alcançável. Registra cada tela com foto e o que se vê.
 */
async function scenarioOnboarding(site: WindowInfo): Promise<string | null> {
  const r = begin("onboarding");
  const session = new Session(site.target);
  await session.open();
  await watch(session);
  const shots: string[] = [];
  const steps: Array<Record<string, unknown>> = [];
  const took = async (label: string, name: string) => {
    const look = (await session.evaluate(LOOK).catch(() => null)) as Record<string, unknown> | null;
    const shot = await shoot(session, name, label);
    if (shot) shots.push(shot.file);
    steps.push({ label, path: look?.path, text: look?.text, shot: shot?.file ?? null });
    return look;
  };
  await visit(session, "/onboarding", "onb-0-open", 12_000);
  // A linguagem do Windows do runner é inglês; o padrão de quem testa é o nosso. As duas são tentadas.
  const PERSONAL = ["Pessoal", "Personal"];
  const SKIP = ["Pular", "Skip"];
  const LATER = ["Conectar depois", "Connect later"];
  let shown = false;
  for (const word of PERSONAL)
    if (await waitText(session, word, 15_000)) {
      shown = true;
      break;
    }
  await took("primeira tela", "onb-1-type");
  if (shown) {
    let personal = "none";
    for (const word of PERSONAL) {
      personal = await clickInside(session, word);
      if (personal !== "none") break;
    }
    steps.push({ click: "personal", hit: personal });
    await sleep(1500);
    // O passo do time ("Escolha um time pronto"): pular, se ele veio.
    let skipped: Record<string, unknown> = { word: null, hit: "none" };
    for (const word of SKIP) {
      const hit = await clickText(session, word, true);
      if (hit !== "none") {
        skipped = { word, hit };
        break;
      }
    }
    steps.push({ click: "skip", ...skipped });
    await took("passo do time", "onb-2-team");
    await sleep(1200);
    // O passo da IA ("Conectar depois"), se ele veio: seguir.
    let later: Record<string, unknown> = { word: null, hit: "none" };
    for (const word of LATER) {
      const hit = await clickText(session, word, true);
      if (hit !== "none") {
        later = { word, hit };
        break;
      }
    }
    steps.push({ click: "later", ...later });
    await took("passo da IA", "onb-3-ai");
  }
  // Espera a home abrir sozinha (o onboarding termina em `/org/<id>/home` ou numa conversa).
  let opened = false;
  for (let until = Date.now() + 30_000; Date.now() < until && !opened; ) {
    await sleep(800);
    const look = (await session.evaluate(LOOK).catch(() => null)) as Record<string, unknown> | null;
    if (look && String(look.path ?? "").startsWith("/org/")) opened = true;
  }
  const finalLook = await took("depois do onboarding", "onb-4-after");
  r.console.push(...session.takeConsole());
  session.close();
  const path = String(finalLook?.path ?? "");
  end(
    r,
    shown && path.startsWith("/org/"),
    shown
      ? `onboarding em ${path || "?"}: ${opened ? "terminou" : "não terminou"} (${shots.length} fotos)`
      : "a tela não mostrou o onboarding (Pessoal/Personal)",
    { steps, finalPath: path },
  );
  return path.startsWith("/org/") ? path : null;
}

async function scenarioWorkspace(site: WindowInfo): Promise<void> {
  const r = begin("workspace-screens");
  const session = new Session(site.target);
  await session.open();
  await watch(session);
  // Sem espaço ainda: o onboarding que está na tela é terminado aqui (personal + pular + conectar depois), pelo
  // próprio app, como um usuário faria. Só então as telas do espaço existem.
  for (const word of ["Pessoal", "Personal"]) {
    if (await waitText(session, word, 4_000)) {
      await clickInside(session, word);
      await sleep(1500);
      for (const skip of ["Pular", "Skip"]) if ((await clickText(session, skip, true)) !== "none") break;
      await sleep(1200);
      for (const later of ["Conectar depois", "Connect later"])
        if ((await clickText(session, later, true)) !== "none") break;
      for (let until = Date.now() + 25_000; Date.now() < until; ) {
        await sleep(600);
        const here = (await session.evaluate("location.pathname", 5_000).catch(() => "")) as string;
        if (String(here).startsWith("/org/")) break;
      }
      break;
    }
  }
  const me = (await session
    .evaluate("fetch('/api/app/me').then(r => r.ok ? r.json() : null).catch(() => null)", 15_000)
    .catch(() => null)) as {
    user?: { email?: string; name?: string };
    organizations?: Array<{ id: string; name?: string; onboarding?: { step?: string } }>;
  } | null;
  const org = me?.organizations?.[0] ?? null;
  const data: Record<string, unknown> = { user: me?.user ?? null, orgs: me?.organizations?.map((o) => o.id) ?? [] };
  const visits: Array<Record<string, unknown>> = [];
  if (!org) {
    await shoot(session, "workspace-no-org", "sem espaço de trabalho");
    end(r, false, "a página não tem espaço de trabalho depois do setup", data);
    session.close();
    return;
  }
  const orgId = org.id;
  const base = `/org/${orgId}`;
  // A tela do runner do GitHub é 1024x768; a janela abre nela, recortada pelo `placeOn`. Para ver 1280x800 como o
  // pedido, as telas são emuladas nessa medida (Emulation.setDeviceMetricsOverride) e depois volta-se ao tamanho real.
  const native = await viewport(session);
  await resize(session, 1280, 800);
  await sleep(900);
  // O aviso BETA da chegada e qualquer menu ficam por cima de todas as telas: fecham antes de fotografar.
  data.dismissed = await dismissOverlays(session);
  visits.push(await visit(session, `${base}/home`, "screens-home-1280"));
  visits.push(await visit(session, `${base}/team`, "screens-team-1280"));
  visits.push(await visit(session, `${base}/drive`, "screens-drive-1280"));
  visits.push(await visit(session, `${base}/settings`, "screens-settings-1280"));
  // A conversa com o Doug: a DM do braço direito, se houver.
  const agentsAnswer = (await session
    .evaluate(
      `fetch('/api/app/organizations/${orgId}/agents').then(r => r.ok ? r.json() : null).catch(() => null)`,
      15_000,
    )
    .catch(() => null)) as { agents?: Array<{ id: string; handle?: string; builtin?: string }> } | null;
  const agents = agentsAnswer?.agents ?? [];
  const rightHand = agents.find((a) => a.builtin === "right_hand" || a.handle === "doug") ?? agents[0] ?? null;
  if (rightHand) visits.push(await visit(session, `${base}/dm/agent/${rightHand.id}`, "screens-doug-dm-1280"));
  else visits.push({ path: `${base}/dm`, note: "sem agentes", shot: null });
  // O menu da conta: a face no pé da barra (`.lab-rail__me`) ou a linha do usuário, o que houver.
  const opened = await session
    .evaluate(`(() => {
      const btn = document.querySelector('.lab-rail__me, .sidebar__user, .sidebar__org-button--me');
      if (!btn) return 'none';
      btn.click();
      return 'clicked: ' + (btn.getAttribute('aria-label') || btn.className);
    })()`)
    .catch(() => "error");
  await sleep(1200);
  const accountShot = await shoot(session, "screens-account-menu-1280", "o menu da conta aberto");
  visits.push({ path: "account-menu", click: opened, shot: accountShot?.file ?? null });
  await dismissOverlays(session);
  // Volta ao tamanho real da janela (a tela do runner, 1024×768): o que o usuário vê nela, sem emulação.
  await clearSize(session);
  await sleep(1200);
  const narrow = (await session.evaluate(LOOK).catch(() => null)) as Record<string, unknown> | null;
  const narrowShot = await shoot(session, "screens-home-1024", "a janela real (1024×768 no runner)");
  visits.push({ path: "1024x768", native: true, look: narrow, shot: narrowShot?.file ?? null });
  visits.push({ path: "native-size", look: native, shot: null });
  data.visits = visits;
  r.console.push(...session.takeConsole());
  session.close();
  const seenScreens = visits.filter((v) => typeof v.shot === "string").length;
  const settledScreens = visits.filter((v) => v.settled === true).length;
  const withErrors = visits.filter((v) => Array.isArray(v.console) && v.console.length > 0).length;
  end(
    r,
    seenScreens >= 5,
    `${seenScreens} telas fotografadas, ${settledScreens} assentaram, ${withErrors} com erro de console, num espaço de ${String(orgId).slice(0, 8)}`,
    data,
  );
}

async function scenarioText(site: WindowInfo): Promise<void> {
  const r = begin("text-and-fonts");
  const session = new Session(site.target);
  await session.open();
  await watch(session);
  const report = (await session
    .evaluate(`(() => {
      const html = document.documentElement;
      const sans = getComputedStyle(html).getPropertyValue('--font-sans').trim();
      const interLoaded = document.fonts ? [...document.fonts].filter((f) => /Inter/i.test(f.family) && f.status === 'loaded').length : -1;
      const manropeLoaded = document.fonts ? [...document.fonts].filter((f) => /Manrope/i.test(f.family) && f.status === 'loaded').length : -1;
      // Texto que transborda o seu próprio bloco (o clássico "…" que corta): procura nós visíveis com scrollWidth maior.
      const clipped = [];
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let node;
      let checked = 0;
      while ((node = walker.nextNode()) && checked < 4000) {
        const el = node.parentElement;
        if (!el) continue;
        const style = getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || el.closest('svg')) continue;
        const box = el.getBoundingClientRect();
        if (box.width < 8 || box.height < 8) continue;
        checked += 1;
        if (el.scrollWidth > el.clientWidth + 2 && style.overflowX === 'hidden' && style.textOverflow !== 'ellipsis') {
          clipped.push({ tag: el.tagName, cls: String(el.className).slice(0, 60), text: (node.textContent || '').trim().slice(0, 60), sw: el.scrollWidth, cw: el.clientWidth });
        }
      }
      // Fontes realmente usadas na página: as famílias do corpo e dos títulos.
      const bodyFont = getComputedStyle(document.body).fontFamily;
      const h1 = document.querySelector('h1, .vd-wspill__text, .frun__title');
      const titleFont = h1 ? getComputedStyle(h1).fontFamily : null;
      // Barra de rolagem: a do Chromium ou a desenhada (components.css esconde a barra que rola para o lado).
      const sc = document.querySelector('.sidebar, .chat-scroll, main');
      const scrollbarWidth = sc ? sc.offsetWidth - sc.clientWidth : null;
      return { sans, interLoaded, manropeLoaded, bodyFont, titleFont, clipped: clipped.slice(0, 15), clippedCount: clipped.length, checked, scrollbarWidth };
    })()`)
    .catch(() => null)) as Record<string, unknown> | null;
  await shoot(session, "text-1280", "texto e fontes a 1280");
  r.console.push(...session.takeConsole());
  session.close();
  const clippedCount = Number(report?.clippedCount ?? 0);
  end(
    r,
    Boolean(report),
    report
      ? `fonte sans "${String(report.bodyFont)}"; Inter carregada ${String(report.interLoaded)}; Manrope ${String(report.manropeLoaded)}; ${clippedCount} texto(s) cortado(s)`
      : "não foi possível ler a página",
    { report },
  );
}

/**
 * Um download: o `audit/export` (CSV) é servido pelo próprio servidor com `Content-Disposition: attachment`, então ele
 * cai onde o app salva. Confere `%USERPROFILE%\Downloads` e o que a tela diz.
 */
async function scenarioDownload(site: WindowInfo): Promise<void> {
  const r = begin("download");
  const session = new Session(site.target);
  await session.open();
  await watch(session);
  const me = (await session
    .evaluate("fetch('/api/app/me').then(r => r.ok ? r.json() : null).catch(() => null)", 15_000)
    .catch(() => null)) as { organizations?: Array<{ id: string }> } | null;
  const orgId = me?.organizations?.[0]?.id ?? null;
  if (!orgId) {
    session.close();
    end(r, false, "sem espaço de trabalho para baixar");
    return;
  }
  // Onde o app salva: `app.getPath("downloads")`. No Windows é a pasta conhecida do perfil (independente do HOME
  // que a home do teste sobrepõe); nos outros é `~/Downloads`.
  const downloadsDir =
    process.platform === "win32" && process.env.USERPROFILE
      ? join(process.env.USERPROFILE, "Downloads")
      : join(home, "Downloads");
  const before = existsSync(downloadsDir) ? readdirSync(downloadsDir) : [];
  // O caminho do usuário: Configurações › Auditoria › Exportar › CSV, o botão do próprio app (`fileSaver.save`, um
  // `<a download>`), e o `will-download` da janela pega o arquivo. Antes, a rota é lida por `fetch` só para saber o
  // que ela responde (um 403 não baixa nada).
  const probe = (await session
    .evaluate(
      `fetch('/api/app/organizations/${orgId}/audit/export?format=csv', { credentials: 'same-origin' })
         .then(async (r) => ({ status: r.status, disposition: r.headers.get('content-disposition'), type: r.headers.get('content-type') }))
         .catch((e) => ({ status: -1, error: String(e) }))`,
      25_000,
    )
    .catch(() => null)) as Record<string, unknown> | null;
  await visit(session, `/org/${orgId}/settings/audit`, "download-settings-audit", 15_000);
  const exportClicked = await (async () => {
    // O botão "Exportar" (aria-label `audit.export.label`, title `audit.export.hint`): abre o menu, e o CSV é a escolha.
    const hit = await session
      .evaluate(
        `(() => {
          const buttons = [...document.querySelectorAll('button, [role=button]')];
          const b = buttons.find((n) => /export|exportar/i.test((n.getAttribute('aria-label') || '') + ' ' + (n.textContent || '')));
          if (!b) return 'no-export-button';
          b.click();
          return 'opened export menu';
        })()`,
        8_000,
      )
      .catch(() => "error");
    await sleep(900);
    const csv = await (async () => {
      for (const word of ["CSV", "csv"]) {
        const chosen = await clickInside(session, word);
        if (chosen !== "none") return `clicked ${word}: ${chosen}`;
      }
      return "no CSV item";
    })();
    return `${hit}; ${csv}`;
  })();
  // Se o menu não abriu (ou o botão não está nesta seção), o mesmo `<a download>` que o app usa, montado à mão.
  if (/no-export-button|no CSV item/.test(exportClicked)) {
    await session
      .evaluate(
        `(() => {
          const a = document.createElement('a');
          a.href = '/api/app/organizations/${orgId}/audit/export?format=csv';
          a.download = 'auditoria.csv';
          a.rel = 'noopener';
          document.body.append(a);
          a.click();
          a.remove();
          return 'fallback link';
        })()`,
        8_000,
      )
      .catch(() => {});
  }
  let landed: string[] = [];
  for (let until = Date.now() + 25_000; Date.now() < until && landed.length === 0; ) {
    await sleep(1000);
    const now = existsSync(downloadsDir) ? readdirSync(downloadsDir) : [];
    landed = now.filter((f) => !before.includes(f));
  }
  // O aviso do próprio site ("Salvo em Downloads", com o nome e "Mostrar na pasta"), se houver.
  const toast = (await session
    .evaluate(
      "(() => { const all = [...document.querySelectorAll('[role=status], .toast, [data-download-toast], .download-toast')].map((n) => (n.textContent || '').trim()).filter(Boolean); return all.slice(0, 3).join(' | ').slice(0, 240); })()",
      8_000,
    )
    .catch(() => "")) as string;
  await sleep(800);
  await shoot(session, "download", "depois do download");
  r.console.push(...session.takeConsole());
  session.close();
  const size =
    landed[0] && existsSync(join(downloadsDir, landed[0])) ? statSync(join(downloadsDir, landed[0])).size : 0;
  end(
    r,
    landed.length > 0,
    landed.length > 0
      ? `${landed[0]} em ${basename(downloadsDir)} (${size} bytes); aviso na tela: ${toast ? JSON.stringify(toast) : "nenhum"}`
      : `nada caiu em ${downloadsDir} (antes: ${before.length} arquivo(s)); aviso: ${toast ? JSON.stringify(toast) : "nenhum"}; rota ${JSON.stringify(probe)}; ${exportClicked}`,
    { downloadsDir, landed, size, before, toast, probe, exportClicked },
  );
}

async function scenarioConsoleDuring(site: WindowInfo): Promise<void> {
  const r = begin("console-clean");
  const session = new Session(site.target);
  await session.open();
  await watch(session);
  // Navega por algumas telas e junta os erros que aparecerem.
  const me = (await session
    .evaluate("fetch('/api/app/me').then(r => r.ok ? r.json() : null).catch(() => null)", 15_000)
    .catch(() => null)) as { organizations?: Array<{ id: string }> } | null;
  const orgId = me?.organizations?.[0]?.id ?? null;
  const paths = orgId
    ? [`/org/${orgId}/home`, `/org/${orgId}/team`, `/org/${orgId}/drive`, `/org/${orgId}/settings`]
    : ["/login"];
  for (const path of paths) {
    await visit(session, path, `console${path.replaceAll("/", "-")}`, 8000);
    await sleep(800);
  }
  const lines = session.takeConsole();
  session.close();
  for (const line of lines) r.console.push(line);
  const errors = lines.filter((l) => l.level === "error" || l.level === "exception" || l.level === "log:error");
  end(r, errors.length === 0, `${lines.length} linha(s) de console, ${errors.length} erro(s)`, {
    lines: lines.slice(0, 40),
  });
}

// ───────────────────────────── o programa ─────────────────────────────

let run: Run | null = null;
let setup: SetupOutcome = { ok: false, why: "not run", ms: 0, details: "", output: "" };
let ok = false;
try {
  console.log("abrindo o app");
  const started = await launch();
  run = started;
  console.log("setup: pedindo o 'Rodar o DougBot neste computador'");
  setup = await runSetup(started);
  console.log(`setup: ${setup.ok ? "done" : "failed"} ${setup.why} em ${(setup.ms / 1000).toFixed(1)} s`);
  console.log("──── Copy details ────");
  console.log(setup.details || "(none)");
  if (setup.ok) {
    const site = await siteWindow(started.port, 120_000);
    if (site) {
      // Um cenário que quebra não leva os outros: cada um anota o seu e segue.
      await step("first-open", () => scenarioFirstOpen(started, site, setup));
      await step("titlebar", () => scenarioTitleBar(site.target));
      await step("sign-in", () => scenarioSignIn(site));
      await step("onboarding", () => scenarioOnboarding(site));
      await step("workspace-screens", () => scenarioWorkspace(site));
      await step("text-and-fonts", () => scenarioText(site));
      await step("download", () => scenarioDownload(site));
      await step("console-clean", () => scenarioConsoleDuring(site));
    } else {
      const r = begin("first-open");
      end(r, false, "o setup terminou, mas nenhuma janela do site apareceu");
    }
    await step("second-open", () => scenarioSecondOpen(started));
    await step("crash-open", () => scenarioCrashOpen(started));
    ok = results.some((x) => x.id === "first-open" && x.pass);
  } else {
    await shootFromAny(started.port, "setup-failed", "o setup não terminou");
  }
} catch (error) {
  console.log(`qa: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
} finally {
  if (run && run.child.exitCode === null) {
    try {
      await quit(run);
    } catch {
      run.child.kill("SIGKILL");
    }
  }
  killRunner();
  await sleep(1500);
  // A home: guardada quando o setup falha (para inspeção), apagada quando tudo correu.
  if (setup.ok) {
    try {
      rmSync(home, { recursive: true, force: true });
    } catch {
      // Um arquivo ainda em uso: fica.
    }
  } else {
    console.log(`home kept: ${home}`);
  }
}

/** Uma foto de qualquer janela que mostre o app (para quando o setup falha). */
async function shootFromAny(port: number, name: string, note: string): Promise<void> {
  for (const win of await windowsOf(port)) {
    const session = new Session(win.target);
    try {
      await session.open();
      await watch(session);
      await shoot(session, `${name}-${win.label ?? "page"}`, note);
      if (current) current.console.push(...session.takeConsole());
    } catch {
      // Segue.
    } finally {
      session.close();
    }
  }
}

// As anotações do próprio app (o que o `Copy details` mostra: o servidor daqui, reinícios, saídas) e o log do servidor.
try {
  const notes = await appNotes(run?.port ?? 0);
  if (notes) writeFileSync(join(outDir, "app-diagnostics.txt"), notes);
} catch {
  // Sem anotações.
}
try {
  const serverLog = readFileSync(join(home, ".agentes", "logs", "server.log"), "utf8");
  writeFileSync(join(outDir, "server.log"), serverLog.slice(-200_000));
} catch {
  // Sem log do servidor.
}

// O results.json: cada cenário com o que viu. `elapsedMs` diz quanto o app levou desde o lançamento.
const summary = {
  program,
  homeName: homeName ?? null,
  startedAt,
  finishedAt: new Date().toISOString(),
  platform: process.platform,
  arch: process.arch,
  setup: { ok: setup.ok, why: setup.why, ms: setup.ms, details: setup.details.split("\n").slice(0, 20) },
  passed: results.filter((r) => r.pass).length,
  failed: results.filter((r) => !r.pass).length,
  results,
};
writeFileSync(join(outDir, "results.json"), JSON.stringify(summary, null, 2));
// Copia o log da janela, se houver algo a dizer.
try {
  const log = readWindowLog();
  if (log) writeFileSync(join(outDir, "window.log"), log);
} catch {
  // Sem log.
}
console.log(`\nqa: ${summary.passed} passou, ${summary.failed} falhou; arquivos em ${outDir}`);
process.exit(ok ? 0 : 1);
