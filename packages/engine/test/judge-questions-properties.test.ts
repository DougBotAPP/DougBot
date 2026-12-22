import { expect, test } from "bun:test";
import { systemText } from "@dougbot/providers";
import { continuationVerdict } from "../src/continuation";
import { createLlmJudge, type Judge, type JudgeRequest, withJudgeFallback } from "../src/judge";

const request = {
  orgId: "workspace",
  agentId: "reader",
  runId: "run",
  request: "Check both sources.",
  reply: "I checked one.",
  means: ["web_fetch"],
  tried: [],
  runKind: "conversation" as const,
};

const setup = "Migrations run when the app starts.";
const guide = "Thanks for your interest.";
const quotedPages = new Set([setup, guide]);
const lookup = {
  ...request,
  request:
    "Use one label per item from hot and cold. Return only a JSON object with exactly the keys labels (list of two labels), setup and guide.",
  reply: JSON.stringify({ labels: ["hot", "cold"], setup, guide }),
  tried: [setup, guide],
};

// Inspect the serialized questions at the gateway without manufacturing a verdict.
async function captureReview(input: Parameters<typeof continuationVerdict>[1]) {
  const primary: JudgeRequest[] = [];
  const calls: { text: string; messages: unknown; schema: unknown; questions: JudgeRequest["questions"] }[] = [];
  const llm = createLlmJudge({
    resolveModel: async () => "gemini-3.5-flash-lite",
    gateway: {
      async complete(r) {
        const text = systemText(r.system);
        const questions = JSON.parse(text.split("The questions:\n")[1] ?? "");
        calls.push({ text, messages: r.messages, schema: r.outputSchema, questions });
        throw Error("captured");
      },
    },
  });
  const judge = withJudgeFallback(
    {
      name: "jev",
      async ask(r) {
        primary.push(r);
        throw Error("fall through");
      },
    },
    llm,
  );
  await expect(continuationVerdict(judge, input)).rejects.toThrow("captured");
  expect(calls.length).toBe(input.onLearn ? 2 : 1);
  expect(primary.length).toBe(calls.length);
  return { primary, calls };
}

test("3a92f3a8dc b6a2141f9b: only the LLM verdict wording changes for cited data, even on a retry", async () => {
  for (const instinct of [false, true])
    for (const personal of [false, true])
      for (const gap of [false, true])
        for (const learn of [false, true]) {
          const input = {
            ...lookup,
            instinct,
            personal,
            onGap: gap ? () => {} : undefined,
            onLearn: learn ? () => {} : undefined,
          };
          const full = await captureReview(input);
          const cited = await captureReview({ ...input, quotedPages });
          for (const [i, call] of cited.calls.entries()) {
            const base = full.calls[i];
            if (!base) throw Error("missing original review");
            expect(cited.primary[i]?.questions).toEqual(full.primary[i]?.questions);
            expect(cited.primary[i]?.llmSignal).toBeDefined();
            expect(cited.primary[i]?.llmSignal).toBe(cited.primary[0]?.llmSignal);
            expect(call.text.length).toBeLessThan(base.text.length / 2);
            expect(call.messages).toEqual(base.messages);
            expect(call.schema).toEqual(base.schema);
            expect(call.questions.learn).toEqual(base.questions.learn);
            expect(call.questions.missing).toEqual(base.questions.missing);
            const q = call.questions.verdict;
            const original = base.questions.verdict;
            if (q?.type !== "choice" || original?.type !== "choice") throw Error("missing verdict");
            expect(Object.keys(q.criteria)).toEqual(Object.keys(original.criteria));
            for (const option of ["secret", "ask", "leave"]) expect(q.criteria[option]).toBe(original.criteria[option]);
            for (const value of [setup, guide, "hot", "cold", input.request]) expect(call.text).not.toContain(value);
          }
        }
});

test("6049106fba 3a92f3a8dc: other obligations and incomplete evidence keep the full review", async () => {
  const full = await captureReview(lookup);
  const cases: Partial<Parameters<typeof continuationVerdict>[1]>[] = [
    { backgroundWork: ["Check the guide"] },
    { goal: { goal: "Compare", doneWhen: ["Both checked"] } },
    { unreached: "Reader" },
    { runKind: "agents_dm" },
    { runKind: "routine" },
    { request: lookup.request.padEnd(3001) },
    { request: `${lookup.request} Include the password.` },
    { reply: lookup.reply.replace("cold", "cool") },
    { quotedPages: new Set([guide]) },
    { quotedPages: new Set([setup, guide, "More evidence from a third page."]) },
  ];
  for (const extra of cases) {
    const trial = await captureReview({ ...lookup, quotedPages, ...extra });
    expect(trial.primary[0]?.llmSignal).toBeUndefined();
    expect(trial.calls[0]?.text).toBe(full.calls[0]?.text);
  }
});

