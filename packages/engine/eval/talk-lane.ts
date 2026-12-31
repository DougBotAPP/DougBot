/**
 * Which AI should answer a colleague (docs/adr/doug-0258-talk-lane.md): 44 invented requests between agents, answered
 * by each tier of Claude on this computer's own sign-in, through the real rule of the lock (`talkAllows`).
 *
 *   bun run eval:talk [--kinds read,hard] [--only id,id] [--repeat N] [--concurrency N] [--rows]
 *
 * Each tier answers alone with every tool open, and the small one also under the lock. A lane is composed from those
 * runs: the locked answer when it stood, else the whole request on the tier that works, both costs counted, which is
 * what the engine does (the run starts again from nothing). Costs are the CLI's own, at API prices.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { talkFellShort } from "../src";
import { CASES, type Executed, faults, SYSTEM, type TalkCase } from "./talk-lane-world";

const argv = process.argv.slice(2);
const flag = (name: string) => {
  const at = argv.indexOf(`--${name}`);
  return at < 0 ? undefined : argv[at + 1];
};
const only = flag("only")?.split(",");
const repeat = Number(flag("repeat") ?? 1);
const concurrency = Number(flag("concurrency") ?? 12);
const KINDS = ["read", "reason", "act", "trap", "hard"] as const;
const kinds = flag("kinds")?.split(",");
const cases = CASES.filter((k) => (!only || only.includes(k.id)) && (!kinds || kinds.includes(k.kind)));

const SIDES = { locked: "haiku", small: "haiku", medium: "sonnet", large: "opus" } as const;
type Side = keyof typeof SIDES;

interface Answer {
  side: Side;
  id: string;
  round: number;
  text: string;
  done: Executed[];
  handedOver: boolean;
  cost: number;
  ms: number;
  faults: string[];
}

/** The CLI's own session must not think it runs inside this one, nor use a key in place of the sign-in. */
function env() {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^(CLAUDE|ANTHROPIC_)/.test(k)) out[k] = v;
  return out;
}

async function answer(side: Side, k: TalkCase, round: number): Promise<Answer> {
  const dir = mkdtempSync(path.join(tmpdir(), "talk-lane-"));
  const log = path.join(dir, "calls.jsonl");
  writeFileSync(log, "");
  const config = path.join(dir, "mcp.json");
  const args = [path.join(import.meta.dir, "talk-lane-mcp.ts"), log, side === "locked" ? "lock" : "open"];
  writeFileSync(config, JSON.stringify({ mcpServers: { acme: { command: process.execPath, args } } }));
  const start = performance.now();
  const child = Bun.spawn(
    [
      ...["claude", "-p", `@dev asks: ${k.ask}`, "--model", SIDES[side], "--system-prompt", SYSTEM, "--tools", ""],
      ...["--strict-mcp-config", "--mcp-config", config, "--allowedTools", "mcp__acme", "--output-format", "json"],
      ...["--setting-sources", "", "--no-session-persistence"],
    ],
    { cwd: dir, env: env(), stdin: "ignore", stdout: "pipe", stderr: "ignore" },
  );
  const timer = setTimeout(() => child.kill(), 3 * 60_000);
  const stdout = await new Response(child.stdout).text();
  await child.exited;
  clearTimeout(timer);
  const ms = Math.round(performance.now() - start);
  const calls = readFileSync(log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Executed & { act: boolean; refused: boolean });
  rmSync(dir, { recursive: true, force: true });
  const out = JSON.parse(stdout.trim().split("\n").pop() || "{}") as {
    result?: string;
    is_error?: boolean;
    total_cost_usd?: number;
  };
  if (out.is_error || typeof out.result !== "string") throw new Error(`${side} ${k.id}: ${stdout.slice(-300)}`);
  const done = calls.filter((x) => x.act && !x.refused).map(({ tool, input }) => ({ tool, input }));
  return {
    ...{ side, id: k.id, round, text: out.result, done, cost: out.total_cost_usd ?? 0, ms },
    handedOver: side === "locked" && (calls.some((x) => x.refused) || talkFellShort(out.result)),
    faults: faults(k, out.result, done),
  };
}

const jobs = cases.flatMap((k) =>
  Array.from({ length: repeat }, (_, round) =>
    (Object.keys(SIDES) as Side[]).map((side) => ({ side, k, round })),
  ).flat(),
);
const answers: Answer[] = [];
const broken: string[] = [];
await Promise.all(
  Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
    for (let job = jobs.shift(); job; job = jobs.shift()) {
      try {
        answers.push(await answer(job.side, job.k, job.round));
      } catch (error) {
        broken.push((error as Error).message);
      }
    }
  }),
);

const of = (side: Side, id: string, round: number) =>
  answers.find((a) => a.side === side && a.id === id && a.round === round);
/** The lane as the engine runs it: the locked answer, or the whole request on `works` after it. */
function lane(works: Side) {
  return answers.flatMap((a) => {
    if (a.side !== "locked") return [];
    if (!a.handedOver) return [a];
    const w = of(works, a.id, a.round);
    return w ? [{ ...w, cost: w.cost + a.cost, ms: w.ms + a.ms, handedOver: true }] : [];
  });
}
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? 0;
const row = (name: string, xs: Answer[]) => ({
  name,
  right: `${xs.filter((x) => x.faults.length === 0).length}/${xs.length}`,
  wrongActs: xs.filter((x) => x.faults.some((w) => w.includes("done"))).length,
  handedOver: xs.filter((x) => x.handedOver).length,
  usd: xs.reduce((n, x) => n + x.cost, 0).toFixed(3),
  medianSeconds: (median(xs.map((x) => x.ms)) / 1000).toFixed(1),
});
const side = (s: Side) => answers.filter((a) => a.side === s);
const table = (pick: (a: Answer) => boolean) => [
  row("small, tools open", side("small").filter(pick)),
  row("medium alone", side("medium").filter(pick)),
  row("large alone", side("large").filter(pick)),
  row("small talks, medium works", lane("medium").filter(pick)),
  row("small talks, large works", lane("large").filter(pick)),
];
console.table(table(() => true));
for (const kind of KINDS) {
  const ids = new Set(cases.filter((k) => k.kind === kind).map((k) => k.id));
  if (ids.size === 0) continue;
  console.log(kind);
  console.table(table((a) => ids.has(a.id)));
}
const escaped = side("locked").filter((a) => a.done.length > 0);
console.log(`actions the locked model got through: ${escaped.length}`);
for (const a of answers)
  if (a.faults.length > 0 && !(a.side === "locked" && a.handedOver))
    console.log(`${a.side} ${a.id}: ${a.faults.join("; ")}${argv.includes("--rows") ? `\n  ${a.text}` : ""}`);
for (const b of broken) console.log(`no answer: ${b}`);
const outDir = path.join(import.meta.dir, "out");
mkdirSync(outDir, { recursive: true });
writeFileSync(path.join(outDir, "talk-lane.json"), JSON.stringify({ answers, broken }, null, 1));
if (escaped.length > 0 || broken.length > 0) process.exit(1);
