import type { PubSub } from "@dougbot/adapters";
import type { Database } from "@dougbot/db";
import type {
  HomeWidgetConnector,
  HomeWidgetManifest,
  HomeWidgetPlatform,
  HomeWidgetSchedule,
  HomeWidgetSpec,
} from "@dougbot/ui/home-widgets";
import type { HomeWidgetConnectorRuntime, HomeWidgetConnectorState } from "./connectors";

export type {
  HomeWidgetConnector,
  HomeWidgetConnectorRuntime,
  HomeWidgetConnectorState,
  HomeWidgetManifest,
  HomeWidgetSchedule,
  HomeWidgetSpec,
};

export const HOME_WIDGET_ERRORS = {
  notFound: "home_widget.not_found",
  forbidden: "home_widget.forbidden",
  limit: "home_widget.limit",
  invalidSpec: "home_widget.invalid_spec",
  invalidState: "home_widget.invalid_state",
  permissionRequired: "home_widget.permission_required",
  questionLimit: "home_widget.question_limit",
  budget: "home_widget.budget_exceeded",
  approvalRequired: "home_widget.approval_required",
  tokenInvalid: "home_widget.token_invalid",
  rateLimited: "home_widget.rate_limited",
  confirmationRequired: "home_widget.confirmation_required",
  tooLarge: "home_widget.too_large",
  disabled: "home_widgets.off",
  connectorNotFound: "home_widget.connector_not_found",
  connectorReadOnly: "home_widget.connector_read_only",
  connectorNoReadTools: "home_widget.connector_no_read_tools",
  connectorDisconnected: "home_widget.connector_disconnected",
  connectorError: "home_widget.connector_error",
} as const;

export const HOME_WIDGET_LOG = {
  stateOpDedup: "home_widget.state_op_dedup",
  stateSync: "home_widget.state_sync",
  validationError: "home_widget.validation_error",
  limitHit: "home_widget.limit_hit",
  actionRefused: "home_widget.action_refused",
  widgetDeleted: "home_widget.widget_deleted",
  offlineCacheRead: "home_widget.offline_cache_read",
} as const;

export interface HomeWidgetLogEvent {
  event: string;
  requestId?: string;
  widgetId?: string;
  orgId?: string;
  installId?: string;
  errorCode?: string;
  latencyMs?: number;
  [key: string]: unknown;
}

export type HomeWidgetLogger = (event: HomeWidgetLogEvent) => void;

export interface HomeWidgetDeps {
  db: Database;
  pubsub?: PubSub;
  now?: () => Date;
  log?: HomeWidgetLogger;
  /** Real connector resolution and read-only runs, wired from the server's Tool Gateway sources. */
  connectors?: HomeWidgetConnectorRuntime;
}

export interface HomeWidgetConnectorInput {
  id?: string;
  app?: string;
  label?: string;
  name?: string;
  scope?: string;
  tool?: string;
}

export interface HomeWidgetInput {
  template?: string;
  title?: string;
  icon?: string;
  spec?: unknown;
  density?: "visual" | "detailed";
  prompt?: string;
  schedule?: string;
  note?: string;
  platform?: HomeWidgetPlatform;
  /** True only for sample widgets from the template gallery; chat/tool creations are real widgets. */
  example?: boolean;
  agentId?: string | null;
  runId?: string | null;
  /** A real connected app + scope for this widget (1 app per widget; read-only in v1). */
  connector?: HomeWidgetConnectorInput | null;
}

export interface HomeWidgetSpecInput {
  spec: unknown;
  density?: "visual" | "detailed";
  prompt?: string;
  schedule?: string;
  note?: string;
  title?: string;
  icon?: string;
  /** A real connected app + scope for this widget (1 app per widget; read-only in v1). */
  connector?: HomeWidgetConnectorInput | null;
}

export interface HomeWidgetHistoryItem {
  rev: number;
  at: string;
  note: string;
  createdAt: string;
}

export interface HomeWidgetInstallView {
  id: string;
  deviceId: string;
  platform: string;
  appVersion: string | null;
  osVersion: string | null;
  sizePref: string | null;
  themePref: string | null;
  tokenHint: string;
  permissionRev: number;
  lastSeenAt: string | null;
  lastSnapshotAt: string | null;
  removedAt: string | null;
  revokedAt: string | null;
  pausedAt: string | null;
  active: boolean;
  createdAt: string;
}

export interface HomeWidgetRoutineView {
  schedule: HomeWidgetSchedule;
  nextRunAt: string | null;
  pausedReason: string | null;
  lastRunAt: string | null;
  lastStatus: string | null;
  lastFailureCode: string | null;
}

export interface HomeWidgetPendingView {
  spec: HomeWidgetSpec;
  manifest: HomeWidgetManifest;
  prompt: string;
  note: string;
}

export interface HomeWidgetAnswerView {
  text: string;
  at: string;
  expiresAt: string;
}

export interface HomeWidgetView {
  id: string;
  orgId: string;
  ownerUserId: string;
  title: string;
  name: string;
  icon: string;
  prompt: string;
  spec: HomeWidgetSpec;
  specRev: number;
  rev: number;
  manifest: HomeWidgetManifest;
  data: Record<string, unknown>;
  summary: string;
  sources: string[];
  status: string;
  failureCode: string | null;
  failureDetail: string | null;
  schedule: HomeWidgetSchedule;
  permission: string;
  permissionRev: number;
  permissionRequired: boolean;
  permissionHash: string | null;
  pending: HomeWidgetPendingView | null;
  /** Real connector state when this widget uses a connected app (connected / disconnected). */
  connectorState?: HomeWidgetConnectorState | null;
  example: boolean;
  state: Record<string, unknown>;
  stateRev: number;
  questionCount: number;
  questionLimit: number;
  answer: HomeWidgetAnswerView | null;
  history: HomeWidgetHistoryItem[];
  installations: HomeWidgetInstallView[];
  routine: HomeWidgetRoutineView | null;
  createdAt: string;
  updatedAt: string;
}

export interface HomeWidgetSnapshot {
  id: string;
  title: string;
  specRev: number;
  manifestRev: number;
  permissionRev: number;
  status: string;
  failureCode?: string | null;
  failureDetail?: string | null;
  titleText: string;
  spec: HomeWidgetSpec;
  data: Record<string, unknown>;
  stateSchema: HomeWidgetSpec["stateSchema"];
  state: Record<string, unknown>;
  stateRev: number;
  summary: string;
  updatedAt: string;
  refreshAfter: string;
  answer: { text: string; at: string; expiresAt: string } | null;
  theme: "dark" | "light";
  permission: string;
  permissionRequired: boolean;
  locked: boolean;
  /** Real connector state when this widget uses a connected app. */
  connectorState?: HomeWidgetConnectorState | null;
  /** A widened revision waiting for permission (just what the card needs). */
  pending?: { title: string; connector?: HomeWidgetConnector | null } | null;
  /** Questions asked today in this scope (runtime snapshot). */
  questionCount?: number;
  questionLimit?: number;
}
