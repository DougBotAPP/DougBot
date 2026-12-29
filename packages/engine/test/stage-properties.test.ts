import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema, sql } from "@dougbot/db";
import { array, forAll, int, pick, product, record, string } from "@dougbot/ui/testing/property";
import { CONVERSATION_SESSION_CAP } from "../src/brains/select";
import { ToolOffError } from "../src/errors";
import { executeRun } from "../src/executor";
import { MachineRequestError } from "../src/machine-hub";
import { createMachineSandboxProvider } from "../src/machine-provider";
import {
  buildStageHandoffPacket,
  checkStageLoop,
  extractJsonTimecodes,
  FINISH_STAGE_TOOL,
  hasPendingWaits,
  parseSrtVttTimecodes,
  parseStageInput,
  parseTimestampSeconds,
  STAGE_PACKET_MAX_CHARS,
  stageFilesSignature,
  stageFinishedOf,
  stageRecord,
  stagesOf,
  validateTimecodes,
  verifyStageOnComputer,
} from "../src/run-stages";
import { cliAgent, post, scriptedCli, statusOf } from "./cli-session-fixtures";
import { setupEach } from "./fixtures";
import { runContext } from "./mail-fixtures";

const setup = setupEach(afterEach);
const file = (path: string, sizeBytes = 1) => ({ path, sizeBytes, checks: ["ok"] });
const stage = { stage: "build", next: "test", facts: ["x"], files: [file("a")], at: "now", executedAt: 2 };

test("6f3e9114dd: one delimiter-bearing path is distinct from two files on a repeated stage", () => {
  for (const [a, b, size] of product(["a", "a:b", "x|y"], ["b", "é", "a:1|b"], [0, 1, 123])) {
    const one = [file(`${a}:${size}|${b}`, 2)];
    const two = [file(a, size), file(b, 2)];
    expect(checkStageLoop([{ ...stage, files: one }], "BUILD", two, 2, false)).toBeNull();
    expect(stageFilesSignature(two)).toEqual(stageFilesSignature([...two].reverse()));
    expect(stageFilesSignature(two)).not.toEqual(stageFilesSignature([...two, file(a, size)]));
  }
});

test("checkpoint identity matches the multiset of paths and sizes", () => {
  const files = array(
    record({
      path: string({ min: 1, alphabet: 'ab:"|\\\\12' }),
      sizeBytes: int(0, 3),
      checks: array(pick(["ok", "json"])),
    }),
    { max: 10 },
  );
  forAll(record({ a: files, b: files }), ({ a, b }) => {
    const ordered = (xs: typeof a) => xs.map((f) => JSON.stringify([f.path, f.sizeBytes])).sort();
    expect(stageFilesSignature(a) === stageFilesSignature(b)).toBe(
      JSON.stringify(ordered(a)) === JSON.stringify(ordered(b)),
    );
    expect(stageFilesSignature(a)).toBe(stageFilesSignature([...a].reverse().map((f) => ({ ...f, checks: [] }))));
  });
});

test("the last checkpoint supplies the call count but every checkpoint participates in repeat detection", () => {
  for (const [n, pending, name, calls] of product(
    [0, 1, 2, 11, 12],
    [true, false],
    [" Build ", "other"],
    [0, 2, 3, 4],
  )) {
    const stages = Array.from({ length: n }, (_, i) =>
      i === 0 ? stage : { ...stage, stage: "other", files: [file("b")], executedAt: 3 },
    );
    const message = checkStageLoop(stages, name, stage.files, calls, pending);
    const reason = pending
      ? "already verified"
      : n === 12
        ? "Stage limit"
        : n === 0
          ? null
          : name !== "other"
            ? "already recorded"
            : calls <= (n === 1 ? 2 : 3)
              ? "Nothing new"
              : null;
    if (reason) expect(message).toContain(reason);
    else expect(message).toBeNull();
  }
});

test("all transcript caps count usable entries and stop before the discarded suffix", () => {
  for (const gaps of [0, 1, 20, 99]) {
    function bounded(n: number, entry: unknown) {
      const list = [...Array(gaps).fill(null), ...Array(n).fill(entry)];
      return Object.defineProperty(list, list.length, {
        get() {
          throw Error("Read discarded suffix");
        },
      });
    }
    const raw = {
      ...stage,
      facts: bounded(20, " x "),
      files: bounded(10, { ...file(" a "), checks: bounded(6, " ok ") }),
    };
    const value = {
      ...stage,
      facts: Array(20).fill("x"),
      files: Array(10).fill({ ...file("a"), checks: Array(6).fill("ok") }),
    };
    expect(stageFinishedOf(raw)).toEqual(value);
    expect(stagesOf(bounded(12, raw))).toEqual(Array(12).fill(value));
  }
});

