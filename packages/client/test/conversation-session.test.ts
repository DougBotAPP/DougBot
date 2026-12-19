import { describe, expect, test } from "bun:test";
import {
  type ConversationSession,
  earlierSessionsOf,
  heldRunsOf,
  inCurrentSession,
  sessionRunOf,
} from "../src/conversation/types";

/** What the screen shows of a conversation's current session (docs/adr/doug-0056-conversation-sessions.md). */

const session = (over: Partial<ConversationSession>): ConversationSession => ({
  id: "s2",
  startedAt: "2026-11-21T12:00:00.000Z",
  endedAt: null,
  current: true,
  title: null,
  messages: 0,
  spans: [],
  heldRunIds: [],
  continuesId: null,
  ...over,
});

const at = (createdAt: string, agentRunId: string | null = null) => ({ createdAt, agentRunId });

describe("inCurrentSession", () => {
  test("a new session hides what came before and a held run's later replies", () => {
    const now = session({ heldRunIds: ["r1"] });
    expect(inCurrentSession(at("2026-11-21T11:00:00.000Z"), now)).toBe(false);
    expect(inCurrentSession(at("2026-11-21T12:05:00.000Z", "r1"), now)).toBe(false);
    expect(inCurrentSession(at("2026-11-21T12:05:00.000Z", "r2"), now)).toBe(true);
    expect(inCurrentSession(at("2026-11-21T12:05:00.000Z"), now)).toBe(true);
  });

  test("a reopened session shows what it carries whole: the agents' replies and cards too", () => {
    const reopened = session({
      startedAt: "2026-11-21T13:00:00.000Z",
      spans: [{ from: "1970-01-01T00:00:00.000Z", until: "2026-11-21T12:00:00.000Z" }],
      // Even a run listed as held: inside the carried stretch, its replies are the reopened session's.
      heldRunIds: ["r1"],
    });
    expect(inCurrentSession(at("2026-11-21T11:00:00.000Z"), reopened)).toBe(true);
    expect(inCurrentSession(at("2026-11-21T11:30:00.000Z", "r1"), reopened)).toBe(true);
    // The session it replaced (12:00–13:00) stays out.
    expect(inCurrentSession(at("2026-11-21T12:30:00.000Z", "r3"), reopened)).toBe(false);
    // Its own stretch still keeps a held run's later replies out.
    expect(inCurrentSession(at("2026-11-21T13:05:00.000Z", "r1"), reopened)).toBe(false);
  });

  // Tabs keep their own work (doug-0056 addendum 2026-12-18): a line a run said on the way (`say_now`) and an answer
  // that came back for a run of another tab count as that run's, so the tab in front leaves them out.
  test("a say_now line and a notice that came back count as their run's", () => {
    const now = session({ heldRunIds: ["r1"] });
    const sayNow = { createdAt: "2026-11-21T12:05:00.000Z", agentRunId: null, meta: { sayNow: { runId: "r1" } } };
    const notice = { createdAt: "2026-11-21T12:06:00.000Z", agentRunId: null, meta: { notice: {}, sessionRun: "r1" } };
    expect(sessionRunOf(sayNow)).toBe("r1");
    expect(sessionRunOf(notice)).toBe("r1");
    expect(sessionRunOf({ createdAt: "", agentRunId: "r2", meta: { sessionRun: "r1" } })).toBe("r2");
    expect(inCurrentSession(sayNow, now)).toBe(false);
    expect(inCurrentSession(notice, now)).toBe(false);
    // The tab reopened later carries them back (its `late` runs).
    const back = session({
      startedAt: "2026-11-21T13:00:00.000Z",
      spans: [{ from: "2026-11-21T11:00:00.000Z", until: "2026-11-21T12:00:00.000Z", late: ["r1"] }],
    });
    expect(inCurrentSession(notice, back)).toBe(true);
    expect(inCurrentSession(sayNow, back)).toBe(true);
  });

  test("with no boundary everything shows", () => {
    expect(inCurrentSession(at("2020-01-01T00:00:00.000Z", "r1"), null)).toBe(true);
  });
});

// Issue #414: a run of the session before streamed its "pensando" and its words into the new session, next to the new
// question's run, and the two read as one answer ("Brasília. 56.").
describe("heldRunsOf", () => {
  test("the runs that stayed in the session before: their live line stays out of the new one", () => {
    const held = heldRunsOf(session({ heldRunIds: ["r1"] }));
    expect(held.has("r1")).toBe(true);
    expect(held.has("r2")).toBe(false);
    expect(heldRunsOf(null).size).toBe(0);
  });
});

