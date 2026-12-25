import { describe, expect, test } from "bun:test";
import type { ConversationSession } from "@dougbot/client";
import { sessionFresh } from "@dougbot/client/lib/session-fresh";

/**
 * Whether the session just started is still empty, which is when "+" waits (docs/adr/doug-0056-conversation-sessions.md):
 * another would be empty too.
 */

const session = (over: Partial<ConversationSession> = {}): ConversationSession => ({
  id: crypto.randomUUID(),
  startedAt: new Date().toISOString(),
  endedAt: null,
  current: true,
  title: null,
  messages: 0,
  spans: [],
  heldRunIds: [],
  continuesId: null,
  ...over,
});

describe("sessionFresh", () => {
  const at = (iso: string) => ({ createdAt: iso, agentRunId: null });
  test("the list's count, then any message since the start except a held run's", () => {
    const s = session({ startedAt: "2026-11-22T10:00:00.000Z", heldRunIds: ["held"] });
    expect(sessionFresh(null, [])).toBe(false);
    expect(sessionFresh({ ...s, messages: 2 }, [])).toBe(false);
    expect(sessionFresh(s, [at("2026-11-22T09:59:59.000Z")])).toBe(true);
    expect(sessionFresh(s, [at("2026-11-22T10:00:01.000Z")])).toBe(false);
    expect(sessionFresh(s, [{ createdAt: "2026-11-22T10:00:01.000Z", agentRunId: "held" }])).toBe(true);
  });
});
