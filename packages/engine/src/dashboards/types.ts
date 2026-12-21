import type { PubSub } from "@dougbot/adapters";
import type { Database, schema } from "@dougbot/db";
import type {
  DashboardAudience,
  DashboardEditPolicy,
  DashboardKind,
  DashboardSummary,
  HomeTile,
  Widget,
  WidgetSpec,
  WidgetStep as WidgetStepView,
  WidgetUpdate as WidgetUpdateView,
  WidgetWait,
} from "@dougbot/ui/widgets/contracts";
import type { AiStatusDeps } from "../ai-status";
import type { ModelScope } from "../brains/select";
import type { ContextDeps } from "../context/summaries";

// Server responses always include fields that clients accept as optional from earlier versions.
export type {
  ConfirmWidgetInput,
  CreateDashboardInput,
  CreateWidgetInput,
  DashboardAudience,
  DashboardEditPolicy,
  DashboardKind,
  DashboardLayoutInput,
  DashboardOwner as DashboardOwnerView,
  DashboardProposal as DashboardProposalView,
  DashboardProposalDecision,
  HomeTile,
  PinnableBlock as PinnableBlockView,
  PinWidgetInput,
  ShareDashboardInput,
  UpdateDashboardInput,
  UpdateWidgetInput,
  WidgetCostEstimate,
  WidgetFormat,
  WidgetKind,
  WidgetSchedule,
  WidgetSize,
  WidgetSpec,
  WidgetStatus,
  WidgetStep as WidgetStepView,
  WidgetSuggestion,
  WidgetSuggestions as WidgetSuggestionsView,
  WidgetUpdate as WidgetUpdateView,
} from "@dougbot/ui/widgets/contracts";

export type DashboardRow = typeof schema.dashboards.$inferSelect;
export type WidgetRow = typeof schema.dashboardWidgets.$inferSelect;
export type WidgetUpdateRow = typeof schema.dashboardWidgetUpdates.$inferSelect;

/** `home`: a person's own board on Home (one each, always private); `board`: any other. */
export const DASHBOARD_KINDS: readonly DashboardKind[] = ["board", "home"];

/** Who sees a board: every member, whoever holds one of its roles at the time (ADR 0085), or only its owner. */
export const DASHBOARD_AUDIENCES: readonly DashboardAudience[] = ["workspace", "roles", "private"];

/**
 * Who edits it: whoever sees it, only its owner (and admins), or whoever sees it and holds one of its edit roles
 * (`editRoleIds`; its owner and admins too).
 */
export const DASHBOARD_EDIT_POLICIES: readonly DashboardEditPolicy[] = ["viewers", "owner", "roles"];

/** A home board's fixed tiles. */
export type HomeTileKey = HomeTile["key"];

/** Where a new home board puts "Waiting on you" and "Working now": first, and after the first two widgets. */
export const DEFAULT_HOME_TILES: readonly HomeTile[] = [
  { key: "waiting", position: 0, w: 2, h: 1 },
  { key: "working", position: 3, w: 2, h: 1 },
];

/** Most roles a board's audience may name (as a channel's, ADR 0125). */
export const DASHBOARD_ROLES_MAX = 100;
export const DASHBOARD_TITLE_MAX = 80;
export const DASHBOARD_ABOUT_MAX = 280;
export const WIDGET_TITLE_MAX = 80;
export const WIDGET_PROMPT_MAX = 2000;
export const WIDGET_ALERT_CONDITION_MAX = 200;
export const WIDGET_CHANGE_MAX = 1000;
/** The title an agent writes on a first build or a change: short, in the person's language (ADR 0135 §17). */
export const WIDGET_AGENT_TITLE_MAX = 40;
/** Drafts a person keeps per workspace ("Test" in New widget); one more drops their oldest (ADR 0135 §16). */
export const WIDGET_DRAFTS_MAX = 5;
/** A draft nobody confirmed is deleted after this long (ADR 0135 §16). */
export const WIDGET_DRAFT_TTL_MS = 24 * 3600_000;

