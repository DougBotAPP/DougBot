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

test("b6a2141f9b e859453d7c: both tries of a review share one time limit, and a silent judge ends it", async () => {
  const timeout = AbortSignal.timeout;
  const asked: number[] = [];
  // The review's limit, made short. The judge's own limit for one call stays as it is.
  AbortSignal.timeout = (ms: number) => {
    if (ms !== 6000) return timeout.call(AbortSignal, ms);
    asked.push(ms);
    return timeout.call(AbortSignal, 20);
  };
  try {
    for (const answers of ["refuses", "never"] as const)
      for (const learn of [false, true]) {
        asked.length = 0;
        const signals: (AbortSignal | undefined)[] = [];
        const judge = createLlmJudge({
          resolveModel: async () => "gemini-3.5-flash-lite",
          gateway: {
            complete(r) {
              signals.push(r.signal);
              if (answers === "refuses") return Promise.reject(Error("refused"));
              return new Promise((_, reject) => {
                r.signal?.addEventListener("abort", () => reject(r.signal?.reason), { once: true });
              });
            },
          },
        });
        await expect(
          continuationVerdict(judge, { ...request, onLearn: learn ? () => {} : undefined }),
        ).rejects.toThrow();
        // One limit for the review, not one per try: a second try never starts after it.
        expect(asked).toEqual([6000]);
        expect(signals).toHaveLength(learn && answers === "refuses" ? 2 : 1);
        await Bun.sleep(30);
        expect(signals.every((s) => s?.aborted)).toBe(true);
      }
  } finally {
    AbortSignal.timeout = timeout;
  }
});
