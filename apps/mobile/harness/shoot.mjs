// Headless Chrome over CDP: shoot one or more URLs at 390x844 @3x, dark or light.
// usage: node shoot.mjs --out dir --theme dark|light [--wait 4000] [--port 9333] [--jobs-file jobs.json] [name=url ...]
// Keeps one Chrome alive per call; prints console errors per page.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
const opt = (k, d) => {
  const i = args.indexOf(`--${k}`);
  if (i < 0) return d;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const out = opt("out", ".");
const theme = opt("theme", "dark");
const wait = Number(opt("wait", "5000"));
const port = Number(opt("port", String(9300 + Math.floor(Math.random() * 400))));
const width = Number(opt("w", "390"));
const height = Number(opt("h", "844"));
const scale = Number(opt("scale", "3"));
const evalJs = opt("eval", "");
// A held finger before the photo: JS that returns {x, y, dx, dy} (where to hold, how far to move), for the board's
// drags (the mockups' cronodrag and listdrag). The finger stays down while the photo is taken.
const dragJs = opt("drag", "");
// Polled until true before the settle wait: the app drew something past its splash.
const ready = opt("ready", "document.body.innerText.replace(/\\s+/g,' ').length > 40");
const settle = Number(opt("settle", "1800"));
// Chrome's phone emulation (`--mobile 1`) is off by default: it lays a page with no viewport tag (the mockups) out
// 980 wide, and sizes a fixed box (a modal's, the app's sheets) to its large viewport, below the screen. The frame,
// the scale and touch stay the phone's either way.
const mobile = opt("mobile", "0") === "1";
const jobsFile = opt("jobs-file", "");
const fileJobs = jobsFile ? JSON.parse(readFileSync(jobsFile, "utf8")) : [];
const cliJobs = args.map((a) => {
  const i = a.indexOf("=");
  return { name: a.slice(0, i), url: a.slice(i + 1) };
});
const jobs = [...fileJobs, ...cliJobs];

const prof = mkdtempSync(join(tmpdir(), "shoot-"));
const chrome = spawn(
  "google-chrome",
  [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--hide-scrollbars",
    "--lang=pt-BR",
    `--user-data-dir=${prof}`,
    `--remote-debugging-port=${port}`,
    `--window-size=${width},${height}`,
    "about:blank",
  ],
  { stdio: ["ignore", "ignore", "pipe"] },
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function json(path) {
  for (let i = 0; i < 200; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}${path}`);
      return await r.json();
    } catch {
      await sleep(50);
    }
  }
  throw new Error("chrome did not start");
}

function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let id = 0;
  const pending = new Map();
  const sessionListeners = new Map();
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    } else if (msg.method && msg.sessionId) {
      const listener = sessionListeners.get(msg.sessionId);
      if (listener) listener(msg);
    }
  };
  const ready = new Promise((r) => (ws.onopen = r));
  return {
    ready,
    send: (method, params = {}, sessionId) =>
      new Promise((resolve, reject) => {
        const mid = ++id;
        pending.set(mid, { resolve, reject });
        ws.send(JSON.stringify({ id: mid, method, params, ...(sessionId ? { sessionId } : {}) }));
      }),
    onSession: (sessionId, f) => {
      sessionListeners.set(sessionId, f);
      return () => sessionListeners.delete(sessionId);
    },
    close: () => ws.close(),
  };
}

try {
  const ver = await json("/json/version");
  const cdp = connect(ver.webSocketDebuggerUrl);
  await cdp.ready;
  for (const job of jobs) {
    const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    const s = (m, p) => cdp.send(m, p, sessionId);
    const errors = [];
    const jobWait = job.wait ?? wait;
    const jobSettle = job.settle ?? settle;
    const jobReady = job.ready ?? ready;
    const jobEval = job.eval ?? evalJs;
    const jobDrag = job.drag ?? dragJs;
    const unsub = cdp.onSession(sessionId, (msg) => {
      if (msg.method === "Runtime.consoleAPICalled" && (msg.params.type === "error" || msg.params.type === "warning")) {
        const text = msg.params.args.map((a) => a.value ?? a.description ?? "").join(" ");
        if (msg.params.type === "error") errors.push(text.slice(0, 400));
      }
      if (msg.method === "Runtime.exceptionThrown")
        errors.push(
          `EXC ${msg.params.exceptionDetails.exception?.description?.slice(0, 600) ?? msg.params.exceptionDetails.text}`,
        );
    });
    try {
      await Promise.all([
        s("Runtime.enable"),
        s("Page.enable"),
        s("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: scale, mobile }),
        s("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] }),
        s("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }),
      ]);
      await s("Page.navigate", { url: job.url });
      const t0 = Date.now();
      while (Date.now() - t0 < jobWait) {
        const r = await s("Runtime.evaluate", { expression: `Boolean(${jobReady})`, returnByValue: true }).catch(
          () => null,
        );
        if (r?.result?.value === true) break;
        await sleep(100);
      }
      await sleep(jobSettle);
      if (jobEval) {
        const r = await s("Runtime.evaluate", { expression: jobEval, awaitPromise: true, returnByValue: true });
        console.log(
          `[${job.name}] eval:`,
          JSON.stringify(r.result?.value ?? r.exceptionDetails?.text ?? null).slice(0, 4000),
        );
        await sleep(600);
      }
      if (jobDrag) {
        // The hold waits for its words to stay put, 300 ms without a move (at most 5 s): the board settles a moment after
        // it loads, and a hold at the place it left held nothing.
        const where = async () =>
          (await s("Runtime.evaluate", { expression: jobDrag, awaitPromise: true, returnByValue: true })).result?.value;
        let d = await where();
        for (let still = 0, waited = 0; still < 300 && waited < 5000; waited += 100) {
          await sleep(100);
          const next = await where();
          still = next && d && next.x === d.x && next.y === d.y ? still + 100 : 0;
          d = next;
        }
        if (d && typeof d.x === "number") {
          const at = (x, y) => [{ x, y, id: 1, radiusX: 4, radiusY: 4, force: 1 }];
          await s("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(d.x, d.y) });
          // The board lifts after a hold, then follows the finger in small steps.
          await sleep(700);
          const steps = 12;
          for (let i = 1; i <= steps; i++) {
            await s("Input.dispatchTouchEvent", {
              type: "touchMove",
              touchPoints: at(d.x + (d.dx * i) / steps, d.y + (d.dy * i) / steps),
            });
            await sleep(30);
          }
          await sleep(500);
          console.log(`[${job.name}] drag: ${JSON.stringify(d)}`);
        } else console.log(`[${job.name}] drag: nothing to hold (${JSON.stringify(d ?? null)})`);
      }
      if (!job.skipSave) {
        const shot = await s("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
        const file = join(out, `${job.name}.png`);
        writeFileSync(file, Buffer.from(shot.data, "base64"));
        console.log(
          `[${job.name}] -> ${file}${errors.length ? `\n  errors(${errors.length}): ${errors.slice(0, 6).join("\n   | ")}` : ""}`,
        );
      }
    } finally {
      unsub();
      await cdp.send("Target.closeTarget", { targetId }).catch(() => {});
    }
  }
  cdp.close();
} finally {
  chrome.kill("SIGKILL");
  await sleep(200);
  try {
    rmSync(prof, { recursive: true, force: true });
  } catch {}
}
