import { describe, expect, test } from "bun:test";
import type { AppNotification, WaitingItem } from "../src/api/types";
import { openTarget } from "../src/lib/notifications";
import { alertAlone, alertDue } from "../src/lib/routine-alerts";
import { waitingAway, waitingNotification } from "../src/lib/waiting";

/** A routine's alert opens what it says, never the routine's instructions (doug-0165, addendum 2026-12-16). */

const item = (source: WaitingItem["source"]): WaitingItem => ({
  id: "n1",
  kind: "routine_alert",
  asker: { type: "agent", id: "a1" },
  source: { routineId: "r1", label: "Conferência da fila", ...source },
  question: "Semana sem posts",
  detail: "Nada agendado.",
  dueAt: "2026-12-16T15:00:00Z",
  since: "2026-12-16T09:00:00Z",
});
const opens = (source: WaitingItem["source"]) => openTarget(waitingNotification(item(source)) as AppNotification);

describe("where a routine's alert opens", () => {
  test("the message the routine posted, in its channel, thread or DM", () => {
    const at = { search: { m: "m1" } };
    expect(opens({ channelId: "c1", messageId: "m1" })).toEqual({
      to: "/org/$orgId/c/$channelId",
      params: { channelId: "c1" },
      ...at,
    });
    expect(opens({ channelId: "c1", threadId: "t1", messageId: "m1" })).toEqual({
      to: "/org/$orgId/threads/$threadId",
      params: { threadId: "t1" },
      ...at,
    });
    expect(opens({ channelId: "d1", dmId: "d1", messageId: "m1" })).toEqual({
      to: "/org/$orgId/dm/agent/$agentId",
      params: { agentId: "a1" },
      ...at,
    });
  });

  test("with no message, its own words, never the routine", () => {
    expect(alertAlone(item({}))).toBe(true);
    expect(opens({})).toEqual({ to: "/org/$orgId/notifications", search: { open: "n1" } });
    expect(waitingNotification(item({})).latest).toEqual({
      title: "Semana sem posts",
      text: "Nada agendado.",
      dueAt: "2026-12-16T15:00:00Z",
    });
  });

  test("it is no card waiting in the conversation it opens", () => {
    expect(waitingAway([item({ channelId: "c1", messageId: "m1" })], "c1", null, new Set())).toEqual([]);
  });
});

test("by when: today and tomorrow in words, a day gone by said as late", () => {
  const t = ((key: string, o?: { when?: string }) => (o?.when ? `${key}:${o.when}` : key)) as never;
  const now = new Date(2026, 11, 16, 10);
  const at = (day: number) => new Date(2026, 11, day, 12).toISOString();
  expect(alertDue(t, "pt-BR", at(16), now)).toEqual({ text: "home.agenda.by:home.agenda.todayShort", late: false });
  expect(alertDue(t, "pt-BR", at(17), now)).toEqual({ text: "home.agenda.by:home.agenda.tomorrowShort", late: false });
  expect(alertDue(t, "pt-BR", at(14), now)?.late).toBe(true);
  expect(alertDue(t, "pt-BR", undefined, now)).toBeNull();
  expect(alertDue(t, "pt-BR", "amanhã", now)).toBeNull();
});
