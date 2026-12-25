import { describe, expect, mock, test } from "bun:test";
import { type ApiClient, ApiError, type ConversationSession } from "@dougbot/client";

// The phone's storage helper over SecureStore, held in memory here: the phone's own boundaries on an older server.
const kept = new Map<string, string>();
mock.module("expo-secure-store", () => ({
  getItem: (key: string) => kept.get(key) ?? null,
  setItem: (key: string, value: string) => void kept.set(key, value),
  getItemAsync: async (key: string) => kept.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => void kept.set(key, value),
  deleteItemAsync: async (key: string) => void kept.delete(key),
}));
mock.module("expo-constants", () => ({ default: {} }));

const {
  earlierRows,
  fetchSessions,
  fromServer,
  reopenSession,
  sessionRefused,
  sessionTitle,
  sessionsMissing,
  startSession,
  tabHeader,
} = await import("@/features/chat/sessions");

/** A server's sessions, through the shared client's `api.sessions`: each call recorded, its answer given. */
function server(answer: (call: string) => unknown) {
  const calls: string[] = [];
  const run = async (call: string) => {
    calls.push(call);
    const a = answer(call);
    if (a instanceof Error) throw a;
    return a;
  };
  const sessions: NonNullable<ApiClient["sessions"]> = {
    list: (o, c) => run(`list ${o} ${c}`) as Promise<{ sessions: ConversationSession[] }>,
    start: (o, c) => run(`start ${o} ${c}`) as Promise<{ session: ConversationSession | null }>,
    messages: (o, c, s) => run(`messages ${o} ${c} ${s}`) as Promise<{ messages: [] }>,
    reopen: (o, c, s) => run(`reopen ${o} ${c} ${s}`) as Promise<{ session: ConversationSession | null }>,
  };
  return { api: { sessions } as unknown as ApiClient, calls };
}

const session = (over: Partial<ConversationSession>): ConversationSession => ({
  id: "s1",
  startedAt: "2026-11-21T08:00:00Z",
  endedAt: null,
  current: true,
  title: null,
  messages: 0,
  spans: [],
  heldRunIds: [],
  continuesId: null,
  ...over,
});