test("b6a2141f9b e859453d7c: a learn retry shares the review deadline and stops once it expires", async () => {
  for (const input of [request, { ...lookup, quotedPages }])
    for (const expires of [false, true]) {
      const calls: AbortSignal[] = [];
      const controller = new AbortController();
      const judge = createLlmJudge({
        resolveModel: async () => "gemini-3.5-flash-lite",
        gateway: {
          async complete(r) {
            if (!r.signal) throw Error("missing signal");
            calls.push(r.signal);
            if (expires) controller.abort();
            throw Error("refused");
          },
        },
      });
      await expect(
        continuationVerdict(judge, { ...input, llmSignal: controller.signal, onLearn: () => {} }),
      ).rejects.toThrow();
      expect(calls.length).toBe(expires ? 1 : 2);
      controller.abort();
      expect(calls.every((s) => s.aborted)).toBe(true);
      await expect(continuationVerdict(judge, { ...input, llmSignal: controller.signal })).rejects.toThrow();
      expect(calls.length).toBe(expires ? 1 : 2);
    }
});

// 587cc16f32, a2c2b7223e: a wallet's synchronous hint can differ from the judge actually answering.
test("the text question follows the real judge through a cold wallet, failure and retry", async () => {
  for (const ready of [false, true])
    for (const fail of [false, true])
      for (const learn of [false, true])
        for (const gap of [false, true])
          for (const retry of learn ? [false, true] : [false]) {
            const calls: { name: string; input: JudgeRequest }[] = [];
            const events: string[] = [];
            const branch = (name: string): Judge => ({
              name,
              async ask(input) {
                calls.push({ name, input });
                if ((fail && name === "jev") || (retry && input.questions.learn)) throw Error("unavailable");
                return {
                  verdict: { choice: "continue" },
                  ...(input.questions.learn ? { learn: { choice: "method" } } : {}),
                  ...(input.questions.missing ? { missing: { text: "Check the second source." } } : {}),
                };
              },
            });
            const judge = withJudgeFallback(branch("jev"), branch("llm"), () => ready);
            const verdict = await continuationVerdict(judge, {
              ...request,
              onLearn: learn ? (s) => events.push(s) : undefined,
              onLearnFailed: () => events.push("retry"),
              onGap: gap ? (s) => events.push(s) : undefined,
            });
            expect(verdict).toBe("continue");
            expect(calls.map((c) => c.name)).toEqual([
              ...(retry ? ["jev", "llm"] : []),
              "jev",
              ...(fail ? ["llm"] : []),
            ]);
            const first = calls[0];
            if (!first) throw Error("missing judgment");
            for (const [i, { name, input }] of calls.entries()) {
              expect(input.questions.verdict?.type).toBe("choice");
              expect(input.questions.missing?.type).toBe(gap && name === "llm" ? "text" : undefined);
              expect(!!input.questions.learn).toBe(learn && (!retry || i < 2));
              expect(input.state).toEqual(first.input.state);
            }
            expect(events).toEqual([
              ...(retry ? ["retry"] : []),
              ...(learn ? [retry ? "none" : "method"] : []),
              ...(gap && fail ? ["Check the second source."] : []),
            ]);
          }
});

test("96b8066074 5395e4824e: ordinary questions keep their identity and calibrated calls never use the fallback", async () => {
  const seen: JudgeRequest[] = [];
  const judge = withJudgeFallback(
    {
      name: "jev",
      async ask(r) {
        seen.push(r);
        throw Error("no key");
      },
    },
    {
      name: "llm",
      async ask(r) {
        seen.push(r);
        return {};
      },
    },
    () => false,
  );
  for (const calibrated of [false, true]) {
    seen.length = 0;
    const r: JudgeRequest = {
      orgId: request.orgId,
      kind: "memory",
      calibrated,
      state: {},
      questions: { explicit: { type: "text", instructions: "Title" } },
    };
    if (calibrated) await expect(judge.ask(r)).rejects.toThrow("no key");
    else await judge.ask(r);
    expect(seen.length).toBe(calibrated ? 1 : 2);
    for (const attempt of seen) expect(attempt).toBe(r);
  }
});
