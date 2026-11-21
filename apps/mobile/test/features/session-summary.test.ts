import { describe, expect, test } from "bun:test";
import { keys } from "@dougbot/client";
import { QueryClient } from "@tanstack/react-query";
import { fromServer, reopenOnServer, type SessionSummary, sessionTitle } from "@/features/chat/sessions-logic";
import { onSessionEvent, openItemsOf, startedByOf, summaryLine } from "@/features/sessions/session-summary";

/** The phone's side of a closed session's summary and of a channel-wide "Nova sessão" (doug-0056 addendum). */

const done = (text: string, openItems: string[] = []): SessionSummary => ({
  status: "done",
  title: "Fornecedor",
  text,
  decisions: [],
  openItems,
  files: [],
});

describe("a closed session's summary on the phone", () => {
  test("one short line once written; nothing while pending, empty or failed", () => {
    expect(summaryLine(done("Ana  registrou\no fornecedor."))).toBe("Ana registrou o fornecedor.");
    expect(summaryLine(done("x".repeat(300)), 20)).toHaveLength(20);
    for (const status of ["pending", "empty", "failed"] as const)
      expect(summaryLine({ ...done("texto"), status })).toBeNull();
    expect(summaryLine(null)).toBeNull();
    expect(openItemsOf(done("t", ["Confirmar o frete"]))).toEqual(["Confirmar o frete"]);
    expect(openItemsOf({ ...done("t", ["x"]), status: "pending" })).toEqual([]);
  });

  test("who started it: me, someone named, or nobody", () => {
    expect(startedByOf({ startedBy: { id: "u1", name: "Ana" } }, "u1")).toEqual({ you: true, name: "Ana" });
    expect(startedByOf({ startedBy: { id: "u2", name: "Bia" } }, "u1")).toEqual({ you: false, name: "Bia" });
    expect(startedByOf({ startedBy: null }, "u1")).toBeNull();
    expect(startedByOf({}, "u1")).toBeNull();
  });

  test("the realtime event reads the sessions again, and the messages when one started", async () => {
    const qc = new QueryClient();
    const stale = (key: readonly unknown[]) => qc.getQueryState(key)?.isInvalidated === true;
    const seeded = [["org", "o", "channel", "c", "sessions"], ["vidro", "sessions", "o", "c"], keys.messages("o", "c")];
    for (const key of seeded) qc.setQueryData(key, []);
    onSessionEvent(qc, "o", { channelId: "c", change: "summarized" });
    expect(seeded.map(stale)).toEqual([true, true, false]);
    onSessionEvent(qc, "o", { channelId: "c", change: "started" });
    expect(stale(keys.messages("o", "c"))).toBe(true);
  });

  test("the server's first session (no id) is `first`; a written summary names the session", () => {
    const base = { title: "Monta o relatório", startedAt: "2026-11-20T10:00:00Z", lastAt: null, current: false };
    const [first, later] = fromServer([
      { ...base, id: null },
      { ...base, id: "s2", summary: done("t") },
    ]);
    expect(first?.id).toBe("first");
    expect(later?.id).toBe("s2");
    expect(sessionTitle(first ?? base)).toBe("Monta o relatório");
    expect(sessionTitle(later ?? base)).toBe("Fornecedor");
    expect(sessionTitle({ title: "x", summary: { ...done("t"), status: "pending" } })).toBe("x");
  });
});

describe("reopening an earlier session on the server", () => {
  const missing = (e: unknown) => e === 404;
  const recorder = (answers: (number | null)[]) => {
    const calls: string[] = [];
    const request = async (path: string, init: { method: string; json: unknown }) => {
      calls.push(`${init.method} ${path} ${JSON.stringify(init.json)}`);
      const answer = answers.shift() ?? null;
      if (answer !== null) throw answer;
    };
    return { calls, request };
  };

  test("PUT …/sessions/current with its id (`first`: the conversation's first)", async () => {
    const { calls, request } = recorder([null]);
    await reopenOnServer(request, missing, "/c/sessions", "first");
    expect(calls).toEqual(['PUT /c/sessions/current {"id":"first"}']);
  });

  test("a server from before that route: its reopen route", async () => {
    const { calls, request } = recorder([404, null]);
    await reopenOnServer(request, missing, "/c/sessions", "s2");
    expect(calls).toEqual(['PUT /c/sessions/current {"id":"s2"}', "POST /c/sessions/s2/reopen {}"]);
  });

  test("any other refusal is the error, with no second call", async () => {
    const { calls, request } = recorder([403]);
    await expect(reopenOnServer(request, missing, "/c/sessions", "s2")).rejects.toBe(403);
    expect(calls).toHaveLength(1);
  });
});