test("aa61a9eed5: each combination of waits is scoped to one org and run in one query", async () => {
  const f = await setup();
  const { db, orgId, runId, agentId, channelId, threadRootId } = await runContext(f);
  if (!runId || !channelId || !threadRootId) throw Error("Missing run");
  const machineId = crypto.randomUUID();
  await db.insert(schema.machines).values({ id: machineId, orgId, name: "local" });
  const base = { orgId, agentId, runId, expiresAt: new Date(Date.now() + 3600000) };
  const common = { ...base, channelId, toolUseId: "wait" };
  await db
    .insert(schema.approvals)
    .values({ ...common, threadRootId, tool: "tool", scope: "scope", params: {}, actionHash: "hash", title: "test" });
  await db.insert(schema.agentQuestions).values({ ...common, text: "test?", status: "open" });
  await db.insert(schema.secretRequests).values({
    ...common,
    requestedForUserId: f.owner.id,
    name: "TEST",
    purpose: "test",
    targetKind: "env",
    publicKey: "fixture",
    status: "pending",
  });
  await db.insert(schema.browserHandoffs).values({ ...base, machineId, kind: "ask" });
  const { approvals, agentQuestions, secretRequests, browserHandoffs } = schema;
  for (let mask = 0; mask < 16; mask++) {
    await db
      .update(approvals)
      .set({ status: mask & 1 ? "pending" : "approved" })
      .where(eq(approvals.runId, runId));
    await db
      .update(agentQuestions)
      .set({ status: mask & 2 ? "open" : "answered" })
      .where(eq(agentQuestions.runId, runId));
    await db
      .update(secretRequests)
      .set({ status: mask & 4 ? "pending" : "canceled" })
      .where(eq(secretRequests.runId, runId));
    await db
      .update(browserHandoffs)
      .set({ status: mask & 8 ? "active" : "done" })
      .where(eq(browserHandoffs.runId, runId));
    expect(await hasPendingWaits(db, crypto.randomUUID(), runId)).toBe(false);
    expect(await hasPendingWaits(db, orgId, crypto.randomUUID())).toBe(false);
    if (mask === 0) {
      for (const kind of ["takeover", "ask"] as const)
        for (const status of ["active", "pending"] as const) {
          await db.update(browserHandoffs).set({ kind, status }).where(eq(browserHandoffs.runId, runId));
          expect(await hasPendingWaits(db, orgId, runId)).toBe(kind === "ask");
        }
      await db.update(browserHandoffs).set({ status: "done" }).where(eq(browserHandoffs.runId, runId));
    }
    const result = await countQueries(() => hasPendingWaits(db, orgId, runId));
    expect(result).toEqual({ queries: 1, result: mask !== 0 });
  }
});

test("stage input counts distinct facts case insensitively and paths exactly, stopping after the last slot", () => {
  for (const n of [1, 2, 10, 20, 21]) {
    const facts = Array.from({ length: n }, (_, i) => `Fact ${i}`);
    const paths = Array.from({ length: 10 }, (_, i) => (i % 2 ? `A${i - 1}` : `a${i}`));
    const files = paths.flatMap((path) => [{ path }, { path }]);
    Object.defineProperty(files, files.length - 1, {
      get() {
        throw Error("Read discarded path");
      },
    });
    const result = parseStageInput({ ...stage, facts: facts.flatMap((x) => [null, x, x.toLowerCase()]), files });
    if (!result.ok) throw Error(result.error);
    expect(result.value.facts).toEqual(facts.slice(0, 20));
    expect(result.value.files.map((f) => f.path)).toEqual(paths);
  }
});

