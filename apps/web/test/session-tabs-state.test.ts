import { describe, expect, test } from "bun:test";
import type { ConversationSession } from "@dougbot/client";
import { closeTabTarget, resolveSessionTabs, sessionKey } from "../src/components/lab/session-tabs-state";

const makeSession = (id: string | null, opts: Partial<Omit<ConversationSession, "id">> = {}): ConversationSession => ({
  id,
  startedAt: "2026-12-10T10:00:00.000Z",
  endedAt: null,
  current: false,
  title: id ? `Sessão ${id}` : "Primeira conversa",
  messages: 3,
  spans: [],
  heldRunIds: [],
  continuesId: null,
  ...opts,
});

describe("session-tabs-state (Chrome-like session multi-tabs)", () => {
  test("seeds up to 4 recent non-empty sessions chronologically with current tab on the right", () => {
    const sessions = [
      makeSession("s5", { current: true, startedAt: "2026-12-10T15:00:00.000Z", messages: 0 }),
      makeSession("s4", { startedAt: "2026-12-10T14:00:00.000Z" }),
      makeSession("s3", { startedAt: "2026-12-10T13:00:00.000Z" }),
      makeSession("s2", { startedAt: "2026-12-10T12:00:00.000Z" }),
      makeSession("s_empty", { startedAt: "2026-12-10T11:30:00.000Z", messages: 0, spans: [] }),
      makeSession(null, { startedAt: "2026-12-10T10:00:00.000Z" }),
    ];

    const resolved = resolveSessionTabs(sessions, null);
    expect(resolved.keys).toEqual(["s2", "s3", "s4", "s5"]);
    expect(resolved.open.map((s) => s.id)).toEqual(["s2", "s3", "s4", "s5"]);
    expect(resolved.closed.map((s) => s.id)).toEqual([null]);
  });

  test("forwards reopened chain in-place so clicking an inactive tab preserves its horizontal position", () => {
    const sessions = [
      makeSession("s4", { current: true, continuesId: "s2", startedAt: "2026-12-10T15:00:00.000Z" }),
      makeSession("s3", { startedAt: "2026-12-10T14:00:00.000Z" }),
      makeSession("s2", { startedAt: "2026-12-10T13:00:00.000Z" }),
      makeSession(null, { startedAt: "2026-12-10T10:00:00.000Z" }),
    ];

    const resolved = resolveSessionTabs(sessions, ["first", "s2", "s3"]);
    expect(resolved.keys).toEqual(["first", "s4", "s3"]);
    expect(resolved.open.map((s) => s.current)).toEqual([false, true, false]);
    expect(resolved.closed).toEqual([]);
  });

  test("forwards reopening of the first session via epoch-0 span in-place", () => {
    const sessions = [
      makeSession("s4", {
        current: true,
        startedAt: "2026-12-10T16:00:00.000Z",
        spans: [{ from: "1970-01-01T00:00:00.000Z", until: "2026-12-10T11:00:00.000Z" }],
      }),
      makeSession("s2", { startedAt: "2026-12-10T12:00:00.000Z" }),
      makeSession(null, { startedAt: "2026-12-10T10:00:00.000Z" }),
    ];

    const resolved = resolveSessionTabs(sessions, ["first", "s2"]);
    expect(resolved.keys).toEqual(["s4", "s2"]);
  });

  test("appends a newly started current session on the right without losing existing open tabs", () => {
    const sessions = [
      makeSession("s3", { current: true, startedAt: "2026-12-10T15:00:00.000Z", messages: 0 }),
      makeSession("s2", { startedAt: "2026-12-10T13:00:00.000Z" }),
      makeSession(null, { startedAt: "2026-12-10T10:00:00.000Z" }),
    ];

    const resolved = resolveSessionTabs(sessions, ["first", "s2"]);
    expect(resolved.keys).toEqual(["first", "s2", "s3"]);
  });

  test("closeTabTarget handles inactive tab, active tab neighbor pick, and sole-tab history fallback", () => {
    const open = [
      makeSession(null, { startedAt: "2026-12-10T10:00:00.000Z" }),
      makeSession("s2", { current: true, startedAt: "2026-12-10T12:00:00.000Z" }),
      makeSession("s3", { startedAt: "2026-12-10T14:00:00.000Z" }),
    ];
    const closed = [makeSession("s0", { startedAt: "2026-12-10T08:00:00.000Z" })];

    // Closing inactive tab does not trigger reopen.
    expect(closeTabTarget(open, closed, sessionKey(null))).toEqual({
      nextKeys: ["s2", "s3"],
      reopenId: undefined,
    });

    // Closing active middle tab switches to right neighbor ("s3").
    expect(closeTabTarget(open, closed, "s2")).toEqual({
      nextKeys: ["first", "s3"],
      reopenId: "s3",
    });

    // Closing active rightmost tab switches to left neighbor.
    const rightActive = [
      makeSession(null, { startedAt: "2026-12-10T10:00:00.000Z" }),
      makeSession("s3", { current: true, startedAt: "2026-12-10T14:00:00.000Z" }),
    ];
    expect(closeTabTarget(rightActive, closed, "s3")).toEqual({
      nextKeys: ["first"],
      reopenId: null,
    });

    // Closing sole open tab when history exists reopens newest closed session.
    const sole = [makeSession("s3", { current: true, startedAt: "2026-12-10T14:00:00.000Z" })];
    expect(closeTabTarget(sole, closed, "s3")).toEqual({
      nextKeys: ["s0"],
      reopenId: "s0",
    });
  });
});
