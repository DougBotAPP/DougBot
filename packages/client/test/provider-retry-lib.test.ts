import { expect, test } from "bun:test";
import type { TFunction } from "i18next";
import { nextRetry, retryNow, retryWords } from "../src/lib/provider-retry";
import { barStep } from "../src/lib/work";
import { applyChannelEvent, emptyStreams } from "../src/realtime/streams";

/** A run whose provider failed the turn for now (`agent.retrying`): its attempt, how long, and the countdown. */

type Ev = Parameters<typeof applyChannelEvent>[1];
const base = { channelId: "c1", threadId: "m1", runId: "r1", agentId: "doug" };
const running = { type: "agent.run", ...base, status: "running" } as Ev;
const retrying = (attempt: number, delayMs: number | null) =>
  ({ type: "agent.retrying", ...base, retry: { attempt, delayMs, at: new Date().toISOString() } }) as Ev;
const t = ((key: string, v?: Record<string, unknown>) => `${key}${v ? JSON.stringify(v) : ""}`) as unknown as TFunction;

test("the first failed try starts the count; later ones keep it and move the countdown", () => {
  const first = nextRetry(undefined, { attempt: 1, delayMs: 5000 }, 1000);
  expect(first).toEqual({ attempt: 1, since: 1000, at: 1000, delayMs: 5000 });
  const second = nextRetry(first, { attempt: 2, delayMs: 10_000 }, 8000);
  expect(second).toEqual({ attempt: 2, since: 1000, at: 8000, delayMs: 10_000 });
  expect(retryNow(second as NonNullable<typeof second>, 12_000)).toEqual({
    attempt: 2,
    elapsedMs: 11_000,
    waitMs: 6000,
  });
  expect(retryNow(second as NonNullable<typeof second>, 30_000).waitMs).toBe(0);
  expect(nextRetry(second, null, 9000)).toBeUndefined();
});

test("the line counts down while the brain waits, then says how long it has tried", () => {
  const r = { attempt: 3, since: 0, at: 40_000, delayMs: 5000 };
  expect(retryWords(t, r, 41_000)).toBe('chat.retry.next{"attempt":3,"seconds":4}');
  expect(retryWords(t, r, 50_000)).toStartWith('chat.retry.trying{"attempt":3,"elapsed":"chat.work.seconds');
  expect(retryWords(t, { ...r, delayMs: null }, 41_000)).toStartWith("chat.retry.trying");
});

test("agent.retrying sets the run's retry; its first words or a tool clear it; an ended run takes none", () => {
  let s = applyChannelEvent(emptyStreams, running);
  s = applyChannelEvent(s, retrying(1, 4000));
  expect(s.runs.r1?.retry?.attempt).toBe(1);
  const since = s.runs.r1?.retry?.since;
  s = applyChannelEvent(s, retrying(2, 8000));
  expect(s.runs.r1?.retry).toMatchObject({ attempt: 2, delayMs: 8000, since });
  expect(barStep(t, s.runs.r1 as NonNullable<typeof s.runs.r1>)).toStartWith("chat.retry.");
  const typing = applyChannelEvent(s, { type: "agent.typing", ...base } as Ev);
  expect(typing.runs.r1?.retry).toBeUndefined();
  const tool = applyChannelEvent(s, { type: "agent.tool", ...base, tool: "web_search" } as Ev);
  expect(tool.runs.r1?.retry).toBeUndefined();
  expect(applyChannelEvent(emptyStreams, retrying(1, 1000)).runs.r1).toBeUndefined();
  const ended = applyChannelEvent(s, { type: "agent.run", ...base, status: "done" } as Ev);
  expect(applyChannelEvent(ended, retrying(3, 1000)).runs.r1?.retry?.attempt).not.toBe(3);
});