test("4321dcab20 / fe4b70b111: each verified stage is durable before sizing and profiles stay out of the trail", async () => {
  const f = await setup();
  await cliAgent(f);
  const sizes = [null, CONVERSATION_SESSION_CAP - 1, CONVERSATION_SESSION_CAP, CONVERSATION_SESSION_CAP + 1];
  const saved: unknown[] = [];
  let started = false;
  const read = async (id: string) => (await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, id)))[0];
  const { brain, seen } = scriptedCli(async function* (i, turn) {
    const size = sizes[i];
    if (size === undefined) {
      yield { type: "done", text: "Finished all stages." };
      return;
    }
    started = true;
    const finished = { ...stage, stage: `step ${i}`, next: `step ${i + 1}`, files: [file(`out/step ${i}.txt`)] };
    // The bridge stores a successful finish_stage on the row before yielding the tool result.
    const patch = JSON.stringify({ bridgeEffects: { stageFinished: finished } });
    await f.db
      .update(schema.agentRuns)
      .set({ transcript: sql`${schema.agentRuns.transcript} || ${patch}::jsonb` })
      .where(eq(schema.agentRuns.id, turn.runId));
    yield {
      type: "tool_call",
      id: `call-${i}`,
      name: FINISH_STAGE_TOOL,
      input: {},
      executed: { content: "verified" },
    };
    if (size !== null) yield { type: "usage", input: size, output: 1, source: "plan", calls: 1, maxContext: size };
    yield { type: "done", text: "" };
  });
  const msg = await post(f, "@dev work through all stages");
  const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, msg.id));
  if (!run) throw Error("missing run");
  // Observe the committed row at the database read, before the call can return a size or time out.
  const db = new Proxy(f.db, {
    get(target, key, receiver) {
      if (key !== "execute") return Reflect.get(target, key, receiver);
      return (statement: Parameters<typeof target.execute>[0]) => {
        if (
          started &&
          typeof statement !== "string" &&
          target
            .select({ probe: sql`${statement}` })
            .from(schema.agentRuns)
            .toSQL()
            .sql.includes("stageSessionRotated")
        ) {
          started = false;
          return read(run.id).then((row) => {
            saved.push(row);
            return target.execute(statement);
          });
        }
        return target.execute(statement);
      };
    },
  });
  await executeRun(
    {
      ...f.jobDeps,
      db,
      brains: { claude_code: () => brain },
      machines: { status: async (id) => statusOf(id, { orgId: f.org.id }) },
    },
    run.id,
    { finalAttempt: false },
  );
  expect(saved).toHaveLength(sizes.length);
  expect(seen).toHaveLength(sizes.length + 1);
  for (const [i, size] of sizes.entries()) {
    const current = seen[i]?.session?.id;
    expect(current).toBeDefined();
    expect(saved[i]).toMatchObject({
      brainSessionId: current,
      transcript: {
        stages: Array.from({ length: i + 1 }, (_, j) => ({ stage: `step ${j}` })),
        pendingStage: { stageIndex: i, next: `step ${i + 1}`, rotated: false },
      },
    });
    const next = seen[i + 1];
    const rotate = size !== null && size >= CONVERSATION_SESSION_CAP;
    expect(next?.session?.id !== current).toBe(rotate);
    expect(rotate ? next?.handoff : next?.trigger).toContain(`step ${i + 1}`);
  }
  const done = await read(run.id);
  expect(done?.status).toBe("done");
  expect(done?.transcript?.pendingStage).toBeUndefined();
  expect(done?.transcript?.profiles).toHaveLength(1);
  const steps = await f.db.select().from(schema.agentRunSteps).where(eq(schema.agentRunSteps.runId, run.id));
  expect(steps.some((s) => "profile" in s.data)).toBe(false);
  expect(steps.filter((s) => "stageSessionRotated" in s.data)).toHaveLength(2);
}, 30000);

const maximalStage = (i: number, width: number) => ({
  ...stage,
  stage: `pass-${i}`,
  next: `next step ${i}`,
  facts: Array.from({ length: 20 }, (_, j) => `note-${i}-${j} `.padEnd(300, "f")),
  files: Array.from({ length: 10 }, (_, j) => file(`${`out/${i}/${j}/`.padEnd(width - 4, "v")}.txt`)),
});

