import {
  AGENT_MEDIA_LEVELS,
  AGENT_SORTS,
  AGENT_STYLES,
  agentDetail,
  agentRights,
  agentView,
  announceMembers,
  availabilityNow,
  availableProviders,
  can,
  cancelRun,
  canTalkTo,
  canViewCost,
  continuePausedRuns,
  continueRun,
  editorsOf,
  GIF_RATINGS,
  getMembership,
  getOrgSettings,
  getRun,
  INVITE_CHOICES_MAX,
  INVITE_NOTE_MAX,
  ISSUE_COLUMN_WIDTHS,
  type ISSUE_LIST_COLUMNS,
  ISSUES_DONE,
  ISSUES_GROUPS,
  ISSUES_LAYOUTS,
  ISSUES_SORTS,
  ISSUES_VIEW_ASSIGNEE,
  ISSUES_VIEW_GROUP,
  ISSUES_VIEW_LABEL_MAX,
  ISSUES_VIEW_MAX_ASSIGNEES,
  ISSUES_VIEW_MAX_COLLAPSED,
  ISSUES_VIEW_MAX_LABELS,
  ISSUES_VIEW_PRIORITIES,
  inviteMany,
  LEGACY_AGENT_SORT,
  listAgentChannels,
  listInvitations,
  listInvitationsWithStatus,
  listMembers,
  listRuns,
  makeDefaultCredential,
  marketplaceOriginForAgent,
  memberPresence,
  memberProfile,
  memberStatus,
  myIssuesView,
  mySidebarItems,
  mySidebarOrderState,
  mySidebarToolOrder,
  mySidebarView,
  OPEN_AUDIENCE,
  orgOverview,
  patchSidebarLayout,
  pickerEndpoint,
  pickerModels,
  publishWorkspaceMode,
  queueInvitationEmail,
  RAIL_LOOKS,
  RAIL_SIDES,
  requirePermission,
  resendInvitation,
  retryRun,
  rotateCredential,
  runErrorDetail,
  SIDEBAR_AVATAR_SIZES,
  SIDEBAR_FOLDER_ITEMS_MAX,
  SIDEBAR_FOLDER_LIMIT,
  SIDEBAR_FOLDER_NAME_MAX,
  SIDEBAR_ITEMS,
  SIDEBAR_PART_LIMIT,
  SIDEBAR_PIN_KINDS,
  SIDEBAR_PIN_LIMIT,
  SIDEBAR_PLACES,
  SIDEBAR_RAIL_LIMIT,
  SIDEBAR_SECTIONS,
  type SidebarItem,
  START_PAGES,
  STATUS_EMOJI_MAX,
  STATUS_TEXT_MAX,
  STOP_REASON_MAX,
  seesAgentDetails,
  setAgentChannels,
  setAgentStyle,
  setChatPrefs,
  setMyIssuesView,
  setMySidebarItem,
  setMySidebarItems,
  setMySidebarOrder,
  setMySidebarToolOrder,
  setMySidebarView,
  setMyStatus,
  setShowActivity,
  setStartPage,
  setStopReason,
  setWorkspaceApprovalsLevel,
  setWorkspaceBusyMessageMode,
  sidebarPlaceAllowed,
  speakerOf,
  taskManager,
  taskSteps,
  updateInvitation,
  updateMyProfile,
  updateOrgSettings,
  usageReport,
  WORKSPACE_MODES,
  WORKSPACE_TOOLS,
} from "@dougbot/engine";
import { contextWindowOf, nanoUsdToUsd, PROVIDERS, pricesAt, usdToNanoUsd } from "@dougbot/providers";
import { z } from "@hono/zod-openapi";
import {
  type AppDeps,
  body,
  createAppRouter,
  described,
  iso,
  keyTester,
  OrgParams,
  objectBody,
  requireSession,
  returns,
  scalar,
  workspaceRoutes,
} from "./context";
import { credentialOut } from "./credential-view";
import { emailStates, emailStatesAfterSending, InvitationEmail } from "./email-delivery";
import {
  AgentAppearance,
  AgentAudience,
  AgentEditors,
  ApprovalsLevel,
  BusyMessageMode,
  CanceledReturn,
  ChatPrefs,
  Credential,
  MarketplaceOrigin,
  Model,
  ModelTier,
  PendingReturn,
  PhotoMoods,
  ProviderId,
  Role,
  StartChoice,
  WorkState,
} from "./schemas";
import { UsageSummary } from "./usage-summary";

const usd = (nano: number | null) => (nano === null ? null : nanoUsdToUsd(nano));
const ModelId = z.string().max(100);

const SidebarItems = z
  .partialRecord(z.enum(SIDEBAR_ITEMS), z.enum(SIDEBAR_PLACES))
  .refine((items) => Object.entries(items).every(([item, place]) => sidebarPlaceAllowed(item as SidebarItem, place)), {
    message: "Only approvals and threads have a count, so only they can be `auto`",
  })
  .openapi("SidebarItems", {
    description:
      "Where each tool at the top of the sidebar goes: `always` in the list, `more` only in the More menu, `auto` in the list while its count is above zero (approvals, proposals and threads). A tool left out keeps the app's default.",
  });

/** What a card shows besides its number and title (`ISSUE_CARD_FIELDS`). */
const IssueCardFields = z.object({
  // An app from before projects saves its view without it.
  project: z.boolean().default(true),
  assignee: scalar.boolean,
  priority: scalar.boolean,
  due: scalar.boolean,
  criteria: scalar.boolean,
  pullRequest: scalar.boolean,
  label: scalar.boolean,
});

const columnWidth = (column: (typeof ISSUE_LIST_COLUMNS)[number]) =>
  z.number().int().min(ISSUE_COLUMN_WIDTHS[column].min).max(ISSUE_COLUMN_WIDTHS[column].max).optional();
const IssueColumnWidths = {
  title: columnWidth("title"),
  project: columnWidth("project"),
  label: columnWidth("label"),
  priority: columnWidth("priority"),
  due: columnWidth("due"),
  criteria: columnWidth("criteria"),
  pullRequest: columnWidth("pullRequest"),
  assignee: columnWidth("assignee"),
} satisfies Record<(typeof ISSUE_LIST_COLUMNS)[number], unknown>;

const IssuesView = z
  .object({
    layout: z.enum(ISSUES_LAYOUTS),
    group: z.enum(ISSUES_GROUPS),
    sort: z.enum(ISSUES_SORTS),
    fields: IssueCardFields,
    assignees: z.array(z.string().regex(ISSUES_VIEW_ASSIGNEE)).max(ISSUES_VIEW_MAX_ASSIGNEES),
    priorities: z.array(z.enum(ISSUES_VIEW_PRIORITIES)).max(ISSUES_VIEW_PRIORITIES.length),
    // Absent from an app of before them: each at its default.
    labels: z.array(z.string().trim().min(1).max(ISSUES_VIEW_LABEL_MAX)).max(ISSUES_VIEW_MAX_LABELS).default([]),
    done: z.enum(ISSUES_DONE).default("all"),
    showCanceled: scalar.boolean,
    hideEmpty: z.boolean().default(false),
    collapsed: z.array(z.string().regex(ISSUES_VIEW_GROUP)).max(ISSUES_VIEW_MAX_COLLAPSED).default([]),
    // Only the columns the person changed. A column the app doesn't know or a width past its column's ends: refused.
    widths: z.strictObject(IssueColumnWidths).default({}),
  })
  .openapi("IssuesView", {
    description:
      "How you look at Tarefas in one workspace: `board` or `list`, grouped by `stage`, `assignee` or `priority`, in `manual` order (the board's), by `priority`, by `due` date or by the last change (`updated`), what the cards show (`fields`), the assignee filter (`agent:<id>`, `person:<id>`, `none`), the priority filter and the label filter (empty: every task), which finished tasks show (`all`, `recent`: changed in the last 7 days, `hidden`), whether canceled tasks show, whether groups with no task show (`hideEmpty`), the groups folded shut (`collapsed`: column ids, assignee keys or priorities), and the widths given to the list's columns in pixels (`widths`: `title` and the card fields; only the ones changed, each between its column's least and most).",
  });

