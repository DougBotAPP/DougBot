import {
  AGENDA_MOVES_MAX,
  type AgendaDeps,
  type CalendarDeps,
  calendarRange,
  confirmCalendarProposal,
  createAgendaTask,
  createCalendarEvent,
  deleteCalendarEvent,
  dismissCalendarProposal,
  personAgenda,
  planTasks,
  respondToEvent,
  scheduledMeetingLink,
  stopRepeating,
  updateCalendarEvent,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import {
  type AppDeps,
  described,
  OrgParams,
  objectBody,
  organizationRoutes,
  returns,
  routineConnectorDeps,
  scalar,
} from "./context";

const tags = ["Calendar"];
const Actor = z.object({ type: z.enum(["person", "agent"]), id: scalar.text });
const Recurrence = z.enum(["none", "weekdays", "weekly", "monthly", "custom"]);
const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
/** A series rule: dates and time come from the event (RRULE-like). */
export const EventRule = z
  .object({
    freq: z.enum(["once", "daily", "weekly", "monthly", "yearly"]).openapi({ description: "`once` = doesn't repeat." }),
    interval: z.number().int().min(1).max(1000).optional(),
    byWeekday: z
      .array(z.string().regex(/^([+-]?[1-5])?(MO|TU|WE|TH|FR|SA|SU)$/))
      .max(14)
      .optional()
      .openapi({
        description: '"MO"…"SU"; monthly/yearly may carry a position: "2TU" (2nd Tuesday), "-1FR" (last Friday).',
      }),
    byMonthDay: z.array(z.number().int().min(-31).max(31)).max(31).optional(),
    byMonth: z.array(z.number().int().min(1).max(12)).max(12).optional(),
    bySetPos: z
      .union([z.number().int().min(-31).max(31), z.array(z.number().int().min(-31).max(31)).max(10)])
      .optional(),
    until: Day.nullable().optional().openapi({ description: "Last day, inclusive." }),
    count: z.number().int().min(1).max(10_000).nullable().optional(),
    times: z
      .array(scalar.text)
      .max(24)
      .optional()
      .openapi({ description: "Ignored: the event's start sets the time." }),
    timezone: z.string().max(64).optional().openapi({ description: "Ignored: the event's zone." }),
    start: Day.optional().openapi({ description: "Ignored: the event's first day." }),
  })
  .openapi("EventRule");
/** A series rule as returned: complete, with the event's zone, first day and time. */
const FullRule = EventRule.extend({
  freq: z.enum(["hourly", "daily", "weekly", "monthly", "yearly"]),
  times: z.array(scalar.text).optional().openapi({ description: "The event's local time." }),
  timezone: described.optionalText("The event's zone."),
  start: Day.optional().openapi({ description: "The series' first day." }),
  time: scalar.optionalText,
}).openapi("EventSeriesRule");
const Scope = z.enum(["this", "following", "all"]).openapi({
  description: "Repeating events: only this occurrence, this and the next ones, or the whole series.",
});
const CalendarEvent = z
  .object({
    id: scalar.uuid,
    title: scalar.text,
    description: scalar.text,
    start: scalar.text,
    end: scalar.text,
    allDay: scalar.boolean,
    startDate: Day.nullable().openapi({ description: "All-day events: first local day." }),
    endDate: Day.nullable().openapi({ description: "All-day events: last local day (inclusive)." }),
    timezone: scalar.text,
    recurrence: Recurrence,
    rule: FullRule.nullable(),
    location: scalar.nullableText,
    exdates: z.array(Day).openapi({ description: "Days left out of the series." }),
    seriesId: scalar.uuid,
    occurrenceStart: described.nullableText(
      "Occurrences of a series: send it back to edit or delete this one / the next ones.",
    ),
    participants: z.array(Actor),
    rsvp: z.array(Actor.extend({ status: z.enum(["needs_action", "accepted", "declined"]) })),
    channelId: scalar.nullableUuid,
    issueId: scalar.nullableUuid,
    createdBy: Actor,
  })
  .openapi("CalendarEvent");
const Proposal = z
  .object({
    id: scalar.uuid,
    agentId: scalar.uuid,
    requesterUserId: scalar.text,
    title: scalar.text,
    start: scalar.text,
    end: scalar.text,
    participants: z.array(Actor),
    note: scalar.nullableText,
    status: z.enum(["pending", "confirmed", "dismissed"]),
    rule: EventRule.nullable(),
  })
  .openapi("CalendarProposal");

const Repeat = z
  .object({
    freq: z.enum(["daily", "weekly", "monthly", "yearly"]),
    interval: z.number().int().min(1).max(100).optional(),
    byWeekday: z
      .array(z.string().regex(/^(MO|TU|WE|TH|FR|SA|SU)$/))
      .max(7)
      .optional(),
    byMonthDay: z.array(z.number().int().min(-1).max(31)).max(31).optional(),
    timezone: z.string().max(64),
    start: Day.optional(),
  })
  .openapi("TaskRepeat");
const AgendaTask = z
  .object({
    id: scalar.uuid,
    number: scalar.number,
    title: scalar.text,
    status: z.enum(["todo", "in_progress", "done"]),
    priority: z.enum(["low", "normal", "high"]),
    dueDate: Day.nullable().openapi({ description: "The task's deadline." }),
    day: Day.nullable().openapi({ description: "The day this person means to do it." }),
    at: described.nullableText("The time of that day (ISO 8601)."),
    minutes: scalar.nullableNumber,
    project: z.object({ id: scalar.uuid, name: scalar.text, color: scalar.text }).nullable(),
    repeat: Repeat.nullable(),
    blocked: scalar.boolean,
    assignees: z.array(Actor),
    own: described.boolean("Made by this person and only theirs."),
    doneAt: scalar.nullableText,
  })
  .openapi("AgendaTask");
const Agenda = z
  .object({
    events: z.array(
      z.object({
        id: scalar.uuid,
        provider: z.enum(["internal", "google_calendar", "microsoft_teams"]),
        title: scalar.text,
        start: scalar.text,
        end: scalar.text,
        allDay: scalar.boolean,
        startDate: Day.nullable(),
        endDate: Day.nullable(),
        location: scalar.nullableText,
        others: scalar.number,
        call: z.enum(["google_meet", "microsoft_teams"]).nullable(),
      }),
    ),
    tasks: z.array(AgendaTask),
    done: z.array(AgendaTask),
    team: z.array(
      z.object({
        id: scalar.uuid,
        number: scalar.number,
        title: scalar.text,
        agentId: scalar.uuid,
        status: z.enum(["todo", "in_progress", "in_review"]),
        state: z.enum(["review", "running", "waiting_approval", "waiting_input", "stalled"]).nullable(),
        runId: scalar.nullableUuid,
        since: scalar.text,
      }),
    ),
    proposals: z.array(Proposal),
    calendar: z.object({ connected: scalar.boolean, syncing: scalar.boolean }),
  })
  .openapi("Agenda");

/** The native calendar: events, agents' proposals (confirmed by a person), and a range view with routines and deadlines. */
export function calendarRoutes(deps: AppDeps) {
  const { db, adapters, config } = deps;
  const { app, workspace } = organizationRoutes(deps, tags);
  const calendar: CalendarDeps = { db, pubsub: adapters.pubsub, publicUrl: config.PUBLIC_URL };

  workspace.get(
    "/calendar",
    {
      summary: "Events, routine runs, reminders, issue deadlines and my pending proposals between from and to",
      query: z.object({ from: scalar.text, to: scalar.text }),
      responses: returns.object({
        events: z.array(CalendarEvent),
        routines: z.array(
          z.object({
            routineId: scalar.uuid,
            name: scalar.text,
            agentId: scalar.uuid,
            at: scalar.text,
            target: z.unknown(),
            createdBy: scalar.nullableText,
          }),
        ),
        reminders: z.array(
          z.object({
            id: scalar.uuid,
            message: scalar.text,
            at: scalar.text,
            forUserId: scalar.text,
            channelId: scalar.uuid,
            threadId: scalar.nullableUuid,
            agentId: scalar.uuid,
            createdBy: described.nullableText("The person who set it."),
            canCancel: described.boolean("Only who set it can (`DELETE /reminders/{id}`)."),
          }),
        ),
        deadlines: z.array(
          z.object({
            issueId: scalar.uuid,
            number: scalar.number,
            title: scalar.text,
            date: scalar.text,
            assignees: z.array(Actor).openapi({ description: "Who has the task, in order; empty: nobody." }),
          }),
        ),
        proposals: z.array(Proposal),
      }),
    },
    async (c, { orgId }, userId) => {
      const { from, to } = c.req.valid("query");
      return c.json(await calendarRange(calendar, userId, orgId, from, to), 200);
    },
  );

  workspace.post(
    "/calendar/events",
    {
      summary: "Create an event and invite the participants",
      body: objectBody({
        title: z.string().min(1).max(200),
        description: z.string().max(10_000).optional(),
        start: scalar.optionalText,
        end: scalar.optionalText,
        allDay: scalar.optionalBoolean,
        startDate: Day.optional(),
        endDate: Day.optional(),
        timezone: z.string().max(64).optional(),
        recurrence: Recurrence.optional(),
        rule: EventRule.nullable().optional(),
        location: z.string().max(300).nullable().optional(),
        participants: z.array(Actor).max(100),
        channelId: z.uuid().nullable().optional(),
        issueId: z.uuid().nullable().optional(),
      }),
      responses: returns.created(CalendarEvent),
    },
    async (c, { orgId }, userId) => {
      const created = await createCalendarEvent(calendar, userId, orgId, c.req.valid("json"));
      return c.json(created, 201);
    },
  );

  const agenda = {
    db,
    pubsub: adapters.pubsub,
    hub: deps.extras?.meetingsHub ?? {
      db,
      keyWrapper: adapters.keyWrapper,
      keyWrappers: [adapters.keyWrapper, ...adapters.legacyKeyWrappers],
      pubsub: adapters.pubsub,
      publicUrl: config.PUBLIC_URL,
      connectors: routineConnectorDeps(deps),
      log: deps.log,
    },
  } satisfies AgendaDeps;

  workspace.get(
    "/agenda",
    {
      summary: "My agenda: my meetings, my tasks with when I mean to do them, and what agents have of mine",
      query: z.object({ from: scalar.text, to: scalar.text, lastDay: Day }),
      responses: returns.ok(Agenda),
    },
    async (c, { orgId }, actorId) => c.json(await personAgenda(agenda, actorId, orgId, c.req.valid("query")), 200),
  );

  workspace.put(
    "/agenda/plan",
    {
      summary: "Move tasks on my days, all or none",
      body: objectBody({
        moves: z
          .array(
            z.object({
              issueId: scalar.uuid,
              day: Day.nullable(),
              at: scalar.nullableText,
              minutes: z.number().int().min(5).max(1440).nullable().optional(),
            }),
          )
          .max(AGENDA_MOVES_MAX),
      }),
      responses: returns.done,
    },
    async (c, { orgId }, actorId) => {
      await planTasks(agenda, actorId, orgId, c.req.valid("json").moves);
      return c.body(null, 204);
    },
  );

  workspace.post(
    "/agenda/tasks",
    {
      summary: "Write a task of mine on my agenda",
      body: objectBody({
        title: z.string().min(1).max(300),
        day: Day.nullable().optional(),
        at: z.string().nullable().optional(),
        minutes: z.number().int().min(5).max(1440).nullable().optional(),
        priority: z.enum(["low", "normal", "high"]).optional(),
        projectId: z.uuid().nullable().optional(),
        repeat: Repeat.nullable().optional(),
      }),
      responses: returns.created(z.object({ id: scalar.uuid, number: scalar.number })),
    },
    async (c, { orgId }, actorId) => {
      const made = await createAgendaTask(agenda, actorId, orgId, c.req.valid("json"));
      return c.json({ id: made.id, number: made.number }, 201);
    },
  );

  workspace.delete(
    "/agenda/tasks/{issueId}/repeat",
    {
      summary: "Stop a task from coming back",
      params: OrgParams.extend({ issueId: scalar.uuid }),
      responses: returns.done,
    },
    async (c, { orgId, issueId }, actorId) => {
      await stopRepeating(agenda, actorId, orgId, issueId);
      return c.body(null, 204);
    },
  );

  workspace.get(
    "/agenda/events/{eventId}/link",
    {
      summary: "The call's link of a meeting on my connected calendar",
      params: OrgParams.extend({ eventId: scalar.uuid }),
      responses: returns.object({ url: scalar.text }),
    },
    async (c, { orgId, eventId }, actorId) =>
      c.json(await scheduledMeetingLink(agenda.hub, actorId, orgId, eventId), 200),
  );

  const EventParams = OrgParams.extend({ eventId: scalar.uuid });
  workspace.patch(
    "/calendar/events/{eventId}",
    {
      summary: "Edit an event (its creator or admins); repeating ones: only this, this and the next ones, or all",
      params: EventParams,
      body: objectBody({
        scope: Scope.optional(),
        occurrenceStart: scalar.optionalText,
        title: z.string().min(1).max(200).optional(),
        description: z.string().max(10_000).optional(),
        start: scalar.optionalText,
        end: scalar.optionalText,
        allDay: scalar.optionalBoolean,
        startDate: Day.optional(),
        endDate: Day.optional(),
        timezone: z.string().max(64).optional(),
        recurrence: Recurrence.optional(),
        rule: EventRule.nullable().optional(),
        location: z.string().max(300).nullable().optional(),
      }),
      responses: returns.ok(CalendarEvent),
    },
    async (c, { orgId, eventId }, userId) =>
      c.json(await updateCalendarEvent(calendar, userId, orgId, eventId, c.req.valid("json")), 200),
  );

  workspace.delete(
    "/calendar/events/{eventId}",
    {
      summary: "Delete an event; repeating ones: only this, this and the next ones, or all",
      params: EventParams,
      query: z.object({ scope: Scope.optional(), occurrenceStart: scalar.optionalText }),
      responses: returns.done,
    },
    async (c, { orgId, eventId }, userId) => {
      await deleteCalendarEvent(calendar, userId, orgId, eventId, c.req.valid("query"));
      return c.body(null, 204);
    },
  );

  workspace.post(
    "/calendar/events/{eventId}/rsvp",
    {
      summary: "Accept or decline an invitation",
      params: OrgParams.extend({ eventId: scalar.uuid }),
      body: objectBody({ status: z.enum(["accepted", "declined"]) }),
      responses: returns.ok(CalendarEvent),
    },
    async (c, { orgId, eventId }, userId) =>
      c.json(await respondToEvent(calendar, userId, orgId, eventId, c.req.valid("json").status), 200),
  );

  const ProposalParams = OrgParams.extend({ proposalId: scalar.uuid });
  workspace.post(
    "/calendar/proposals/{proposalId}/confirm",
    {
      summary: "Confirm an agent's proposal: creates the event and invites the people",
      params: ProposalParams,
      responses: returns.ok(CalendarEvent),
    },
    async (c, { orgId, proposalId }, userId) =>
      c.json(await confirmCalendarProposal(calendar, userId, orgId, proposalId), 200),
  );

  workspace.post(
    "/calendar/proposals/{proposalId}/dismiss",
    {
      summary: "Dismiss an agent's proposal",
      params: ProposalParams,
      responses: returns.done,
    },
    async (c, { orgId, proposalId }, userId) => {
      await dismissCalendarProposal(calendar, userId, orgId, proposalId);
      return c.body(null, 204);
    },
  );

  return app;
}
