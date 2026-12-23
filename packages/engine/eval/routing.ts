/**
 * The routing benchmark: the same requests answered three ways (see `routing/configs.ts`), each on this computer's
 * subscription sign-ins (Claude Code, the Antigravity CLI) as production thinks, never API keys. Per answer it
 * measures the first words' time, the delivery's time, what it would cost at API prices (how much of the plan it
 * uses), a hidden test where the case has one, and a blind grade by Jev (it reads the request and the answer, never
 * which configuration wrote it).
 *
 *   bun run eval:routing [--configs A,B,C] [--only id,id] [--kinds codigo,etapas] [--concurrency 3]
 *                        [--front gemini-3.8-flash-medium] [--repeat N]
 *   bun run eval:routing --configs low,medium,high   # Opus at each reasoning effort
 *
 * Needs `claude` and `agy` signed in, and `TYPESAFE_API_KEY` for Jev. Bun's folder in `BUN_DIR` when it isn't on
 * the PATH (the agents run `bun test`). Writes `eval/out/routing-*.json`.
 */
import { cpSync, mkdirSync, mkdtempSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJevJudge, type Judge } from "../src/judge";
import { CASES, type CaseKind, type RoutingCase } from "./routing/cases";
import { type Answer, answer, CONFIG_NAMES, type ConfigId } from "./routing/configs";

const args = process.argv.slice(2);
const flag = (name: string) => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 ? args[at + 1] : undefined;
};
const list = (name: string) =>
  flag(name)
    ?.split(",")
    .map((s) => s.trim())
    .filter(Boolean);

const configs = (list("configs") ?? ["A", "B", "C", "D"]) as ConfigId[];
const only = list("only");
const kinds = list("kinds") as CaseKind[] | undefined;
const concurrency = Number(flag("concurrency") ?? 3);
const repeat = Number(flag("repeat") ?? 1);
const frontModel = flag("front") ?? "gemini-3.8-flash-medium";

const apiKey = process.env.TYPESAFE_API_KEY;
if (!apiKey) throw new Error("TYPESAFE_API_KEY is missing (Jev routes and grades)");
const judge: Judge = createJevJudge({
  key: apiKey,
  gateway: { recordExternalUsage: async () => null },
  timeoutMs: 10_000,
});

const here = import.meta.dir;
const runsDir = process.env.ROUTING_RUNS_DIR ?? join(tmpdir(), "routing-runs");
mkdirSync(runsDir, { recursive: true });

const cases = CASES.filter((c) => (!only || only.includes(c.id)) && (!kinds || kinds.includes(c.kind)));

interface Graded extends Answer {
  config: ConfigId;
  caseId: string;
  kind: CaseKind;
  round: number;
  /** 0..4, Jev's expected grade. */
  grade: number | null;
  /** Probability that it fully did what was asked. */
  complete: number | null;
  hidden: "pass" | "fail" | null;
  hiddenOutput?: string;
  cwd: string;
}

async function hiddenCheck(c: RoutingCase, cwd: string): Promise<{ result: "pass" | "fail"; output: string } | null> {
  if (!c.hidden) return null;
  cpSync(join(here, "routing/hidden", c.hidden), join(cwd, "test/_hidden.test.ts"));
  const proc = Bun.spawn(["bun", "test", "test/_hidden.test.ts"], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, PATH: [process.env.BUN_DIR, process.env.PATH].filter(Boolean).join(":") },
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { result: code === 0 ? "pass" : "fail", output: `${out}${err}`.slice(-1500) };
}

const GRADES = [
  "0: does not answer the request, is wrong, or failed",
  "1: answers a little of it, with errors or large gaps",
  "2: answers part of it; usable only after real work",
  "3: good and correct; small gaps or extra length",
  "4: complete, correct and ready to use, at the length the request deserves",
];

async function grade(c: RoutingCase, a: Answer, hidden: "pass" | "fail" | null) {
  const state = {
    request: c.message,
    said_before: c.prior ?? [],
    what_a_good_answer_does: c.good,
    answer: a.text.slice(0, 14_000),
    hidden_test: hidden ?? "none",
  };
  try {
    const answers = await judge.ask({
      orgId: "bench",
      kind: "routing_grade",
      timeoutMs: 20_000,
      state,
      questions: {
        grade: {
          type: "score",
          instructions:
            "Grade `answer`, an AI assistant's reply in a work chat to `request` (`said_before` is the conversation before it). `what_a_good_answer_does` is the bar. When `hidden_test` is `fail`, the code it wrote does not work: never above 1.",
          criteria: GRADES,
        },
        complete: {
          type: "noul",
          instructions: "Does `answer` fully do what `request` asks, at the bar of `what_a_good_answer_does`?",
          criteria: { true: "It fully does it.", false: "Something asked is missing, wrong or only promised." },
        },
      },
    });
    return { grade: answers.grade?.score ?? null, complete: answers.complete?.noul ?? null };
  } catch {
    return { grade: null, complete: null };
  }
}

