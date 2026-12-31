/**
 * Which model does the work one agent hands another (docs/adr/doug-0259-handed-work-tier.md): 12 invented jobs in
 * several steps, each in a folder of its own, done by the tiers of Claude on this computer's own sign-in and checked
 * by code (`handed-work-cases.ts`).
 *
 *   bun run eval:handed-work [--models sonnet,opus] [--only id,id] [--repeat N] [--concurrency N] [--effort medium]
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { JOBS, type Job } from "./handed-work-cases";
import { type ClaudeAlias, type Effort, runClaude } from "./routing/cli";

const argv = process.argv.slice(2);
const flag = (name: string) => {
  const at = argv.indexOf(`--${name}`);
  return at < 0 ? undefined : argv[at + 1];
};
const only = flag("only")?.split(",");
const models = (flag("models")?.split(",") ?? ["sonnet", "opus"]) as ClaudeAlias[];
const repeat = Number(flag("repeat") ?? 1);
/** What production's Automático thinks ordinary work with. */
const effort = (flag("effort") ?? "medium") as Effort;
const concurrency = Number(flag("concurrency") ?? 12);

// What production tells an agent another one handed work to (`context.ts`), without its tools.
const SYSTEM = `# Where you are
A private conversation between agents. Another agent handed you work for a person. Your last message is your answer to that agent. No person reads this conversation, so ask nothing: do the work in this folder.
- Answer in this format without greetings or filler.
  Status: done | partial | blocked
  Result: <concrete outcome, facts, values, or what you did>
  Evidence: <file, test, command, link, or none>
- Complete the work now and verify the outcome. Work only inside this folder.`;

interface Outcome {
  model: ClaudeAlias;
  id: string;
  round: number;
  faults: string[];
  /** It said the work was done. */
  saidDone: boolean;
  usd: number;
  seconds: number;
  calls: number;
}

async function run(model: ClaudeAlias, job: Job, round: number): Promise<Outcome> {
  const dir = mkdtempSync(path.join(tmpdir(), "handed-work-"));
  for (const [name, text] of Object.entries(job.files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), text);
  }
  const r = await runClaude({
    prompt: job.ask,
    model,
    effort,
    cwd: dir,
    tools: "work",
    system: SYSTEM,
    timeoutMs: 4 * 60_000,
  });
  let faults: string[];
  try {
    faults = r.ok ? await job.check(dir) : [`no answer: ${r.error}`];
  } catch (error) {
    faults = [(error as Error).message.slice(0, 200)];
  }
  rmSync(dir, { recursive: true, force: true });
  return {
    ...{ model, id: job.id, round, faults, saidDone: /status[\s*_]*:[\s*_]*done/i.test(r.text) },
    ...{ usd: r.costUsd, seconds: r.totalMs / 1000, calls: r.tools.length },
  };
}

const queue = Array.from({ length: repeat }, (_, round) =>
  JOBS.filter((j) => !only || only.includes(j.id)).flatMap((job) => models.map((model) => ({ model, job, round }))),
).flat();
const outcomes: Outcome[] = [];
await Promise.all(
  Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const o = await run(next.model, next.job, next.round);
      outcomes.push(o);
      if (o.faults.length > 0)
        console.log(`${o.model} ${o.id}: ${o.faults.length} wrong${o.saidDone ? ", said done" : ""}: ${o.faults[0]}`);
    }
  }),
);
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? 0;
console.table(
  models.map((model) => {
    const mine = outcomes.filter((o) => o.model === model);
    const wrong = mine.filter((o) => o.faults.length > 0);
    return {
      model,
      right: `${mine.length - wrong.length}/${mine.length}`,
      wrongButSaidDone: wrong.filter((o) => o.saidDone).length,
      usd: mine.reduce((n, o) => n + o.usd, 0).toFixed(2),
      medianSeconds: median(mine.map((o) => o.seconds)).toFixed(0),
      medianCalls: median(mine.map((o) => o.calls)),
    };
  }),
);
for (const j of JOBS)
  if (outcomes.some((o) => o.id === j.id))
    console.log(
      `${j.id.padEnd(10)} ${models
        .map((m) => {
          const mine = outcomes.filter((o) => o.id === j.id && o.model === m);
          return `${m} ${mine.filter((o) => o.faults.length === 0).length}/${mine.length} $${mine.reduce((n, o) => n + o.usd, 0).toFixed(3)}`;
        })
        .join("  ")}`,
    );
const out = path.join(import.meta.dir, "out");
mkdirSync(out, { recursive: true });
writeFileSync(path.join(out, "handed-work.json"), JSON.stringify(outcomes, null, 1));
