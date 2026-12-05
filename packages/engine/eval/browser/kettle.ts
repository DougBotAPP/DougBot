/**
 * The "kettle shop": five fixed steps on a page with a slow banner (1.2 s) and prices that come
 * after a click (0.5 s), timed through the real screen layer (ADR 0054): targets in words, the
 * settling after each action, the look. No model decides between steps; this measures the
 * browser's own share of a task.
 *
 *   bun run packages/engine/eval/browser/kettle.ts
 *
 * Needs TYPESAFE_API_KEY (Jev finds the targets) and `agent-browser` (`AGENT_BROWSER_BIN`).
 */

import type { BrowserBatchCommand } from "@dougbot/adapters";
import { type BrowserLink, browserSurface, LOOK, observationOf } from "../../src/browser/surface";
import { createTargetCache, runPlan, type ScreenStep } from "../../src/screen";
import { cli, cliLink, jevJudge, newJudgeLog, newMeter, p50, sum, writeReport } from "./harness";

const RUNS = Number(process.env.EVAL_KETTLE_RUNS ?? 3);
const RTT_MS = Number(process.env.EVAL_BROWSER_RTT_MS ?? 60);
const BANNER_MS = 1200;
const PRICES_MS = 500;

const shell = (title: string, body: string) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>
<style>body{font-family:sans-serif;margin:0}header{background:#36c;color:#fff;padding:8px}main{padding:12px}</style></head>
<body><header>Kettle shop</header><main>${body}<p><img src="/banner.png?${Math.random()}" alt="Slow banner" width="200" height="30"></p></main></body></html>`;

const KETTLES = ["Blue", "Red", "Green", "Black", "White"];
const pages: Record<string, string> = {
  "/": shell(
    "Welcome",
    `<h1>Welcome</h1><form action="/search"><input name="q" aria-label="Search kettles"> <button>Search</button></form>`,
  ),
  "/search": shell(
    "Results",
    `<h1>Results for kettle</h1><ul>${KETTLES.map((k) => `<li><a href="/kettle/${k.toLowerCase()}">${k} kettle</a></li>`).join("")}</ul>`,
  ),
  "/kettle/blue": shell("Blue kettle", `<h1>Blue kettle</h1><p>Price: 40 EUR</p><button>Add to cart</button>`),
  "/prices": shell(
    "Prices",
    `<h1>Prices</h1><button id="lp">Load prices</button><p id="p">No prices yet</p><button>Load stock</button><p>No stock yet</p>
<script>document.getElementById("lp").onclick=async()=>{const r=await fetch("/api/prices");document.getElementById("p").textContent="Prices loaded: "+(await r.text())}</script>`,
  ),
};
// 1×1 PNG.
const PNG = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="),
  (c) => c.charCodeAt(0),
);

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const p = new URL(req.url).pathname;
    if (p === "/banner.png") {
      await Bun.sleep(BANNER_MS);
      return new Response(PNG, { headers: { "content-type": "image/png", "cache-control": "no-store" } });
    }
    if (p === "/api/prices") {
      await Bun.sleep(PRICES_MS);
      return new Response("39 EUR");
    }
    const html = pages[p];
    return html
      ? new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } })
      : new Response("not found", { status: 404 });
  },
});
const url = `http://127.0.0.1:${server.port}`;

const STEPS: ScreenStep[] = [
  { do: "open", url: `${url}/` },
  { do: "fill", target: "the search box", text: "kettle" },
  { do: "press", key: "Enter" },
  { do: "click", target: "the Blue kettle link" },
  { do: "open", url: `${url}/prices` },
  { do: "click", target: "the Load prices button" },
];

/**
 * `EVAL_FAST_OPEN=1`: what an `open` would cost if it returned once the document is there instead of
 * after every image (the browser's own load event): here a script navigation, the estimate only (the
 * runner checks the site of a real `open`, which a script would go around).
 */
const FAST_OPEN = process.env.EVAL_FAST_OPEN === "1";
function fastOpen(link: BrowserLink): BrowserLink {
  if (!FAST_OPEN) return link;
  const swap = (c: BrowserBatchCommand): BrowserBatchCommand =>
    c.command === "open" ? { ...c, command: "eval", args: [`location.href = ${JSON.stringify(c.args[0])}; 1`] } : c;
  return { ...link, act: (c) => link.act(swap(c)), batch: (cs) => link.batch(cs.map(swap)) };
}

const runs: Record<string, unknown>[] = [];
try {
  await cli(["open", "about:blank"]); // the browser started, outside the timing
  for (let run = 0; run < RUNS; run++) {
    const meter = newMeter();
    const log = newJudgeLog();
    const surface = browserSurface({ link: fastOpen(cliLink({ rttMs: RTT_MS, fast: true, meter })) });
    // A fresh memory each run: every target found again (the worst case; the site memory makes later runs cheaper).
    const cache = createTargetCache();
    const t0 = performance.now();
    const report = await runPlan(
      { judge: jevJudge(log), orgId: "eval", agentId: "eval", runId: `kettle-${run}`, surface, cache, scope: "kettle" },
      STEPS,
    );
    const ms = performance.now() - t0;
    const seen = await cli([LOOK.command, ...LOOK.args]);
    const text = JSON.stringify(observationOf(seen.data) ?? {});
    const byCommand: Record<string, number> = {};
    for (const c of meter.commands) byCommand[c.command] = (byCommand[c.command] ?? 0) + c.ms;
    runs.push({
      ms: Math.round(ms),
      stopped: report.stopped?.reason ?? null,
      saw: /Prices loaded: 39 EUR/.test(text)
        ? "Prices loaded: 39 EUR"
        : /No prices yet/.test(text)
          ? "No prices yet"
          : "?",
      via: report.steps.map((s) => `${s.step.do}:${s.via ?? "-"}`),
      browserMs: sum(meter.commands.map((c) => c.ms)),
      commands: meter.commands.length,
      roundTrips: meter.roundTrips,
      byCommand,
      jevMs: sum(log.calls.map((c) => c.ms)),
      jevCalls: log.calls.length,
      trail: meter.commands.map((c) => `${c.command}:${c.ms}`),
    });
    console.log(JSON.stringify(runs.at(-1)));
  }
  const total = runs.map((r) => r.ms as number);
  const out = { rttMs: RTT_MS, p50Ms: p50(total), runs };
  console.log(`p50 ${p50(total)} ms over ${RUNS} runs`);
  console.log(await writeReport("kettle", out));
} finally {
  server.stop(true);
  await cli(["close"]);
}
