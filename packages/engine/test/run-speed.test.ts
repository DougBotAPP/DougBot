import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { MACHINE_PROTOCOL_VERSION } from "@dougbot/adapters";
import { schema } from "@dougbot/db";
import { type ModelRequest, systemText, textOf } from "@dougbot/providers";
import {
  BRAIN_KINDS,
  type Brain,
  bridgeToolsFor,
  computerPrompt,
  createJobHandlers,
  createLlmJudge,
  DIRECTORY_MAX_TOOLS,
  drainOutbox,
  postPersonMessage,
  setInstinctMode,
  type ToolSource,
} from "../src";
import { cliAgent, post, statusOf } from "./cli-session-fixtures";
import { type Fixture, setup } from "./fixtures";

/**
 * What a simple request costs (model round trips, judgments, stage times), with the model and the judge slowed to a
 * fixed wait each: a request done in one step is two round trips and one judgment; a turn told to go on that only
 * re-runs what it already did earns no second nudge; the small model judging without Jev reads the questions as a
 * cached prefix and never holds a reply past its timeout. `RUN_SPEED_REPORT=1` prints the stages.
 */

setDefaultTimeout(60_000);

const MODEL_MS = 150;
const JUDGE_MS = 50;

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

for (const kind of BRAIN_KINDS) {
  test(`${kind} advertises fewer schemas for a question and restores writing tools for the next task`, async () => {
    const source: ToolSource = {
      name: "large",
      tools: async () =>
        [
          "create_artifact",
          "create_skill",
          "load_skill",
          "web_search",
          ...Array.from({ length: DIRECTORY_MAX_TOOLS }, (_, i) => `extra_${i}`),
        ].map((name) => ({
          name,
          scope: "",
          description: name,
          inputSchema: { type: "object", properties: {} },
          execute: async () => ({ content: "ok" }),
        })),
    };
    f = await setup({ toolsOnDemand: true, toolSources: [source], reply: () => ({ chunks: ["Ok."] }) });
    const lists: string[][] = [];
    const prompts: string[] = [];
    const launches: { answer: boolean; hasSkills: boolean; session?: string; resumed?: boolean }[] = [];
    const handoffs: (string | undefined)[] = [];
    const brain: Brain = {
      kind,
      async *run(turn) {
        lists.push(turn.tools.map((t) => t.name));
        prompts.push(computerPrompt(turn));
        launches.push({
          answer: turn.readAnswer === true,
          hasSkills: !!turn.skills?.length,
          session: turn.session?.id,
          resumed: turn.session?.resume,
        });
        handoffs.push(turn.handoff);
        yield { type: "done", text: "Ok." };
      },
    };
    const machineId =
      kind === "model" ? "" : await cliAgent(f, { role: "Operations", brain: kind, brainFallback: false });
    const handlers = createJobHandlers({
      ...f.jobDeps,
      ...(kind === "model" ? {} : { brains: { [kind]: () => brain } }),
      machines: {
        status: async (id) =>
          statusOf(id, {
            os: "linux",
            protocol: MACHINE_PROTOCOL_VERSION,
            executors: {
              [kind === "claude_code" ? "claude" : kind]: { version: "1.5.23", loggedIn: true },
              detectedAt: new Date().toISOString(),
            },
          }),
      },
    });
    const messages = ["Qual o prazo do suporte? Só o dia.", "Crie uma habilidade de revisão."];
    if (kind === "claude_code") messages.push("Qual o novo prazo do suporte?");
    for (const body of messages) {
      await post(f, `@dev ${body}`);
      await drainOutbox(f.db, handlers);
    }
    if (kind === "model") {
      for (const { request } of f.provider.calls)
        if (request.tools?.length) lists.push(request.tools.map((t) => t.name));
    } else {
      for (const run of await f.db.select().from(schema.agentRuns)) {
        const catalog = await bridgeToolsFor(f.jobDeps, {
          runId: run.id,
          orgId: f.org.id,
          agentId: f.agent.id,
          machineId,
        });
        expect(catalog.some((t) => t.name === "tool_search")).toBe(true);
        expect(catalog.some((t) => t.name === "create_skill")).toBe(
          !(run.transcript as { answerCatalog?: boolean }).answerCatalog,
        );
      }
    }
    expect(lists).toHaveLength(messages.length);
    expect(lists[0]).toContain("load_skill");
    expect(lists[0]).not.toContain("create_skill");
    expect(lists[1]).toContain("create_skill");
    if (kind === "claude_code") {
      expect(prompts[0]).toContain("Already loaded for this question: oficio-atendimento");
      expect(prompts[2]).not.toContain("Already loaded for this question");
      expect(prompts[2]).toContain("load `oficio-atendimento` with `load_skill`");
      const session = launches[0]?.session;
      expect(session).toBeString();
      // The work after a quick answer starts on the full prompt, never on the short one's session, and knows what
      // was said; from there on the conversation keeps that session (doug-0068 addendum 2026-12-24).
      const full = launches[1]?.session;
      expect(full).toBeString();
      expect(full).not.toBe(session);
      expect(launches).toEqual([
        { answer: true, hasSkills: false, resumed: false, session },
        { answer: false, hasSkills: true, resumed: false, session: full },
        { answer: false, hasSkills: true, resumed: true, session: full },
      ]);
      expect(handoffs[1]).toContain("Qual o prazo do suporte? Só o dia.");
      expect(handoffs[2]).toBeUndefined();
    }
  });

  test(`${kind} starts with the question and discovery while its only connector is loading`, async () => {
    let full = 0;
    const cold: ToolSource = {
      name: "cold",
      async tools(_, listing) {
        if (listing) listing.deferred = true;
        else full++;
        return [];
      },
    };
    f = await setup({ toolsOnDemand: true, toolSources: [cold], reply: () => ({ chunks: ["Quinta."] }) });
    const question = "Qual é o prazo do piloto?";
    const seen: string[] = [];
    const brain: Brain = {
      kind,
      async *run(turn) {
        seen.push(computerPrompt(turn));
        yield { type: "done", text: "Quinta." };
      },
    };
    const machineId = kind === "model" ? "" : await cliAgent(f, { brain: kind, brainFallback: false });
    const preparation: Record<string, unknown>[] = [];
    const handlers = createJobHandlers({
      ...f.jobDeps,
      onTiming(name, _ms, attrs) {
        if (name === "claim_to_first_brain_ms") preparation.push(attrs);
      },
      ...(kind === "model" ? {} : { brains: { [kind]: () => brain } }),
      machines: {
        status: async (id) =>
          statusOf(id, {
            os: "linux",
            protocol: MACHINE_PROTOCOL_VERSION,
            executors: {
              [kind === "claude_code" ? "claude" : kind]: { version: "1.5.23", loggedIn: true },
              detectedAt: new Date().toISOString(),
            },
          }),
      },
    });
    await post(f, `@dev ${question}`);
    await drainOutbox(f.db, handlers);
    const [run] = await f.db.select().from(schema.agentRuns);
    expect(run?.status).toBe("done");
    expect(preparation).toEqual([{ runId: run?.id, brain: kind, deferredTools: true }]);
    if (kind === "model") {
      const request = f.provider.calls[0]?.request;
      expect(request?.tools?.map((t) => t.name)).toContain("find_tools");
      expect(JSON.stringify(request?.messages)).toContain(question);
    } else {
      expect(seen[0]).toContain(question);
      const tools = await bridgeToolsFor(f.jobDeps, {
        runId: run?.id ?? "",
        orgId: f.org.id,
        agentId: f.agent.id,
        machineId,
      });
      expect(tools.map((t) => t.name)).toContain("tool_search");
    }
    expect(full).toBe(0);
  });
}

