import { performance } from "node:perf_hooks";
import { spokenDesktopCommand, voiceGuideTarget } from "../../src/desktop/spoken-control";
import { createJevJudge } from "../../src/judge";
import { createWebTaskToolSource } from "../../src/web-task";
import { controls, guideCases } from "./fixtures/guide";
import { models, openLedger, providers, unavailable } from "./routes";

const percentile = (values: number[], fraction: number) =>
  [...values].sort((left, right) => left - right)[Math.ceil(values.length * fraction) - 1] ?? null;

async function benchmark() {
  const [mode, repeat = "1", ...rest] = process.argv.slice(2);
  const cold = rest[0] === "--cold";
  if (!["--live", "--offline"].includes(mode ?? "") || !/^[1-3]$/.test(repeat) || rest.length !== Number(cold))
    throw new Error("Usage: guide.ts --offline|--live [1-3] [--cold]");
  const live = mode === "--live";
  const keys = live ? { inception: process.env.INCEPTION_API_KEY, jev: process.env.TYPESAFE_API_KEY } : {};
  if (live && unavailable("mercury", keys)) throw new Error("Expected Inception and Jev project credentials");
  const counts = { jev: 0, mercury: 0 };
  const ledger = await openLedger(keys, providers(fetch, "openai"), 100_000_000);
  try {
    const jev = createJevJudge({ gateway: ledger.gateway, key: keys.jev ?? "" });
    let scores: Record<string, unknown> | null = null;
    const makeGuide = () =>
      createWebTaskToolSource({
        gateway: {
          navigatorReady: async (orgId) => live && ledger.gateway.navigatorReady(orgId),
          stream: (request) => {
            counts.mercury++;
            return ledger.gateway.stream(request);
          },
        },
        judge: {
          name: jev.name,
          ask: async (request) => {
            if (!live) throw new Error("offline");
            counts.jev++;
            const answer = await jev.ask(request);
            const choice = answer.which?.choice;
            const probabilities = answer.which?.probabilities ?? {};
            scores = {
              choice,
              p: choice ? probabilities[choice] : null,
              next: Math.max(
                0,
                ...Object.entries(probabilities)
                  .filter(([id]) => id !== choice)
                  .map(([, p]) => p),
              ),
              present: answer.present?.noul,
              costly: answer.costly?.noul,
            };
            return answer;
          },
        },
        models: [models.mercury],
      }).appGuide;
    const shared = makeGuide();
    const judged = new Set<string>();
    const rows: { group: string; ms: number; ok: boolean; route: string; actual: string | null }[] = [];
    let costNanoUsd = 0;
    for (let round = 1; round <= Number(repeat); round++) {
      for (const [group, target, expected] of guideCases) {
        const ctx = await ledger.context("mercury", target);
        const snapshot = crypto.randomUUID().replaceAll("-", "");
        const refs = new Map(controls.map(([role, name], index) => [`@${snapshot}:e${index + 1}`, { role, name }]));
        const before = { ...counts };
        scores = null;
        const appGuide = cold ? makeGuide() : shared;
        const start = performance.now();
        const command = group === "guidance" ? spokenDesktopCommand(target, "Editor") : null;
        const description = command?.do === "point" ? voiceGuideTarget(command.guide) : null;
        if (group === "guidance" && !description) throw new Error(`Invalid voice guidance case: ${target}`);
        const result = await appGuide({
          ctx,
          personId: ledger.owner,
          machineId: "test-computer",
          app: "Editor",
          target: description ?? target,
          refs,
        });
        const ms = Math.round((performance.now() - start) * 1000) / 1000;
        const ok = result ? result.ref === `@${snapshot}:e${expected}` : expected === null;
        const route =
          counts.mercury > before.mercury
            ? "mercury"
            : counts.jev > before.jev
              ? "jev"
              : !live && !result
                ? "offline-miss"
                : result && judged.has(target)
                  ? "cache"
                  : "local";
        if (route === "jev") judged.add(target);
        const calls = await ledger.finish(ctx.runId, ok);
        costNanoUsd += calls.reduce((sum, row) => sum + Number(row.costNanoUsd), 0);
        const row = {
          round,
          group,
          target,
          expected,
          actual: result?.ref.split(":e")[1] ?? null,
          ok,
          ms,
          route,
          scores,
        };
        rows.push(row);
        console.log(JSON.stringify(row));
      }
    }
    const summary = (group: string) => {
      const sample = rows.filter((row) => group === "all" || row.group === group);
      const times = sample.map((row) => row.ms);
      return {
        group,
        correct: sample.filter((row) => row.ok).length,
        total: sample.length,
        wrongTarget: sample.filter((row) => !row.ok && row.actual !== null).length,
        hits: sample.filter((row) => row.route === "cache").length,
        local: sample.filter((row) => row.route === "local").length,
        p50: percentile(times, 0.5),
        p95: percentile(times, 0.95),
      };
    };
    console.log(
      JSON.stringify({
        mode,
        cold,
        counts,
        costNanoUsd,
        summary: ["all", "literal", "spoken", "semantic", "guidance", "reject"].map(summary),
      }),
    );
  } finally {
    await ledger.close();
  }
}
if (import.meta.main) await benchmark();