/** The error codes the engine throws (the apps translate them under `dashboards.errors.*`). */
export const DASHBOARD_ERRORS = {
  /** 404: no such board, or the person can't see it. */
  notFound: "dashboard.not_found",
  /** 403: they see it but may not edit (or share, delete, pin) it. */
  forbidden: "dashboard.forbidden",
  /** 400: a home board is never shared, deleted or renamed. */
  homeFixed: "dashboard.home_fixed",
  /** 400: `roles` (who sees, or who edits) without any role. */
  rolesRequired: "dashboard.roles_required",
  /** 400: a role that isn't one of the workspace's custom roles. */
  roleUnknown: "dashboard.role_unknown",
  /** 400. */
  titleRequired: "dashboard.title_required",
  /** 400: the workspace has `DASHBOARDS_MAX` boards. */
  tooMany: "dashboard.too_many",
  /** 403: showing a board to others needs `post`. */
  publishForbidden: "dashboard.publish_forbidden",
  /** 409: no agent request is pending on it. */
  proposalNone: "dashboard.proposal_none",
  /** 403: only the person the agent asked decides. */
  proposalNotYours: "dashboard.proposal_not_yours",
  /** 404. */
  widgetNotFound: "widget.not_found",
  /** 400: the board has `WIDGETS_PER_DASHBOARD_MAX` widgets. */
  widgetTooMany: "widget.too_many",
  /** 400: the workspace already keeps `WIDGET_SCHEDULED_MAX` scheduled widgets (`params.max`). */
  scheduledCap: "widget.scheduled_cap",
  /** 403: the person can't talk to that agent (its audience, ADR 0085). */
  agentUnreachable: "widget.agent_unreachable",
  /** 400: the agent is archived. */
  agentArchived: "widget.agent_archived",
  /** 404: that chart block isn't in the message, or the person can't read the message. */
  blockNotFound: "widget.block_not_found",
  /** 400: only an agent's chart block is pinned. */
  notAgentMessage: "widget.not_agent_message",
  /** 400. */
  promptRequired: "widget.prompt_required",
  /** 409: a draft is confirmed only once its test build worked (`ok`, ADR 0135 §16). */
  notTested: "widget.not_tested",
  /** 409: its agent has no AI to build it with (`params.agentName`); the widget waits for one (ADR 0135 §20). */
  needsAi: "widget.needs_ai",
  /**
   * 409: Update now or Resolve while its run waits at its plan's or budget's limit, for its computer or its AI provider:
   * nothing can run it sooner (`params`: the wait's `code`, `source`, `resetsAt`, `scope` and `model`, and `agentName`).
   */
  waiting: "widget.waiting",
} as const;

/**
 * Why a widget failed (`dashboard_widgets.failure_code`), translated by the apps under `widgets.failure.*`. The
 * routine ledger's own codes pass through as they are (`budget_exceeded`, `waiting_computer`, `creator_left`…);
 * these are the widget's own.
 */
export const WIDGET_FAILURES = {
  /** The agent said why it couldn't (its words in `failure_detail`, shown as they are). */
  agentReported: "agent_reported",
  /** The run ended without `update_widget`. */
  noUpdate: "no_update",
  /** The run failed for another reason. */
  error: "error",
} as const;

export interface DashboardDeps {
  db: Database;
  pubsub: PubSub;
  /** The cheap model for suggestions and the schedule's time zone helpers; absent: suggestions are empty. */
  context?: ContextDeps;
  /** Whether a widget's agent can think before its build is queued; absent: only the run's own check says so. */
  ai?: Omit<AiStatusDeps, "db">;
  now?: () => Date;
}

// ── Views ────────────────────────────────────────────────────────────────────

export interface DashboardSummaryView extends DashboardSummary {
  editRoleIds: string[];
}

export interface DashboardListView {
  /** The viewer's home board; null until it was first opened. */
  home: DashboardSummaryView | null;
  /** Every other board the viewer sees, pinned first, then by position and title. */
  dashboards: DashboardSummaryView[];
  /** The board Início shows instead of the viewer's own home (one of `dashboards`); null = their own. */
  homeDashboardId: string | null;
}

export interface WidgetView extends Widget {
  wait: WidgetWaitView | null;
}

export interface WidgetWaitView extends WidgetWait {
  scope: ModelScope | null;
  auto?: true;
}

export interface DashboardView extends DashboardSummaryView {
  widgets: WidgetView[];
  /** Home only: the fixed tiles; empty for a board. */
  tiles: HomeTile[];
}

export interface WidgetDetailView extends WidgetView {
  dashboard: { id: string; kind: DashboardKind; title: string };
  canEdit: boolean;
  /** While it is `building` or `updating`: the call its run is in; null between calls (it is thinking) and otherwise. */
  step: WidgetStepView | null;
  /** The latest updates, newest first. */
  history: WidgetUpdateView[];
}

/** What `update_widget` hands in (ADR 0135 §5). */
export interface WidgetUpdateInput {
  /** The new data; absent with `failed`. */
  spec?: WidgetSpec;
  /** One line for its history. */
  summary: string;
  sources?: string[];
  /** Only on a first build or a change request. */
  title?: string;
  /** Only on a change request: the instructions the next runs follow. */
  prompt?: string;
  /** The alert condition was met: what to tell the person. */
  alert?: string;
  /** It couldn't: why, in the person's words. */
  failed?: string;
}

/** Who stands behind a widget or board an agent's tool makes (ADR 0053 §1). */
export interface AgentMaker {
  agentId: string;
  runId: string;
  /** The person behind the run; null for a routine's or unattended run. */
  personId: string | null;
  /** Who owns what it makes: the person behind it, else the routine's creator or the agent's owner. */
  accountableUserId: string | null;
}
