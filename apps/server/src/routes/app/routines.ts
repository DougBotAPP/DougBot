import {
  CONNECTOR_EVENTS,
  cancelReminder,
  clearRoutineBrain,
  continueRoutineUsagePause,
  createMcpEventSubscription,
  createReminderFromApp,
  createRoutine,
  deleteMcpEventSubscription,
  deleteRoutine,
  describeRule,
  describeWhen,
  duplicateRoutine,
  getRoutineBrain,
  getRoutineView,
  HOOK_METHODS,
  HOOK_OUTCOMES,
  listMcpEventSubscriptions,
  listMyReminders,
  listRoutineRuns,
  listRoutines,
  localDateTimeOf,
  MAX_OWN_ACTIONS,
  managedWebhookRoutine,
  newRoutineHookAddress,
  newRoutineHookSecret,
  normalizeRule,
  parseScheduleForOrg,
  ROUTINE_ACCESS,
  ROUTINE_EVENTS,
  ROUTINE_REPORT,
  type RoutineDeps,
  readSchedule,
  reconnectMcpEventSubscription,
  removeRoutineHookSecret,
  requirePermission,
  routineHookView,
  routineTimezone,
  ruleOccurrences,
  ruleToCron,
  runRoutineNow,
  type ScheduleRule,
  schedulesOf,
  sendRoutineHookTest,
  setRoutineBrain,
  stopRoutineRun,
  takeOverRoutine,
  updateMcpEventSubscription,
  updateRoutine,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { errorResponse } from "../../http/errors";
import {
  type AppDeps,
  aiCheckOf,
  aiStatusDeps,
  body,
  described,
  errors,
  hookConfig,
  json,
  OrgParams,
  objectBody,
  organizationRoutes,
  returns,
  routineConnectorDeps,
  routineHookDeps,
  scalar,
} from "./context";
import { AgentBrain, BrainEffortSetting, BrainKind, RoutineBrainInputSchema } from "./schemas";

const tags = ["Routines"];
const Event = z.enum(ROUTINE_EVENTS);
const HookMethodSchema = z.enum(HOOK_METHODS);
/** New mail in a mailbox folder (ADR 0038): `from` takes addresses or `@domains`. */
const MailFilterSchema = z
  .object({
    from: z.array(z.string().max(320)).max(50).optional(),
    subject: z.string().max(200).optional(),
    text: z.string().max(200).optional(),
  })
  .openapi("MailFilter");
const Reminder = z
  .object({
    id: described.uuid("A one-off routine: also listed in Routines."),
    message: scalar.text,
    at: described.nullableText("When it fires; null once done."),
    timezone: scalar.text,
    description: described.text('When, in English ("tomorrow, Oct 16, at 09:00 (…)").'),
    forUserId: scalar.text,
    channelId: scalar.uuid,
    threadId: scalar.nullableUuid,
    done: scalar.boolean,
  })
  .openapi("Reminder");
const Target = z.union([
  z.object({ type: z.literal("channel"), channelId: scalar.uuid }),
  z.object({ type: z.literal("dm") }),
  z.object({ type: z.literal("artifact") }),
]);
/** Where an edit may point a routine: also `conversation` (a thread or DM, from an agent's reminder or routine). */
const TargetEdit = z.union([
  ...Target.options,
  z.object({
    type: z.literal("conversation"),
    channelId: scalar.uuid,
    threadId: scalar.nullableUuid,
    reminder: described.optionalBoolean("A plain reminder (the agent's message, no run)."),
    forUserId: scalar.optionalText,
  }),
]);
/** What routines show: also a widget's own routine (ADR 0135 §4), whose target never changes from here. */
const TargetView = z.union([
  ...TargetEdit.options,
  z
    .object({ type: z.literal("widget"), widgetId: scalar.uuid, dashboardId: scalar.uuid })
    .openapi({ description: "Redoes a widget in place (ADR 0135 §4): its schedule and instructions change there." }),
]);
/** A structured schedule (the period picker): RRULE-like, in a time zone. */
const ScheduleRuleSchema = z
  .object({
    freq: z.enum(["once", "hourly", "daily", "weekly", "monthly", "yearly"]),
    interval: z.number().int().min(1).max(1000).optional(),
    byWeekday: z
      .array(z.string().regex(/^([+-]?[1-5])?(MO|TU|WE|TH|FR|SA|SU)$/))
      .max(14)
      .optional()
      .openapi({ description: '"MO"…"SU"; monthly/yearly may carry a position: "2TU", "-1FR".' }),
    byMonthDay: z.array(z.number().int().min(-31).max(31)).max(31).optional(),
    byMonth: z.array(z.number().int().min(1).max(12)).max(12).optional(),
    bySetPos: z
      .union([z.number().int().min(-31).max(31), z.array(z.number().int().min(-31).max(31)).max(10)])
      .optional(),
    time: z
      .string()
      .regex(/^\d{2}:\d{2}$/)
      .optional(),
    times: z
      .array(z.string().regex(/^\d{2}:\d{2}$/))
      .max(24)
      .optional(),
    timezone: z.string().max(64),
    start: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
    until: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullable()
      .optional(),
    count: z.number().int().min(1).max(10_000).nullable().optional(),
  })
  .openapi("ScheduleRule");

const Access = z.enum(ROUTINE_ACCESS).openapi({
  description:
    "Always `act` (ADR 0109): every routine works with its agent's own permissions. `read` is accepted and ignored.",
});
const Report = z.enum(ROUTINE_REPORT).openapi({
  description: "When it speaks: `when_new` (only when there is something new) or `always` (a report every run).",
});

const OwnActions = z.array(z.string().min(1).max(128)).max(MAX_OWN_ACTIONS).openapi({
  description:
    "Connected-app actions its runs do without asking (tool names, or a Composio action's slug): the job its creator set it up for. Any other write to a connected app asks a person; merge, deploy, rollback and the like are refused here and always ask.",
});

const RoutineRun = z
  .object({
    id: scalar.uuid,
    at: scalar.text,
    status: z
      .enum([
        "queued",
        "running",
        "waiting",
        "reported",
        "silent",
        "failed",
        "canceled",
        "superseded",
        "missed",
        "skipped",
      ])
      .openapi({
        description:
          "`reported`: it handed off a report; `silent`: nothing new, nothing posted; `canceled`: a person stopped it; `superseded`: the next slot replaced it while it waited; `missed`: it couldn't run in time; `skipped`: the slot never started.",
      }),
    code: described.nullableText(
      "Why it was skipped, missed, failed or stopped (`previous_running`, `waiting_computer`, `stopped`, `budget_exceeded`…): the app translates it.",
    ),
    codeParams: z.record(scalar.text, scalar.text).optional().openapi({ description: "`stopped`: `by` (a name)." }),
    summary: described.text("Its record or report, cut in a routine's `recentRuns`; empty when you may not read it."),
    weight: z
      .number()
      .min(0)
      .max(1)
      .optional()
      .openapi({ description: "Recent runs only: cost (tokens on a plan) as a share of the priciest recent run." }),
    brain: described.nullableText("The brain that ran it: `model`, `claude_code` or `codex`."),
    link: z
      .object({ channelId: scalar.uuid, threadId: scalar.nullableUuid, messageId: scalar.uuid })
      .nullable()
      .openapi({ description: "The agent's message people saw (its report)." }),
    approvalId: z
      .uuid()
      .nullable()
      .optional()
      .openapi({ description: "While `waiting`: the approval it waits on, if any." }),
    finishedAt: scalar.nullableText,
  })
  .openapi("RoutineRun");
const ConnectorEvent = z.enum(CONNECTOR_EVENTS).openapi("RoutineConnectorEvent");

const ConnectorFilterSchema = z
  .object({
    to: z.string().max(320).optional().openapi({ description: "The inbox's address the email was sent to." }),
    from: z.array(z.string().max(320)).max(50).optional().openapi({ description: "Addresses or `@domains`." }),
    subject: z.string().max(200).optional().openapi({ description: "Words the subject contains." }),
  })
  .openapi("RoutineConnectorFilter");

const Routine = z
  .object({
    id: scalar.uuid,
    name: scalar.text,
    agentId: scalar.uuid,
    prompt: described.nullableText(
      "Null when you may not see it (a DM, Drive or private-channel routine you don't read).",
    ),
    target: TargetView,
    trigger: z.union([
      z.object({
        type: z.literal("schedule"),
        phrase: scalar.text,
        cron: scalar.text,
        timezone: scalar.text,
        description: scalar.text,
        rule: ScheduleRuleSchema.nullable(),
      }),
      z.object({ type: z.literal("event"), event: Event }),
      z.object({
        type: z.literal("once"),
        at: scalar.text,
        timezone: scalar.text,
        description: described.text('"tomorrow, Oct 16, at 09:00 (Brasília time)".'),
      }),
      z.object({
        type: z.literal("email"),
        accountId: scalar.uuid,
        folder: scalar.text,
        filter: MailFilterSchema,
        status: z
          .enum(["active", "needs_reconnect", "error"])
          .optional()
          .openapi({ description: "`needs_reconnect`: the mailbox must be reconnected before it wakes the routine." }),
      }),
      z.object({
        type: z.literal("webhook"),
        url: described.nullableText(
          "Its address (called with one of `methods` to start it); null unless you may manage the routine.",
        ),
        signed: described.boolean("Calls must carry an HMAC-SHA256 signature of the body."),
        methods: z.array(HookMethodSchema).openapi({ description: "The HTTP methods its address answers." }),
      }),
      z.object({
        type: z.literal("connector"),
        connectionId: scalar.uuid,
        event: ConnectorEvent,
        inboxId: described.nullableText("MillionSend: the inbox; null: every inbox."),
        filter: ConnectorFilterSchema,
        status: z.enum(["active", "error"]).openapi({
          description: "`error`: the service refused the webhook (`lastError`); saving the routine tries again.",
        }),
        lastError: scalar.nullableText,
      }),
    ]),
    active: described.boolean("One-off routines are inactive once they fired."),
    nextRunAt: described.nullableText(
      "Null while paused, for an event's routine, and while the workspace is being deleted (its slots pass).",
    ),
    createdAt: scalar.text,
    access: Access,
    report: Report,
    ownActions: OwnActions,
    cooldownMinutes: described.nullableInteger(
      "An event routine's least minutes between runs; what arrives meanwhile waits and goes together.",
    ),
    pausedReason: described.nullableText(
      "Why it paused itself (`creator_left`, `creator_no_access`, `agent_archived`, `agent_not_in_channel`, `audience`, `failing`); null when a person paused it.",
    ),
    failuresInRow: scalar.integer,
    state: z
      .enum([
        "active",
        "paused",
        "running",
        "waiting_computer",
        "waiting_person",
        "usage_paused",
        "failing",
        "needs_webhook",
      ])
      .openapi({
        description:
          "`needs_webhook`: its event comes through a webhook this workspace doesn't have yet. `usage_paused`: its run waits on its plan or budget, paused near the limit or stopped at it (`usagePause`).",
      }),
    waitingFor: z
      .object({ machineId: scalar.uuid, machineName: scalar.text, since: scalar.text })
      .nullable()
      .openapi({ description: "Its run waits for the agent's computer since then." }),
    usagePause: z
      .object({
        source: z.enum(["plan", "budget"]),
        resetsAt: described.nullableText("When it picks up by itself; null: not known yet."),
        limit: described.boolean(
          "Stopped at the limit itself, not paused near it: nothing to continue, it runs after the reset.",
        ),
        plan: described.nullableText('The plan it waits for ("Claude"); null for a budget.'),
        extraOff: described.boolean(
          "A plan pause whose window is used up, on an agent whose long work never uses paid extra usage (someone else's plan lent to it, or the team's right hand): continuing is refused.",
        ),
        extraUsedUp: described.boolean(
          "A plan pause whose window is used up, on an agent whose long work uses paid extra usage but the plan has none left: continuing is refused.",
        ),
      })
      .nullable()
      .openapi({
        description:
          "Its run waits on its plan or budget (ADR 0118); Continuar agora is `POST …/continue` (not at the limit itself), Don't run it is `POST …/stop`.",
      }),
    brain: z.object({
      kind: z.enum(["model", "claude_code", "codex", "cursor", "opencode", "grok", "antigravity", "devin"]),
      machineName: described.nullableText("The computer a computer brain runs on."),
      own: described.optionalBoolean("True when the routine runs with an AI of its own (`routines.brain`)."),
      model: z
        .string()
        .nullable()
        .optional()
        .openapi({ description: "The routine's own model when `own` is true (or ronda's model), else null." }),
      effort: BrainEffortSetting.nullable()
        .optional()
        .openapi({ description: "The routine's own effort when `own` is true, else null." }),
    }),
    health: z
      .object({
        ok: scalar.integer,
        silent: scalar.integer,
        failed: scalar.integer,
        skipped: scalar.integer,
        missed: scalar.integer,
        total: scalar.integer,
      })
      .openapi({
        description:
          "The last 7 days by outcome (`ok`: reported; `skipped`: slots that didn't run, replaced ones too; `total`: their sum, without runs a person stopped).",
      }),
    canSeeDetails: described.boolean("You read its prompt, records and reports."),
    canManage: described.boolean("You may change, pause, stop or delete it."),
    createdByUserId: described.nullableText("Its creator, whose reach it has (kept on edit); null once they left."),
    reviewId: scalar.optionalUuid,
    reviewAi: z.boolean().optional(),
    widget: z
      .object({ id: scalar.uuid, dashboardId: scalar.uuid, title: scalar.text })
      .nullable()
      .optional()
      .openapi({ description: "A widget's own routine (ADR 0135 §4): the widget it redoes, which opens it." }),
    lastRun: RoutineRun.nullable(),
    recentRuns: z.array(RoutineRun).openapi({ description: "The last runs, newest first (at most 14)." }),
    usage: z
      .object({
        runs: scalar.integer,
        tokens: scalar.number,
        costNanoUsd: scalar.number,
        billedTo: z.enum(["api", "plan", "mixed"]),
      })
      .openapi({ description: "The last 7 days: runs that started the agent, tokens and cost (zero on a plan)." }),
    ahead: z
      .array(
        z.object({
          id: described.uuid("The approval."),
          tool: scalar.text,
          scope: scalar.text,
          title: scalar.text,
          params: z.record(scalar.text, z.unknown()).openapi({ description: "Exactly what will run." }),
          status: z.enum(["pending", "approved"]),
          runAt: described.text("When its run does it by itself."),
          canCancel: described.boolean("You may withdraw it (`POST …/approvals/{id}/cancel`)."),
        }),
      )
      .openapi({
        description:
          "Actions prepared for its runs (`schedule_action`) that may still run: waiting for a person, or approved ahead. Only those you see on the approvals list, none when you don't read it.",
      }),
  })
  .openapi("Routine");

const TriggerInput = z.union([
  z
    .object({
      type: z.literal("schedule"),
      phrase: z.string().min(1).max(300).optional(),
      rule: ScheduleRuleSchema.optional(),
      timezone: z.string().max(64).optional(),
    })
    .openapi({ description: "A phrase (`weekdays at 9am`, or pt `dias úteis às 9h`) or a `rule` from the picker." }),
  z.object({ type: z.literal("event"), event: Event }),
  z.object({
    type: z.literal("once"),
    at: z.iso.datetime({ offset: true }),
    timezone: z.string().max(64).optional(),
  }),
  z
    .object({
      type: z.literal("email"),
      accountId: scalar.uuid,
      folder: z.string().min(1).max(300).optional(),
      filter: MailFilterSchema.optional(),
    })
    .openapi({ description: "New mail in a mailbox the agent can read; `folder` default the inbox." }),
  z
    .object({
      type: z.literal("webhook"),
      methods: z.array(HookMethodSchema).min(1).max(HOOK_METHODS.length).optional().openapi({
        description: "The HTTP methods its address answers (default POST; left out on a change, what it had).",
      }),
    })
    .openapi({ description: "A call to an address of its own (`GET …/hook` gives it to who manages the routine)." }),
  z
    .object({
      type: z.literal("connector"),
      connectionId: scalar.uuid,
      event: ConnectorEvent,
      inboxId: z.uuid().nullable().optional(),
      filter: ConnectorFilterSchema.optional(),
    })
    .openapi({
      description:
        "A connector's event (ADR 0130), from a connection the agent may read: the server registers the routine's address at the service.",
    }),
]);

const HookCall = z
  .object({
    id: scalar.uuid,
    at: scalar.text,
    outcome: z.enum(HOOK_OUTCOMES).openapi({
      description:
        "`duplicate`: the same `Idempotency-Key` (or `X-GitHub-Delivery`) within 24 hours, nothing new ran; `rate_limited`: one line a minute while calls are refused.",
    }),
    status: described.integer("The HTTP status it got."),
    bytes: scalar.integer,
    runId: described.nullableUuid("The routine run it went into."),
    test: described.boolean("Sent with Testar."),
  })
  .openapi("RoutineHookCall");
const Hook = z
  .object({
    url: scalar.text,
    signed: scalar.boolean,
    methods: z.array(HookMethodSchema),
    calls: z.array(HookCall).openapi({ description: "The latest calls, newest first (at most 20)." }),
  })
  .openapi("RoutineHook");

const RoutineParams = OrgParams.extend({ routineId: scalar.uuid });

// An MCP event routine's subscriptions (docs/adr/doug-0159-mcp-events.md).
const McpEventFilterSchema = z
  .object({
    equals: z.record(scalar.text, z.union([scalar.text, scalar.number, scalar.boolean, z.null()])).optional(),
    contains: z.record(scalar.text, scalar.text).optional(),
  })
  .openapi("McpEventFilter", {
    description:
      "Every entry must match: `equals` a value at a dotted path of the notification's params, `contains` a text in it (any case). Paths start at `params`, or at `item` for a polled tool's items.",
  });
const McpEventSubscriptionSchema = z
  .object({
    id: scalar.uuid,
    routineId: scalar.uuid,
    connectionId: scalar.uuid,
    connectionName: scalar.text,
    method: z.string().openapi({ description: "The notification's method, `*` for any, or a prefix ending in `/*`." }),
    resourceUri: described.nullableText("With `notifications/resources/updated`: the resource watched."),
    filter: McpEventFilterSchema.nullable(),
    pollTool: described.nullableText("Polled instead: a read-only tool called every interval."),
    pollIntervalSeconds: scalar.nullableInteger,
    active: scalar.boolean,
    listening: described.boolean("Its stream is open now, or its poll ran in the last two intervals."),
    lastConnectedAt: scalar.nullableText,
    lastEventAt: scalar.nullableText,
    lastError: scalar.nullableText,
  })
  .openapi("McpEventSubscription");
const McpEventSubscriptionInputSchema = z
  .object({
    connectionId: scalar.uuid,
    method: z.string().min(1).max(200).optional(),
    resourceUri: z.string().max(2048).nullable().optional(),
    filter: McpEventFilterSchema.nullable().optional(),
    pollTool: z.string().min(1).max(128).nullable().optional(),
    pollIntervalSeconds: z.number().int().nullable().optional(),
    active: scalar.optionalBoolean,
  })
  .openapi("McpEventSubscriptionInput");
const McpEventSubscriptionParams = RoutineParams.extend({ subscriptionId: scalar.uuid });

const RoutineBrainSchema = AgentBrain.extend({
  own: described.boolean("True when the routine runs with an AI of its own; false: its agent's."),
  apiModel: described.text("The API model the picker marks: the routine's, else the agent's."),
  fullAccess: described.boolean("True when the caller owns or manages the agent and may switch plans/accounts freely."),
  line: z
    .object({ kind: BrainKind, model: scalar.nullableText })
    .passthrough()
    .nullable()
    .openapi({ description: "Summary line of what thinks for this routine." }),
}).openapi("RoutineBrain");

/** Routines: an agent does something on a schedule (in the workspace time zone) or when an event happens. */
export function routineRoutes(deps: AppDeps) {
  const { db, adapters } = deps;
  const { app, workspace } = organizationRoutes(deps, tags);
  const hooks = hookConfig(deps.config);
  const routines: RoutineDeps = {
    db,
    pubsub: adapters.pubsub,
    context: deps.extras?.context,
    mail: adapters.mail,
    hooks,
    connectors: routineConnectorDeps(deps),
    ai: aiCheckOf(deps),
  };
  // Read when a request needs it, not as the routes are made: a server with no model gateway still serves the rest.
  const brainDeps = () => ({
    db,
    pubsub: adapters.pubsub,
    gateway: aiStatusDeps(deps).gateway,
  });
  const hookDeps = routineHookDeps(deps);

  workspace.get(
    "/routines",
    {
      summary: "Routines with their next run and last runs",
      responses: returns.object({ routines: z.array(Routine) }),
    },
    async (c, { orgId }, actor) => c.json({ routines: await listRoutines(db, actor, orgId, hooks) }, 200),
  );

  workspace.post(
    "/routines/parse-schedule",
    {
      summary: "A schedule phrase (any language) → cron and rule, in the person's time zone (or the one given)",
      body: objectBody({
        phrase: z.string().max(300),
        timezone: z
          .string()
          .max(64)
          .optional()
          .openapi({ description: "IANA zone; default: the person's own, then the organization's, then UTC." }),
        locale: z.string().max(10).optional().openapi({
          description: "Ignored (kept for older clients): descriptions are English; the app words the rule itself.",
        }),
        allowOnce: described.optionalBoolean(
          'A single moment ("hoje às 17h") is an answer too: `once` with its instant, for a one-off task.',
        ),
      }),
      responses: returns.ok(
        z.union([
          z.object({
            ok: z.literal(true),
            once: z.literal(true),
            at: described.text("The moment (ISO 8601), only with `allowOnce`."),
            description: scalar.text,
            timezone: scalar.text,
          }),
          z.object({
            ok: z.literal(true),
            cron: scalar.text,
            description: scalar.text,
            timezone: scalar.text,
            rule: ScheduleRuleSchema.nullable().openapi({
              description: "The same schedule as a rule (for the picker), when it maps.",
            }),
          }),
          z.object({
            ok: z.literal(false),
            error: scalar.text,
            code: scalar.text,
            params: z.record(scalar.text, z.unknown()).optional(),
          }),
        ]),
      ),
    },
    async (c, { orgId }, userId) => {
      const { phrase, timezone, allowOnce } = c.req.valid("json");
      // Membership is the gate for this org's schedule reader (a model call): a
      // supplied timezone otherwise skips the only path that checked it.
      await requirePermission(db, userId, orgId, "read");
      return c.json(await parseScheduleForOrg(routines, userId, orgId, phrase, timezone, { allowOnce }), 200);
    },
  );

  const RuleAnswer = z.union([
    z.object({
      ok: z.literal(true),
      rule: ScheduleRuleSchema,
      description: described.text('"Every 2 weeks, Mon and Wed, at 09:00 (Brasília time)".'),
      cron: described.nullableText("When cron can say it."),
      nextRuns: z.array(scalar.text).openapi({ description: "The next 5 times." }),
    }),
    z.object({
      ok: z.literal(false),
      error: scalar.text,
      code: scalar.text,
      params: z.record(scalar.text, z.unknown()).optional(),
    }),
  ]);
  const answer = (rule: ScheduleRule) => {
    const normal = normalizeRule(rule);
    return {
      ok: true as const,
      rule: normal,
      description: describeRule(normal),
      cron: ruleToCron(normal),
      nextRuns: ruleOccurrences(normal, new Date(), new Date(Date.now() + 5 * 366 * 86_400_000), 5).map((d) =>
        d.toISOString(),
      ),
    };
  };

  workspace.post(
    "/routines/parse-rule",
    {
      summary: "A schedule phrase → a structured rule (to fill the period picker), with its description and next runs",
      body: objectBody({
        phrase: z.string().min(1).max(300),
        timezone: z.string().max(64).optional(),
        locale: z.string().max(10).optional().openapi({
          description: "Ignored (kept for older clients): descriptions are English; the app words the rule itself.",
        }),
      }),
      responses: returns.ok(RuleAnswer),
    },
    async (c, { orgId }, userId) => {
      const { phrase, timezone } = c.req.valid("json");
      // Membership is the gate for this org's schedule reader (a model call): a
      // supplied timezone otherwise skips the only path that checked it.
      await requirePermission(db, userId, orgId, "read");
      const zone = await routineTimezone(db, userId, orgId, timezone);
      const reader = routines.context ? schedulesOf(routines.context) : null;
      const reading = await readSchedule(reader, { orgId, phrase, timezone: zone });
      if (!reading.ok) {
        const { ok: _ok, ...rest } = reading;
        return c.json({ ok: false as const, ...rest }, 200);
      }
      if (reading.type === "once") {
        // The picker's "once": that day and time in the zone.
        const local = localDateTimeOf(reading.at, zone);
        return c.json(
          {
            ok: true as const,
            rule: { freq: "once" as const, start: local.slice(0, 10), times: [local.slice(11)], timezone: zone },
            description: describeWhen(reading.at, zone),
            cron: null,
            nextRuns: [reading.at.toISOString()],
          },
          200,
        );
      }
      if (reading.type === "cron") {
        return c.json(
          {
            ok: false as const,
            error: 'Couldn\'t read the period. Try "every 2 weeks on Monday at 9am".',
            code: "schedule.unreadable",
          },
          200,
        );
      }
      return c.json(answer(reading.rule), 200);
    },
  );

  workspace.post(
    "/routines/describe-rule",
    {
      summary: "A rule from the picker → its description in pt-BR, cron (when possible) and next runs",
      body: objectBody({
        rule: ScheduleRuleSchema,
        locale: z
          .string()
          .max(10)
          .optional()
          .openapi({ description: "Ignored (kept for older clients): descriptions are English." }),
      }),
      responses: returns.ok(RuleAnswer),
    },
    async (c, { orgId }, userId) => {
      await requirePermission(db, userId, orgId, "read");
      try {
        const input = c.req.valid("json");
        return c.json(answer(input.rule as ScheduleRule), 200);
      } catch (error) {
        return c.json(
          {
            ok: false as const,
            error: error instanceof Error ? error.message : String(error),
            code: (error as { code?: string }).code ?? "schedule.invalid",
            ...((error as { params?: Record<string, unknown> }).params
              ? { params: (error as { params?: Record<string, unknown> }).params }
              : {}),
          },
          200,
        );
      }
    },
  );

  workspace.post(
    "/routines",
    {
      summary: "Create a routine (who manages the agent's routines: who edits it, `manage_routines` where it reaches)",
      description:
        "Refused: `routine.too_frequent` (a routine that starts the agent runs at most every 15 minutes), `routine.too_many` (20 active routines per agent), `routine.creator_cannot_post` (you must be able to post where it reports).",
      body: objectBody({
        name: z.string().max(120).optional(),
        agentId: scalar.uuid,
        prompt: z.string().min(1).max(10_000),
        target: Target,
        reviewId: scalar.optionalUuid,
        reviewAi: z.boolean().optional(),
        trigger: TriggerInput,
        access: Access.optional().openapi({ description: "Ignored: every routine acts (ADR 0109)." }),
        report: Report.optional().openapi({ description: "Default `when_new`." }),
        ownActions: OwnActions.optional(),
        brain: RoutineBrainInputSchema.nullable()
          .optional()
          .openapi({ description: "Optional AI override for this routine (docs/adr/doug-0085-routine-brain.md)." }),
      }),
      responses: returns.created(Routine),
    },
    async (c, { orgId }, actor) => {
      const created = await createRoutine(routines, actor, orgId, c.req.valid("json"));
      return c.json(created, 201);
    },
  );

  workspace.patch(
    "/routines/{routineId}",
    {
      summary:
        "Edit a routine (its creator or who manages the agent's routines): what, when, where, access, report, pause/resume",
      params: RoutineParams,
      body: objectBody({
        name: z.string().min(1).max(120).optional(),
        prompt: z.string().min(1).max(10_000).optional(),
        agentId: scalar.optionalUuid,
        trigger: TriggerInput.optional().openapi({
          description:
            "A schedule phrase is parsed again (in `timezone`, else the routine's own zone); `nextRunAt` is recomputed.",
        }),
        target: TargetEdit.optional(),
        active: described.optionalBoolean("`true` resumes it and clears `pausedReason` and `failuresInRow`."),
        access: Access.optional(),
        report: Report.optional(),
        ownActions: OwnActions.optional().openapi({
          description:
            "Replaces the list. Adding an action takes its creator, when they decide the agent's approvals; any of its editors may take actions away.",
        }),
        brain: RoutineBrainInputSchema.nullable()
          .optional()
          .openapi({ description: "Optional AI override; `null` restores the agent's own AI." }),
      }),
      responses: returns.ok(Routine),
    },
    async (c, { orgId, routineId }, actor) => {
      const routine = await updateRoutine(routines, actor, orgId, routineId, c.req.valid("json"));
      return c.json(routine, 200);
    },
  );

  workspace.delete(
    "/routines/{routineId}",
    {
      summary: "Delete a routine (it stops firing; its run history stays)",
      params: RoutineParams,
      responses: returns.done,
    },
    async (c, { orgId, routineId }, userId) => {
      await deleteRoutine(routines, userId, orgId, routineId);
      return c.body(null, 204);
    },
  );

  workspace.post(
    "/routines/{routineId}/duplicate",
    {
      summary: "A paused copy of a routine",
      params: RoutineParams,
      body: objectBody({
        name: z
          .string()
          .max(120)
          .optional()
          .openapi({ description: "The copy's name, in the person's language (default \"{name} (copy)\")." }),
      }),
      responses: returns.created(Routine),
    },
    async (c, { orgId, routineId }, actor) => {
      const { name } = c.req.valid("json");
      const copy = await duplicateRoutine(routines, actor, orgId, routineId, { name });
      return c.json(copy, 201);
    },
  );

  workspace.post(
    "/routines/{routineId}/run",
    {
      summary: "Run now",
      params: RoutineParams,
      responses: returns.ok(Routine),
    },
    async (c, { orgId, routineId }, actor) => {
      const routine = await runRoutineNow(routines, actor, orgId, routineId);
      deps.wakeWorkers?.();
      return c.json(routine, 200);
    },
  );

  workspace.post(
    "/routines/{routineId}/stop",
    {
      summary: "Stop the routine's run in progress (its creator or who manages the agent's routines)",
      description:
        "The background run is canceled quietly (nothing is posted) and the run ends `canceled` with code `stopped` and who stopped it. The routine keeps its schedule.",
      params: RoutineParams,
      responses: returns.ok(Routine),
    },
    async (c, { orgId, routineId }, actor) => {
      await stopRoutineRun(routines, actor, orgId, routineId);
      return c.json(await getRoutineView(db, actor, orgId, routineId, hooks), 200);
    },
  );

  workspace.post(
    "/routines/{routineId}/continue",
    {
      summary:
        "Continue a run paused near its plan's or budget's limit now (its creator or who manages the agent's routines)",
      description:
        "The paused run goes on past the pause line until that window resets. Nothing is posted. Where its long work never uses paid extra usage (someone else's plan lent to the agent, or the team's right hand) it goes on up to the plan's own allowance: refused with `routine.continue_extra_off` (409) once that window is used up, or `routine.continue_extra_used_up` when the plan has no extra usage left. Nothing paused: the routine as it is.",
      params: RoutineParams,
      responses: returns.ok(Routine),
    },
    async (c, { orgId, routineId }, actor) => {
      const { continued } = await continueRoutineUsagePause(routines, actor, orgId, routineId);
      if (continued) deps.wakeWorkers?.();
      return c.json(await getRoutineView(db, actor, orgId, routineId, hooks), 200);
    },
  );

  workspace.post(
    "/routines/{routineId}/take-over",
    {
      summary: "Take a routine over (who manages the agent's routines): you become its creator",
      description:
        "For a routine whose creator left or can no longer post where it reports: you become accountable for it (its approvals and notifications come to you).",
      params: RoutineParams,
      responses: returns.ok(Routine),
    },
    async (c, { orgId, routineId }, actor) => {
      await takeOverRoutine(routines, actor, orgId, routineId);
      return c.json(await getRoutineView(db, actor, orgId, routineId, hooks), 200);
    },
  );

  workspace.get(
    "/routines/{routineId}/runs",
    {
      summary: "Run history",
      params: RoutineParams,
      responses: returns.object({ runs: z.array(RoutineRun) }),
    },
    async (c, { orgId, routineId }, userId) =>
      c.json({ runs: await listRoutineRuns(db, userId, orgId, routineId) }, 200),
  );

  // A webhook routine's address (ADR 0106): its creator and who manages the agent's routines (ADR 0085 addendum of
  // 2026-11-17).
  const managed = (actor: string, param: { orgId: string; routineId: string }) =>
    managedWebhookRoutine(db, actor, param.orgId, param.routineId);

  workspace.get(
    "/routines/{routineId}/hook",
    {
      summary: "A webhook routine's address, whether calls must be signed, and its latest calls",
      params: RoutineParams,
      responses: returns.ok(Hook),
    },
    async (c, params, userId) => c.json(await routineHookView(hookDeps, await managed(userId, params)), 200),
  );

  workspace.post(
    "/routines/{routineId}/hook/address",
    {
      summary: "A new address: the old one stops working at once",
      params: RoutineParams,
      responses: returns.ok(Hook),
    },
    async (c, params, actor) => c.json(await newRoutineHookAddress(hookDeps, actor, await managed(actor, params)), 200),
  );

  workspace.post(
    "/routines/{routineId}/hook/secret",
    {
      summary: "A new signing secret (shown this once): from now on calls must be signed with it",
      description:
        "A call carries the HMAC-SHA256 of its raw body as `X-DougBot-Signature: sha256=<hex>` (GitHub's `X-Hub-Signature-256` works too, and `X-Agentes-Signature`, its name before DougBot had its own).",
      params: RoutineParams,
      responses: returns.object({ secret: scalar.text, hook: Hook }),
    },
    async (c, params, actor) => c.json(await newRoutineHookSecret(hookDeps, actor, await managed(actor, params)), 200),
  );

  workspace.delete(
    "/routines/{routineId}/hook/secret",
    {
      summary: "Calls no longer need a signature",
      params: RoutineParams,
      responses: returns.ok(Hook),
    },
    async (c, params, actor) =>
      c.json(await removeRoutineHookSecret(hookDeps, actor, await managed(actor, params)), 200),
  );

  workspace.post(
    "/routines/{routineId}/hook/test",
    {
      summary:
        "Testar: a sample call, as a real one would come (the agent knows it is a test and reports what it would do)",
      description:
        "Refused: `routine.webhook_paused` (409) while the routine is turned off, `routine.webhook_rate_limited` (429) past the routine's calls per minute.",
      params: RoutineParams,
      responses: {
        200: json(z.object({ runId: scalar.nullableUuid, hook: Hook })),
        429: errorResponse("Too many calls to this routine"),
        ...errors,
      },
    },
    async (c, params, userId) => {
      const result = await sendRoutineHookTest(hookDeps, await managed(userId, params));
      deps.wakeWorkers?.();
      return c.json(result, 200);
    },
  );

  workspace.post(
    "/reminders",
    {
      summary: '"Remind me": a one-off reminder about a message or a conversation',
      description:
        "Like an agent's reminder: at `at` an agent of the conversation posts \"@you Reminder: …\" where the message is (its thread; in a DM, the DM), which notifies you. The agent: `agentId`, else the message's author when it is an agent, else the first agent there you can talk to (`reminder.no_agent` when none). Text: `text`, else the message's first line. Refused: `when.past`, `when.too_far` (over a year).",
      body: objectBody({
        channelId: scalar.uuid,
        threadId: z.uuid().nullable().optional().openapi({ description: "Post in this thread (its root id)." }),
        messageId: z.uuid().nullable().optional().openapi({ description: "The message to be reminded of." }),
        agentId: z.uuid().nullable().optional(),
        at: z.iso.datetime({ offset: true }),
        text: z.string().max(2000).nullable().optional(),
        timezone: z.string().max(64).nullable().optional().openapi({
          description: "How the time is described; default: yours, else the workspace's.",
        }),
      }),
      responses: returns.created(Reminder),
    },
    async (c, { orgId }, userId) => {
      const input = c.req.valid("json");
      const reminder = await createReminderFromApp(routines, userId, orgId, {
        ...input,
        at: new Date(input.at),
      });
      return c.json(reminder, 201);
    },
  );

  workspace.get(
    "/reminders",
    {
      summary: "Your pending reminders in conversations, soonest first",
      responses: returns.object({ reminders: z.array(Reminder) }),
    },
    async (c, { orgId }, userId) => c.json({ reminders: await listMyReminders(db, userId, orgId) }, 200),
  );

  workspace.delete(
    "/reminders/{reminderId}",
    {
      summary: "Cancel one of your reminders (someone else's is not found)",
      params: OrgParams.extend({ reminderId: scalar.uuid }),
      responses: returns.ok(Reminder),
    },
    async (c, { orgId, reminderId }, userId) => c.json(await cancelReminder(routines, userId, orgId, reminderId), 200),
  );

  workspace.get(
    "/routines/{routineId}/brain",
    {
      summary: "What thinks on this routine: its own AI, or its agent's (docs/adr/doug-0085-routine-brain.md)",
      params: RoutineParams,
      responses: returns.ok(RoutineBrainSchema),
    },
    async (c, { orgId, routineId }, userId) =>
      c.json(await getRoutineBrain(brainDeps(), userId, orgId, routineId), 200),
  );

  workspace.get(
    "/routines/{routineId}/mcp-events",
    {
      summary: "An MCP event routine's subscriptions, each with whether it listens now and its last error",
      params: RoutineParams,
      responses: returns.object({ subscriptions: z.array(McpEventSubscriptionSchema) }),
    },
    async (c, { orgId, routineId }, userId) =>
      c.json({ subscriptions: await listMcpEventSubscriptions(db, userId, orgId, routineId) }, 200),
  );

  workspace.post(
    "/routines/{routineId}/mcp-events",
    {
      summary: "Subscribe the routine to a connected MCP server's notifications, or poll one of its read-only tools",
      description:
        "Refused (400): `mcp_events.not_mcp_routine`, `mcp_events.connection_not_found`, `mcp_events.agent_cannot_read` (the routine's agent has no read access to the server), `mcp_events.method`, `mcp_events.resource_invalid`, `mcp_events.filter_invalid`, `mcp_events.poll_tool_not_read`, `mcp_events.poll_interval`, `mcp_events.too_many` (10 per routine). Audited as `routine.mcp_event_subscribed`.",
      params: RoutineParams,
      body: body(McpEventSubscriptionInputSchema),
      responses: returns.created(McpEventSubscriptionSchema, "OK"),
    },
    async (c, { orgId, routineId }, userId) =>
      c.json(await createMcpEventSubscription(db, userId, orgId, routineId, c.req.valid("json")), 201),
  );

  workspace.patch(
    "/routines/{routineId}/mcp-events/{subscriptionId}",
    {
      summary: "Change a subscription (checked as when it was made)",
      params: McpEventSubscriptionParams,
      body: body(McpEventSubscriptionInputSchema.partial()),
      responses: returns.ok(McpEventSubscriptionSchema),
    },
    async (c, { orgId, subscriptionId }, userId) =>
      c.json(await updateMcpEventSubscription(db, userId, orgId, subscriptionId, c.req.valid("json")), 200),
  );

  workspace.delete(
    "/routines/{routineId}/mcp-events/{subscriptionId}",
    {
      summary: "Stop listening: the subscription is removed",
      params: McpEventSubscriptionParams,
      responses: returns.done,
    },
    async (c, { orgId, subscriptionId }, userId) => {
      await deleteMcpEventSubscription(db, userId, orgId, subscriptionId);
      return c.body(null, 204);
    },
  );

  workspace.post(
    "/routines/{routineId}/mcp-events/{subscriptionId}/reconnect",
    {
      summary: "Reconnect now: the last error cleared, the stream opened again (or the poll run) at the next tick",
      params: McpEventSubscriptionParams,
      responses: returns.ok(McpEventSubscriptionSchema),
    },
    async (c, { orgId, subscriptionId }, userId) =>
      c.json(await reconnectMcpEventSubscription(db, userId, orgId, subscriptionId), 200),
  );

  workspace.put(
    "/routines/{routineId}/brain",
    {
      summary: "Set an AI of its own for this routine's runs",
      description:
        'Agent owners/managers (`ownsOrManagesAgent`) may choose any plan, account, API model or effort. Routine-only editors (`managesRoutinesOf`) may choose workspace API models (`brain: "model"`) or adjust `model`/`effort` within the agent\'s existing plan and account. Audited as `routine.brain_changed`.',
      params: RoutineParams,
      body: body(RoutineBrainInputSchema),
      responses: returns.ok(RoutineBrainSchema),
    },
    async (c, { orgId, routineId }, userId) =>
      c.json(await setRoutineBrain(brainDeps(), userId, orgId, routineId, c.req.valid("json")), 200),
  );

  workspace.delete(
    "/routines/{routineId}/brain",
    {
      summary: "Restore the agent's own AI for this routine",
      params: RoutineParams,
      responses: returns.ok(RoutineBrainSchema),
    },
    async (c, { orgId, routineId }, userId) =>
      c.json(await clearRoutineBrain(brainDeps(), userId, orgId, routineId), 200),
  );

  return app;
}