const Settings = z
  .object({
    name: scalar.text,
    context: described.text(
      "Shared with every agent of the organization (start of every prompt). Only for who may `configure`; empty for everyone else.",
    ),
    defaultCredentialId: described.nullableUuid(
      "Legacy single default key (kept for compatibility). Prefer `defaultCredentialIds`.",
    ),
    defaultCredentialIds: z.record(scalar.text, scalar.uuid).openapi({
      description: "Default key per provider (`{ anthropic, openai }`): agents without a key, router, summaries.",
    }),
    routerModel: described.nullableText("Null = the deployment's ROUTER_MODEL."),
    summaryModel: described.nullableText("Null = the deployment's SUMMARY_MODEL."),
    timezone: z.string().openapi({ example: "America/Sao_Paulo" }),
    teamSize: z.enum(["solo", "small", "medium", "large"]).nullable(),
    defaultAgentBudgetUsd: described.optionalNumber(
      "Monthly budget of every agent without its own. Admins only (absent for members).",
    ),
    actionCheck: described.boolean(
      "Agents check what the team already did before acting outside (ADR 0064). On by default.",
    ),
    autoModels: z.record(scalar.text, z.partialRecord(ModelTier, scalar.text)).openapi({
      description:
        "Per provider, the models Automático picks per tier where the workspace chose its own (`{ openrouter: { small, medium, large } }`, ADR 0087); a tier left out is the provider's default.",
    }),
    gifs: described.boolean("People can send GIFs in chat (ADR 0091); they also need `gifsAvailable`. On by default."),
    gifRating: z.enum(GIF_RATINGS).openapi({
      description: "The most a GIF may be rated: `g` (any age, the default) or `pg`.",
    }),
    agentStickers: described.boolean(
      "The agents' own stickers, drawn from each agent's look (ADR 0091). On by default.",
    ),
    agentMedia: z.enum(AGENT_MEDIA_LEVELS).openapi({
      description:
        "How often agents follow a light reply with a sticker or a GIF on their own: `never`, `sometimes` (the default) or `often`. Needs `agentMediaAvailable`; each agent can be turned off (`mediaReplies`). When someone asks for one, agents send it at any level.",
    }),
    voiceMessages: described.boolean(
      "People can send voice messages (ADR 0100); they also need `voiceAvailable`. On by default.",
    ),
    mode: z.enum(WORKSPACE_MODES).openapi({
      description:
        "Who the workspace is for (ADR 0159): `team` (the default) or `personal`. It changes the apps' defaults and words, never what anyone may do; a change is audited (`organization.mode_changed`) and reaches every member's apps (`org.mode`).",
    }),
    teamWatch: described.boolean(
      "The right hand watches for what stops the team (an ended AI sign-in, an app to reconnect) and tells the one person who can fix it. On by default.",
    ),
    welcomePeople: described.boolean("The right hand greets each person who joins the workspace, once. On by default."),
    hiddenTools: z.array(scalar.text).openapi({
      description: "The sidebar's tools an admin took out of this workspace for everyone; empty: all of them.",
    }),
    projectManagement: described.boolean(
      "Gestão de projetos: the clients, the board, and the client's Portal. On by default; off, nobody and no agent has it here and nothing is deleted.",
    ),
    approvalsLevel: ApprovalsLevel.openapi({
      description:
        "What every agent without its own choice asks before acting (ADR 0173). `risky` by default. Set with `PUT …/approvals-level`.",
    }),
    busyMessageMode: BusyMessageMode.openapi({
      description:
        "How messages arriving while an agent is mid-turn are handled for agents without their own override (docs/adr/doug-0091-steer-like-lab.md). `steer` by default. Set with `PUT …/busy-message-mode`.",
    }),
    voiceAvailable: described.boolean(
      "Read only: this server has a speech engine now, from its environment or from its owner's Settings.",
    ),
    voiceNeedsCredits: described.boolean(
      "Read only: voice messages are off here only because the workspace's Doug Wallet has no credits left for speech (docs/adr/doug-0135-doug-wallet.md §8.6).",
    ),
    gifsAvailable: described.boolean(
      "Read only: this server has a GIF provider with a key now (`GIPHY_API_KEY`, or the one the installation's owner added in Settings). Without it there are no GIFs at all.",
    ),
    agentMediaAvailable: described.boolean(
      "Read only: this installation has a Jev key (ADR 0073), which decides when an agent sends a sticker or a GIF. Without it agents send none.",
    ),
  })
  .openapi("OrgSettings");

/** A member as `viewerId` sees them: a hidden person is offline to everyone else (ADR 0084). */
const personView = (
  { availability, statusText, statusEmoji, statusUntil, ...m }: Awaited<ReturnType<typeof listMembers>>[number],
  online: Set<string>,
  viewerId: string,
) => {
  const presence = memberPresence({ availability, statusUntil }, online.has(m.userId), m.userId === viewerId);
  return {
    ...m,
    joinedAt: m.joinedAt.toISOString(),
    lastSeenAt: iso(m.lastSeenAt),
    online: presence === "online" || presence === "away" || presence === "busy",
    presence,
    status: memberStatus({ statusText, statusEmoji, statusUntil }),
    ...(m.userId === viewerId ? { availability: availabilityNow({ availability, statusUntil }) } : {}),
  };
};

/**
 * Settings as this person may see them: the default budget is money, so admins only; what the agents know of the
 * workspace (`context`) only for who configures it (empty for everyone else).
 */
const settingsFor = (s: Awaited<ReturnType<typeof getOrgSettings>>, seesCost: boolean, configures: boolean) => {
  const { defaultAgentBudgetNanoUsd, ...rest } = s;
  const shown = configures ? rest : { ...rest, context: "" };
  return seesCost ? { ...shown, defaultAgentBudgetUsd: nanoUsdToUsd(defaultAgentBudgetNanoUsd) } : shown;
};

const MemberStatus = z
  .object({
    text: scalar.text,
    emoji: scalar.nullableText,
    until: described.nullableText("When it clears itself; null = until changed."),
  })
  .openapi("MemberStatus");

const Person = z
  .object({
    userId: scalar.text,
    name: scalar.text,
    email: scalar.text,
    image: scalar.nullableText,
    avatarUrl: described.nullableText("The photo uploaded here; wins over `image`."),
    role: Role,
    roleIds: z.array(scalar.text).openapi({ description: "Their roles (`org_roles` ids), not `everyone`." }),
    joinedAt: scalar.text,
    lastSeenAt: scalar.nullableText,
    online: described.boolean("Seen as connected: `presence` is online, away or busy."),
    presence: z.enum(["online", "away", "busy", "out", "hidden", "offline"]).openapi({
      description:
        "`hidden` only for yourself; everyone else sees a hidden person as `offline`. `out`: out of office, shown connected or not until their line's `until`.",
    }),
    status: MemberStatus.nullable().openapi({ description: "What the person wrote they are doing; null = nothing." }),
    availability: z.enum(["auto", "away", "busy", "out", "hidden"]).optional().openapi({
      description: "Only on your own row: what you picked (your `presence` reads offline while you aren't connected).",
    }),
    handle: described.text("`@ana`: unique in the organization; mentions resolve by it."),
    timezone: described.text("The person's time zone (the organization's if they didn't pick one)."),
  })
  .openapi("Person");

const InvitationWithStatus = z
  .object({
    id: scalar.uuid,
    email: scalar.text,
    role: Role,
    roleIds: z.array(scalar.text),
    channelIds: z.array(scalar.text).openapi({ description: "Channels it adds them to, besides #general (ADR 0090)." }),
    agentIds: z.array(scalar.text).openapi({ description: "Agents they start with (ADR 0184), pinned on joining." }),
    status: z.enum(["pending", "expired"]),
    expiresAt: scalar.text,
    createdAt: scalar.text,
    invitedBy: described.nullableText("Who sent it (their name)."),
    url: z
      .string()
      .nullable()
      .openapi({
        description:
          "Its link, the same one the email carries, to copy at any time (ADR 0090). Null for an invitation sent " +
          "before links could be shown again: sending it again gives it one.",
      }),
    delivery: InvitationEmail.optional(),
  })
  .openapi("InvitationWithStatus");

const AgentChannel = z
  .object({ id: scalar.uuid, name: scalar.text, autoReply: scalar.boolean })
  .openapi("AgentChannel");

const AgentDetail = z
  .object({
    id: scalar.uuid,
    name: scalar.text,
    handle: scalar.text,
    role: scalar.text,
    instructions: scalar.text,
    model: scalar.text,
    ownerUserId: scalar.nullableText,
    credentialId: described.nullableUuid("Null = platform key (Cloud)."),
    budgetUsedPercent: described.number(
      "This month's spend over its budget (its own, else the workspace default), in %.",
    ),
    monthlyBudgetUsd: z.number().nullable().optional().openapi({
      description: "Admins only: its own budget; null = the workspace default (`defaultBudgetUsd`).",
    }),
    defaultBudgetUsd: described.optionalNumber("Admins only: the workspace default budget."),
    tokensThisMonth: scalar.number,
    runsThisMonth: scalar.number,
    failuresThisMonth: scalar.number,
    runsByDay: z
      .array(z.object({ day: scalar.number, runs: scalar.number, failed: scalar.number }))
      .openapi({ description: "This month's runs and failures per day (UTC); only days with runs." }),
    pendingApprovals: scalar.number,
    channels: z.array(AgentChannel),
    createdAt: scalar.text,
    audience: AgentAudience,
    audienceMode: z.enum(["everyone", "people", "owner"]),
    canTalk: scalar.boolean,
    canManage: described.boolean("Whether the current person manages it (as on the agent)."),
    canEdit: described.boolean("Whether the current person edits how it works (as on the agent)."),
    canManageRoutines: described.boolean("Whether the current person sets up its routines."),
    editors: AgentEditors,
    seesDetails: described.boolean(
      "Whether the current person sees how it works (who edits it and whoever it answers). Without it the instructions are empty and the month's numbers zero: only its public card.",
    ),
    appearance: AgentAppearance.nullable(),
    photo: described.nullableText(
      "Its real photo (`/api/app/organizations/{orgId}/agents/{agentId}/photo/{file}`); null: the drawn look.",
    ),
    photoMoods: PhotoMoods.nullable().optional(),
    mediaReplies: described.boolean(
      "It may send a sticker or a GIF (ADR 0091): when someone asks for one, and after a light reply as often as the workspace's `agentMedia` allows.",
    ),
    marketplace: MarketplaceOrigin.nullable().optional().openapi({
      description: "Marketplace origin and safe 3-way sync status (null when authored locally or hidden).",
    }),
  })
  .openapi("AgentDetail");

const Run = z
  .object({
    id: scalar.uuid,
    agentId: scalar.uuid,
    channelId: scalar.uuid,
    threadId: scalar.uuid,
    trigger: scalar.text,
    status: scalar.text,
    error: scalar.nullableText,
    errorCode: described.optionalText("Stable code of `error` (translate with `errorParams`)."),
    errorParams: z.record(scalar.text, scalar.text).optional(),
    what: described.text("Start of the message that started the run; empty when `private`."),
    private: described.boolean(
      "The viewer doesn't read the run's conversation (not in its channel or DM): no `what` and no steps, only its numbers.",
    ),
    routine: described.boolean("Started by one of the agent's routines (also when `private`)."),
    turns: scalar.number,
    inputTokens: described.number("Every input token, cache included."),
    cachedTokens: described.number("How much of `inputTokens` was read from the prompt cache."),
    outputTokens: scalar.number,
    createdAt: scalar.text,
    finishedAt: scalar.nullableText,
    repo: described.nullableText("GitHub repository it worked in (owner/name)."),
    deniedRepo: described.nullableText("GitHub repository it was refused (not in the agent's repositories)."),
  })
  .openapi("Run");