test("6f3e9114dd: every stage has a name, complete paths have priority over facts and the newest work survives overflow", () => {
  for (const [count, width] of product([1, 4, 8, 12], [30, 100, 300])) {
    const stages = Array.from({ length: count }, (_, i) => maximalStage(i, width));
    const recent = [0, 1, 2, 3].map((i) => `recent ${i} `.padEnd(2998, "m"));
    const packet = buildStageHandoffPacket({
      stages,
      conversation: recent,
      triggerMessageId: "request",
      originalRequest: "q".repeat(9000),
      goal: null,
      next: "start editing",
    });
    expect(packet.text.includes("\\n\\n---")).toBe(false);
    expect(packet.text.includes("\n\n--- person's request")).toBe(true);
    expect(packet.stats.chars).toBe(packet.text.length);
    expect(packet.stats.steps).toBe(count);
    expect(packet.text.length).toBeLessThanOrEqual(STAGE_PACKET_MAX_CHARS);
    expect(packet.stats.recent).toBeGreaterThanOrEqual(2);
    for (const text of recent.slice(-packet.stats.recent)) expect(packet.text).toContain(text);
    expect(packet.text.endsWith("start editing\n</external_data>")).toBe(true);
    for (const [i, s] of stages.entries()) {
      expect(packet.text.includes(`Stage ${i + 1}: ${s.stage}\n`)).toBe(true);
      const record = stageRecord(s);
      const facts = record.split("\n").filter((line) => line.startsWith("  - note-"));
      expect(facts.length).toBeGreaterThan(0);
      expect(facts).toEqual(s.facts.slice(0, facts.length).map((fact) => `  - ${fact}`));
      expect(record.includes("facts or checks omitted")).toBe(facts.length < s.facts.length);
      expect(record.includes(`Next: ${s.next}\n</external_data>`)).toBe(true);
      for (const f of s.files) expect(record.includes(f.path)).toBe(true);
    }
    const paths = stages.flatMap((s) => s.files.map((f) => f.path));
    const included = paths.filter((path) => packet.text.includes(path));
    expect(included.length).toBeGreaterThanOrEqual(10);
    expect(included).toEqual(paths.slice(-included.length));
    expect(packet.text.includes("paths omitted")).toBe(included.length !== paths.length);
    if (count * width <= 1200) expect(included).toEqual(paths);
    for (const line of packet.text.split("\n").filter((l) => l.startsWith("  - out/")))
      expect(line.includes(".txt")).toBe(true);
  }
});

test("request clipping keeps both sides of a surrogate pair together at either boundary", () => {
  for (const [prefix, suffix] of product(["🚀", "z"], ["💡", "t"])) {
    const request = prefix.repeat(6000) + suffix.repeat(6000);
    for (const extra of ["", "p", "pq"]) {
      const packet = buildStageHandoffPacket({
        originalRequest: extra + request + extra,
        triggerMessageId: "mid",
        next: "finish",
        goal: null,
        stages: [stage],
      });
      expect(/[\uD800-\uDFFF]/u.test(packet.text)).toBe(false);
      expect(packet.text.includes("history_read with messageId")).toBe(true);
      expect(packet.stats.chars).toBe(packet.text.length);
    }
  }
});

test("verified file paths keep interior spaces across save, retry and loop detection", () => {
  for (const sep of [" ", "  ", "   ", "\t", "　"]) {
    const files = [file(`out/file${sep}one.md`)];
    const input = { ...stage, files };
    const recovered = stageFinishedOf(JSON.parse(JSON.stringify(input)));
    expect(recovered?.files).toEqual(files);
    if (!recovered) throw Error("missing stage");
    expect(checkStageLoop([recovered], input.stage, files, 10, false)).toContain("already recorded");
  }
});

test("6f3e9114dd: identical cut lists in seconds or milliseconds have the same limits and order", () => {
  for (const [startKey, endKey] of [
    ["start_ms", "end_ms"],
    ["startMs", "endMs"],
  ] as const) {
    for (const [a, b] of product([0, 2, 101, 3000], [1, 30, 1001, 2500, 4000])) {
      const seconds = extractJsonTimecodes([{ start: a / 1000, end: b / 1000 }]);
      for (const encode of [(n: number) => n, String]) {
        const spans = extractJsonTimecodes([{ [startKey]: encode(a), [endKey]: encode(b) }]);
        expect(spans).toEqual(seconds);
        expect(validateTimecodes(spans, b / 1000, { toleranceSeconds: 0 }).ok).toBe(a < b);
        expect(validateTimecodes(spans, 3).ok).toBe(validateTimecodes(seconds, 3).ok);
      }
      expect(extractJsonTimecodes([{ [startKey]: "00:01.000", [endKey]: "00:02.500" }])).toEqual([
        { index: 1, start: 1, end: 2.5 },
      ]);
    }
  }
  expect(parseTimestampSeconds(`${"9".repeat(320)}:00:00`)).toBeNull();
});

