import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { compareToBaseline, contextFailures, grade, type Sample, stopOnRegression } from "./grader";
import { loadCases } from "./schema";
import { connect, type Respond, sample } from "./session";
import { buildWorld, contextReport, readCatalog, setupHarness } from "./world";

const baselineRow = z.object({ id: z.string().min(1), pass: z.boolean() });
export function readBaseline(path: string) {
  const rows = readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((line) => baselineRow.parse(JSON.parse(line)));
  if (!rows.length) throw new Error("Empty baseline");
  return rows;
}

export async function main(args: string[], scripted?: Respond) {
  const { values: v } = parseArgs({
    args,
    options: {
      case: { type: "string" },
      cases: { type: "string" },
      model: { type: "string" },
      samples: { type: "string" },
      baseline: { type: "string" },
      "stop-on-regression": { type: "boolean" },
      "dry-run": { type: "boolean" },
      context: { type: "boolean" },
      out: { type: "string" },
    },
  });
  const offline = v["dry-run"] || v.context;
  if (v["stop-on-regression"] && !v.baseline) throw new Error("--stop-on-regression requires --baseline");
  if (offline && v.baseline) throw new Error("A baseline needs real samples");
  if (v.context && v["dry-run"]) throw new Error("Choose --context or --dry-run");
  const model = v.model ?? "claude-sonnet-5-5";
  const count = z.coerce
    .number()
    .int()
    .positive()
    .parse(v.samples ?? 1);
  const baseline = v.baseline ? readBaseline(v.baseline) : [];
  const all = loadCases();
  const ids = [...(v.case ? [v.case] : []), ...(v.cases?.split(",") ?? [])];
  for (const id of ids) if (!all.some((c) => c.id === id)) throw new Error(`Unknown case ${id}`);
  const cases = all.filter((c) => !ids.length || ids.includes(c.id));
  if (v.baseline && !cases.some((c) => baseline.some((row) => row.id === c.id)))
    throw new Error("No matching baseline cases");
  const out = v.out ?? (offline ? undefined : join(import.meta.dir, "../out", `harness-${Date.now()}.jsonl`));
  const f = await setupHarness();
  try {
    const catalog = await readCatalog(f);
    const reports = new Map<string, ReturnType<typeof contextReport>>();
    const prepared = cases.map((c) => {
      const world = buildWorld(c, catalog, model);
      const key = JSON.stringify([
        c.profile,
        c.setup.world.approvals,
        c.setup.nativeTools ?? (c.profile === "no-computer" ? "none" : "computer"),
      ]);
      const report = reports.get(key) ?? contextReport(world);
      reports.set(key, report);
      const errors = contextFailures(c.expect, report.system.bytes, report.direct.bytes);
      if (errors.length) throw new Error(`${c.id}: ${errors.join(", ")}`);
      return { c, world };
    });
    if (out) {
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, "", { flag: "wx" });
    }
    const write = (row: unknown) => {
      if (out) appendFileSync(out, `${JSON.stringify(row)}\n`);
    };
    if (v.context) {
      for (const [key, report] of reports) {
        const [profile, approvals, nativeTools] = JSON.parse(key);
        const row = { profile, approvals, nativeTools, encoding: "o200k_base", ...report };
        console.log(JSON.stringify(row));
        write(row);
      }
      return 0;
    }
    if (v["dry-run"]) {
      for (const { c, world } of prepared) {
        const row = { id: c.id, request: world.request };
        console.log(`OK ${c.id} ${Buffer.byteLength(JSON.stringify(row.request))} request bytes`);
        write(row);
      }
      console.log(`${prepared.length} cases, zero API calls`);
      return 0;
    }
    const respond = scripted ?? (await connect(f, model, process.env));
    console.log(`Results in ${out}`);
    const samples: Sample[] = [];
    let failed = false;
    for (const { c, world } of prepared) {
      for (let i = 1; i <= count; i++) {
        const trace = await sample(c, world, respond);
        const { pass, errors } = grade(c.expect, trace);
        samples.push({ id: c.id, pass });
        write({ id: c.id, model, sample: i, pass, trace: { ...trace, errors } });
        console.log(`${pass ? "PASS" : "FAIL"} ${c.id} #${i} ${errors.join(", ")}`);
        if (v["stop-on-regression"] && stopOnRegression(c.id, samples, baseline, count)) {
          console.error(`Regression in ${c.id} after ${i} samples`);
          return 1;
        }
      }
      const comparison = compareToBaseline(c.id, samples, baseline);
      console.log(JSON.stringify(comparison));
      failed ||= comparison.before === null ? comparison.after !== 1 : comparison.regression;
    }
    return failed ? 1 : 0;
  } finally {
    await f.close();
  }
}
if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}