// Runs carry tokens, never money: owners who aren't admins read them too (admins see cost in the usage report).
const toRun = ({ costNanoUsd: _cost, ...r }: Awaited<ReturnType<typeof listRuns>>[number]) => ({
  ...r,
  ...runErrorDetail(r.error),
  createdAt: r.createdAt.toISOString(),
  finishedAt: iso(r.finishedAt),
});

/** A run step's data without its cost (`model_call` steps record it). */
const stepData = (data: Record<string, unknown>) => {
  const { costNanoUsd: _cost, ...rest } = data;
  return rest;
};

/** Management screens: settings, people, invitations, credential rotation, agent detail, runs and usage. */
const Where = {
  channelId: scalar.uuid,
  channelKind: z.enum(["channel", "dm"]),
  channelName: described.nullableText("Null for a DM (and a routine's room)."),
  betweenAgents: described.boolean("A conversation only agents are in: nobody can open it."),
  threadId: described.nullableUuid("Null: the main timeline."),
};
const Routine = z.object({ id: scalar.uuid, name: scalar.text }).nullable();

const ManagedTask = z
  .object({
    runId: scalar.uuid,
    agentId: scalar.uuid,
    ...Where,
    status: z.enum(["queued", "running", "waiting_approval", "waiting_input"]),
    startedAt: scalar.nullableText,
    createdAt: scalar.text,
    label: scalar.nullableText,
    background: scalar.boolean,
    routine: Routine,
    plan: z.object({ done: scalar.integer, total: scalar.integer }).nullable(),
    estimateAt: z.string().nullable().optional(),
    requester: z.object({ userId: scalar.text, name: scalar.text }).nullable(),
    delegation: z
      .object({
        agentId: scalar.uuid,
        origin: z.discriminatedUnion("kind", [
          z.object({ kind: z.literal("person"), userId: scalar.text, name: scalar.text }),
          z.object({ kind: z.literal("routine"), name: scalar.text }),
          z.object({ kind: z.literal("agent") }),
        ]),
        from: z
          .object({
            channelId: scalar.uuid,
            channelKind: z.enum(["channel", "dm", "task", "file"]),
            channelName: scalar.nullableText,
            threadId: scalar.nullableUuid,
            messageId: scalar.nullableUuid,
            label: described.nullableText("The thread's title; null without one."),
          })
          .nullable()
          .openapi({
            description:
              "Where it was handed off, when you read that conversation: its thread and the reply that handed it (once posted).",
          }),
      })
      .nullable()
      .openapi({ description: "Another agent asked it: who, what started the chain and where." }),
    subject: described.nullableText(
      "What the latest agent to ask it asked, as one line of at most 120 characters; null unless you read the conversation it was handed off from (`delegation.from`).",
    ),
    helpers: described.integer("What it asked of other agents and is still on or not started, all the way down."),
    brain: scalar.nullableText,
    machine: z.object({ id: scalar.uuid, name: scalar.text }).nullable(),
    now: z
      .object({
        tool: scalar.text,
        detail: scalar.nullableText,
        connector: scalar.nullableText,
        service: scalar.nullableText,
        serviceIcon: scalar.nullableText,
        at: scalar.text,
      })
      .nullable()
      .openapi({ description: "What it uses right now: its latest tool call (the chat's live chip)." }),
    steps: scalar.integer,
    pendingMessageIds: z.array(scalar.uuid),
    canStop: scalar.boolean,
    held: z.enum(["computer_busy", "computer_offline", "plan", "budget"]).nullable().openapi({
      description: "What it waits on when it isn't a person: its computer (full or away), its plan, the budget.",
    }),
    line: z
      .object({
        machineId: scalar.uuid,
        position: scalar.integer,
        of: scalar.integer,
        people: scalar.boolean,
        estimatedStartAt: scalar.nullableText,
      })
      .nullable()
      .openapi({
        description: "Its place in its computer's line for room: people's turns first, then the longest wait.",
      }),
    wait: z
      .object({
        code: scalar.text,
        key: scalar.nullableText,
        plan: scalar.nullableText,
        model: scalar.nullableText,
        scope: z.enum(["model", "region", "off", "inactive"]).nullable(),
        auto: scalar.optionalBoolean,
        percent: scalar.nullableInteger,
        window: scalar.nullableText,
        resetsAt: scalar.nullableText,
        since: scalar.nullableText,
        canContinue: scalar.boolean,
      })
      .nullable()
      .openapi({
        description:
          "Why a `waiting_input` run waits: its code, the plan or budget (`key` groups the runs on the same one), how far a pause got, since when it waits on its plan or budget (`since`, null when unknown), when the limit resets, and whether you may press Continuar agora.",
      }),
    work: z
      .object({
        state: WorkState,
        since: scalar.text,
        card: described.nullableUuid("The card it waits on, when it waits on a person: its message."),
        quota: z.object({ until: scalar.optionalText }).optional().openapi({
          description: "With `outage`: it waits on a spent AI quota, with when it renews if known.",
        }),
      })
      .nullable()
      .openapi({
        description:
          "How it stands for you, as an agent's line says it: `you` (it waits on your decision or answer), `working`, a wait on someone or something else, or `queued`, and since when (a wait from its own start). Null: it waits on its plan or budget (`held`).",
      }),
    usage: UsageSummary.optional().openapi({
      description:
        "What its model calls used so far: tokens, and the cost only for who may see money. Absent: no call.",
    }),
  })
  .openapi("ManagedTask");
const EndedTask = z
  .object({
    runId: scalar.uuid,
    agentId: scalar.uuid,
    ...Where,
    status: z.enum(["done", "failed", "canceled"]),
    label: scalar.nullableText,
    background: scalar.boolean,
    routine: Routine,
    startedAt: scalar.nullableText,
    finishedAt: scalar.text,
    stoppedBy: z
      .object({
        userId: scalar.text,
        name: scalar.text,
        agentId: described.optionalText("The agent that stopped it at their word."),
      })
      .nullable(),
    usage: UsageSummary.optional().openapi({
      description: "What its model calls used: tokens, and the cost only for who may see money. Absent: no call.",
    }),
  })
  .openapi("EndedTask");

const TaskManagerView = z
  .object({
    tasks: z.array(ManagedTask),
    ended: z.array(EndedTask),
    hidden: z
      .object({
        total: scalar.integer,
        working: scalar.integer,
        byAgent: z.record(scalar.text, scalar.integer),
      })
      .openapi({ description: "The tasks still on you may not see: how many, never what." }),
    computers: z.array(
      z.object({ id: scalar.uuid, name: scalar.text, working: scalar.integer, inLine: scalar.integer }),
    ),
    activity: z
      .record(scalar.text, z.array(scalar.integer))
      .openapi({ description: "Per agent: tool calls per minute over the last 60 minutes, oldest first." }),
    followUps: z
      .array(PendingReturn)
      .openapi({ description: '"Retornos": returns agents set, still to come, where you read; the soonest first.' }),
    canceledFollowUps: z
      .array(CanceledReturn)
      .openapi({ description: "Returns canceled since `since`, the latest first." }),
    doneToday: described.optionalInteger(
      "Your tasks done since `since`, all of them (`ended` is cut at 50). Only when asked (`doneToday`).",
    ),
  })
  .openapi("TaskManagerView");

