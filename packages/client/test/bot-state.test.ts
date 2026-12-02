import { describe, expect, test } from "bun:test";
import { createFinishTracker, FINISHED_HOLD_MS, isWorkingBotState, resolveBotState } from "../src/lib/bot-state";
import { botStateIn, botStateOfRun, emptyStreams, type LiveRun, type StreamsState } from "../src/realtime/streams";

const run = (patch: Partial<LiveRun> = {}): LiveRun => ({
  runId: "r1",
  agentId: "a1",
  channelId: "c1",
  threadId: "t1",
  status: "thinking",
  ...patch,
});

describe("bot avatar state resolution (doug-0083)", () => {
  test("maps live run states through botStateOfRun and botStateIn into kit states", () => {
    const thinking = run({ status: "thinking" });
    expect(botStateOfRun(thinking)).toBe("pensando");
    expect(resolveBotState({ runState: botStateOfRun(thinking) })).toBe("pensando");

    const calling = run({
      status: "thinking",
      work: [
        {
          kind: "call",
          id: "k1",
          tool: "web_search",
          connector: null,
          detail: null,
          code: null,
          output: [],
          running: true,
        },
      ],
    });
    expect(botStateOfRun(calling)).toBe("trabalhando");
    expect(resolveBotState({ runState: botStateOfRun(calling) })).toBe("trabalhando");

    const writing = run({ status: "running" });
    expect(botStateOfRun(writing)).toBe("trabalhando");

    const asking = run({ status: "waiting_approval" });
    expect(botStateOfRun(asking)).toBe("pedindo");
    expect(resolveBotState({ runState: botStateOfRun(asking) })).toBe("pedindo");

    const heldCall = run({
      status: "thinking",
      work: [
        {
          kind: "call",
          id: "k2",
          tool: "shell",
          connector: null,
          detail: null,
          code: null,
          output: [],
          running: false,
          held: true,
        },
      ],
    });
    expect(botStateOfRun(heldCall)).toBe("pedindo");

    const streams: StreamsState = {
      ...emptyStreams,
      runs: { r1: thinking, r2: run({ runId: "r2", status: "waiting_approval" }) },
    };
    expect(botStateIn(streams, "a1", "c1")).toBe("pedindo");
  });

  test("precedence: bodyless > explicit estado > expression > runState > finished > mode > presence > ok", () => {
    expect(resolveBotState({ bodyless: true, estado: "trabalhando", runState: "pedindo" })).toBe("dormindo");
    expect(resolveBotState({ estado: "pedindo", runState: "pensando" })).toBe("pedindo");
    expect(resolveBotState({ expression: "happy", runState: "trabalhando" })).toBe("terminou");
    expect(resolveBotState({ expression: "surprised" })).toBe("pedindo");
    expect(resolveBotState({ expression: "closed" })).toBe("trabalhando");
    expect(resolveBotState({ runState: "pensando", finished: true, mode: "run" })).toBe("pensando");
    expect(resolveBotState({ finished: true, waiting: false })).toBe("terminou");
    // Waiting overrides celebration so a run asking for approval never hides its ask.
    expect(resolveBotState({ finished: true, waiting: true })).toBe("pedindo");
    expect(resolveBotState({ finished: true, presence: "waiting" })).toBe("pedindo");
    expect(resolveBotState({ mode: "think" })).toBe("pensando");
    expect(resolveBotState({ mode: "run" })).toBe("trabalhando");
    expect(resolveBotState({ mode: "sleep" })).toBe("dormindo");
    expect(resolveBotState({ presence: "working" })).toBe("trabalhando");
    expect(resolveBotState({ presence: "out" })).toBe("dormindo");
    expect(resolveBotState({ presence: "offline" })).toBe("dormindo");
    expect(resolveBotState({ asleep: true })).toBe("dormindo");
    expect(resolveBotState({})).toBe("ok");
  });

  test("identifies working states for live budget prioritization", () => {
    expect(isWorkingBotState("pensando")).toBe(true);
    expect(isWorkingBotState("trabalhando")).toBe(true);
    expect(isWorkingBotState("pedindo")).toBe(true);
    expect(isWorkingBotState("terminou")).toBe(true);
    expect(isWorkingBotState("ok")).toBe(false);
    expect(isWorkingBotState("dormindo")).toBe(false);
  });
});

describe("celebration finish tracker (4 s hold for the 3.87 s kit turn)", () => {
  test("celebrates when leaving thinking or working, never when leaving a wait", () => {
    const tracker = createFinishTracker(FINISHED_HOLD_MS);
    let notices = 0;
    const stop = tracker.subscribe(() => notices++);

    expect(tracker.onTransition("a1", "pensando", null, 1000)).toBe(true);
    expect(tracker.isFinished("a1", 1000)).toBe(true);
    expect(tracker.isFinished("a1", 4999)).toBe(true);
    expect(tracker.isFinished("a1", 5000)).toBe(false);
    expect(notices).toBeGreaterThan(0);

    expect(tracker.onTransition("a2", "trabalhando", null, 2000)).toBe(true);
    expect(tracker.isFinished("a2", 5500)).toBe(true);

    // Leaving `pedindo` (an approval/wait ended) is not a finished reply.
    expect(tracker.onTransition("a3", "pedindo", null, 3000)).toBe(false);
    expect(tracker.isFinished("a3", 3000)).toBe(false);

    // Staying in work does not celebrate.
    expect(tracker.onTransition("a4", "pensando", "trabalhando", 3000)).toBe(false);
    expect(tracker.isFinished("a4", 3000)).toBe(false);

    stop();
    tracker.reset();
  });
});
