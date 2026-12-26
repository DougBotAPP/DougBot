import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACCOUNT_CHROME_FLAGS, ACCOUNT_FILE, cookiesOf, forgetAccount, holdsSignIn, keepAccount } from "./account";

/**
 * Signing the bot in to its own Google account, once, by a person (docs/adr/doug-0126-meeting-bot.md, addendum
 * 2026-12-15, "A Google account for the bot"):
 *
 *   docker compose run --rm --service-ports meeting-bot-sign-in            (and open the address it prints)
 *   docker compose run --rm meeting-bot-sign-in bun sign-in.ts --forget    (takes the account away)
 *
 * The page shows the container's own browser and passes on clicks and keys: nothing drives the sign-in, nothing reads
 * what is typed, and of the browser only its cookies stay.
 */
const WIDTH = 1100;
const HEIGHT = 780;
const SIGN_IN_URL = "https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fmyaccount.google.com%2F";
const WRITTEN_MS = 35_000;
const JPEG_SOI = Buffer.from([0xff, 0xd8]);
const JPEG_EOI = Buffer.from([0xff, 0xd9]);
const MAX_CAPTURE_BUF = 4 * 1024 * 1024;

/** Incrementally extracts the newest complete JPEG frame (SOI `ff d8` .. EOI `ff d9`) from an image2pipe MJPEG stream. */
export function consumeJpegFrames(
  prev: Buffer,
  chunk: Uint8Array,
): { rest: Buffer; latest: Uint8Array<ArrayBuffer> | null } {
  let buf = prev.length > 0 ? Buffer.concat([prev, chunk]) : Buffer.from(chunk);
  let latest: Uint8Array<ArrayBuffer> | null = null;
  for (;;) {
    const start = buf.indexOf(JPEG_SOI);
    if (start < 0) {
      buf = buf.length > 0 && buf[buf.length - 1] === 0xff ? buf.subarray(buf.length - 1) : Buffer.alloc(0);
      break;
    }
    if (start > 0) buf = buf.subarray(start);
    const end = buf.indexOf(JPEG_EOI, 2);
    if (end < 0) {
      if (buf.length > MAX_CAPTURE_BUF) buf = Buffer.alloc(0);
      break;
    }
    latest = new Uint8Array(buf.subarray(0, end + 2));
    buf = buf.subarray(end + 2);
  }
  return { rest: buf, latest };
}
/** The keys the page passes on by name. Everything else is typed as text. */
const KEYS: Record<string, string> = {
  Enter: "Return",
  Backspace: "BackSpace",
  Delete: "Delete",
  Tab: "Tab",
  Escape: "Escape",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  ArrowUp: "Up",
  ArrowDown: "Down",
  Home: "Home",
  End: "End",
};

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>DougBot Notes</title><style>
body{margin:0;padding:24px;font:16px/1.5 system-ui,sans-serif;background:#101312;color:#f2f5f3}
main{max-width:${WIDTH}px;margin:auto}h1{font-size:20px;margin:0 0 4px}p{margin:0 0 16px;color:#b9c2bd}
#s{display:block;width:100%;aspect-ratio:${WIDTH}/${HEIGHT};border-radius:12px;background:#fff;cursor:pointer;outline:none}
#s:focus{box-shadow:0 0 0 3px #c6f24e}button{height:40px;padding:0 16px;margin:16px 0 0;border:0;border-radius:12px;
background:#c6f24e;color:#101312;font:600 16px system-ui;cursor:pointer}#m{margin:16px 0 0;color:#f2f5f3}</style></head>
<body><main><h1 id="t"></h1><p id="p"></p><img id="s" tabindex="0" alt=""><button id="d"></button><p id="m" role="status"></p></main>
<script>
const pt=/^pt/i.test(navigator.language),$=(i)=>document.getElementById(i),k=location.hash.slice(1);
const say=(p,e)=>pt?p:e;
$("t").textContent=say("Conta Google do bot de reuniões","The meeting bot's Google account");
$("p").textContent=say("Clique na tela abaixo e entre com a conta que o bot vai usar. Use uma conta só dele, nunca a sua.","Click the screen below and sign in with the account the bot will use. Give it one of its own, never yours.");
$("d").textContent=say("Já entrei","I've signed in");$("s").alt=say("Navegador do bot","The bot's browser");
const call=(path,body)=>fetch(path,{method:"POST",headers:{"x-key":k},body:JSON.stringify(body||{})});
let over=false,queue=Promise.resolve();const act=(b)=>{queue=queue.then(()=>call("/do",b)).catch(()=>{})};
async function draw(){while(!over){try{const r=await call("/screen");if(r.status===403){over=true;$("m").textContent=say("Abra o endereço completo que apareceu no terminal.","Open the whole address the terminal printed.");break}
if(r.ok){const u=URL.createObjectURL(await r.blob()),o=$("s").src;$("s").src=u;if(o)URL.revokeObjectURL(o)}}catch{}await new Promise((r)=>setTimeout(r,250))}}
$("s").onclick=(e)=>{const b=$("s").getBoundingClientRect();$("s").focus();act({x:(e.clientX-b.left)/b.width,y:(e.clientY-b.top)/b.height})};
$("s").addEventListener("wheel",(e)=>{e.preventDefault();act({scroll:e.deltaY>0?1:-1})},{passive:false});
$("s").onkeydown=(e)=>{if((e.ctrlKey||e.metaKey)&&!e.altKey)return;if(e.key.length===1){e.preventDefault();act({text:e.key})}else if(${JSON.stringify(Object.keys(KEYS))}.includes(e.key)){e.preventDefault();act({key:e.key,shift:e.shiftKey})}};
addEventListener("paste",(e)=>{const t=e.clipboardData.getData("text");if(t){e.preventDefault();act({text:t})}});
$("d").onclick=async()=>{$("d").disabled=true;$("m").textContent=say("Conferindo… leva até meio minuto.","Checking… it takes up to half a minute.");await queue;const r=await call("/done").then((r)=>r.json(),()=>({}));
if(r.ok){over=true;$("s").remove();$("d").remove();$("m").textContent=say("Pronto. O bot entra com essa conta a partir da próxima reunião. Pode fechar esta página.","Done. The bot uses this account from its next meeting on. You can close this page.")}
else{$("d").disabled=false;$("m").textContent=say("Ainda não há uma conta conectada nessa tela. Termine de entrar e aperte de novo.","No account is signed in on that screen yet. Finish signing in and press again.")}};
draw();</script></body></html>`;

export interface SignIn {
  port: number;
  key: string;
  /** True once the account is kept. */
  finished: Promise<boolean>;
  stop(): Promise<void>;
}

export async function startSignIn(
  opts: {
    port?: number;
    hostname?: string;
    accountFile?: string;
    url?: string;
    displayNum?: number;
    writtenMs?: number;
    /** Test-only: more for Chrome's command line. */
    flags?: string[];
  } = {},
): Promise<SignIn> {
  const accountFile = opts.accountFile ?? ACCOUNT_FILE;
  const display = `:${opts.displayNum ?? 80}`;
  const key = randomBytes(18).toString("base64url");
  const dir = mkdtempSync(join(tmpdir(), "dougbot-sign-in-"));
  mkdirSync(join(dir, "Default"), { recursive: true });
  const env = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: dir,
    DISPLAY: display,
    LANG: "C.UTF-8",
    XDG_CONFIG_HOME: join(dir, "config"),
    XDG_CACHE_HOME: join(dir, "cache"),
  };
  const quiet = { env, stdout: "ignore", stderr: "ignore" } as const;
  const xvfb = Bun.spawn(
    ["Xvfb", display, "-screen", "0", `${WIDTH}x${HEIGHT}x24`, "-nolisten", "tcp", "-noreset"],
    quiet,
  );
  await Bun.sleep(400);

  const open = (url: string) =>
    Bun.spawn(
      [
        process.env.CHROME_BIN || "google-chrome",
        `--user-data-dir=${dir}`,
        ...ACCOUNT_CHROME_FLAGS,
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--disable-notifications",
        "--no-first-run",
        "--no-default-browser-check",
        "--window-position=0,0",
        `--window-size=${WIDTH},${HEIGHT}`,
        ...(opts.flags ?? []),
        `--app=${url}`,
      ],
      quiet,
    );
  const chrome = open(opts.url ?? SIGN_IN_URL);
  const closeChrome = async () => {
    chrome.kill();
    await Promise.race([chrome.exited, Bun.sleep(5000)]);
    if (chrome.exitCode === null && chrome.signalCode === null) chrome.kill("SIGKILL");
  };

  const xdotool = async (args: string[], stdin?: string) => {
    const p = Bun.spawn(["xdotool", ...args], { ...quiet, stdin: stdin === undefined ? "ignore" : new Blob([stdin]) });
    await p.exited;
  };
  // With no window manager, a bubble of Chrome's own can take the keys: they go to the window under the pointer.
  const keys = async (args: string[], stdin?: string) => {
    const p = Bun.spawn(["xdotool", "getmouselocation", "--shell"], { env, stdout: "pipe", stderr: "ignore" });
    const under = /WINDOW=(\d+)/.exec(await new Response(p.stdout).text())?.[1];
    await xdotool([...(under ? ["windowfocus", under, "sleep", "0.03"] : []), ...args], stdin);
  };
  let stopped = false;
  let latestFrame: Uint8Array<ArrayBuffer> | null = null;
  let captureProc: ReturnType<typeof Bun.spawn> | null = null;

  const startCapture = () => {
    if (stopped || captureProc) return;
    const p = Bun.spawn(
      [
        "ffmpeg",
        "-loglevel",
        "error",
        "-f",
        "x11grab",
        "-framerate",
        "4",
        "-video_size",
        `${WIDTH}x${HEIGHT}`,
        "-i",
        display,
        "-c:v",
        "mjpeg",
        "-q:v",
        "5",
        "-f",
        "image2pipe",
        "-",
      ],
      { env, stdout: "pipe", stderr: "ignore" },
    );
    captureProc = p;
    const reader = p.stdout.getReader();
    let rest: Buffer = Buffer.alloc(0);
    void (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const next = consumeJpegFrames(rest, value);
          rest = next.rest;
          if (next.latest) latestFrame = next.latest;
        }
      } catch {
        // Pipe closed on shutdown or process exit.
      } finally {
        reader.releaseLock();
        if (captureProc === p) captureProc = null;
      }
    })();
  };

  const stopCapture = async () => {
    stopped = true;
    const p = captureProc;
    captureProc = null;
    if (!p) return;
    p.kill();
    await Promise.race([p.exited, Bun.sleep(2000)]);
    if (p.exitCode === null && p.signalCode === null) p.kill("SIGKILL");
  };

  startCapture();

  const screen = async () => {
    if (latestFrame) return latestFrame;
    if (!captureProc && !stopped) startCapture();
    const p = Bun.spawn(
      ["ffmpeg", "-loglevel", "error", "-f", "x11grab", "-video_size", `${WIDTH}x${HEIGHT}`, "-i", display].concat([
        "-frames:v",
        "1",
        "-q:v",
        "5",
        "-c:v",
        "mjpeg",
        "-f",
        "image2pipe",
        "-",
      ]),
      { env, stdout: "pipe", stderr: "ignore" },
    );
    const frame = (await new Response(p.stdout).bytes()) as Uint8Array<ArrayBuffer>;
    if (frame.length > 0 && !latestFrame) latestFrame = frame;
    return frame;
  };
  const share = (n: unknown, size: number) => String(Math.round(Math.min(1, Math.max(0, Number(n) || 0)) * (size - 1)));

  let finish: (kept: boolean) => void = () => {};
  const finished = new Promise<boolean>((resolve) => {
    finish = resolve;
  });
  let checking = false;

  const server = Bun.serve({
    hostname: opts.hostname ?? "0.0.0.0",
    port: opts.port ?? Number(process.env.SIGN_IN_PORT || 8093),
    maxRequestBodySize: 16 * 1024,
    idleTimeout: 60,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      if (req.method === "GET" && pathname === "/") {
        return new Response(PAGE, {
          headers: {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
            "x-frame-options": "DENY",
            "referrer-policy": "no-referrer",
          },
        });
      }
      const given = Buffer.from(req.headers.get("x-key") ?? "");
      const right = Buffer.from(key);
      if (given.length !== right.length || !timingSafeEqual(given, right)) return new Response(null, { status: 403 });
      if (req.method !== "POST") return new Response(null, { status: 405 });

      if (pathname === "/screen") {
        const image = await screen();
        if (image.length === 0) return new Response(null, { status: 503 });
        return new Response(image as Uint8Array<ArrayBuffer>, {
          headers: { "content-type": "image/jpeg", "cache-control": "no-store" },
        });
      }
      if (pathname === "/do") {
        const act = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        if (typeof act.text === "string") await keys(["type", "--delay", "20", "--file", "-"], act.text.slice(0, 500));
        else if (typeof act.key === "string" && Object.hasOwn(KEYS, act.key))
          await keys(["key", `${act.shift === true ? "shift+" : ""}${KEYS[act.key]}`]);
        else if (typeof act.scroll === "number") await xdotool(["click", act.scroll > 0 ? "5" : "4"]);
        else if (act.x !== undefined && act.y !== undefined)
          await xdotool(["mousemove", share(act.x, WIDTH), share(act.y, HEIGHT), "click", "1"]);
        return Response.json({ ok: true });
      }
      if (pathname === "/done") {
        if (checking) return Response.json({ ok: false });
        checking = true;
        // Chrome writes new cookies down every half minute, and none as it is told to go.
        const until = Date.now() + (opts.writtenMs ?? WRITTEN_MS);
        while (!holdsSignIn(cookiesOf(dir)) && Date.now() < until) await Bun.sleep(500);
        const kept = keepAccount(dir, accountFile);
        if (kept) setTimeout(() => finish(true), 500);
        checking = false;
        return Response.json({ ok: kept });
      }
      return new Response(null, { status: 404 });
    },
  });

  return {
    port: server.port ?? 0,
    key,
    finished,
    async stop() {
      server.stop(true);
      await stopCapture();
      await closeChrome();
      xvfb.kill();
      rmSync(dir, { recursive: true, force: true });
      finish(false);
    },
  };
}

if (import.meta.main) {
  if (process.argv.includes("--forget")) {
    forgetAccount();
    console.log("The meeting bot has no Google account now: it joins as a guest.");
  } else {
    const signIn = await startSignIn();
    const port = process.env.SIGN_IN_PUBLIC_PORT || String(signIn.port);
    console.log(`Open this on the machine DougBot runs on (or through an SSH tunnel to port ${port}) and sign in:`);
    console.log(`\n  http://127.0.0.1:${port}/#${signIn.key}\n`);
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => void signIn.stop());
    const kept = await signIn.finished;
    console.log(kept ? "Kept. The bot uses this account from its next meeting on." : "Stopped with no account kept.");
    await signIn.stop();
    process.exit(kept ? 0 : 1);
  }
}
