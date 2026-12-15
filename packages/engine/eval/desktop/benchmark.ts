import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { type ModelProvider, systemText, textOf } from "@dougbot/providers";
import { jevViaOf } from "../../src/jev-key";
import { MERCURY_FIRST_OUTPUT_MS } from "../../src/web-task";
import { openLinux } from "./linux";
import { paired, type Row, type Schedule, schedule, summarize } from "./report";
import { directTargets, loadThroughputCatalog, models, openLedger, providers, type Route, unavailable } from "./routes";
import { smoke } from "./smoke";
import { failed, type Placement, runTrial } from "./trial";
import { openWorkbench, tasks } from "./workbench";

const usage = `bun --no-env-file packages/engine/eval/desktop/benchmark.ts (--smoke | --live)
  [--surface chrome|linux] [--astra-via openai|opencode|stdin]
  [--routes astra,instant,mercury,receipt,patient,throughput] [--tasks filter,settings,ticket]
  [--rounds 2] [--warmup 1] [--timeout-ms 30000] [--max-calls 6] [--budget-usd 2]
Default chrome: Python 3, playwright 1.65.1 and Google Chrome (headless). JSON lines on stdout.
Linux: agent-desktop 1.3.1 on PATH, xvfb-run, dbus-run-session, Openbox, AT-SPI and Python 3 with GTK 3.
Each Linux attempt uses AppControl in a new private display and bus. Only accessibility refs, no screenshots.
--smoke uses simulated providers and real UI actions (no network, simulated cost).
--live uses OPENAI_API_KEY (astra), INCEPTION_API_KEY and TYPESAFE_API_KEY (mercury).
Optional instant runs Mercury 3 via INCEPTION_API_KEY with Astra's direct instructions and no judge.
Optional receipt runs the same Mercury and Jev workflow with early completion on verified app confirmations.
Optional patient runs receipt without the deadline for the first Mercury output.
--astra-via opencode uses OPENCODE_API_KEY instead of OPENAI_API_KEY, still requiring gpt-6.3-astra.
--astra-via stdin --routes astra lets an external operator answer the same turns (JSON lines on stdin,
prompts on stderr). Requires separate model attestation. Measures operator and transport together, no cost data.
Optional throughput uses NAVIGATOR_OPENROUTER_KEY for Mercury 3 and Jev Decisions.
taskThroughput measures clean verified results per active minute, counting time spent on failures and extra actions.
It excludes warmups, app startup and reset. Missing trial times suppress the rate. It does not measure concurrent users.
Default routes: astra,mercury. Budget is per route including warmups, excluding Jev (external usage).
Warmups repeat the first selected task. Timings exclude fresh UI startup and database seeding.
Paired deltas compare each route with the first route in the same round and task. Negative means faster.
Only pairs with two successes enter timing deltas. Unmatched trials and all failures are counted separately.
First verified = first matching visible receipt. Success = correct UI at completion with no route error.
Clean success also requires no further actions after the first visible match. Waiting and observing are allowed.
Both planners see the same accessibility tree. Mercury can use Jev with screenshots on Chrome and gets a final
Jev check if it requested no judgments in its plan. The receipt, not Jev or the planner, scores the UI.`;

function bounded(value: string, minimum: number, maximum: number, integer = true) {
  const parsed = Number(value);
  if (
    !value.trim() ||
    !Number.isFinite(parsed) ||
    parsed < minimum ||
    parsed > maximum ||
    (integer && !Number.isInteger(parsed))
  ) {
    throw new Error("invalid_number");
  }
  return parsed;
}

function selected<Key extends string>(value: string, allowed: Record<Key, unknown>) {
  const values = value.split(",");
  if (new Set(values).size !== values.length || values.some((name) => !Object.hasOwn(allowed, name))) {
    throw new Error("invalid_list");
  }
  return values as Key[];
}

export function optionsFor(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      smoke: { type: "boolean" },
      live: { type: "boolean" },
      surface: { type: "string", default: "chrome" },
      "astra-via": { type: "string", default: "openai" },
      rounds: { type: "string", default: "2" },
      warmup: { type: "string", default: "1" },
      routes: { type: "string", default: "astra,mercury" },
      tasks: { type: "string", default: Object.keys(tasks).join(",") },
      "timeout-ms": { type: "string", default: "30000" },
      "max-calls": { type: "string", default: "6" },
      "budget-usd": { type: "string", default: "2" },
    },
  });
  if (!!values.live === !!values.smoke) throw new Error("choose_mode");
  if (values.surface !== "chrome" && values.surface !== "linux") throw new Error("unknown_surface");
  const astraVia = values["astra-via"];
  if (astraVia !== "openai" && astraVia !== "opencode" && astraVia !== "stdin") throw new Error("unknown_astra_route");
  if (astraVia === "stdin" && (!values.live || values.routes !== "astra")) throw new Error("operator_only");
  return {
    astraVia,
    surface: values.surface,
    mode: values.live ? "live" : "smoke",
    rounds: bounded(values.rounds, 1, 100),
    warmup: bounded(values.warmup, 0, 10),
    routes: selected(values.routes, models),
    tasks: selected(values.tasks, tasks),
    timeoutMs: bounded(values["timeout-ms"], 100, 240_000),
    maxCalls: bounded(values["max-calls"], 1, 24),
    budgetNanoUsd: Math.round(bounded(values["budget-usd"], 0.001, 100, false) * 1e9),
  } satisfies Schedule & {
    mode: string;
    surface: "chrome" | "linux";
    astraVia: "openai" | "opencode" | "stdin";
    timeoutMs: number;
    maxCalls: number;
    budgetNanoUsd: number;
  };
}