function workTools(): ToolSource {
  const input = { type: "object", properties: { path: { type: "string" }, text: { type: "string" } } };
  return {
    name: "work",
    tools: async () => [
      {
        name: "save_file",
        description: "Save a file",
        scope: "context:read",
        inputSchema: input,
        execute: async (args) => ({ content: `Saved ${String(args.path)}.` }),
      },
      {
        name: "check_build",
        description: "Check a build",
        scope: "context:read",
        inputSchema: { type: "object", properties: { id: { type: "string" } } },
        execute: async () => ({ content: "Build 812: running" }),
      },
    ],
  };
}

/** The model and the judge each take their wait, as a provider and a judge over the network do. */
function slowDown(fx: Fixture) {
  const stream = fx.provider.stream.bind(fx.provider);
  fx.provider.stream = async (request, options) => {
    await Bun.sleep(MODEL_MS);
    return stream(request, options);
  };
  const judge = fx.context.judge;
  if (!judge) return;
  const ask = judge.ask.bind(judge);
  judge.ask = async (request) => {
    await Bun.sleep(JUDGE_MS);
    return ask(request);
  };
}

const judgments = (fx: Fixture) => (fx.context.judge as unknown as { calls: { kind: string }[] }).calls;

async function measured(fx: Fixture, body: string) {
  const started = performance.now();
  await postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, fx.general.id, { body });
  await drainOutbox(fx.db, fx.handlers);
  const ms = Math.round(performance.now() - started);
  const [run] = await fx.db.select().from(schema.agentRuns);
  // This fork keeps a run's profiles in its transcript (`transcript.profiles`), not in a column of their own.
  const profiles = (run?.transcript?.profiles ?? []) as { stages: { stage: string; ms: number }[] }[];
  const stages = profiles.flatMap((p) => p.stages).map((s) => `${s.stage} ${Math.round(s.ms)}ms`);
  const report = {
    request: body,
    wallMs: ms,
    modelCalls: fx.provider.calls.length,
    judgments: judgments(fx).map((j) => j.kind),
    stages,
  };
  if (process.env.RUN_SPEED_REPORT) console.log(JSON.stringify(report, null, 2));
  return { run, report };
}