async function one(config: ConfigId, c: RoutingCase, round: number): Promise<Graded> {
  const cwd = mkdtempSync(join(runsDir, `${config}-${c.id}-`));
  cpSync(join(here, "routing/fixture"), cwd, { recursive: true });
  // Kept as a template so the repository's own `bun test` never runs it.
  renameSync(join(cwd, "test/carrinho.test.ts.tpl"), join(cwd, "test/carrinho.test.ts"));
  let a: Answer;
  try {
    a = await answer(config, c, cwd, { judge, frontModel });
  } catch (error) {
    a = { firstMs: null, doneMs: 0, text: "", costUsd: 0, steps: [], ok: false, error: String(error).slice(0, 300) };
  }
  const h = await hiddenCheck(c, cwd);
  const g = await grade(c, a, h?.result ?? null);
  const r: Graded = {
    ...a,
    config,
    caseId: c.id,
    kind: c.kind,
    round,
    ...g,
    hidden: h?.result ?? null,
    hiddenOutput: h?.result === "fail" ? h.output : undefined,
    cwd,
  };
  const s = (ms: number | null) => (ms === null ? "  –  " : `${(ms / 1000).toFixed(1)}s`);
  console.log(
    `${config} ${c.id.padEnd(28)} first ${s(r.firstMs).padStart(6)} done ${s(r.doneMs).padStart(7)} $${r.costUsd.toFixed(3)} grade ${r.grade?.toFixed(2) ?? "–"}${r.hidden ? ` test ${r.hidden}` : ""}${r.route ? ` [${r.route}]` : ""}${r.ok ? "" : ` ERROR ${r.error}`}`,
  );
  return r;
}

async function pool<T>(jobs: (() => Promise<T>)[], size: number): Promise<T[]> {
  const out: T[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, jobs.length) }, async () => {
      while (next < jobs.length) {
        const i = next++;
        const job = jobs[i];
        if (job) out[i] = await job();
      }
    }),
  );
  return out;
}

// Interleaved so a slow moment of the plan's servers falls on every configuration alike.
const jobs: (() => Promise<Graded>)[] = [];
for (let round = 0; round < repeat; round++)
  for (const c of cases) for (const config of configs) jobs.push(() => one(config, c, round));

console.log(`${cases.length} cases × ${configs.join("/")} × ${repeat}, front ${frontModel}, ${concurrency} at a time`);
const started = Date.now();
const results = await pool(jobs, concurrency);

const median = (xs: number[]) => {
  const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!s.length) return null;
  const m = Math.floor(s.length / 2);
  const at = (i: number) => s[i] ?? 0;
  return s.length % 2 ? at(m) : (at(m - 1) + at(m)) / 2;
};
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

function summary(rows: Graded[]) {
  const tests = rows.filter((r) => r.hidden);
  return {
    n: rows.length,
    failed: rows.filter((r) => !r.ok).length,
    firstMedianS: (median(rows.map((r) => r.firstMs ?? Number.NaN)) ?? 0) / 1000,
    doneMedianS: (median(rows.map((r) => r.doneMs)) ?? 0) / 1000,
    costUsd: rows.reduce((s, r) => s + r.costUsd, 0),
    outputMedian: median(rows.map((r) => r.steps.reduce((n, step) => n + (step.outputTokens ?? 0), 0))),
    grade: mean(rows.flatMap((r) => (r.grade === null ? [] : [r.grade]))),
    complete: mean(rows.flatMap((r) => (r.complete === null ? [] : [r.complete]))),
    testsPassed: tests.length ? `${tests.filter((r) => r.hidden === "pass").length}/${tests.length}` : "–",
  };
}

const table: Record<string, Record<string, ReturnType<typeof summary>>> = {};
for (const config of configs) {
  const rows = results.filter((r) => r.config === config);
  const byKind: Record<string, ReturnType<typeof summary>> = { todos: summary(rows) };
  for (const kind of [...new Set(cases.map((c) => c.kind))])
    byKind[kind] = summary(rows.filter((r) => r.kind === kind));
  table[config] = byKind;
}

console.log(`\n${((Date.now() - started) / 60000).toFixed(1)} min`);
for (const config of configs) {
  console.log(`\n${config} · ${CONFIG_NAMES[config]}`);
  for (const [kind, s] of Object.entries(table[config] ?? {})) {
    console.log(
      `  ${kind.padEnd(10)} n=${String(s.n).padStart(2)} 1ª resposta ${s.firstMedianS.toFixed(1)}s · entrega ${s.doneMedianS.toFixed(1)}s · $${s.costUsd.toFixed(2)} · ${Math.round(s.outputMedian ?? 0)} tokens escritos · nota ${s.grade?.toFixed(2) ?? "–"}/4 · completo ${s.complete === null ? "–" : `${Math.round(s.complete * 100)}%`} · testes ${s.testsPassed}${s.failed ? ` · falhas ${s.failed}` : ""}`,
    );
  }
}

const outDir = join(here, "out");
mkdirSync(outDir, { recursive: true });
const file = join(outDir, `routing-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
writeFileSync(file, JSON.stringify({ frontModel, configs, repeat, table, results }, null, 2));
console.log(`\n${file}`);
process.exit(0);
