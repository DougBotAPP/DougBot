import { afterEach, beforeEach, expect, test } from "bun:test";
import { browser, createTestServer, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
beforeEach(async () => {
  t = await createTestServer();
});
afterEach(() => t.close());

test("calendar API: create an event, see it in the range, RSVP", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, agentId } = await seedOrg(owner);
  const api = (path: string, init?: Parameters<typeof owner>[1]) =>
    owner(`/api/app/organizations/${orgId}${path}`, init);
  const created = await api("/calendar/events", {
    json: {
      title: "Daily",
      start: "2026-10-19T12:00:00Z",
      end: "2026-10-19T12:15:00Z",
      recurrence: "weekdays",
      participants: [{ type: "agent", id: agentId }],
    },
  });
  expect(created.status).toBe(201);
  const event = (await created.json()) as { id: string; recurrence: string };
  expect(event.recurrence).toBe("weekdays");
  const range = (await (await api("/calendar?from=2026-10-19T00:00:00Z&to=2026-10-26T00:00:00Z")).json()) as {
    events: { id: string; start: string }[];
    proposals: unknown[];
  };
  expect(range.events.map((e) => e.start.slice(0, 10))).toEqual([
    "2026-10-19",
    "2026-10-20",
    "2026-10-21",
    "2026-10-22",
    "2026-10-23",
  ]);
  expect(range.proposals).toEqual([]);
  const rsvp = await api(`/calendar/events/${event.id}/rsvp`, { json: { status: "declined" } });
  expect(await rsvp.json()).toMatchObject({
    rsvp: expect.arrayContaining([expect.objectContaining({ status: "declined" })]),
  });
  expect((await api("/calendar?from=2026-10-20T00:00:00Z&to=2026-10-19T00:00:00Z")).status).toBe(400);
});

test("calendar API: a task's due date says who has it", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, agentId } = await seedOrg(owner);
  const api = (path: string, init?: Parameters<typeof owner>[1]) =>
    owner(`/api/app/organizations/${orgId}${path}`, init);
  const assignees = [{ type: "agent", id: agentId }];
  expect((await api("/issues", { json: { title: "Login", dueDate: "2026-10-21", assignees } })).status).toBe(201);
  expect((await api("/issues", { json: { title: "Textos", dueDate: "2026-10-22" } })).status).toBe(201);
  const range = (await (await api("/calendar?from=2026-10-19T00:00:00Z&to=2026-10-26T00:00:00Z")).json()) as {
    deadlines: { title: string; assignees: unknown }[];
  };
  expect(range.deadlines.map((d) => [d.title, d.assignees])).toEqual([
    ["Login", assignees],
    ["Textos", []],
  ]);
});

test("agenda API: write a task as mine, plan it, stop its repeat; nobody signed out reads it", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);
  const api = (path: string, init?: Parameters<typeof owner>[1]) =>
    owner(`/api/app/organizations/${orgId}${path}`, init);
  type Read = { tasks: Record<string, unknown>[]; events: unknown[]; calendar: { connected: boolean } };
  const read = async () =>
    (await (await api("/agenda?from=2026-12-21T03:00:00Z&to=2026-12-28T03:00:00Z&lastDay=2026-12-27")).json()) as Read;
  const made = await api("/agenda/tasks", {
    json: {
      title: "Fechar as horas",
      day: "2026-12-21",
      repeat: { freq: "weekly", byWeekday: ["MO"], timezone: "America/Sao_Paulo" },
    },
  });
  expect(made.status).toBe(201);
  const { id } = (await made.json()) as { id: string };
  expect(await read()).toMatchObject({
    tasks: [{ id, title: "Fechar as horas", day: "2026-12-21", at: null, own: true, repeat: { freq: "weekly" } }],
    calendar: { connected: false },
  });

  const moves = [{ issueId: id, day: "2026-12-22", at: "2026-12-22T17:00:00.000Z", minutes: 45 }];
  expect((await api("/agenda/plan", { method: "PUT", json: { moves } })).status).toBe(204);
  expect((await api(`/agenda/tasks/${id}/repeat`, { method: "DELETE" })).status).toBe(204);
  const [task] = (await read()).tasks;
  expect(task).toMatchObject({ day: "2026-12-22", minutes: 45, repeat: null });
  expect(new Date(String(task?.at)).toISOString()).toBe("2026-12-22T17:00:00.000Z");

  // A day that isn't one, and nobody signed in.
  const wrong = [{ ...moves[0], day: "amanhã" }];
  expect((await api("/agenda/plan", { method: "PUT", json: { moves: wrong } })).status).toBe(400);
  const nobody = await browser(t)(
    `/api/app/organizations/${orgId}/agenda?from=2026-12-21&to=2026-12-28&lastDay=2026-12-27`,
  );
  expect(nobody.status).toBe(401);
});