describe("Nova sessão through the shared client (the web's routes)", () => {
  test("the server's sessions, its first one as `first`; never the phone's own when the server has them", async () => {
    const { api, calls } = server(() => ({
      sessions: [session({ id: "s2" }), session({ id: null, current: false, title: "Primeira" })],
    }));
    const view = await fetchSessions(api, "o", "c");
    expect(calls).toEqual(["list o c"]);
    expect(view.local).toBe(false);
    expect(view.sessions.map((s) => s.id)).toEqual(["s2", "first"]);
    expect(sessionTitle(view.sessions[1] ?? session({}))).toBe("Primeira");
  });

  test("only a server from before sessions (404, 405) gets the phone's own boundaries", async () => {
    expect(sessionsMissing(new ApiError(404, "not_found", "Route not found"))).toBe(true);
    expect(sessionsMissing(new ApiError(405, "method", "no"))).toBe(true);
    expect(sessionsMissing(new ApiError(500, "internal", "boom"))).toBe(false);
    expect(sessionsMissing(new Error("offline"))).toBe(false);
    const old = server(() => new ApiError(404, "not_found", "Route not found"));
    expect((await fetchSessions(old.api, "o", "c")).local).toBe(true);
    await startSession(old.api, "o", "c", new Date("2026-11-21T10:00:00Z"));
    const after = await fetchSessions(old.api, "o", "c");
    expect(after.local).toBe(true);
    expect(after.sessions.find((s) => s.current)?.startedAt).toBe("2026-11-21T10:00:00.000Z");
  });

  test("any other failure is a failure: never the older server's way", async () => {
    const broken = server(() => new ApiError(500, "internal", "boom"));
    await expect(fetchSessions(broken.api, "o", "c")).rejects.toThrow("boom");
    await expect(startSession(broken.api, "o", "c")).rejects.toThrow("boom");
    const refused = new ApiError(403, "session.not_allowed", "no");
    expect(sessionRefused(refused)).toBe(true);
    expect(sessionRefused(new ApiError(404, "not_found", "x"))).toBe(false);
  });

  test("the pencil and reopening are the server's own calls", async () => {
    const { api, calls } = server(() => ({ session: session({}) }));
    await startSession(api, "o", "c");
    await reopenSession(api, "o", "c", "first", false);
    await reopenSession(api, "o", "c", "s2", false);
    expect(calls).toEqual(["start o c", "reopen o c first", "reopen o c s2"]);
  });

  test("a written summary names the session; the server's first session has the id `first`", () => {
    const [first] = fromServer([session({ id: null, title: "Monta o relatório" })]);
    expect(first?.id).toBe("first");
    expect(sessionTitle(first ?? session({}))).toBe("Monta o relatório");
  });

  test("main chat target follows the latest continuation of `first` instead of forking `first` again", async () => {
    const epoch = "1970-01-01T00:00:00.000Z";
    const { api } = server(() => ({
      sessions: [
        session({ id: "s2", startedAt: "2026-11-21T10:00:00Z", current: true }),
        session({
          id: "a2",
          startedAt: "2026-11-21T09:30:00Z",
          endedAt: "2026-11-21T10:00:00Z",
          current: false,
          continuesId: "a1",
          spans: [
            { from: epoch, until: "2026-11-21T08:30:00Z" },
            { from: "2026-11-21T09:00:00Z", until: "2026-11-21T09:20:00Z" },
          ],
        }),
        session({
          id: "a1",
          startedAt: "2026-11-21T09:00:00Z",
          endedAt: "2026-11-21T09:20:00Z",
          current: false,
          spans: [{ from: epoch, until: "2026-11-21T08:30:00Z" }],
        }),
        session({ id: null, startedAt: "2026-11-21T08:00:00Z", endedAt: "2026-11-21T08:30:00Z", current: false }),
      ],
    }));
    const view = await fetchSessions(api, "o", "c");
    expect(view.main).toEqual({ id: "a2", current: false });

    const { api: onMain } = server(() => ({
      sessions: [
        session({
          id: "a2",
          startedAt: "2026-11-21T09:30:00Z",
          current: true,
          spans: [{ from: epoch, until: "2026-11-21T08:30:00Z" }],
        }),
        session({ id: null, startedAt: "2026-11-21T08:00:00Z", endedAt: "2026-11-21T08:30:00Z", current: false }),
      ],
    }));
    expect((await fetchSessions(onMain, "o", "c")).main).toEqual({ id: "a2", current: true });
  });
});

describe("an agent's tabs, opened on a computer", () => {
  const day = (d: number) => `2026-12-${String(d).padStart(2, "0")}T10:00:00.000Z`;
  const tab = (id: string, d: number, used = true, name: string | null = null) => ({
    id,
    startedAt: day(d),
    name,
    title: used ? `Sobre ${id}` : null,
    used,
    lastAt: used ? day(d) : null,
  });
  const session = (id: string, d: number, current = false) => ({
    id,
    title: id,
    startedAt: day(d),
    lastAt: null,
    current,
  });
  const tabs = [tab("vazia", 9, false), tab("t2", 8, true, "Lançamento"), tab("t1", 6), tab("dm", 1)];

  test("from the DM: its earlier sessions and the tabs said something in, newest first", () => {
    const sessions = [session("agora", 7, true), session("first", 1)];
    const rows = earlierRows({ sessions, tabs, baseId: "dm", channelId: "dm" });
    expect(rows.map((r) => [r.title, r.open ?? null])).toEqual([
      ["Lançamento", "t2"],
      ["Sobre t1", "t1"],
      ["first", null],
    ]);
  });

  test("from a tab: the other tabs, and the DM, by its sessions once it has any", () => {
    const from = (sessions: ReturnType<typeof session>[]) =>
      earlierRows({ sessions, tabs, baseId: "dm", channelId: "t1" }).map((r) => [r.id, r.open ?? null]);
    expect(from([])).toEqual([
      ["t2", "t2"],
      ["dm", "dm"],
    ]);
    expect(from([session("agora", 7, true), session("first", 1)])).toEqual([
      ["t2", "t2"],
      ["agora", "dm"],
      ["first", null],
    ]);
  });

  test("the header says the tab's name, and nothing until it is known", () => {
    expect(tabHeader(tabs, "t2")).toEqual({ title: "Lançamento", fresh: false });
    expect(tabHeader(tabs, "vazia")).toEqual({ title: null, fresh: true });
    expect(tabHeader([], "t2")).toBeNull();
  });
});