const emit = (event: object) => console.log(JSON.stringify(event));

export function operator(input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stderr) {
  const terminal = createInterface({ input, output, terminal: false });
  let first = true;
  const adapter: ModelProvider = {
    id: "openai",
    async stream(request) {
      if (request.model !== models.astra) throw new Error("wrong_model");
      if (first) output.write(`${systemText(request.system)}\n`);
      first = false;
      for (const message of request.messages) output.write(`${textOf(message.content)}\n`);
      const text = await terminal.question("Next JSON: ", { signal: request.signal });
      return {
        text,
        content: [{ type: "text", text }],
        model: request.model,
        stopReason: "end_turn",
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    },
  };
  return { adapter, close: () => terminal.close() };
}

async function benchmark(options: ReturnType<typeof optionsFor>) {
  const fake = options.mode === "smoke" ? smoke() : null;
  const external = options.astraVia === "stdin" ? operator() : null;
  const linux = options.surface === "linux";
  const open = linux ? openLinux : openWorkbench;
  const keys = fake?.keys ?? {
    openai: external
      ? crypto.randomUUID()
      : options.astraVia === "opencode"
        ? process.env.OPENCODE_API_KEY
        : process.env.OPENAI_API_KEY,
    inception: process.env.INCEPTION_API_KEY,
    jev: process.env.TYPESAFE_API_KEY,
    openrouter: process.env.NAVIGATOR_OPENROUTER_KEY,
  };
  if (!fake && options.routes.includes("throughput") && keys.openrouter) await loadThroughputCatalog();
  const judgeKey = (route: Route) =>
    directTargets(route) ? undefined : route === "throughput" ? keys.openrouter : keys.jev;
  emit({
    type: "config",
    protocol: "isolated-task-v2",
    mercuryFirstOutputMs: MERCURY_FIRST_OUTPUT_MS,
    noDeadlineRoutes: ["patient", "astra", "throughput"],
    modelAttestation: external ? "external_required" : fake ? "simulated" : "provider",
    ...options,
    models,
    startedAt: new Date().toISOString(),
    bun: Bun.version,
    mercuryJev: keys.jev ? jevViaOf(keys.jev) : null,
    effort: {
      astra: "low",
      instant: "instant",
      mercury: "instant",
      receipt: "instant",
      patient: "instant",
      throughput: "reasoning_disabled_requested",
    },
  });
  const adapters = external
    ? { openai: external.adapter }
    : (fake?.adapters ?? providers(fetch, options.astraVia === "opencode" ? "opencode" : "openai"));
  const ledger = await openLedger(keys, adapters, options.budgetNanoUsd);
  async function attempt(place: Placement): Promise<Row> {
    const problem = unavailable(place.route, keys, options.astraVia);
    if (problem) return { ...place, ...failed(problem), usage: [] };
    const context = await ledger.context(place.route, tasks[place.task].prompt);
    const ui = await open(place.task).catch(() => null);
    if (!ui) {
      const error = linux ? "linux_start" : "browser_start";
      return { ...place, ...failed(error), usage: await ledger.finish(context.runId, false) };
    }
    try {
      const result = await runTrial({
        ...place,
        context,
        gateway: ledger.gateway,
        measureProvider: !fake && !external,
        ui,
        jevKey: judgeKey(place.route),
        http: fake?.http,
        timeoutMs: options.timeoutMs,
        maxCalls: options.maxCalls,
      });
      const usage = await ledger.finish(context.runId, result.success);
      const version = linux ? { agentDesktop: ui.version } : { chrome: ui.version };
      return { ...place, ...result, ...version, usage };
    } finally {
      await ui.close();
    }
  }
  const rows: Row[] = [];
  try {
    for (const place of schedule(options)) {
      const row = await attempt(place).catch(() => ({ ...place, ...failed("harness"), usage: [] }));
      if (external) row.usage = [];
      rows.push(row);
      emit({ type: "trial", ...row });
    }
    for (const route of options.routes) {
      const results = rows.filter((row) => row.route === route);
      emit({ type: "summary", route, ...summarize(results) });
      for (const task of options.tasks) {
        emit({ type: "task", route, task, ...summarize(results.filter((row) => row.task === task)) });
      }
    }
    const [baseline, ...candidates] = options.routes;
    if (baseline) {
      for (const candidate of candidates) emit({ type: "paired", ...paired(rows, baseline, candidate) });
    }
    if (rows.some((row) => !row.success)) process.exitCode = 1;
  } finally {
    external?.close();
    await ledger.close();
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.includes("--help")) {
    console.log(usage);
  } else {
    try {
      const options = optionsFor(args);
      await benchmark(options).catch(() => {
        emit({ type: "error", error: process.env.TEST_DATABASE_URL ? "pglite_required" : "setup_failed" });
        process.exitCode = 1;
      });
    } catch {
      emit({ type: "error", error: "invalid_arguments", help: "--help" });
      process.exitCode = 2;
    }
  }
}