test("a request done in one step: two model round trips and one turn-end judgment, nothing else in its way", async () => {
  f = await setup({
    toolSources: [workTools()],
    judge: (kind) => (kind === "follow_through" ? "done" : undefined),
    reply: (_request, call) =>
      call === 1
        ? { chunks: [], toolUses: [{ name: "save_file", input: { path: "notes.txt", text: "18 bytes of notes" } }] }
        : { chunks: ["Salvei notes.txt."] },
  });
  slowDown(f);
  const { run, report } = await measured(f, "@dev salva notes.txt com '18 bytes of notes'");

  expect(run?.status).toBe("done");
  expect(report.modelCalls).toBe(2);
  expect(report.judgments.filter((k) => k === "follow_through")).toHaveLength(1);
  // The turn's end waits for its one judgment alone.
  expect(report.stages.some((s) => s.startsWith("turn_end#2"))).toBe(true);
});

test("told to go on, a turn that only re-runs the same call earns no second nudge", async () => {
  f = await setup({
    toolSources: [workTools()],
    judge: (kind) => (kind === "follow_through" ? "continue" : undefined),
    reply: (_request, call) =>
      call % 2 === 1
        ? { chunks: [], toolUses: [{ name: "check_build", input: { id: "812" } }] }
        : { chunks: ["O build 812 ainda está rodando. Vou checar de novo e te aviso."] },
  });
  slowDown(f);
  const { run, report } = await measured(f, "@dev o build 812 passou?");

  expect(run?.status).toBe("done");
  const steps = await f.db.select().from(schema.agentRunSteps);
  const nudged = steps.map((s) => s.data.nudged).filter(Boolean);
  // Once to keep its promise; the same check again is no progress, so it is asked to ask (never a second promise).
  expect(nudged).toEqual(["promise", "ask"]);
  expect(report.modelCalls).toBe(6);
});

test("the small model judging without Jev: the questions lead as a cached prefix, and a slow answer ends the wait", async () => {
  const judgeRequests: ModelRequest[] = [];
  f = await setup({
    conductJudges: true,
    reply: (request) => {
      if (!request.outputSchema) return { chunks: ["Pronto: está salvo."] };
      judgeRequests.push(request);
      // Longer than the judge waits, and cut by its signal as a real request is: the turn goes on without the verdict.
      const slow = new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2_000);
        request.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          resolve();
        });
      });
      return { chunks: ["{"], hold: slow };
    },
  });
  // With instinct mode on (ADR doug-0080), a failed judgment falls back to code (`leaveByWords`); off, `judge_error` stands.
  await setInstinctMode(f.db, f.owner.id, f.org.id, false);
  f.context.judge = createLlmJudge({
    gateway: f.gateway,
    resolveModel: async () => "claude-haiku-5-5",
    timeoutMs: 100,
  });
  const started = performance.now();
  await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
    body: "@dev salva isso",
  });
  await drainOutbox(f.db, f.handlers);

  const [run] = await f.db.select().from(schema.agentRuns);
  expect(run?.status).toBe("done");
  const posted = (await f.db.select().from(schema.messages)).filter((m) => m.authorType === "agent");
  expect(posted.map((m) => m.body)).toContain("Pronto: está salvo.");
  // Every judgment gave up at its timeout, far before the model's 2 s.
  expect(performance.now() - started).toBeLessThan(2_000);
  const followThrough = judgeRequests.find((r) => systemText(r.system).includes('"verdict"'));
  expect(followThrough).toBeDefined();
  expect(systemText(followThrough?.system ?? "")).toContain("The questions:");
  const user = textOf(followThrough?.messages[0]?.content ?? "");
  expect(JSON.parse(user)).toEqual({ state: expect.any(Object) });
  const steps = await f.db.select().from(schema.agentRunSteps);
  expect(steps.some((s) => (s.data.continuation as { rule?: string } | undefined)?.rule === "judge_error")).toBe(true);
});