export function managementRoutes(deps: AppDeps) {
  const { db, adapters, config } = deps;
  const app = createAppRouter(deps);
  const organizationEndpoints = workspaceRoutes(app, ["Organization"]);
  const memberEndpoints = workspaceRoutes(app, ["Members"]);
  const agentEndpoints = workspaceRoutes(app, ["Agents"]);
  const usageEndpoints = workspaceRoutes(app, ["Usage"]);
  app.use("/organizations/*", requireSession(deps.auth));
  const AgentParams = OrgParams.extend({ agentId: scalar.uuid });
  /** What this server can do for GIFs and agents' stickers (ADR 0091 §5), so no switch does nothing. */
  const mediaAvailable = async (orgId: string) => ({
    // The provider follows the installation's key, which its owner may add or remove at any time.
    gifsAvailable: adapters.gifs?.available() ?? false,
    // An engine of the installation's own, or the workspace's Doug Wallet while it pays (doug-0135 §8.6).
    voiceAvailable: (await deps.extras?.speech?.availableFor(orgId)) ?? false,
    voiceNeedsCredits: (await deps.extras?.speech?.needsCredits(orgId)) ?? false,
    // Jev judges an agent's media: the installation's key or week, else the workspace's Doug Wallet paying it
    // (docs/adr/doug-0135-doug-wallet.md §8.4).
    agentMediaAvailable: deps.extras?.jevKey
      ? Boolean((await deps.extras.jevKey.view()).source) ||
        (await deps.extras.jevKey
          .forOrg(orgId)
          .way()
          .then((way) => way !== null)
          .catch(() => false))
      : false,
  });

  // ── Organization ──────────────────────────────────────────────────────────
  organizationEndpoints.get(
    "/settings",
    {
      summary: "Organization settings and context",
      responses: returns.ok(Settings),
    },
    async (c, { orgId }, actor) => {
      const settings = await getOrgSettings(db, actor, orgId);
      const [seesCost, viewer] = await Promise.all([canViewCost(db, actor, orgId), getMembership(db, actor, orgId)]);
      return c.json(
        { ...settingsFor(settings, seesCost, can(viewer, "configure")), ...(await mediaAvailable(orgId)) },
        200,
      );
    },
  );

  organizationEndpoints.patch(
    "/settings",
    {
      summary: "Change settings or the organization context (admins)",
      body: objectBody({
        name: z.string().trim().min(1).max(100).optional(),
        context: z.string().max(20_000).optional(),
        defaultCredentialId: z.uuid().nullable().optional(),
        defaultCredentialIds: z.partialRecord(ProviderId, scalar.nullableUuid).optional(),
        routerModel: ModelId.nullable().optional(),
        summaryModel: ModelId.nullable().optional(),
        timezone: z.string().max(64).optional(),
        teamSize: z.enum(["solo", "small", "medium", "large"]).nullable().optional(),
        defaultAgentBudgetUsd: z
          .number()
          .positive()
          .max(1_000_000)
          .optional()
          .openapi({ description: "Monthly budget of every agent without its own." }),
        actionCheck: scalar.optionalBoolean,
        autoModels: z.partialRecord(ProviderId, z.partialRecord(ModelTier, ModelId.nullable())).optional().openapi({
          description: "Per provider and tier, one of that provider's models; null puts the tier back on its default.",
        }),
        voiceMessages: described.optionalBoolean("People can send voice messages (ADR 0100)."),
        gifs: described.optionalBoolean("People can send GIFs in chat (ADR 0091)."),
        gifRating: z.enum(GIF_RATINGS).optional(),
        agentStickers: scalar.optionalBoolean,
        agentMedia: z.enum(AGENT_MEDIA_LEVELS).optional(),
        mode: z.enum(WORKSPACE_MODES).optional().openapi({ description: "`team` or `personal` (ADR 0159)." }),
        teamWatch: scalar.optionalBoolean,
        welcomePeople: scalar.optionalBoolean,
        hiddenTools: z
          .array(z.enum(WORKSPACE_TOOLS))
          .max(WORKSPACE_TOOLS.length)
          .optional()
          .openapi({ description: "The sidebar's tools to take out of the workspace for everyone." }),
        projectManagement: described.optionalBoolean("Gestão de projetos and the clients' Portal on (default) or off."),
      }),
      responses: returns.ok(Settings),
    },
    async (c, { orgId }, actor) => {
      const { defaultAgentBudgetUsd, ...input } = c.req.valid("json");
      const settings = await updateOrgSettings(db, actor, orgId, {
        ...input,
        ...(defaultAgentBudgetUsd !== undefined
          ? { defaultAgentBudgetNanoUsd: usdToNanoUsd(defaultAgentBudgetUsd) }
          : {}),
      });
      // Every member's apps reshape at once (ADR 0159): the mode is in `GET /me`, which they read again.
      // Taking tools out of the sidebar reshapes it the same way: `hiddenTools` is in `GET /me` too.
      // So does turning Gestão off or on (docs/adr/doug-0228-project-management-switch.md).
      if (input.mode !== undefined || input.hiddenTools !== undefined || input.projectManagement !== undefined)
        await publishWorkspaceMode(adapters.pubsub, orgId, settings.mode);
      const seesCost = await canViewCost(db, actor, orgId);
      // Only who configures the workspace gets here (`updateOrgSettings`).
      return c.json({ ...settingsFor(settings, seesCost, true), ...(await mediaAvailable(orgId)) }, 200);
    },
  );

  organizationEndpoints.put(
    "/approvals-level",
    {
      summary: "Set how much the workspace's agents ask before acting (owners and administrators)",
      description:
        "Every agent that follows the workspace takes the level at once; an agent with its own choice keeps it unless `everyAgent` is true, which clears every agent's own choice.",
      body: objectBody({
        level: ApprovalsLevel,
        everyAgent: described.optionalBoolean("Also clear every agent's own choice."),
        neverAskReason: z.string().max(1000).nullable().optional().openapi({
          description:
            'Why the agents may act without asking (docs/adr/doug-0152-auditable-ai-governance.md, part 2): with "never", given to every agent it lands on that has none, and required when one of them has none.',
        }),
      }),
      responses: returns.object({
        level: ApprovalsLevel,
        ownAgents: described.number("Agents that keep their own choice."),
      }),
    },
    async (c, { orgId }, actorId) => {
      const { level, everyAgent, neverAskReason } = c.req.valid("json");
      const out = await setWorkspaceApprovalsLevel(db, actorId, orgId, level, {
        everyAgent,
        neverAskReason,
        pubsub: adapters.pubsub,
      });
      return c.json(out, 200);
    },
  );

  organizationEndpoints.put(
    "/busy-message-mode",
    {
      summary: "Set the workspace default busy-message mode (owners and administrators)",
      description:
        "Controls whether messages arriving while an agent is mid-turn are steered into the active turn (`steer`) or queued for a new turn (`queue`) for every agent without its own override (docs/adr/doug-0091-steer-like-lab.md).",
      body: objectBody({ mode: BusyMessageMode }),
      responses: returns.object({ mode: BusyMessageMode }),
    },
    async (c, { orgId }, actorId) => {
      const { mode } = c.req.valid("json");
      const out = await setWorkspaceBusyMessageMode(db, actorId, orgId, mode, { pubsub: adapters.pubsub });
      return c.json(out, 200);
    },
  );

  organizationEndpoints.get(
    "/overview",
    {
      summary: "Sidebar counts: people, agents, the workspace's budget use this month, approvals waiting for me",
      responses: returns.object({
        name: scalar.text,
        role: Role,
        people: scalar.number,
        agents: scalar.number,
        budgetUsedPercent: described.number(
          "What the workspace's agents spent this month over the sum of their budgets, in %.",
        ),
        approvalsWaitingForMe: scalar.number,
        proposalsWaitingForMe: described.number(
          "Open proposals the viewer can see and decide (`GET …/proposals`, `canDecide`).",
        ),
      }),
    },
    async (c, { orgId }, actorId) => c.json(await orgOverview(db, actorId, orgId), 200),
  );

  // ── People and invitations ────────────────────────────────────────────────
  memberEndpoints.get(
    "/people",
    {
      summary: "Members with presence (online now, last seen)",
      responses: returns.object({ people: z.array(Person) }),
    },
    async (c, { orgId }, actorId) => {
      await requirePermission(db, actorId, orgId, "read");
      const online = new Set(await adapters.presence.online(orgId));
      const rows = await listMembers(db, orgId);
      return c.json({ people: rows.map((m) => personView(m, online, actorId)) }, 200);
    },
  );

  memberEndpoints.patch(
    "/me",
    {
      summary: "Change your handle or time zone in this organization",
      body: objectBody({
        handle: z.string().max(40).optional(),
        timezone: z.string().max(64).nullable().optional().openapi({ description: "Null = the organization's." }),
      }),
      responses: returns.ok(Person),
    },
    async (c, { orgId }, actorId) => {
      const me = await updateMyProfile(db, actorId, orgId, c.req.valid("json"));
      await announceMembers(adapters.pubsub, orgId);
      const online = new Set(await adapters.presence.online(orgId));
      return c.json(personView(me, online, me.userId), 200);
    },
  );

  memberEndpoints.put(
    "/me/status",
    {
      summary: "Set your availability (auto, away, busy, out of office, hidden) and what you are doing",
      body: objectBody({
        availability: z.enum(["auto", "away", "busy", "out", "hidden"]).optional().openapi({
          description:
            "`auto` = online while connected; `out` = out of office for everyone until your line's `until`; `hidden` = everyone else sees you offline.",
        }),
        status: z
          .object({
            text: z.string().max(STATUS_TEXT_MAX * 2),
            emoji: z.string().max(STATUS_EMOJI_MAX).nullable().optional(),
            until: z.string().nullable().optional().openapi({ description: "ISO time it clears; null = never." }),
          })
          .nullable()
          .optional()
          .openapi({ description: "Null (or empty text) clears it." }),
      }),
      responses: returns.ok(Person),
    },
    async (c, { orgId }, userId) => {
      await setMyStatus({ db, pubsub: adapters.pubsub }, userId, orgId, c.req.valid("json"));
      const me = await memberProfile(db, orgId, userId);
      if (!me) return c.json({ error: { code: "not_found", message: "Not a member" } }, 404);
      return c.json(personView(me, new Set(await adapters.presence.online(orgId)), userId), 200);
    },
  );

  memberEndpoints.put(
    "/me/start",
    {
      summary: "Choose what opens when the app starts in this organization",
      description:
        "Yours, on every device (ADR 0108): `home` (Início, Conversas on the phone), `last` (where you were, which each device keeps) or `channel` (`channelId`, one of this organization's channels you are in, not archived: else 400 `start.channel_unknown`). `GET /me` sends it with each organization (`start`).",
      body: objectBody({
        page: z.enum(START_PAGES),
        channelId: z.uuid().nullable().optional().openapi({ description: "With `channel`; ignored otherwise." }),
      }),
      responses: returns.ok(StartChoice),
    },
    async (c, { orgId }, actorId) => c.json(await setStartPage(db, actorId, orgId, c.req.valid("json")), 200),
  );

  memberEndpoints.put(
    "/me/activity",
    {
      summary: "Show or hide what agents did under each reply in this organization",
      description:
        'Yours, on every device, off by default: on, each agent reply shows its tools ("Used 4 tools"); off, only the live step line while it works and the cards that carry content or wait for a person. `GET /me` sends it with each organization (`showActivity`).',
      body: objectBody({ show: scalar.boolean }),
      responses: returns.object({ show: scalar.boolean }),
    },
    async (c, { orgId }, actorId) => {
      const show = await setShowActivity(db, actorId, orgId, c.req.valid("json").show);
      return c.json({ show }, 200);
    },
  );

  memberEndpoints.put(
    "/me/agent-style",
    {
      summary: "Choose how agents talk to you in this organization",
      description:
        "Yours, for every agent here (ADR 0147): `simple` (plain words, what to do first) or `technical` (paths, codes and ids welcome). Until you pick, agents talk simply. `GET /me` sends it with each organization (`agentStyle`).",
      body: objectBody({ style: z.enum(AGENT_STYLES) }),
      responses: returns.object({ style: z.enum(AGENT_STYLES) }),
    },
    async (c, { orgId }, actorId) => {
      const style = await setAgentStyle(db, actorId, orgId, c.req.valid("json").style);
      return c.json({ style }, 200);
    },
  );

  memberEndpoints.put(
    "/me/chat",
    {
      summary: "Choose how conversations look to you in this organization",
      description:
        "Yours, on every device. Only the keys you send change. `GET /me` sends what you chose with each organization (`chatPrefs`); a key not there keeps the app's default.",
      body: body(ChatPrefs),
      responses: returns.ok(ChatPrefs),
    },
    async (c, { orgId }, actorId) => c.json(await setChatPrefs(db, actorId, orgId, c.req.valid("json")), 200),
  );

  memberEndpoints.get(
    "/me/sidebar",
    {
      summary: "Where you put the tools at the top of your sidebar in this workspace",
      description: "Only the tools you moved. Yours alone, on every device you sign in on.",
      responses: returns.object({ items: SidebarItems }),
    },
    async (c, { orgId }, actorId) => c.json({ items: await mySidebarItems(db, orgId, actorId) }, 200),
  );

  memberEndpoints.patch(
    "/me/sidebar",
    {
      summary: "Put one tool at the top of your sidebar where you want it in this workspace",
      description:
        "Your other choices stay as the server has them, so one made on another device in the meantime is kept. `place: null` puts the tool back on the app's default.",
      body: body(
        z
          .object({ item: z.enum(SIDEBAR_ITEMS), place: z.enum(SIDEBAR_PLACES).nullable() })
          .refine(({ item, place }) => place === null || sidebarPlaceAllowed(item, place), {
            message: "Only approvals and threads have a count, so only they can be `auto`",
          }),
      ),
      responses: returns.object({ items: SidebarItems }),
    },
    async (c, { orgId }, actorId) => {
      const { item, place } = c.req.valid("json");
      return c.json({ items: await setMySidebarItem(db, orgId, actorId, item, place) }, 200);
    },
  );

  memberEndpoints.put(
    "/me/sidebar",
    {
      summary: "Put the tools at the top of your sidebar where you want them in this workspace",
      description:
        "Replaces your choices: `{}` puts every tool back on the app's default. To move one tool, `PATCH` keeps the others as the server has them.",
      body: objectBody({ items: SidebarItems }),
      responses: returns.object({ items: SidebarItems }),
    },
    async (c, { orgId }, actorId) =>
      c.json({ items: await setMySidebarItems(db, orgId, actorId, c.req.valid("json").items) }, 200),
  );

  memberEndpoints.get(
    "/me/issues-view",
    {
      summary: "How you look at Tarefas in this workspace",
      description:
        "Yours alone, on every device you sign in on; the default until you change it. The search is never kept.",
      responses: returns.object({ view: IssuesView }),
    },
    async (c, { orgId }, actorId) => c.json({ view: await myIssuesView(db, orgId, actorId) }, 200),
  );

  memberEndpoints.put(
    "/me/issues-view",
    {
      summary: "Keep how you look at Tarefas in this workspace",
      description:
        "Replaces your view with this one. Answers with what was kept: an assignee filter repeated is kept once.",
      body: objectBody({ view: IssuesView }),
      responses: returns.object({ view: IssuesView }),
    },
    async (c, { orgId }, actorId) =>
      c.json({ view: await setMyIssuesView(db, orgId, actorId, c.req.valid("json").view) }, 200),
  );

  const SidebarOrder = z
    .array(z.enum(SIDEBAR_SECTIONS))
    .length(SIDEBAR_SECTIONS.length)
    .refine((order) => new Set(order).size === order.length, { message: "Each section once" })
    .openapi("SidebarOrder", {
      description:
        "The sidebar's sections in your order: `tools` (the tools on top), `channels`, `agents`, `people` (direct messages).",
    });

  memberEndpoints.get(
    "/me/sidebar/order",
    {
      summary: "The order of the sections in your sidebar in this workspace",
      responses: returns.object({
        order: SidebarOrder,
        saved: described.boolean(
          "Whether you saved this order; false: your workspace's default, which the apps may place.",
        ),
      }),
    },
    async (c, { orgId }, actorId) => c.json(await mySidebarOrderState(db, orgId, actorId), 200),
  );

  memberEndpoints.put(
    "/me/sidebar/order",
    {
      summary: "Order the sections of your sidebar in this workspace",
      description: "Yours alone, on every device. `order: null` goes back to the default; the tools' places stay.",
      body: objectBody({ order: SidebarOrder.nullable() }),
      responses: returns.object({ order: SidebarOrder }),
    },
    async (c, { orgId }, actorId) =>
      c.json({ order: await setMySidebarOrder(db, orgId, actorId, c.req.valid("json").order) }, 200),
  );

  const SidebarToolOrder = z
    .array(z.enum(SIDEBAR_ITEMS))
    .length(SIDEBAR_ITEMS.length)
    .refine((order) => new Set(order).size === order.length, { message: "Each tool once" })
    .openapi("SidebarToolOrder", {
      description:
        "The tools at the top of the sidebar in your order, every tool once. Where each shows (the list or More) is its place in `SidebarItems`.",
    });

  memberEndpoints.get(
    "/me/sidebar/tools",
    {
      summary: "The order of the tools at the top of your sidebar in this workspace",
      responses: returns.object({ order: SidebarToolOrder }),
    },
    async (c, { orgId }, actorId) => c.json({ order: await mySidebarToolOrder(db, orgId, actorId) }, 200),
  );

  memberEndpoints.put(
    "/me/sidebar/tools",
    {
      summary: "Order the tools at the top of your sidebar in this workspace",
      description:
        "Yours alone, on every device. `order: null` goes back to the default; the tools' places and the sections' order stay.",
      body: objectBody({ order: z.array(z.string().max(40)).max(100).nullable() }),
      responses: returns.object({ order: SidebarToolOrder }),
    },
    async (c, { orgId }, actorId) =>
      c.json({ order: await setMySidebarToolOrder(db, orgId, actorId, c.req.valid("json").order) }, 200),
  );

  const PinIds = z.array(z.string().min(1).max(64)).max(SIDEBAR_PIN_LIMIT);
  const SidebarView = z
    .object({
      agentSort: z.enum([...AGENT_SORTS, LEGACY_AGENT_SORT]).openapi({
        description:
          'How AGENTES orders each group: the latest message first, the workspace\'s arranged order, your agents first, or working first. "workspace", an older app\'s default, is kept as "recent".',
      }),
      showAllAgents: described.boolean(
        "Who manages agents also lists the ones that don't talk to them (each says who it talks to).",
      ),
      pins: z
        .object({ agents: PinIds, channels: PinIds, people: PinIds })
        .nullable()
        .openapi({
          description: `"Fixar no topo": agent, channel and user ids on top of their own section, at most ${SIDEBAR_PIN_LIMIT} each. \`null\` until you first pin or dismiss: the apps then pin your own agents.`,
        }),
      hiddenAgents: z
        .array(z.string().min(1).max(64))
        .max(200)
        .optional()
        .openapi({ description: "Agent ids hidden from your AGENTES; the command menu (Ctrl+K) still finds them." }),
      folders: z
        .array(
          z.object({
            id: z.string().min(1).max(40),
            name: z.string().max(SIDEBAR_FOLDER_NAME_MAX),
            items: z.array(z.string().min(3).max(66)).max(SIDEBAR_FOLDER_ITEMS_MAX),
          }),
        )
        .max(SIDEBAR_FOLDER_LIMIT)
        .optional()
        .openapi({
          description:
            "Your own categories of conversations in the lab's sidebar, in order: each a name and its conversations as `a:<agent id>`, `p:<user id>` or `c:<channel id>`.",
        }),
      rail: z.array(z.string().min(1).max(40)).max(SIDEBAR_RAIL_LIMIT).nullable().optional().openapi({
        description:
          'The pages you keep on the rail beside the conversations, in order (page ids such as `whatsapp` or `drive`); the rest wait under "…". `null` goes back to the default; left out, what you saved stays.',
      }),
      pinOrder: z
        .array(z.string().min(3).max(66))
        .max(SIDEBAR_PIN_LIMIT * SIDEBAR_PIN_KINDS.length)
        .optional()
        .openapi({
          description:
            "Your pinned conversations in your own order, whatever their kind: `a:<agent id>`, `p:<user id>` or `c:<channel id>`, only of what `pins` holds. One with no place here stands before the others, agents then people then groups. Left out, what you saved stays.",
        }),
      partOrder: z.array(z.string().min(3).max(80)).max(SIDEBAR_PART_LIMIT).optional().openapi({
        description:
          "Your categories (`lab:folder:<id>`) and the team's sectors (`group:<id>`) on the list, in your own order. One with no place here stands after the others. Left out, what you saved stays.",
      }),
      railLook: z.enum(RAIL_LOOKS).optional().openapi({
        description:
          "The rail of pages as icons alone, or each with its name under it and how many wait in it. Left out, what you saved stays.",
      }),
      chatSide: z.enum(RAIL_SIDES).optional(),
      avatarSize: z.enum(SIDEBAR_AVATAR_SIZES).optional(),
      chatWidth: z.number().int().min(240).max(480).nullable().optional(),
      railSide: z.enum(RAIL_SIDES).optional().openapi({
        description:
          "Where the rail of pages stands: right of the page, or at the window's left edge, before the conversations. Left out, what you saved stays.",
      }),
      whatsapp: described.optionalBoolean(
        "Each WhatsApp number you are on as a part of your conversations, its unread ones among the unread. Left out, what you saved stays.",
      ),
    })
    .openapi("SidebarView");

  memberEndpoints.get(
    "/me/sidebar/view",
    {
      summary: "How your sidebar shows the agents, and what you pinned, in this workspace",
      responses: returns.object({ view: SidebarView }),
    },
    async (c, { orgId }, actorId) => c.json({ view: await mySidebarView(db, orgId, actorId) }, 200),
  );

  memberEndpoints.put(
    "/me/sidebar/view",
    {
      summary: "Keep how your sidebar shows the agents, and what you pinned, in this workspace",
      description: "Yours alone, on every device. Replaces the view; the tools' places and the orders stay.",
      body: objectBody({ view: SidebarView }),
      responses: returns.object({ view: SidebarView }),
    },
    async (c, { orgId }, actorId) =>
      c.json({ view: await setMySidebarView(db, orgId, actorId, c.req.valid("json").view) }, 200),
  );

  memberEndpoints.patch(
    "/me/sidebar/view",
    {
      summary: "Change your interface without replacing pins, categories or other sidebar preferences",
      body: body(
        SidebarView.pick({
          rail: true,
          railSide: true,
          railLook: true,
          chatSide: true,
          avatarSize: true,
          chatWidth: true,
        }).strict(),
      ),
      responses: returns.object({ view: SidebarView }),
    },
    async (c, { orgId }, actorId) =>
      c.json({ view: await patchSidebarLayout(db, orgId, actorId, c.req.valid("json")) }, 200),
  );

  const inviteUrl = (token: string) => `${config.PUBLIC_URL.replace(/\/$/, "")}/invite/${token}`;

  memberEndpoints.get(
    "/invitations/all",
    {
      summary: "Invitations not accepted yet, with status (pending or expired)",
      responses: returns.object({ invitations: z.array(InvitationWithStatus) }),
    },
    async (c, { orgId }, actorId) => {
      const rows = await listInvitationsWithStatus(db, actorId, orgId, new Date(), config.DOUGBOT_SECRET);
      const delivery = await emailStates(deps, orgId, rows);
      return c.json(
        {
          invitations: rows.map((i) => ({
            id: i.id,
            email: i.email,
            role: i.role,
            roleIds: i.roleIds,
            channelIds: i.channelIds,
            agentIds: i.agentIds,
            status: i.status,
            expiresAt: i.expiresAt.toISOString(),
            createdAt: i.createdAt.toISOString(),
            invitedBy: i.invitedBy,
            url: i.token ? inviteUrl(i.token) : null,
            ...(delivery.has(i.id) ? { delivery: delivery.get(i.id) } : {}),
          })),
        },
        200,
      );
    },
  );

  memberEndpoints.post(
    "/invitations/batch",
    {
      summary: "Invite several emails at once",
      description:
        "One outcome per email: exactly one of `emails`, all with `roleIds` (ADR 0184), or `invites`, each address " +
        "with its own roles (ADR 0090). `channelIds`, `agentIds` and `note` go with every one, checked against the " +
        "cargos all of them get: `invitation.channel` and `invitation.agent` (400) name the one refused, with `why`. " +
        "Only a hash of each token is stored (7-day expiry); the link can be copied again from the list.",
      body: body(
        z
          .object({
            emails: z.array(z.string().max(320)).min(1).max(100).optional(),
            invites: z
              .array(
                z.object({
                  email: z.string().max(320),
                  roleIds: z.array(z.string().uuid()).max(50).optional(),
                }),
              )
              .min(1)
              .max(100)
              .optional(),
            roleIds: z
              .array(z.string().uuid())
              .max(50)
              .optional()
              .openapi({ description: "Roles they get on accepting, below your own (ADR 0085)." }),
            channelIds: z
              .array(z.string().uuid())
              .max(INVITE_CHOICES_MAX)
              .optional()
              .openapi({
                description:
                  "Channels they join on accepting, besides #general (ADR 0090): public ones, ones you are in, and " +
                  "private ones limited to a cargo they get (ADR 0184).",
              }),
            agentIds: z
              .array(z.string().uuid())
              .max(INVITE_CHOICES_MAX)
              .optional()
              .openapi({
                description:
                  "Agents they start with (ADR 0184): pinned on joining, and a restricted one you may open starts " +
                  "answering them. Never one holding someone else's mailbox, nor one keeping its plan for its owner.",
              }),
            note: z
              .string()
              .max(INVITE_NOTE_MAX)
              .optional()
              .openapi({ description: "Your words, in the invitation email (ADR 0090)." }),
          })
          .refine((b) => b.emails !== undefined || b.invites !== undefined, {
            message: "Send `emails` or `invites`",
          })
          .refine((b) => b.emails === undefined || b.invites === undefined, {
            message: "Send `emails` or `invites`, not both",
          }),
      ),
      responses: returns.object({
        results: z.array(
          z.object({
            email: scalar.text,
            status: z.enum(["invited", "already_member", "invalid_email", "already_invited"]),
            invitationId: scalar.optionalUuid,
            url: scalar.optionalText,
            delivery: InvitationEmail.optional(),
          }),
        ),
      }),
    },
    async (c, { orgId }, actorId) => {
      const results = await inviteMany(db, actorId, orgId, {
        ...c.req.valid("json"),
        secret: config.DOUGBOT_SECRET,
      });
      for (const r of results) {
        if (r.status !== "invited") continue;
        await queueInvitationEmail(db, {
          orgId,
          invitationId: r.invitationId,
          email: r.email,
          role: "member",
          url: inviteUrl(r.token),
          inviterId: actorId,
          secret: config.DOUGBOT_SECRET,
        });
      }
      const invited = new Set(results.flatMap((r) => (r.status === "invited" ? [r.invitationId] : [])));
      const queued = (await listInvitations(db, orgId)).filter((i) => invited.has(i.id));
      const delivery = await emailStatesAfterSending(deps, orgId, queued);
      return c.json(
        {
          results: results.map((r) =>
            r.status === "invited"
              ? {
                  email: r.email,
                  status: r.status,
                  invitationId: r.invitationId,
                  url: inviteUrl(r.token),
                  ...(delivery.has(r.invitationId) ? { delivery: delivery.get(r.invitationId) } : {}),
                }
              : { email: r.email, status: r.status, ...(r.invitationId ? { invitationId: r.invitationId } : {}) },
          ),
        },
        200,
      );
    },
  );

  memberEndpoints.post(
    "/invitations/{invitationId}/resend",
    {
      summary: "Resend: the same link, a new 7-day expiry (ADR 0090)",
      description: "An invitation sent before links could be shown again gets a new link: the old one stops working.",
      params: OrgParams.extend({ invitationId: scalar.uuid }),
      body: objectBody({}),
      responses: returns.object({ url: scalar.text, expiresAt: scalar.text, delivery: InvitationEmail.optional() }),
    },
    async (c, { orgId, invitationId }, actorId) => {
      const { invitation, token } = await resendInvitation(
        db,
        actorId,
        orgId,
        invitationId,
        new Date(),
        config.DOUGBOT_SECRET,
      );
      await queueInvitationEmail(db, {
        orgId,
        invitationId,
        email: invitation.email,
        role: invitation.role,
        url: inviteUrl(token),
        inviterId: actorId,
        secret: config.DOUGBOT_SECRET,
      });
      const delivery = (await emailStatesAfterSending(deps, orgId, [invitation])).get(invitationId);
      return c.json(
        { url: inviteUrl(token), expiresAt: invitation.expiresAt.toISOString(), ...(delivery ? { delivery } : {}) },
        200,
      );
    },
  );

  memberEndpoints.patch(
    "/invitations/{invitationId}",
    {
      summary: "Change what a pending invitation gives (ADR 0090, 0184): the same link, nothing is sent",
      description:
        "Its cargos, channels and agents, each checked as when sending it; an omitted one stays. Only while it still " +
        "works (409 once it ran out: send it again).",
      params: OrgParams.extend({ invitationId: scalar.uuid }),
      body: body(
        z
          .object({
            roleIds: z.array(z.string().uuid()).max(50).optional(),
            channelIds: z.array(z.string().uuid()).max(INVITE_CHOICES_MAX).optional(),
            agentIds: z.array(z.string().uuid()).max(INVITE_CHOICES_MAX).optional(),
          })
          .refine((b) => b.roleIds || b.channelIds || b.agentIds, {
            message: "Send `roleIds`, `channelIds` or `agentIds`",
          }),
      ),
      responses: returns.object({
        roleIds: z.array(scalar.text),
        channelIds: z.array(scalar.text),
        agentIds: z.array(scalar.text),
      }),
    },
    async (c, { orgId, invitationId }, actorId) => {
      const result = await updateInvitation(db, actorId, orgId, invitationId, c.req.valid("json"));
      return c.json(result, 200);
    },
  );

  // ── Credentials ───────────────────────────────────────────────────────────
  agentEndpoints.post(
    "/credentials/{credentialId}/rotate",
    {
      summary: "Replace a provider key, keeping the same credential (agents keep using it)",
      params: OrgParams.extend({ credentialId: scalar.uuid }),
      body: objectBody({
        apiKey: z.string().min(8).max(500),
        label: z.string().max(80).optional(),
        workspaceId: z.string().max(128).nullable().optional(),
        organization: z.string().max(128).nullable().optional(),
        project: z.string().max(128).nullable().optional(),
      }),
      responses: returns.ok(Credential),
    },
    async (c, { orgId, credentialId }, actorId) => {
      const row = await rotateCredential(db, adapters.keyWrapper, actorId, orgId, credentialId, c.req.valid("json"), {
        fetch: deps.extras?.http,
        verify: (await keyTester(deps, actorId))?.verifyKey,
      });
      return c.json(credentialOut(row), 200);
    },
  );

  agentEndpoints.post(
    "/credentials/{credentialId}/make-default",
    {
      summary: 'Make this key its provider\'s default for the workspace ("Make default")',
      params: OrgParams.extend({ credentialId: scalar.uuid }),
      body: objectBody({}),
      responses: returns.ok(Credential),
    },
    async (c, { orgId, credentialId }, actorId) => {
      const row = await makeDefaultCredential(db, actorId, orgId, credentialId);
      return c.json(credentialOut(row), 200);
    },
  );

  agentEndpoints.get(
    "/credentials/platform",
    {
      summary: "Whether this server offers a platform key (agents without their own key use it)",
      query: z.object({ provider: z.string().default("anthropic") }),
      responses: returns.object({ available: scalar.boolean }),
    },
    async (c, { orgId }, actorId) => {
      await requirePermission(db, actorId, orgId, "read");
      const { provider } = c.req.valid("query");
      const pc = adapters.platformCredentials;
      const available = pc.available
        ? await pc.available(orgId, provider)
        : (await pc.resolve(orgId, provider)) !== null;
      return c.json({ available }, 200);
    },
  );

  agentEndpoints.get(
    "/models",
    {
      summary: "Models, with whether this workspace can use them (it has a key for the provider, or the platform does)",
      responses: returns.object({
        models: z.array(
          z.object({
            id: scalar.text,
            label: scalar.text,
            provider: scalar.text,
            contextWindow: described.integer("Its context window in tokens."),
            available: scalar.boolean,
            recommended: described.boolean("Suggested for new agents of an available provider."),
            cheap: scalar.boolean,
            inputUsdPerMTok: scalar.number,
            outputUsdPerMTok: scalar.number,
            pick: described.optionalBoolean(
              "In OpenRouter's long list (ADR 0087): a good pick, shown first. Absent: a catalog model.",
            ),
            tier: ModelTier.optional().openapi({
              description: "The size Automático uses it for on its provider's key, by default.",
            }),
            endpoint: Model.shape.endpoint,
            unpriced: Model.shape.unpriced,
          }),
        ),
        providers: z.array(
          z.object({ id: scalar.text, label: scalar.text, hasKey: scalar.boolean, platform: scalar.boolean }),
        ),
      }),
    },
    async (c, { orgId }, actorId) => {
      await requirePermission(db, actorId, orgId, "read");
      const providerIds = Object.keys(PROVIDERS);
      const access = await availableProviders(db, orgId, adapters.platformCredentials, providerIds);
      const usable = (p: string) => Boolean(access.get(p)?.own || access.get(p)?.platform);
      return c.json(
        {
          models: (await pickerModels(db, [orgId])).map(([id, m]) => ({
            id,
            label: m.label,
            provider: m.provider,
            contextWindow: contextWindowOf(id),
            available: usable(m.provider),
            recommended: usable(m.provider) && m.recommended === true,
            cheap: m.cheap === true,
            inputUsdPerMTok: pricesAt(m).input / 1000,
            outputUsdPerMTok: pricesAt(m).output / 1000,
            ...(m.pick !== undefined ? { pick: m.pick } : {}),
            ...(m.tier ? { tier: m.tier } : {}),
            ...pickerEndpoint(id, m),
          })),
          providers: providerIds.map((id) => ({
            id,
            label: (PROVIDERS as Record<string, { label: string }>)[id]?.label ?? id,
            hasKey: access.get(id)?.own ?? false,
            platform: access.get(id)?.platform ?? false,
          })),
        },
        200,
      );
    },
  );

  // ── Agents ────────────────────────────────────────────────────────────────
  agentEndpoints.get(
    "/agents/{agentId}",
    {
      summary: "An agent with its budget use (%), runs and channels this month",
      params: AgentParams,
      responses: returns.ok(AgentDetail),
    },
    async (c, { orgId, agentId }, userId) => {
      const d = await agentDetail(db, userId, orgId, agentId);
      const v = agentView(d.agent);
      const [seesCost, viewer] = await Promise.all([canViewCost(db, userId, orgId), getMembership(db, userId, orgId)]);
      const seesDetails = seesAgentDetails(d.agent, userId, viewer);
      const marketplace = seesDetails ? await marketplaceOriginForAgent(db, orgId, d.agent) : null;
      const month = seesDetails
        ? d.month
        : { ...d.month, budgetUsedPercent: 0, tokens: 0, runs: 0, failures: 0, byDay: [] };
      return c.json(
        {
          id: v.id,
          name: v.name,
          handle: v.handle,
          role: v.role,
          instructions: seesDetails ? v.instructions : "",
          model: v.model,
          ownerUserId: v.ownerUserId,
          credentialId: seesDetails ? d.agent.credentialId : null,
          budgetUsedPercent: month.budgetUsedPercent,
          ...(seesCost
            ? {
                monthlyBudgetUsd: usd(v.monthlyBudgetNanoUsd),
                defaultBudgetUsd: v.monthlyBudgetNanoUsd === null ? nanoUsdToUsd(d.month.budgetNanoUsd) : undefined,
              }
            : {}),
          tokensThisMonth: month.tokens,
          runsThisMonth: month.runs,
          failuresThisMonth: month.failures,
          runsByDay: month.byDay,
          pendingApprovals: seesDetails ? d.pendingApprovals : 0,
          audience: OPEN_AUDIENCE,
          audienceMode: OPEN_AUDIENCE.mode,
          canTalk: canTalkTo(d.agent, userId, speakerOf(viewer)),
          ...agentRights(d.agent, userId, viewer),
          editors: seesDetails ? editorsOf(d.agent) : { userIds: [], roleIds: [] },
          seesDetails,
          appearance: v.appearance,
          photo: v.photo,
          mediaReplies: v.mediaReplies,
          marketplace,
          channels: d.channels,
          createdAt: v.createdAt.toISOString(),
        },
        200,
      );
    },
  );

  agentEndpoints.get(
    "/agents/{agentId}/channels",
    {
      summary: "Where the agent works",
      params: AgentParams,
      responses: returns.object({ channels: z.array(AgentChannel) }),
    },
    async (c, { orgId, agentId }, actorId) => {
      await requirePermission(db, actorId, orgId, "read");
      return c.json({ channels: await listAgentChannels(db, actorId, orgId, agentId) }, 200);
    },
  );

  agentEndpoints.put(
    "/agents/{agentId}/channels",
    {
      summary: "Set the agent's channels (and whether it answers without a mention in each)",
      description:
        "Its owner, or who may manage agents, in the channels they're in and may post in, or that they manage (its creator, `manage_channels`). The list replaces the channels `GET` shows the caller: private channels they can't see, DMs and archived channels stay.",
      params: AgentParams,
      body: objectBody({
        channels: z.array(z.object({ channelId: scalar.uuid, autoReply: scalar.optionalBoolean })).max(500),
      }),
      responses: returns.object({ channels: z.array(AgentChannel) }),
    },
    async (c, { orgId, agentId }, actorId) => {
      const channels = await setAgentChannels(db, actorId, orgId, agentId, c.req.valid("json").channels, {
        pubsub: adapters.pubsub,
      });
      return c.json({ channels }, 200);
    },
  );

  // ── Runs and usage ────────────────────────────────────────────────────────
  usageEndpoints.get(
    "/runs",
    {
      summary: "Run history with tokens (admins; owners for their agents). Cost is in the usage report",
      query: z.object({
        agentId: scalar.optionalUuid,
        status: z
          .enum(["queued", "running", "waiting_approval", "waiting_input", "done", "failed", "canceled"])
          .optional(),
        before: z.iso.datetime().optional(),
        since: z.iso.datetime().optional(),
        limit: z.coerce.number().int().min(1).max(200).optional(),
      }),
      responses: returns.object({ runs: z.array(Run) }),
    },
    async (c, { orgId }, actorId) => {
      const q = c.req.valid("query");
      const runs = await listRuns(db, actorId, orgId, {
        agentId: q.agentId,
        status: q.status,
        before: q.before ? new Date(q.before) : undefined,
        since: q.since ? new Date(q.since) : undefined,
        limit: q.limit,
      });
      return c.json({ runs: runs.map(toRun) }, 200);
    },
  );

  usageEndpoints.get(
    "/runs/{runId}",
    {
      summary: "One run and its steps (context, model calls, tool calls, approvals, messages)",
      params: OrgParams.extend({ runId: scalar.uuid }),
      responses: returns.object({
        run: Run,
        steps: z.array(
          z.object({
            seq: scalar.number,
            kind: scalar.text,
            data: z.record(scalar.text, z.unknown()),
            createdAt: scalar.text,
          }),
        ),
      }),
    },
    async (c, { orgId, runId }, actorId) => {
      const { run, steps } = await getRun(db, actorId, orgId, runId);
      if (!run) return c.json({ error: { code: "not_found", message: "Run not found" } }, 404);
      return c.json(
        {
          run: toRun(run),
          steps: steps.map((s) => ({ ...s, data: stepData(s.data), createdAt: s.createdAt.toISOString() })),
        },
        200,
      );
    },
  );

  usageEndpoints.post(
    "/runs/{runId}/cancel",
    {
      summary:
        "Stop an agent's run (the person who asked, the agent's owner or an admin). Its text so far is kept; a queued run never starts",
      description:
        "The agent is told in that conversation (a routine's room for a routine), with `reason` when given (ADR 0128): a notice it reads before its next turn there, which wakes nothing.",
      params: OrgParams.extend({ runId: scalar.uuid }),
      body: {
        ...objectBody({
          reason: z
            .string()
            .max(STOP_REASON_MAX)
            .optional()
            .openapi({ description: "Why, in the person's words: the agent reads it." }),
          chain: described.optionalBoolean("What it asked of other agents stops with it, all the way down."),
        }),
        required: false,
      },
      responses: returns.object({
        id: scalar.uuid,
        status: z.literal("canceled"),
        previousStatus: z.enum(["queued", "running", "waiting_approval", "waiting_input"]),
      }),
    },
    async (c, { orgId, runId }, actorId) => {
      const { reason, chain } = (c.req.valid("json") ?? {}) as { reason?: string; chain?: boolean };
      const result = await cancelRun({ db, pubsub: adapters.pubsub }, actorId, orgId, runId, {
        ...(reason ? { reason } : {}),
        ...(chain ? { chain } : {}),
      });
      return c.json(
        {
          id: result.id,
          status: "canceled" as const,
          previousStatus: result.previousStatus as "queued" | "running" | "waiting_approval" | "waiting_input",
        },
        200,
      );
    },
  );

  usageEndpoints.post(
    "/runs/{runId}/stop-reason",
    {
      summary: "Say why you stopped an agent's task (ADR 0128): the agent reads it",
      description:
        "Only who stopped it, once. The notice in that conversation (`meta.notice.kind = run_stopped`) gets the reason; 404 when the task wasn't stopped by a person.",
      params: OrgParams.extend({ runId: scalar.uuid }),
      body: objectBody({ reason: z.string().min(1).max(STOP_REASON_MAX) }),
      responses: returns.object({ messageId: scalar.uuid }),
    },
    async (c, { orgId, runId }, actorId) => {
      const { reason } = c.req.valid("json");
      const out = await setStopReason({ db, pubsub: adapters.pubsub }, actorId, orgId, runId, reason);
      return c.json(out, 200);
    },
  );

  usageEndpoints.get(
    "/task-manager/{runId}/steps",
    {
      summary: "A task's steps for the task manager (ADR 0128): what each call was and how it ended",
      description:
        "To whoever sees the task in the task manager. Never a connector's input or a tool's output (only a permission check's answer); the full trail (`GET …/runs/{runId}`) needs usage access. 404 when you don't see it.",
      params: OrgParams.extend({ runId: scalar.uuid }),
      responses: returns.object({
        run: z.object({ createdAt: scalar.text, finishedAt: scalar.nullableText }),
        steps: z.array(
          z.object({
            seq: scalar.integer,
            kind: z.enum(["tool_call", "tool_result", "model_call"]),
            data: z.record(scalar.text, z.unknown()),
            createdAt: scalar.text,
          }),
        ),
      }),
    },
    async (c, { orgId, runId }, actorId) => c.json(await taskSteps(db, actorId, orgId, runId), 200),
  );

  usageEndpoints.get(
    "/task-manager",
    {
      summary: "The task manager (ADR 0128): what the agents are doing now, what each uses, and what ended",
      description:
        "Tasks in the conversations you are in (the `active-runs` rule), plus routines' background runs and agents' private conversations for admins and the agent's owner; the rest only as counts (`hidden`). Each task carries its tokens, and its cost only for who may see money. `since` (default: the last 24 h) bounds `ended`.",
      query: z.object({
        since: z.iso.datetime().optional(),
        doneToday: z
          .stringbool()
          .optional()
          .openapi({ description: "Also count your tasks done since `since` (`doneToday`)." }),
      }),
      responses: returns.ok(TaskManagerView),
    },
    async (c, { orgId }, actorId) => {
      const { since, doneToday } = c.req.valid("query");
      const view = await taskManager(db, actorId, orgId, {
        ...(since ? { since: new Date(since) } : {}),
        doneToday: doneToday ?? false,
      });
      return c.json(view, 200);
    },
  );

  usageEndpoints.post(
    "/task-manager/continue",
    {
      summary: "Continuar agora on several runs paused near a limit (ADR 0118): each goes on until that window resets",
      description:
        "For who may press it on each run's card or routine (`wait.canContinue`). Runs that moved on are skipped. Refused for every run, the first refusal comes back: 403 `run.answer_forbidden`, or 409 `run.continue_extra_off` / `run.continue_extra_used_up` when going on would pass the plan without paid extra usage.",
      body: {
        required: true,
        content: { "application/json": { schema: z.object({ runIds: z.array(scalar.uuid).min(1).max(100) }) } },
      },
      responses: returns.object({ continued: scalar.integer }),
    },
    async (c, { orgId }, actorId) => {
      const { runIds } = c.req.valid("json");
      const out = await continuePausedRuns({ db, pubsub: adapters.pubsub }, actorId, orgId, runIds);
      if (out.continued > 0) deps.wakeWorkers?.();
      return c.json(out, 200);
    },
  );

  usageEndpoints.post(
    "/runs/{runId}/continue",
    {
      summary:
        "Continue a run a person stopped, or one that reached its step limit or stopped because it got stuck (same people as stopping it): a new run of the agent picks up where it stopped",
      description:
        "Only for a run stopped by a person while it worked, one that ended at its step limit (its reply has `meta.stepLimit`, with `stuck: true` when it stopped because it went in circles), or a catch-up skipped as already handled (\"Responder mesmo assim\" on its note, `meta.usageWait.closed`, ADR 0136: also anyone who asked in it, for 7 days; the new run reads the catch-up and can't pass, and that conversation isn't skipped again for 7 days); once per reply (`meta.canceled.continuedRunId`, `meta.stepLimit.continuedRunId`, `meta.usageWait.continuedRunId`). 409 `run.not_continuable` otherwise, 409 `run.agent_busy` while the agent already works in that conversation. The channel hears `run.continued`.",
      params: OrgParams.extend({ runId: scalar.uuid }),
      responses: returns.object({ runId: scalar.uuid }),
    },
    async (c, { orgId, runId }, actorId) => {
      const result = await continueRun({ db, pubsub: adapters.pubsub }, actorId, orgId, runId);
      // Wake the workers now instead of waiting for the poll.
      deps.wakeWorkers?.();
      return c.json(result, 200);
    },
  );

  usageEndpoints.post(
    "/runs/{runId}/retry",
    {
      summary: "Try a failed run again (same people as stopping it), optionally on another model or AI account",
      description:
        "Only a run that failed (`status: failed`) with a transcript, once (409 `run.not_retryable` otherwise), never while the agent already works in that conversation (409 `run.agent_busy`). `model` or `accountId` (a computer brain's AI account on its computer) holds for the new run only and is for the agent's owner or managers (403 `run.retry_choice_forbidden`). The Model Gateway's checks run first: the workspace may work, the person's limit, the usage cap, the agent's budget, and for an API model a key that answers it (409 `run.retry_no_key`). A quiet `run_retried` notice says who asked; the channel hears `agent.thinking`. Audited (`run.retried`).",
      params: OrgParams.extend({ runId: scalar.uuid }),
      body: objectBody({
        model: z.string().min(1).max(120).optional(),
        accountId: scalar.optionalUuid,
      }),
      responses: returns.object({ runId: scalar.uuid }),
    },
    async (c, { orgId, runId }, actorId) => {
      const choice = c.req.valid("json");
      const result = await retryRun(
        {
          db,
          pubsub: adapters.pubsub,
          ...(deps.extras?.context?.gateway ? { gateway: deps.extras.context.gateway } : {}),
        },
        actorId,
        orgId,
        runId,
        choice,
      );
      deps.wakeWorkers?.();
      return c.json(result, 200);
    },
  );

  usageEndpoints.get(
    "/usage/report",
    {
      summary: "Spend by kind (agent, router, embedding, summary) and per agent with budgets (admins)",
      query: z.object({ since: z.iso.datetime().optional() }),
      responses: returns.object({
        since: scalar.text,
        defaultAgentBudgetUsd: described.number("Budget of agents without their own."),
        totalUsd: scalar.number,
        platformBilled: z
          .object({ calls: scalar.number, costUsd: scalar.number })
          .openapi({ description: "Calls the server pays for (Jev), not in the total." }),
        byKind: z.array(
          z.object({
            kind: z.enum(["agent", "router", "embedding", "summary", "image"]),
            calls: scalar.number,
            partialCalls: scalar.number,
            inputTokens: scalar.number,
            outputTokens: scalar.number,
            costUsd: scalar.number,
          }),
        ),
        agents: z.array(
          z.object({
            agentId: scalar.uuid,
            handle: scalar.text,
            name: scalar.text,
            calls: scalar.number,
            inputTokens: scalar.number,
            outputTokens: scalar.number,
            costUsd: scalar.number,
            monthlyBudgetUsd: described.number("Its effective budget (own or the default)."),
            budgetIsDefault: scalar.boolean,
            budgetUsedPercent: scalar.number,
          }),
        ),
      }),
    },
    async (c, { orgId }, actorId) => {
      const q = c.req.valid("query");
      const r = await usageReport(db, actorId, orgId, {
        since: q.since ? new Date(q.since) : undefined,
      });
      return c.json(
        {
          since: r.since.toISOString(),
          defaultAgentBudgetUsd: nanoUsdToUsd(r.defaultAgentBudgetNanoUsd),
          totalUsd: nanoUsdToUsd(r.totalNanoUsd),
          platformBilled: { calls: r.platformBilled.calls, costUsd: nanoUsdToUsd(r.platformBilled.costNanoUsd) },
          byKind: r.byKind.map(({ costNanoUsd, ...k }) => ({ ...k, costUsd: nanoUsdToUsd(costNanoUsd) })),
          agents: r.agents.map(({ costNanoUsd, monthlyBudgetNanoUsd, ...a }) => ({
            ...a,
            costUsd: nanoUsdToUsd(costNanoUsd),
            monthlyBudgetUsd: nanoUsdToUsd(monthlyBudgetNanoUsd),
          })),
        },
        200,
      );
    },
  );

  return app;
}
