import { describe, expect, test } from "bun:test";
import type { AppNotification, Approval, CalendarEvent, WorkingRun } from "../src/api/types";
import { meetingSoon, planRound, quickDecisions } from "../src/lib/decision-round";

const now = Date.parse("2026-12-14T12:00:00Z");
const at = (seconds: number) => new Date(now + seconds * 1000).toISOString();
const question = (id: string, agentId: string): AppNotification => ({
  id,
  kind: "agent_question",
  waiting: true,
  actors: [{ type: "agent", id: agentId }],
  count: 1,
  source: { questionId: id, runId: `run-${id}` },
  latest: { text: "Qual capa?", suggestions: ["Azul", "Verde"] },
  readAt: null,
  doneAt: null,
  snoozedUntil: null,
  createdAt: at(-600),
  updatedAt: at(-600),
});
const cover = question("cover", "rosa");
const read = { ...cover, id: "notice", kind: "approval", source: { approvalId: "read" } } as const;
const approval = {
  id: "read",
  agentId: "sony",
  messageId: "card",
  routine: true,
  canDecide: true,
  status: "pending",
  tool: "list_items",
  scope: "read",
  detail: "Lista de peças",
  expiresAt: at(900),
} as Approval;

describe("decision rounds", () => {
  test("fits the chosen time and reaches different agents before repeating a requester", () => {
    const notices = [question("a", "mark"), question("b", "mark"), cover, read, cover];
    const handoff = { runId: "run-cover", agentId: "rosa", forAgentId: "doug", status: "waiting_input" } as WorkingRun;
    const items = quickDecisions(notices, [approval], [handoff], now);
    expect(planRound(items, 30)).toMatchObject({ keys: ["question:cover"], agents: 2, seconds: 20 });
    expect(planRound(items, 90)).toMatchObject({
      keys: ["question:cover", "question:a", "approval:read", "question:b"],
      agents: 4,
      seconds: 90,
    });
    expect(planRound(items, 180).keys).toHaveLength(4);
    for (const other of [{ runId: "another" }, { agentId: "other" }, { status: "running" as const }]) {
      expect(quickDecisions([cover], [], [{ ...handoff, ...other }], now)[0]?.forAgentId).toBeUndefined();
    }
  });

  test("skips a longer decision if only a shorter one fits, oldest first on ties", () => {
    const long = { ...cover, latest: { ...cover.latest, text: "L".repeat(250) } };
    const items = quickDecisions(
      [long, { ...read, createdAt: at(-900) }, question("other", "sony")],
      [approval],
      [],
      now,
    );
    expect(planRound(items, 30).keys).toEqual(["question:other"]);
    expect(planRound(items, 90).seconds).toBe(65);
    expect(planRound(items, 180).seconds).toBe(95);
    const older = { ...question("older", "mark"), createdAt: at(-900) };
    expect(planRound(quickDecisions([cover, older], [], [], now), 30).keys).toEqual(["question:older"]);
  });

  test("never offers a closed, incomplete or free-text ask, a snoozed item or a secret", () => {
    const withContext = {
      ...cover,
      latest: { ...cover.latest, title: "Qual capa?", text: "O cliente pediu mais contraste." },
    };
    expect(quickDecisions([withContext], [], [], now)[0]).toMatchObject({
      text: "Qual capa? O cliente pediu mais contraste.",
    });
    const invalid: Partial<AppNotification>[] = [
      { doneAt: at(-5) },
      { snoozedUntil: at(30) },
      { waiting: false },
      { actors: [] },
      { source: {} },
      { kind: "secret_request" },
      { latest: { text: "Qual?" } },
      { latest: { ...cover.latest, text: "Qual…" } },
      { latest: { ...cover.latest, suggestions: ["  "] } },
    ];
    for (const change of invalid) expect(quickDecisions([{ ...cover, ...change }], [], [], now)).toEqual([]);
  });

  test("requires server-confirmed individual routine requests, current permission and a live deadline", () => {
    const invalid: Partial<Approval>[] = [
      { canDecide: false },
      { status: "refused" },
      { expiresAt: at(0) },
      { expiresAt: "bad" },
      { routine: false },
      { tool: "send_email" },
      { tool: "deploy" },
      { tool: "change_budget" },
      { tool: "portal" },
      { params: { environment: "production" } },
    ];
    for (const change of invalid) expect(quickDecisions([read], [{ ...approval, ...change }], [], now)).toEqual([]);
    expect(quickDecisions([read], [], [], now)).toEqual([]);
    expect(quickDecisions([{ ...read, count: 2 }], [approval], [], now)).toEqual([]);
    expect(quickDecisions([read], [approval, { ...approval, id: "other" }], [], now)).toEqual([]);
    expect(quickDecisions([read], [approval], [], now)).toHaveLength(1);
  });
});

test("only suggests a round before my next confirmed meeting when there is time for it", () => {
  const person = { type: "person", id: "me" } as const;
  const meeting = {
    start: at(300),
    end: at(1200),
    allDay: false,
    createdBy: { ...person, id: "other" },
    participants: [person],
    rsvp: [{ ...person, status: "accepted" }],
  } as CalendarEvent;
  expect(meetingSoon([meeting], "me", now)).toBe(now + 300_000);
  expect(meetingSoon([meeting, { ...meeting, start: at(60) }], "me", now)).toBeNull();
  expect(meetingSoon([meeting], "stranger", now)).toBeNull();
  const ignored: Partial<CalendarEvent>[] = [
    { start: at(301) },
    { start: at(-1) },
    { allDay: true },
    { rsvp: [] },
    { createdBy: person },
    { rsvp: [{ ...person, status: "declined" }] },
  ];
  for (const change of ignored) expect(meetingSoon([{ ...meeting, ...change }], "me", now)).toBeNull();
});
