import type { openLedger, Route } from "./routes";
import type { Placement, Result } from "./trial";
import type { Task } from "./workbench";

export interface Schedule {
  rounds: number;
  warmup: number;
  tasks: Task[];
  routes: Route[];
}

export function* schedule(options: Schedule): Generator<Placement> {
  const { rounds, warmup, tasks, routes } = options;
  for (let round = -warmup; round < rounds; round++) {
    const cases = round < 0 ? tasks.slice(0, 1) : tasks;
    for (const [index, task] of cases.entries()) {
      const shift = (Math.abs(round) + index) % routes.length;
      for (const route of [...routes.slice(shift), ...routes.slice(0, shift)]) {
        yield { task, route, round: round < 0 ? round : round + 1, warmup: round < 0 };
      }
    }
  }
}

type Usage = Awaited<ReturnType<Awaited<ReturnType<typeof openLedger>>["finish"]>>;

export interface Row extends Placement, Result {
  usage: Usage;
  chrome?: string;
  agentDesktop?: string;
}

function sum(values: number[]) {
  return values.reduce((total, value) => total + value, 0);
}

export function distribution(values: number[]) {
  const sorted = [...values].sort((left, right) => left - right);
  const percentile = (fraction: number) => sorted[Math.ceil(sorted.length * fraction) - 1] ?? null;
  return { n: sorted.length, p50: percentile(0.5), p95: percentile(0.95), sum: sum(sorted) };
}

export function summarize(rows: Row[]) {
  const measured = rows.filter((row) => !row.warmup);
  const successes = measured.filter((row) => row.success);
  const failed = measured.filter((row) => !row.success);
  const events = measured.flatMap((row) => row.events);
  const extra = (event: Row["events"][number]) => event.kind === "action" && event.afterVerification === true;
  const clean = successes.filter((row) => !row.events.some(extra));
  const timed = measured.flatMap((row) => row.totalMs ?? []);
  const activeMs = sum(timed);
  const delivered = clean.filter((row) => row.verified && row.verifiedMs !== null);
  const firstResultMs = sum(delivered.map((row) => row.verifiedMs ?? 0));
  const deliveredMs = sum(delivered.map((row) => row.totalMs ?? 0));
  const time = (kind: Result["events"][number]["kind"]) => {
    const calls = events.filter((event) => event.kind === kind);
    return {
      calls: distribution(calls.map((event) => event.ms)),
      errors: calls.filter((event) => event.error).length,
      perSuccess: distribution(
        successes.map((row) => sum(row.events.filter((event) => event.kind === kind).map((event) => event.ms))),
      ),
    };
  };
  const usage = measured.flatMap((row) => row.usage);
  const completed = events.filter((event) => event.kind === "planner" && !event.error);
  const reported = completed.filter((event) => event.reportedOutputTokens !== undefined && event.ms > 0);
  const plannerMs = sum(reported.map((event) => event.ms));
  const outputTokens = sum(reported.map((event) => event.reportedOutputTokens ?? 0));
  return {
    scheduled: measured.length,
    attempted: timed.length,
    taskThroughput: {
      activeMs,
      cleanVerified: delivered.length,
      cleanVerifiedPerMinute:
        activeMs && timed.length === measured.length ? (60_000 * delivered.length) / activeMs : null,
      verifiedWithinOneSecond: delivered.filter((row) => row.verifiedMs !== null && row.verifiedMs <= 1000).length,
      finishedWithinOneSecond: delivered.filter((row) => row.totalMs !== null && row.totalMs <= 1000).length,
      fractionAfterVerification: deliveredMs ? (deliveredMs - firstResultMs) / deliveredMs : null,
    },
    successes: successes.length,
    successesWithoutExtraActions: clean.length,
    extraActions: events.filter(extra).length,
    cleanSuccessMs: distribution(clean.flatMap((row) => row.totalMs ?? [])),
    receiptCompletions: successes.filter((row) => row.completion === "receipt").length,
    receiptMismatches: failed.filter((row) => row.completion === "receipt" && !row.verified).length,
    failures: failed.length,
    successRate: measured.length ? successes.length / measured.length : null,
    errors: Object.fromEntries(
      [...new Set(failed.map((row) => row.error))].map((reason) => [
        reason,
        failed.filter((row) => row.error === reason).length,
      ]),
    ),
    firstVerifiedMs: distribution(successes.flatMap((row) => row.verifiedMs ?? [])),
    successMs: distribution(successes.flatMap((row) => row.totalMs ?? [])),
    afterFirstVerificationMs: distribution(
      successes.flatMap((row) => (row.totalMs !== null && row.verifiedMs !== null ? row.totalMs - row.verifiedMs : [])),
    ),
    failedMs: distribution(failed.flatMap((row) => row.totalMs ?? [])),
    plannerMs: time("planner"),
    plannerFirstTextMs: distribution(completed.flatMap((event) => event.firstTextMs ?? [])),
    plannerThroughput: {
      calls: reported.length,
      outputTokens,
      plannerMs,
      outputTokensPerSecond: plannerMs ? (1000 * outputTokens) / plannerMs : null,
    },
    jevMs: time("jev"),
    actionMs: time("action"),
    observeMs: time("observe"),
    captureMs: time("capture"),
    costNanoUsd: sum(usage.map((record) => record.costNanoUsd)),
    plannerCostNanoUsd: sum(usage.filter((record) => record.kind === "agent").map((record) => record.costNanoUsd)),
    jevCostNanoUsd: sum(usage.filter((record) => record.kind === "router").map((record) => record.costNanoUsd)),
    warmupCostNanoUsd: sum(
      rows.filter((row) => row.warmup).flatMap((row) => row.usage.map((record) => record.costNanoUsd)),
    ),
  };
}

export function paired(rows: Row[], baseline: Route, candidate: Route) {
  const measured = rows.filter((row) => !row.warmup);
  const baselineRows = measured.filter((row) => row.route === baseline);
  const candidateRows = measured.filter((row) => row.route === candidate);
  const pairs = baselineRows.flatMap((left) => {
    const right = candidateRows.find((row) => row.round === left.round && row.task === left.task);
    return right ? [{ left, right }] : [];
  });
  const both = pairs.filter(({ left, right }) => left.success && right.success);
  const delta = (key: "verifiedMs" | "totalMs") => {
    const values = both.flatMap(({ left, right }) => {
      const before = left[key];
      const after = right[key];
      return before !== null && after !== null ? [after - before] : [];
    });
    return {
      ...distribution(values),
      faster: values.filter((value) => value < 0).length,
      tied: values.filter((value) => value === 0).length,
      slower: values.filter((value) => value > 0).length,
    };
  };
  return {
    baseline,
    candidate,
    matched: pairs.length,
    unmatched: baselineRows.length + candidateRows.length - 2 * pairs.length,
    bothSucceeded: both.length,
    onlyBaseline: pairs.filter(({ left, right }) => left.success && !right.success).length,
    onlyCandidate: pairs.filter(({ left, right }) => !left.success && right.success).length,
    bothFailed: pairs.filter(({ left, right }) => !left.success && !right.success).length,
    firstVerifiedDeltaMs: delta("verifiedMs"),
    totalDeltaMs: delta("totalMs"),
  };
}