describe("earlierSessionsOf", () => {
  const EPOCH = "1970-01-01T00:00:00.000Z";
  const atMin = (m: number) => new Date(Date.UTC(2026, 11, 15, 12, m)).toISOString();

  test("collapses repeated empty reopenings (including older-server 0-message rows) and hides the current chain", () => {
    const first = session({
      id: null,
      startedAt: atMin(0),
      endedAt: atMin(10),
      current: false,
      title: "Conversa A muito longa",
      messages: 4,
    });
    const b = session({
      id: "b",
      startedAt: atMin(10),
      endedAt: atMin(20),
      current: false,
      title: "Conversa B muito longa",
      messages: 2,
    });
    const a1 = session({
      id: "a1",
      startedAt: atMin(20),
      endedAt: atMin(30),
      current: false,
      title: "Conversa A muito longa",
      messages: 0,
      spans: [{ from: EPOCH, until: atMin(10) }],
      continuesId: null,
    });
    const b1 = session({
      id: "b1",
      startedAt: atMin(30),
      endedAt: atMin(40),
      current: false,
      title: "Conversa B muito longa",
      messages: 0,
      spans: [{ from: atMin(10), until: atMin(20) }],
      continuesId: "b",
    });
    const a2 = session({
      id: "a2",
      startedAt: atMin(40),
      endedAt: atMin(50),
      current: false,
      title: "Conversa A muito longa",
      messages: 0,
      spans: [{ from: EPOCH, until: atMin(10) }],
      continuesId: "a1",
    });
    const b2 = session({
      id: "b2",
      startedAt: atMin(50),
      endedAt: null,
      current: true,
      title: "Conversa B muito longa",
      messages: 2,
      ownMessages: 0,
      spans: [{ from: atMin(10), until: atMin(20) }],
      continuesId: "b1",
    });

    const earlier = earlierSessionsOf([b2, a2, b1, a1, b, first]);
    expect(earlier.map((s) => ({ id: s.id, messages: s.messages }))).toEqual([{ id: null, messages: 4 }]);
  });

  test("preserves distinct non-empty branches from the same ancestor while collapsing empty peeks", () => {
    const first = session({
      id: null,
      startedAt: atMin(0),
      endedAt: atMin(5),
      current: false,
      title: "Raiz",
      messages: 2,
      ownMessages: 2,
    });
    const br1 = session({
      id: "br1",
      startedAt: atMin(10),
      endedAt: atMin(15),
      current: false,
      title: "Ramo 1",
      messages: 3,
      ownMessages: 1,
      spans: [{ from: EPOCH, until: atMin(5) }],
      continuesId: null,
    });
    const br2 = session({
      id: "br2",
      startedAt: atMin(20),
      endedAt: atMin(25),
      current: false,
      title: "Ramo 2",
      messages: 4,
      ownMessages: 2,
      spans: [{ from: EPOCH, until: atMin(5) }],
      continuesId: null,
    });
    const br1Peek = session({
      id: "br1-peek",
      startedAt: atMin(30),
      endedAt: atMin(35),
      current: false,
      title: "Ramo 1",
      messages: 3,
      ownMessages: 0,
      spans: [
        { from: EPOCH, until: atMin(5) },
        { from: atMin(10), until: atMin(15) },
      ],
      continuesId: "br1",
    });
    const blankPlus = session({
      id: "blank",
      startedAt: atMin(35),
      endedAt: atMin(40),
      current: false,
      title: null,
      messages: 0,
      ownMessages: 0,
      spans: [],
      continuesId: null,
    });
    const current = session({
      id: "now",
      startedAt: atMin(40),
      endedAt: null,
      current: true,
      title: "Atual",
      messages: 1,
      ownMessages: 1,
    });

    const earlier = earlierSessionsOf([current, blankPlus, br1Peek, br2, br1, first]);
    expect(earlier.map((s) => ({ id: s.id, messages: s.messages }))).toEqual([
      { id: "br2", messages: 4 },
      { id: "br1", messages: 3 },
    ]);
  });

  test("keeps an orphaned continuation when its ancestor rolled off the list", () => {
    const a1 = session({
      id: "a1",
      startedAt: atMin(20),
      endedAt: atMin(30),
      current: false,
      title: "Conversa antiga",
      messages: 5,
      ownMessages: 0,
      spans: [{ from: EPOCH, until: atMin(5) }],
      continuesId: "rolled-off",
    });
    const a2 = session({
      id: "a2",
      startedAt: atMin(30),
      endedAt: atMin(40),
      current: false,
      title: "Conversa antiga",
      messages: 5,
      ownMessages: 0,
      spans: [{ from: EPOCH, until: atMin(5) }],
      continuesId: "a1",
    });
    const current = session({ id: "now", startedAt: atMin(50), current: true, messages: 1, ownMessages: 1 });

    const earlier = earlierSessionsOf([current, a2, a1]);
    expect(earlier.map((s) => s.id)).toEqual(["a1"]);
  });
});