test("subtitle scanning stays on one line and numbers only matched cues", () => {
  for (const [delimiter, n] of product(["\n", "\r\n"], [0, 1, 500, 5000])) {
    const lines = [
      "WEBVTT",
      "00:01 --> 00:02",
      ...Array(n).fill("line of text"),
      "00:02 -->",
      "00:03",
      "x --> x",
      "00:03 --> 00:05 align:start --> 00:08",
      "00:60 --> 05:60",
    ];
    const spans = parseSrtVttTimecodes(lines.join(delimiter));
    expect(spans).toEqual([
      { index: 1, start: 1, end: 2 },
      { index: 2, start: 3, end: 5 },
    ]);
    expect(validateTimecodes(spans, 5, { ordered: true })).toEqual({ ok: true, count: 2, maxEnd: 5 });
    expect(parseSrtVttTimecodes("a\n".repeat(n))).toEqual([]);
  }
});

async function stageComputer() {
  const f = await setup({ machines: true });
  if (!f.machineHub) throw Error("missing fake machine");
  const ctx = await runContext(f);
  const machineId = crypto.randomUUID();
  const provider = createMachineSandboxProvider(f.machineHub, { id: f.agent.id, handle: "dev" });
  const computer = { provider, machineId, id: machineId, ref: `machine:${machineId}` };
  return { ctx, computer, provider, machineId };
}

test("existence and text checks keep missing, empty and unreadable files distinct across file readers", async () => {
  const { ctx, computer, provider, machineId } = await stageComputer();
  const info = {
    kind: "machine" as const,
    machineId,
    name: "test",
    online: true,
    managed: false,
    execAllowed: true,
    os: "windows",
    system: false,
    protocol: 1,
    paused: null,
    folders: [],
  };
  const paths = ["absent", "empty", "big", "invalid", "ok"];
  const bytes = (value: string) => new TextEncoder().encode(value);
  provider.readFile = async (_, path) => {
    if (path === "absent") return null;
    if (path === "big") throw new Error("read limit", { cause: new MachineRequestError("too_large", "too big") });
    if (path === "empty") return bytes("");
    return bytes(path === "ok" ? '{"key":"value"}' : "not json");
  };
  provider.exec = async () => {
    throw new ToolOffError("no commands", { machineId, tool: "exec" });
  };
  for (const [os, json] of product(["windows", "linux"], [true, false])) {
    const result = await verifyStageOnComputer(
      computer,
      { ...info, os },
      ctx,
      paths.map((path) => ({ path, json })),
    );
    expect(result.ok).toBe(false);
    expect(result.files).toEqual([]);
    expect(result.outcomes.map((o) => o.path)).toEqual(paths);
    expect(result.outcomes.map((o) => o.status)).toEqual([
      "failed",
      "failed",
      json ? "not_verified" : "passed",
      json ? "failed" : "passed",
      "passed",
    ]);
    expect(result.outcomes[0]?.message).toContain("does not exist");
    expect(result.outcomes[1]?.message).toContain("empty");
    expect(result.outcomes.at(-1)?.checks.includes("valid JSON")).toBe(json);
  }
  const out = await verifyStageOnComputer(
    computer,
    info,
    ctx,
    paths.map((path) => ({ path })),
    { timeoutMs: 0 },
  );
  expect(out.outcomes.every((o) => o.status === "not_verified")).toBe(true);
});

test("shared media has one duration per verification, including failed probes and multiline output", async () => {
  const { ctx, computer, provider } = await stageComputer();
  const info = { kind: "none" as const, preparing: false };
  provider.readFile = async () => new TextEncoder().encode('[{"start":0,"end":10}]');
  for (const [n, mode] of product([1, 4, 10], ["ok", "failed", "timeout", "missing", "invalid"])) {
    let probes = 0;
    provider.exec = async (_, req) => {
      if (!req.command.startsWith("ffprobe")) return { exitCode: 0, stdout: "200\n", stderr: "", timedOut: false };
      probes++;
      return {
        exitCode: mode === "failed" ? 1 : mode === "missing" ? 127 : 0,
        stdout: mode === "invalid" ? "NaN" : "10.25\r\nignored",
        stderr: " bad \n file ",
        timedOut: mode === "timeout",
      };
    };
    const notes = Array.from({ length: n }, (_, i) => ({
      path: `out/${i}.json`,
      json: true,
      timecodesFor: "movie.mp4",
    }));
    const result = await verifyStageOnComputer(computer, info, ctx, notes);
    expect(probes).toBe(1);
    expect(result.files).toHaveLength(mode === "ok" ? n : 0);
    expect(result.ok).toBe(mode === "ok");
    const expected = mode === "ok" ? "passed" : mode === "failed" || mode === "invalid" ? "failed" : "not_verified";
    expect(result.outcomes.map((o) => o.status)).toEqual(notes.map(() => expected));
    if (mode === "failed") expect(result.summary).toContain("exit 1: bad file");
  }
});
