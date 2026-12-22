import { expect, test } from "bun:test";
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

test("b6a2141f9b e859453d7c: a learn retry shares the review deadline and stops once it expires", async () => {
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
      continuationVerdict(judge, { ...request, llmSignal: controller.signal, onLearn: () => {} }),
    ).rejects.toThrow();
    expect(calls.length).toBe(expires ? 1 : 2);
    controller.abort();
    expect(calls.every((s) => s.aborted)).toBe(true);
    await expect(continuationVerdict(judge, { ...request, llmSignal: controller.signal })).rejects.toThrow();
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
