import { describe, expect, test } from "bun:test";
import { type ConversationSession, heldRunsOf, inCurrentSession } from "../src/conversation/types";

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
