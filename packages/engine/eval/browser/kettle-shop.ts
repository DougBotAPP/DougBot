/**
 * The "kettle shop" (ADR 0054 benchmark): a local shop with a slow banner on every page (1.2 s) and
 * prices that come 0.5 s after a click, and the five steps a person would take there (open, search
 * "kettle", open the Blue kettle, open the prices, load them). Timed through the real screen layer:
 * targets in words, the settling after each action, the look. No model decides between steps, so
 * this measures the browser's own share of a task. Run through `agent-browser` alone
 * (`kettle.ts`) or through the runner as computers run it (`apps/server/scripts/kettle-runner.ts`).
 */
import type { BrowserLink } from "../../src/browser/surface";
import { browserSurface } from "../../src/browser/surface";
import {
  createTargetCache,
  runPlan,
  type ScreenObservation,
  type ScreenStep,
  type TargetCache,
} from "../../src/screen";
import { jevJudge, newJudgeLog, p50, sum } from "./harness";

export const BANNER_MS = 1200;
export const PRICES_MS = 500;

const shell = (title: string, body: string) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>
<style>body{font-family:sans-serif;margin:0;background:#f4f2ee}header{background:#36c;color:#fff;padding:10px 14px;font-weight:600}main{padding:14px}h1{font-size:20px}</style></head>
<body><header>Kettle shop</header><main>${body}<p><img src="/banner.png" alt="Slow banner" width="200" height="30" style="background:#e6b04a"></p></main></body></html>`;

const KETTLES = ["Blue", "Red", "Green", "Black", "White"];
const PAGES: Record<string, string> = {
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

/**
 * The shop on this machine (`host`: another address the browser reaches it on; `port`: 0 for a free one; `price`: what
 * "Load prices" answers, another each time for a test an agent mustn't answer from its memory).
 */
export function startKettleShop(host = "127.0.0.1", port = 0, price = () => "39 EUR") {
  const server = Bun.serve({
    port,
    hostname: host,
    async fetch(req) {
      const p = new URL(req.url).pathname;
      if (p === "/banner.png") {
        await Bun.sleep(BANNER_MS);
        return new Response(PNG, { headers: { "content-type": "image/png", "cache-control": "no-store" } });
      }
      if (p === "/api/prices") {
        await Bun.sleep(PRICES_MS);
        return new Response(price(), { headers: { "cache-control": "no-store" } });
      }
      const html = PAGES[p];
      return html
        ? new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } })
        : new Response("not found", { status: 404 });
    },
  });
  return { url: `http://${host}:${server.port}`, stop: () => server.stop(true) };
}

export const kettleSteps = (url: string): ScreenStep[] => [
  { do: "open", url: `${url}/` },
  { do: "fill", target: "the search box", text: "kettle" },
  { do: "press", key: "Enter" },
  { do: "click", target: "the Blue kettle link" },
  { do: "open", url: `${url}/prices` },
  { do: "click", target: "the Load prices button" },
];

/** What the plan's last look showed of the prices: the right answer, the competitor's old mistake, or neither. */
export function sawOf(o: ScreenObservation | null): string {
  const text = JSON.stringify(o ?? {});
  if (/Prices loaded: 39 EUR/.test(text)) return "Prices loaded: 39 EUR";
  if (/No prices yet/.test(text)) return "No prices yet";
  return "?";
}

export interface KettleRun {
  ms: number;
  saw: string;
  stopped: string | null;
  via: string[];
  jevMs: number;
  jevCalls: number;
  /** Each step's time from the plan's start, for the recording's captions. */
  marks: { step: string; at: number }[];
  [extra: string]: unknown;
}

/**
 * `runs` plans on the shop, each with a fresh site memory (every target found again: the worst case). `link` is made
 * per run; `extra` adds what that link measured.
 */
export async function runKettle(opts: {
  url: string;
  runs: number;
  /** One site memory for every run (a task done again): targets found by Jev once, then remembered. */
  warm?: boolean;
  /** The site memory to use (a warm one carried from another call). */
  cache?: TargetCache;
  link: () => { link: BrowserLink; extra?: () => Record<string, unknown> };
  onRun?: (run: KettleRun, index: number) => void;
}): Promise<{ p50Ms: number; runs: KettleRun[] }> {
  const runs: KettleRun[] = [];
  const shared = opts.cache ?? createTargetCache();
  for (let i = 0; i < opts.runs; i++) {
    const { link, extra } = opts.link();
    const log = newJudgeLog();
    const marks: { step: string; at: number }[] = [];
    const t0 = performance.now();
    // Every action the plan takes, timed as it ends.
    const timed: BrowserLink = {
      ...link,
      async batch(commands) {
        const out = await link.batch(commands);
        const first = commands[0];
        if (first)
          marks.push({ step: `${first.command} ${first.args.join(" ").slice(0, 60)}`, at: performance.now() - t0 });
        return out;
      },
    };
    const report = await runPlan(
      {
        judge: jevJudge(log),
        orgId: "eval",
        agentId: "eval",
        runId: `kettle-${i}`,
        surface: browserSurface({ link: timed }),
        cache: opts.warm || opts.cache ? shared : createTargetCache(),
        scope: "kettle",
      },
      kettleSteps(opts.url),
    );
    const run: KettleRun = {
      ms: Math.round(performance.now() - t0),
      saw: sawOf(report.after),
      stopped: report.stopped?.reason ?? null,
      via: report.steps.map((s) => `${s.step.do}:${s.via ?? "-"}`),
      jevMs: sum(log.calls.map((c) => c.ms)),
      jevCalls: log.calls.length,
      marks: marks.map((m) => ({ ...m, at: Math.round(m.at) })),
      ...(extra?.() ?? {}),
    };
    runs.push(run);
    opts.onRun?.(run, i);
  }
  return { p50Ms: p50(runs.map((r) => r.ms)), runs };
}
