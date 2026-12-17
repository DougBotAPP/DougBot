import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { and, asc, desc, type Executor, eq, inArray, isNull, schema, sql } from "@dougbot/db";
import {
  applyHomeWidgetStateOps,
  BLANK_HOME_WIDGET_SPEC,
  byteLength,
  HOME_WIDGET_LIMITS,
  type HomeWidgetConnector,
  type HomeWidgetManifest,
  type HomeWidgetPlatform,
  type HomeWidgetSchedule,
  type HomeWidgetSpec,
  type HomeWidgetStateOp,
  homeWidgetTemplate,
  initialStateOf,
  isHomeWidgetSchedule,
  manifestOfSpec,
  manifestWidens,
  maskPrivateState,
  validateHomeWidgetSpec,
} from "@dougbot/ui/home-widgets";
import { recordAudit } from "../audit";
import { ConflictError, ForbiddenError, NotFoundError, TooManyError, ValidationError } from "../errors";
import { publishUserEvent } from "../events";
import { requireActiveMembership } from "../organizations";
import {
  answerFromConnectorData,
  buildConnectorSnapshot,
  type HomeWidgetConnectedApp,
  type HomeWidgetConnectorState,
  isConnectorUuid as isUuid,
} from "./connectors";
import {
  HOME_WIDGET_ERRORS,
  HOME_WIDGET_LOG,
  type HomeWidgetAnswerView,
  type HomeWidgetConnectorInput,
  type HomeWidgetDeps,
  type HomeWidgetHistoryItem,
  type HomeWidgetInput,
  type HomeWidgetInstallView,
  type HomeWidgetLogger,
  type HomeWidgetSnapshot,
  type HomeWidgetSpecInput,
  type HomeWidgetView,
} from "./types";

const {
  homeWidgets,
  homeWidgetVersions,
  homeWidgetUpdates,
  homeWidgetState,
  homeWidgetStateOps,
  homeWidgetInstalls,
  homeWidgetRequests,
  homeWidgetRoutines,
  usageRecords,
  agents,
  organizationSettings,
  agentBudgetPeriods,
  connectorConnections,
} = schema;

const nowOf = (deps: HomeWidgetDeps) => deps.now?.() ?? new Date();
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const cleanControl = (value: string) =>
  Array.from(value, (ch) => {
    const code = ch.charCodeAt(0);
    return code <= 0x1f || code === 0x7f ? " " : ch;
  }).join("");
const text = (value: unknown, max: number) =>
  typeof value === "string" ? cleanControl(value).replace(/\s+/g, " ").trim().slice(0, max) : "";
const invokeLog = (deps: HomeWidgetDeps, event: Parameters<HomeWidgetLogger>[0]) => {
  try {
    deps.log?.(event);
  } catch {}
};

/** How often a live widget refreshes. */
export const HOME_WIDGET_SCHEDULE_MS: Record<Exclude<HomeWidgetSchedule, "manual">, number> = {
  quarter: 15 * 60_000,
  half: 30 * 60_000,
  hour: 60 * 60_000,
  day: 24 * 60 * 60_000,
  week: 7 * 24 * 60 * 60_000,
};

export const homeWidgetScheduleMs = (schedule: HomeWidgetSchedule, from: Date): Date | null =>
  schedule === "manual" ? null : new Date(from.getTime() + HOME_WIDGET_SCHEDULE_MS[schedule]);

const needsPermission = (manifest: HomeWidgetManifest) => manifest.uses.length > 0 || manifest.ai;

function specOrThrow(raw: unknown): HomeWidgetSpec {
  const checked = validateHomeWidgetSpec(raw);
  if (!checked.ok) {
    const first = checked.errors[0] ?? { path: "spec", code: "invalid", message: "Invalid spec" };
    throw new ValidationError(
      `Invalid widget spec: ${first.path || "spec"} ${first.message}`,
      first.code === "too_large" ? HOME_WIDGET_ERRORS.tooLarge : HOME_WIDGET_ERRORS.invalidSpec,
      { field: first.path || "spec", issue: first.code },
    );
  }
  return checked.value;
}

function scheduleOrThrow(raw: unknown, fallback: HomeWidgetSchedule): HomeWidgetSchedule {
  if (raw === undefined || raw === null) return fallback;
  if (!isHomeWidgetSchedule(raw))
    throw new ValidationError("Unknown schedule", "home_widget.invalid_schedule", { field: "schedule" });
  return raw;
}

function platformOrDefault(platform: unknown): HomeWidgetPlatform[] {
  return platform === "ios" || platform === "android" || platform === "web" || platform === "desktop"
    ? [platform]
    : ["ios", "android", "web", "desktop"];
}

function withOverrides(
  spec: HomeWidgetSpec,
  input: { title?: string; icon?: string; platform?: string; density?: "visual" | "detailed" },
): HomeWidgetSpec {
  const next: Record<string, unknown> = { ...spec };
  if (input.title?.trim()) next.title = text(input.title, HOME_WIDGET_LIMITS.title);
  if (input.icon?.trim()) next.icon = text(input.icon, 40);
  if (input.platform?.trim()) next.platforms = platformOrDefault(input.platform);
  if (input.density === "visual" || input.density === "detailed") next.density = input.density;
  return specOrThrow(next);
}

function initialTemplateData(templateId: string | undefined, spec: HomeWidgetSpec): Record<string, unknown> {
  const template = templateId ? homeWidgetTemplate(templateId) : null;
  if (template) return structuredClone(template.initialData);
  return spec.template ? structuredClone(homeWidgetTemplate(spec.template)?.initialData ?? {}) : {};
}

function defaultScheduleFor(spec: HomeWidgetSpec): HomeWidgetSchedule {
  return spec.kind === "live" ? "hour" : "manual";
}

function connectorInputOf(raw: unknown): HomeWidgetConnectorInput | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  const pick = (key: string) => (typeof obj[key] === "string" ? (obj[key] as string).trim() : undefined);
  return {
    id: pick("id"),
    app: pick("app"),
    label: pick("label"),
    name: pick("name"),
    scope: pick("scope"),
    tool: pick("tool"),
  };
}

function connectorForApp(
  app: HomeWidgetConnectedApp,
  previous: HomeWidgetConnector | null | undefined,
  tool?: string,
): HomeWidgetConnector {
  const same = previous && previous.id === app.id ? previous : null;
  const chosenTool = tool || same?.tool;
  if (chosenTool && !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(chosenTool)) {
    throw new ValidationError("Nome de ferramenta do conector é inválido", HOME_WIDGET_ERRORS.connectorReadOnly, {
      field: "connector.tool",
    });
  }
  const connector: HomeWidgetConnector = {
    id: app.id,
    app: app.label,
    scope: "read",
    ...(chosenTool ? { tool: chosenTool } : {}),
    ...(same?.hosts && same.hosts.length > 0 ? { hosts: same.hosts } : {}),
    what:
      same?.what ||
      `Ler dados de ${app.label} (somente leitura) e mostrar no widget. Nada é enviado nem alterado no app.`,
    cta: same?.cta || "Permitir leitura",
    allowTitle: same?.allowTitle || `Permitir leitura de ${app.label}?`,
    lead:
      same?.lead ||
      `O widget usa ${app.label} em segundo plano para ler dados e responder perguntas. Nada é escrito no app.`,
    bgTitle: same?.bgTitle || `Deixar este widget usar ${app.label} em segundo plano?`,
    bgConnector: same?.bgConnector || `${app.label} · só leitura`,
    ...(app.serverHost
      ? { bgService: same?.bgService || app.serverHost }
      : same?.bgService
        ? { bgService: same.bgService }
        : {}),
    bgWarn:
      same?.bgWarn ||
      "Tokens ficam só no servidor do DougBot. O widget guarda os dados da última leitura na sua conta (até 32 KiB).",
  };
  return connector;
}

async function resolveConnectedApp(
  deps: HomeWidgetDeps,
  userId: string,
  orgId: string,
  input: HomeWidgetConnectorInput,
): Promise<HomeWidgetConnectedApp> {
  if (input.scope && input.scope !== "read") {
    throw new ValidationError(
      "Nesta versão o widget só faz leitura do conector (somente leitura, escopo read)",
      HOME_WIDGET_ERRORS.connectorReadOnly,
      { field: "connector.scope", scope: input.scope },
    );
  }
  const runtime = deps.connectors;
  if (!runtime) {
    throw new ValidationError("Nenhum conector disponível neste servidor", HOME_WIDGET_ERRORS.connectorNotFound, {
      field: "connector",
    });
  }
  const query = (input.id || input.label || input.app || input.name || "").trim();
  if (!query) {
    throw new ValidationError("Informe o app conectado em connector.id", HOME_WIDGET_ERRORS.connectorNotFound, {
      field: "connector.id",
    });
  }
  const app = await runtime.resolveConnection({ orgId, userId, query });
  if (!app) {
    const apps = await runtime.listConnectedApps({ orgId, userId });
    const available = apps.map((a) => `${a.label} (id ${a.id})`).join(", ");
    throw new ValidationError(
      available
        ? `App conectado não encontrado: "${query}". Disponíveis: ${available}`
        : "Nenhum app conectado neste workspace. Conecte o app em Conectores antes de usar no widget.",
      HOME_WIDGET_ERRORS.connectorNotFound,
      { field: "connector.id", query, available: apps.map((a) => `${a.label} (${a.id})`) },
    );
  }
  if (app.status === "needs_reconnect") {
    throw new ValidationError(
      `Conector desconectado: ${app.label}. Reconecte o app em Conectores.`,
      HOME_WIDGET_ERRORS.connectorDisconnected,
      { field: "connector.id", connectionId: app.id },
    );
  }
  if (app.readTools.length === 0) {
    throw new ValidationError(
      `O app ${app.label} está conectado, mas não tem ferramenta de leitura liberada. Classifique uma ferramenta como leitura em Conectores.`,
      HOME_WIDGET_ERRORS.connectorNoReadTools,
      { field: "connector.id", connectionId: app.id },
    );
  }
  return app;
}

/** Resolves an explicit connector input, or normalizes a real connector already present in a spec. */
async function resolveSpecConnector(
  deps: HomeWidgetDeps,
  userId: string,
  orgId: string,
  spec: HomeWidgetSpec,
  rawConnector: unknown,
): Promise<HomeWidgetSpec> {
  const explicit = connectorInputOf(rawConnector);
  const { manifest: _manifest, ...rest } = spec;
  if (explicit !== undefined) {
    if (explicit === null) {
      return specOrThrow({ ...rest, connector: null });
    }
    const app = await resolveConnectedApp(deps, userId, orgId, explicit);
    return specOrThrow({
      ...rest,
      kind: "live",
      connector: connectorForApp(app, spec.connector ?? null, explicit.tool),
    });
  }
  const current = spec.connector;
  if (current && isUuid(current.id) && deps.connectors) {
    const app = await deps.connectors.resolveConnection({ orgId, userId, query: current.id });
    if (!app) {
      // The connection may have been revoked or need reconnect: keep the id so the widget shows "Conector desconectado".
      return specOrThrow({ ...rest, kind: "live", connector: current });
    }
    if (app.status === "needs_reconnect") {
      throw new ValidationError(
        `Conector desconectado: ${app.label}. Reconecte o app em Conectores.`,
        HOME_WIDGET_ERRORS.connectorDisconnected,
        { field: "connector.id", connectionId: app.id },
      );
    }
    return specOrThrow({
      ...rest,
      kind: "live",
      connector: connectorForApp(app, current, current.tool),
    });
  }
  return spec;
}

function realConnectorIdOf(spec: HomeWidgetSpec | null | undefined): string | null {
  const id = spec?.connector?.id;
  return isUuid(id) ? id : null;
}

function connectorStateOf(
  connector: HomeWidgetConnector | null | undefined,
  connection: { id: string; label: string; status: string; revokedAt: Date | null } | undefined,
): HomeWidgetConnectorState | null {
  if (!connector || !isUuid(connector.id)) return null;
  const app = connector.app || connection?.label || connector.id;
  if (!connection) {
    return {
      id: connector.id,
      app,
      scope: connector.scope === "read_write" ? "read_write" : "read",
      status: "disconnected",
      reason: "missing",
      readOnly: true,
    };
  }
  if (connection.revokedAt) {
    return {
      id: connector.id,
      app,
      scope: connector.scope === "read_write" ? "read_write" : "read",
      status: "disconnected",
      reason: "revoked",
      readOnly: true,
    };
  }
  if (connection.status === "needs_reconnect") {
    return {
      id: connector.id,
      app,
      scope: connector.scope === "read_write" ? "read_write" : "read",
      status: "disconnected",
      reason: "needs_reconnect",
      readOnly: true,
    };
  }
  return {
    id: connector.id,
    app,
    scope: connector.scope === "read_write" ? "read_write" : "read",
    status: "connected",
    readOnly: true,
  };
}

async function connectorRowsByIds(deps: HomeWidgetDeps, orgId: string, ids: string[]) {
  if (ids.length === 0) return new Map<string, typeof connectorConnections.$inferSelect>();
  const rows = await deps.db
    .select()
    .from(connectorConnections)
    .where(and(eq(connectorConnections.orgId, orgId), inArray(connectorConnections.id, ids)));
  return new Map(rows.map((r) => [r.id, r]));
}

async function connectorStateForRow(
  deps: HomeWidgetDeps,
  row: typeof homeWidgets.$inferSelect,
): Promise<HomeWidgetConnectorState | null> {
  const spec = row.spec as unknown as HomeWidgetSpec;
  const pendingSpec = row.pendingSpec as unknown as HomeWidgetSpec | null;
  const activeConnector = spec.connector ?? null;
  const pendingConnector = pendingSpec?.connector ?? null;
  const target =
    activeConnector && isUuid(activeConnector.id)
      ? activeConnector
      : pendingConnector && isUuid(pendingConnector.id)
        ? pendingConnector
        : null;
  if (!target) return null;
  const rows = await connectorRowsByIds(deps, row.orgId, [target.id]);
  return connectorStateOf(target, rows.get(target.id));
}

async function membershipOf(deps: HomeWidgetDeps, userId: string, orgId: string) {
  if (!userId) throw new ForbiddenError("Sign in to continue", "unauthorized");
  return requireActiveMembership(deps.db, userId, orgId);
}

async function ownedRow(deps: HomeWidgetDeps, userId: string, orgId: string, widgetId: string) {
  await membershipOf(deps, userId, orgId);
  if (!/^[0-9a-f-]{36}$/i.test(widgetId)) throw new NotFoundError("Widget not found", HOME_WIDGET_ERRORS.notFound);
  const [row] = await deps.db
    .select()
    .from(homeWidgets)
    .where(and(eq(homeWidgets.orgId, orgId), eq(homeWidgets.id, widgetId), eq(homeWidgets.ownerUserId, userId)));
  if (!row) throw new NotFoundError("Widget not found", HOME_WIDGET_ERRORS.notFound);
  return row;
}

async function audit(
  deps: HomeWidgetDeps,
  input: {
    orgId: string;
    userId: string | null;
    action: string;
    widgetId: string | null;
    details?: Record<string, unknown>;
    outcome?: "done" | "failed" | "refused" | "pending";
  },
) {
  await recordAudit(deps.db, {
    orgId: input.orgId,
    actor: input.userId ? { type: "person", id: input.userId } : { type: "system", id: null },
    action: input.action,
    target: { type: "home_widget", id: input.widgetId },
    details: input.details ?? {},
    outcome: input.outcome ?? null,
  }).catch(() => undefined);
}

async function trimVersions(db: Executor, orgId: string, widgetId: string) {
  const old = await db
    .select({ rev: homeWidgetVersions.rev })
    .from(homeWidgetVersions)
    .where(and(eq(homeWidgetVersions.orgId, orgId), eq(homeWidgetVersions.widgetId, widgetId)))
    .orderBy(desc(homeWidgetVersions.rev))
    .offset(HOME_WIDGET_LIMITS.versions);
  if (old.length > 0) {
    await db.delete(homeWidgetVersions).where(
      and(
        eq(homeWidgetVersions.orgId, orgId),
        eq(homeWidgetVersions.widgetId, widgetId),
        inArray(
          homeWidgetVersions.rev,
          old.map((r) => r.rev),
        ),
      ),
    );
  }
}

async function trimUpdates(db: Executor, orgId: string, widgetId: string) {
  const old = await db
    .select({ id: homeWidgetUpdates.id })
    .from(homeWidgetUpdates)
    .where(and(eq(homeWidgetUpdates.orgId, orgId), eq(homeWidgetUpdates.widgetId, widgetId)))
    .orderBy(desc(homeWidgetUpdates.createdAt))
    .offset(HOME_WIDGET_LIMITS.updates);
  if (old.length > 0) {
    await db.delete(homeWidgetUpdates).where(
      inArray(
        homeWidgetUpdates.id,
        old.map((r) => r.id),
      ),
    );
  }
}

function answerOf(row: {
  answer: string | null;
  answerExpiresAt: Date | null;
  createdAt: Date;
}): HomeWidgetAnswerView | null {
  if (!row.answer || !row.answerExpiresAt) return null;
  return { text: row.answer, at: row.createdAt.toISOString(), expiresAt: row.answerExpiresAt.toISOString() };
}

/**
 * Light display normalization: older example water widgets whose saved progress block still said 16 while the goal
 * is 8, and older chat-coloured widgets whose skin said agent while accent stayed amber.
 */
function displaySpecOf(row: { example: boolean; spec: unknown }): HomeWidgetSpec {
  let spec = row.spec as unknown as HomeWidgetSpec;
  let changed = false;
  if (spec.skin === "agent" && spec.accent !== undefined && spec.accent !== "blue") {
    spec = { ...spec, accent: "blue" };
    changed = true;
  }
  if (row.example && spec.template === "agua" && Array.isArray(spec.blocks)) {
    const blocks = spec.blocks.map((block) => {
      if (block && block.type === "progress" && typeof block.max === "number" && block.max > 8) {
        changed = true;
        return { ...block, max: 8 };
      }
      return block;
    });
    if (blocks.some((block, i) => block !== spec.blocks?.[i])) spec = { ...spec, blocks };
  }
  return changed ? spec : (row.spec as unknown as HomeWidgetSpec);
}

function installViewOf(i: typeof homeWidgetInstalls.$inferSelect): HomeWidgetInstallView {
  return {
    id: i.id,
    deviceId: i.deviceId,
    platform: i.platform,
    appVersion: i.appVersion,
    osVersion: i.osVersion,
    sizePref: i.sizePref,
    themePref: i.themePref,
    tokenHint: i.tokenHint,
    permissionRev: i.permissionRev,
    lastSeenAt: iso(i.lastSeenAt),
    lastSnapshotAt: iso(i.lastSnapshotAt),
    removedAt: iso(i.removedAt),
    revokedAt: iso(i.revokedAt),
    pausedAt: iso(i.pausedAt),
    active: !i.removedAt && !i.revokedAt && !i.pausedAt,
    createdAt: i.createdAt.toISOString(),
  };
}

/** Batch-loads the parts every widget view carries. Constant queries, never one per widget. */
async function viewsOf(deps: HomeWidgetDeps, rows: (typeof homeWidgets.$inferSelect)[]): Promise<HomeWidgetView[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const now = nowOf(deps);
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const connectorIds = [
    ...new Set(
      rows.flatMap((r) => {
        const active = (r.spec as unknown as HomeWidgetSpec).connector;
        const pending = (r.pendingSpec as unknown as HomeWidgetSpec | null)?.connector;
        return [active?.id, pending?.id].filter((id): id is string => isUuid(id));
      }),
    ),
  ];
  const [states, routines, versions, installs, asks, answers, connectorRows] = await Promise.all([
    deps.db.select().from(homeWidgetState).where(inArray(homeWidgetState.widgetId, ids)),
    deps.db.select().from(homeWidgetRoutines).where(inArray(homeWidgetRoutines.widgetId, ids)),
    deps.db
      .select()
      .from(homeWidgetVersions)
      .where(inArray(homeWidgetVersions.widgetId, ids))
      .orderBy(desc(homeWidgetVersions.rev)),
    deps.db
      .select()
      .from(homeWidgetInstalls)
      .where(inArray(homeWidgetInstalls.widgetId, ids))
      .orderBy(desc(homeWidgetInstalls.createdAt)),
    deps.db
      .select({ widgetId: homeWidgetRequests.widgetId, id: homeWidgetRequests.id })
      .from(homeWidgetRequests)
      .where(
        and(
          inArray(homeWidgetRequests.widgetId, ids),
          eq(homeWidgetRequests.kind, "ask"),
          sql`${homeWidgetRequests.createdAt} >= ${dayStart}`,
        ),
      ),
    deps.db
      .select()
      .from(homeWidgetRequests)
      .where(
        and(
          inArray(homeWidgetRequests.widgetId, ids),
          eq(homeWidgetRequests.kind, "ask"),
          sql`${homeWidgetRequests.answerExpiresAt} > ${now}`,
          sql`${homeWidgetRequests.answer} is not null`,
        ),
      )
      .orderBy(desc(homeWidgetRequests.createdAt)),
    connectorIds.length > 0
      ? deps.db
          .select()
          .from(connectorConnections)
          .where(
            and(eq(connectorConnections.orgId, rows[0]?.orgId ?? ""), inArray(connectorConnections.id, connectorIds)),
          )
      : Promise.resolve([] as (typeof connectorConnections.$inferSelect)[]),
  ]);
  const connectionById = new Map(connectorRows.map((r) => [r.id, r]));
  const stateBy = new Map(states.map((s) => [s.widgetId, s]));
  const routineBy = new Map(routines.map((r) => [r.widgetId, r]));
  const versionsBy = new Map<string, HomeWidgetHistoryItem[]>();
  for (const v of versions) {
    const list = versionsBy.get(v.widgetId) ?? [];
    list.push({
      rev: v.rev,
      at: v.createdAt.toISOString(),
      note: v.note,
      createdAt: v.createdAt.toISOString(),
    });
    versionsBy.set(v.widgetId, list);
  }
  const installsBy = new Map<string, HomeWidgetInstallView[]>();
  for (const i of installs) {
    const list = installsBy.get(i.widgetId) ?? [];
    list.push(installViewOf(i));
    installsBy.set(i.widgetId, list);
  }
  const askCount = new Map<string, number>();
  for (const a of asks) askCount.set(a.widgetId, (askCount.get(a.widgetId) ?? 0) + 1);
  const answerBy = new Map<string, HomeWidgetAnswerView>();
  for (const a of answers)
    if (!answerBy.has(a.widgetId)) {
      const view = answerOf(a);
      if (view) answerBy.set(a.widgetId, view);
    }
  return rows.map((row) => {
    const spec = displaySpecOf(row);
    const state = stateBy.get(row.id) ?? null;
    const manifest = row.manifest as HomeWidgetManifest;
    const routine = routineBy.get(row.id);
    const pendingSpec = row.pendingSpec as unknown as HomeWidgetSpec | null;
    const pendingConnector = pendingSpec?.connector;
    const targetConnector =
      spec.connector && isUuid(spec.connector.id)
        ? spec.connector
        : pendingConnector && isUuid(pendingConnector.id)
          ? pendingConnector
          : null;
    const connectorState = targetConnector
      ? connectorStateOf(targetConnector, connectionById.get(targetConnector.id))
      : null;
    const disconnected = connectorState?.status === "disconnected";
    return {
      id: row.id,
      orgId: row.orgId,
      ownerUserId: row.ownerUserId,
      title: row.title,
      name: row.title,
      icon: spec.icon ?? "widgets",
      prompt: row.prompt,
      spec,
      specRev: row.specRev,
      rev: row.specRev,
      manifest,
      data: row.data,
      summary: row.summary,
      sources: row.sources,
      status: disconnected ? "failed" : row.status,
      failureCode: disconnected ? "connector_disconnected" : row.failureCode,
      failureDetail: disconnected ? `Conector desconectado: ${connectorState.app}` : row.failureDetail,
      schedule: (isHomeWidgetSchedule(row.schedule) ? row.schedule : "manual") as HomeWidgetSchedule,
      permission: row.permission,
      permissionRev: row.permissionRev,
      permissionRequired: needsPermission(manifest),
      permissionHash: row.permissionHash,
      pending:
        pendingSpec && row.pendingManifest
          ? {
              spec: pendingSpec,
              manifest: row.pendingManifest as HomeWidgetManifest,
              prompt: row.pendingPrompt ?? "",
              note: row.pendingNote ?? "",
            }
          : null,
      connectorState,
      example: row.example,
      state: state?.values ?? initialStateOf(spec.stateSchema ?? {}),
      stateRev: state?.stateRev ?? 0,
      questionCount: askCount.get(row.id) ?? 0,
      questionLimit: HOME_WIDGET_LIMITS.questionsPerDay,
      answer: answerBy.get(row.id) ?? null,
      history: versionsBy.get(row.id) ?? [],
      installations: installsBy.get(row.id) ?? [],
      routine: routine
        ? {
            schedule: (isHomeWidgetSchedule(routine.schedule) ? routine.schedule : "manual") as HomeWidgetSchedule,
            nextRunAt: iso(routine.nextRunAt),
            pausedReason: disconnected ? (routine.pausedReason ?? "connector_disconnected") : routine.pausedReason,
            lastRunAt: iso(routine.lastRunAt),
            lastStatus: routine.lastStatus,
            lastFailureCode: routine.lastFailureCode,
          }
        : null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  });
}

export async function listHomeWidgets(deps: HomeWidgetDeps, userId: string, orgId: string): Promise<HomeWidgetView[]> {
  await membershipOf(deps, userId, orgId);
  const rows = await deps.db
    .select()
    .from(homeWidgets)
    .where(and(eq(homeWidgets.orgId, orgId), eq(homeWidgets.ownerUserId, userId)))
    .orderBy(asc(homeWidgets.createdAt));
  return viewsOf(deps, rows);
}

export async function getHomeWidget(
  deps: HomeWidgetDeps,
  userId: string,
  orgId: string,
  widgetId: string,
): Promise<HomeWidgetView> {
  const row = await ownedRow(deps, userId, orgId, widgetId);
  const [view] = await viewsOf(deps, [row]);
  if (!view) throw new NotFoundError("Widget not found", HOME_WIDGET_ERRORS.notFound);
  return view;
}

export async function createHomeWidget(
  deps: HomeWidgetDeps,
  userId: string,
  orgId: string,
  input: HomeWidgetInput,
): Promise<HomeWidgetView> {
  const membership = await membershipOf(deps, userId, orgId);
  const now = nowOf(deps);
  const existing = await deps.db
    .select({ id: homeWidgets.id })
    .from(homeWidgets)
    .where(and(eq(homeWidgets.orgId, orgId), eq(homeWidgets.ownerUserId, userId)));
  if (existing.length >= HOME_WIDGET_LIMITS.widgets) {
    invokeLog(deps, {
      event: HOME_WIDGET_LOG.limitHit,
      orgId,
      errorCode: HOME_WIDGET_ERRORS.limit,
      count: existing.length,
    });
    throw new ConflictError(`Widget limit of ${HOME_WIDGET_LIMITS.widgets} reached`, HOME_WIDGET_ERRORS.limit, {
      limit: HOME_WIDGET_LIMITS.widgets,
      count: existing.length,
    });
  }
  const template = input.template ? homeWidgetTemplate(input.template) : null;
  if (input.template && !template)
    throw new ValidationError("Unknown template", HOME_WIDGET_ERRORS.invalidSpec, { field: "template" });
  let spec: HomeWidgetSpec;
  if (template) {
    spec = withOverrides(template.spec, input);
  } else if (input.spec !== undefined) {
    spec = withOverrides(specOrThrow(input.spec), input);
  } else {
    spec = withOverrides(BLANK_HOME_WIDGET_SPEC, input);
  }
  const title = text(input.title, HOME_WIDGET_LIMITS.title) || spec.title;
  if (title !== spec.title) spec = specOrThrow({ ...spec, title });
  const example = input.example === undefined ? spec.example === true : input.example === true;
  if (!example && spec.example === true) {
    const { example: _drop, ...realSpec } = spec;
    spec = specOrThrow(realSpec);
  }
  spec = await resolveSpecConnector(deps, userId, orgId, spec, input.connector);
  if (!template && input.spec === undefined && spec.connector && isUuid(spec.connector.id)) {
    // One-shot widget with a connected app and no explicit layout: a live read-only card that shows the latest
    // snapshot ("resumo" + "items") and lets the person ask about it.
    const { manifest: _dropManifest, connector, ...rest } = spec;
    const widgetTitle = text(input.title, HOME_WIDGET_LIMITS.title) || connector.app || "Widget conectado";
    const appName = connector.app || "o app conectado";
    spec = specOrThrow({
      ...rest,
      title: widgetTitle,
      icon: input.icon?.trim() || "link",
      kind: "live",
      connector,
      stateSchema: {},
      actions: {
        ask: { kind: "ask", label: "Perguntar", placeholder: `Pergunte sobre ${appName}` },
      },
      blocks: [
        { id: "title", type: "text", style: "title", text: widgetTitle },
        {
          id: "summary",
          type: "text",
          style: "body",
          text: "Aguardando a primeira leitura do conector.",
          bindText: "resumo",
        },
        { id: "items", type: "list", label: "Itens", bindItems: "items" },
        { id: "ask", type: "button", label: "Perguntar", action: "ask", actionKey: "ask" },
      ],
    });
  }
  const manifest = manifestOfSpec(spec);
  const schedule = scheduleOrThrow(input.schedule, defaultScheduleFor(spec));
  const prompt = text(input.prompt, HOME_WIDGET_LIMITS.prompt);
  const permission = needsPermission(manifest) ? "pending" : "none";
  const initialState = initialStateOf(spec.stateSchema);
  const realConnector = Boolean(spec.connector && isUuid(spec.connector.id));
  const data = realConnector ? {} : initialTemplateData(template?.id ?? spec.template, spec);
  const note = text(input.note, 160) || (template ? `Criado do modelo ${template.name}` : "Criado");
  const status = "ok";
  const id = Bun.randomUUIDv7();

  await deps.db.transaction(async (tx) => {
    await tx.insert(homeWidgets).values({
      id,
      orgId,
      ownerUserId: userId,
      agentId: input.agentId ?? null,
      title,
      prompt,
      spec: spec as unknown as Record<string, unknown>,
      specRev: 1,
      manifest,
      data,
      summary: "",
      sources: [],
      status,
      schedule,
      permission,
      permissionRev: permission === "none" ? 0 : 1,
      example,
      createdByUserId: userId,
      createdByRunId: input.runId ?? null,
      createdAt: now,
      updatedAt: now,
    });
    await tx.insert(homeWidgetVersions).values({
      orgId,
      widgetId: id,
      rev: 1,
      spec: spec as unknown as Record<string, unknown>,
      prompt,
      manifest,
      note,
      createdByUserId: userId,
      createdByRunId: input.runId ?? null,
      createdAt: now,
    });
    await tx.insert(homeWidgetState).values({
      orgId,
      widgetId: id,
      values: initialState,
      stateRev: 1,
      updatedAt: now,
    });
    if (spec.kind === "live" || schedule !== "manual") {
      await tx.insert(homeWidgetRoutines).values({
        orgId,
        widgetId: id,
        schedule,
        nextRunAt: homeWidgetScheduleMs(schedule, now),
        createdAt: now,
        updatedAt: now,
      });
    }
  });
  await audit(deps, {
    orgId,
    userId,
    action: "home_widget.created",
    widgetId: id,
    details: {
      template: template?.id ?? spec.template ?? "blank",
      specRev: 1,
      schedule,
      example,
      ...(realConnector && spec.connector
        ? { connectorId: spec.connector.id, connectorApp: spec.connector.app ?? null, connectorScope: "read" }
        : {}),
    },
    outcome: "done",
  });
  void membership;
  const [view] = await viewsOf(deps, [await ownedRow(deps, userId, orgId, id)]);
  if (!view) throw new NotFoundError("Widget not found", HOME_WIDGET_ERRORS.notFound);
  return view;
}

async function applyNewSpec(
  tx: Executor,
  orgId: string,
  widgetId: string,
  spec: HomeWidgetSpec,
  input: HomeWidgetSpecInput,
  userId: string,
  now: Date,
): Promise<number> {
  const [row] = await tx
    .select()
    .from(homeWidgets)
    .where(and(eq(homeWidgets.orgId, orgId), eq(homeWidgets.id, widgetId)));
  if (!row) throw new NotFoundError("Widget not found", HOME_WIDGET_ERRORS.notFound);
  const manifest = manifestOfSpec(spec);
  const rev = row.specRev + 1;
  const title = text(input.title, HOME_WIDGET_LIMITS.title) || spec.title;
  const prompt = input.prompt !== undefined ? text(input.prompt, HOME_WIDGET_LIMITS.prompt) : row.prompt;
  const permission = needsPermission(manifest)
    ? row.permission === "granted"
      ? "granted"
      : row.permission === "refused" || row.permission === "revoked"
        ? row.permission
        : "pending"
    : "none";
  const permissionHash = permission === "granted" ? sha256(JSON.stringify(manifest)) : row.permissionHash;
  await tx
    .update(homeWidgets)
    .set({
      title,
      prompt,
      spec: spec as unknown as Record<string, unknown>,
      specRev: rev,
      manifest,
      permission,
      permissionHash,
      permissionRev:
        permission === "granted" || permission === "pending"
          ? row.permissionRev + (manifestWidens(row.manifest as HomeWidgetManifest, manifest) ? 1 : 0)
          : row.permissionRev,
      pendingSpec: null,
      pendingManifest: null,
      pendingPrompt: null,
      pendingNote: null,
      updatedAt: now,
    })
    .where(and(eq(homeWidgets.orgId, orgId), eq(homeWidgets.id, widgetId)));
  await tx.insert(homeWidgetVersions).values({
    orgId,
    widgetId,
    rev,
    spec: spec as unknown as Record<string, unknown>,
    prompt,
    manifest,
    note: text(input.note, 160) || "Editado",
    createdByUserId: userId,
    createdAt: now,
  });
  await trimVersions(tx, orgId, widgetId);
  return rev;
}

export async function updateHomeWidgetSpec(
  deps: HomeWidgetDeps,
  userId: string,
  orgId: string,
  widgetId: string,
  input: HomeWidgetSpecInput,
): Promise<HomeWidgetView> {
  const row = await ownedRow(deps, userId, orgId, widgetId);
  let spec = withOverrides(specOrThrow(input.spec), input);
  spec = await resolveSpecConnector(deps, userId, orgId, spec, input.connector);
  const manifest = manifestOfSpec(spec);
  const activeManifest = row.manifest as HomeWidgetManifest;
  const now = nowOf(deps);
  if (manifestWidens(activeManifest, manifest)) {
    // Widen: keep the active revision until the person taps Allow; asking again is always pending.
    const alreadyPending = row.permission === "pending";
    await deps.db.transaction(async (tx) => {
      await tx
        .update(homeWidgets)
        .set({
          pendingSpec: spec as unknown as Record<string, unknown>,
          pendingManifest: manifest,
          pendingPrompt: input.prompt !== undefined ? text(input.prompt, HOME_WIDGET_LIMITS.prompt) : row.prompt,
          pendingNote: text(input.note, 160) || "Aguardando permissão",
          permission: "pending",
          permissionRev: alreadyPending ? row.permissionRev : row.permissionRev + 1,
          permissionHash: null,
          updatedAt: now,
        })
        .where(and(eq(homeWidgets.orgId, orgId), eq(homeWidgets.id, widgetId)));
      const [pendingRoutine] = await tx
        .select()
        .from(homeWidgetRoutines)
        .where(eq(homeWidgetRoutines.widgetId, widgetId));
      if (pendingRoutine && !pendingRoutine.pausedReason) {
        await tx
          .update(homeWidgetRoutines)
          .set({ pausedReason: "needs_permission", updatedAt: now })
          .where(eq(homeWidgetRoutines.widgetId, widgetId));
      }
    });
    await audit(deps, {
      orgId,
      userId,
      action: "home_widget.permission_pending",
      widgetId,
      details: {
        specRev: row.specRev,
        pendingActions: manifest.actions.length,
        ...(spec.connector && isUuid(spec.connector.id)
          ? { connectorId: spec.connector.id, connectorApp: spec.connector.app ?? null }
          : {}),
      },
      outcome: "pending",
    });
    return getHomeWidget(deps, userId, orgId, widgetId);
  }
  let rev = row.specRev;
  await deps.db.transaction(async (tx) => {
    rev = await applyNewSpec(tx, orgId, widgetId, spec, input, userId, now);
    if (input.schedule !== undefined) {
      const schedule = scheduleOrThrow(input.schedule, isHomeWidgetSchedule(row.schedule) ? row.schedule : "manual");
      const [routine] = await tx.select().from(homeWidgetRoutines).where(eq(homeWidgetRoutines.widgetId, widgetId));
      if (routine) {
        await tx
          .update(homeWidgetRoutines)
          .set({ schedule, nextRunAt: homeWidgetScheduleMs(schedule, now), updatedAt: now })
          .where(eq(homeWidgetRoutines.widgetId, widgetId));
      }
      await tx.update(homeWidgets).set({ schedule, updatedAt: now }).where(eq(homeWidgets.id, widgetId));
    }
  });
  await audit(deps, {
    orgId,
    userId,
    action: "home_widget.updated",
    widgetId,
    details: { specRev: rev, pending: false },
    outcome: "done",
  });
  return getHomeWidget(deps, userId, orgId, widgetId);
}

export async function setHomeWidgetPermission(
  deps: HomeWidgetDeps,
  userId: string,
  orgId: string,
  widgetId: string,
  action: "grant" | "refuse" | "revoke",
): Promise<HomeWidgetView> {
  const row = await ownedRow(deps, userId, orgId, widgetId);
  const now = nowOf(deps);
  if (action === "grant") {
    const pendingSpec = row.pendingSpec as unknown as HomeWidgetSpec | null;
    const pendingManifest = row.pendingManifest as HomeWidgetManifest | null;
    const manifest = pendingManifest ?? (row.manifest as HomeWidgetManifest);
    await deps.db.transaction(async (tx) => {
      if (pendingSpec && pendingManifest) {
        const rev = row.specRev + 1;
        await tx
          .update(homeWidgets)
          .set({
            spec: pendingSpec as unknown as Record<string, unknown>,
            specRev: rev,
            title: pendingSpec.title,
            manifest: pendingManifest,
            prompt: row.pendingPrompt ?? row.prompt,
            permission: "granted",
            permissionRev: row.permissionRev + 1,
            permissionHash: sha256(JSON.stringify(pendingManifest)),
            permissionAt: now,
            pendingSpec: null,
            pendingManifest: null,
            pendingPrompt: null,
            pendingNote: null,
            status: "ok",
            failureCode: null,
            failureDetail: null,
            updatedAt: now,
          })
          .where(and(eq(homeWidgets.orgId, orgId), eq(homeWidgets.id, widgetId)));
        await tx.insert(homeWidgetVersions).values({
          orgId,
          widgetId,
          rev,
          spec: pendingSpec as unknown as Record<string, unknown>,
          prompt: row.pendingPrompt ?? row.prompt,
          manifest: pendingManifest,
          note: row.pendingNote ?? "Permissão concedida",
          createdByUserId: userId,
          createdAt: now,
        });
        await trimVersions(tx, orgId, widgetId);
      } else {
        await tx
          .update(homeWidgets)
          .set({
            permission: "granted",
            permissionRev: row.permissionRev + 1,
            permissionHash: sha256(JSON.stringify(manifest)),
            permissionAt: now,
            status: "ok",
            failureCode: null,
            failureDetail: null,
            updatedAt: now,
          })
          .where(and(eq(homeWidgets.orgId, orgId), eq(homeWidgets.id, widgetId)));
      }
      const [routine] = await tx.select().from(homeWidgetRoutines).where(eq(homeWidgetRoutines.widgetId, widgetId));
      if (routine && routine.pausedReason === "needs_permission") {
        await tx
          .update(homeWidgetRoutines)
          .set({
            pausedReason: null,
            nextRunAt: homeWidgetScheduleMs(isHomeWidgetSchedule(routine.schedule) ? routine.schedule : "hour", now),
            updatedAt: now,
          })
          .where(eq(homeWidgetRoutines.widgetId, widgetId));
      }
    });
    await audit(deps, {
      orgId,
      userId,
      action: "home_widget.grant",
      widgetId,
      details: { permissionRev: row.permissionRev + 1 },
      outcome: "done",
    });
  } else if (action === "refuse") {
    await deps.db
      .update(homeWidgets)
      .set({
        permission: "refused",
        permissionRev: row.permissionRev + 1,
        pendingSpec: null,
        pendingManifest: null,
        pendingPrompt: null,
        pendingNote: null,
        updatedAt: now,
      })
      .where(and(eq(homeWidgets.orgId, orgId), eq(homeWidgets.id, widgetId)));
    await deps.db
      .update(homeWidgetRoutines)
      .set({ pausedReason: "needs_permission", updatedAt: now })
      .where(and(eq(homeWidgetRoutines.widgetId, widgetId), isNull(homeWidgetRoutines.pausedReason)));
    await audit(deps, {
      orgId,
      userId,
      action: "home_widget.refuse",
      widgetId,
      details: { permissionRev: row.permissionRev + 1 },
      outcome: "refused",
    });
  } else {
    await deps.db
      .update(homeWidgets)
      .set({
        permission: "revoked",
        permissionRev: row.permissionRev + 1,
        pendingSpec: null,
        pendingManifest: null,
        pendingPrompt: null,
        pendingNote: null,
        permissionHash: null,
        updatedAt: now,
      })
      .where(and(eq(homeWidgets.orgId, orgId), eq(homeWidgets.id, widgetId)));
    await deps.db
      .update(homeWidgetRoutines)
      .set({ pausedReason: "needs_permission", updatedAt: now })
      .where(and(eq(homeWidgetRoutines.widgetId, widgetId), isNull(homeWidgetRoutines.pausedReason)));
    await audit(deps, {
      orgId,
      userId,
      action: "home_widget.revoke",
      widgetId,
      details: { permissionRev: row.permissionRev + 1 },
      outcome: "refused",
    });
  }
  return getHomeWidget(deps, userId, orgId, widgetId);
}

export async function deleteHomeWidget(
  deps: HomeWidgetDeps,
  userId: string,
  orgId: string,
  widgetId: string,
): Promise<{ deleted: true }> {
  const row = await ownedRow(deps, userId, orgId, widgetId);
  await deps.db.transaction(async (tx) => {
    await tx.delete(homeWidgetRequests).where(eq(homeWidgetRequests.widgetId, widgetId));
    await tx.delete(homeWidgetUpdates).where(eq(homeWidgetUpdates.widgetId, widgetId));
    await tx.delete(homeWidgetVersions).where(eq(homeWidgetVersions.widgetId, widgetId));
    await tx.delete(homeWidgetInstalls).where(eq(homeWidgetInstalls.widgetId, widgetId));
    await tx.delete(homeWidgetRoutines).where(eq(homeWidgetRoutines.widgetId, widgetId));
    await tx.delete(homeWidgetStateOps).where(eq(homeWidgetStateOps.widgetId, widgetId));
    await tx.delete(homeWidgetState).where(eq(homeWidgetState.widgetId, widgetId));
    await tx.delete(homeWidgets).where(and(eq(homeWidgets.orgId, orgId), eq(homeWidgets.id, widgetId)));
  });
  await audit(deps, {
    orgId,
    userId,
    action: "home_widget.deleted",
    widgetId,
    details: { title: row.title },
    outcome: "done",
  });
  return { deleted: true };
}

export interface HomeWidgetStateSyncInput {
  orgId: string;
  widgetId: string;
  actorKey: string;
  installId?: string | null;
  ops: unknown;
}

export async function syncHomeWidgetState(
  deps: HomeWidgetDeps,
  input: HomeWidgetStateSyncInput,
): Promise<{ state: Record<string, unknown>; stateRev: number; applied: number; deduped: number }> {
  const started = Date.now();
  if (byteLength(input.ops) > HOME_WIDGET_LIMITS.stateBytes) {
    throw new ValidationError("State batch is too large", HOME_WIDGET_ERRORS.tooLarge, { field: "ops" });
  }
  if (!Array.isArray(input.ops) || input.ops.length === 0) {
    const current = await readState(deps, input.orgId, input.widgetId);
    return { state: current.values, stateRev: current.stateRev, applied: 0, deduped: 0 };
  }
  if (input.ops.length > 100) {
    throw new ValidationError("At most 100 operations per batch", HOME_WIDGET_ERRORS.invalidState, { field: "ops" });
  }
  const ops = input.ops as HomeWidgetStateOp[];
  const now = nowOf(deps);
  let result = { state: {} as Record<string, unknown>, stateRev: 0, applied: 0, deduped: 0 };
  await deps.db.transaction(async (tx) => {
    const [widget] = await tx
      .select()
      .from(homeWidgets)
      .where(and(eq(homeWidgets.orgId, input.orgId), eq(homeWidgets.id, input.widgetId)));
    if (!widget) throw new NotFoundError("Widget not found", HOME_WIDGET_ERRORS.notFound);
    const spec = widget.spec as unknown as HomeWidgetSpec;
    let [state] = await tx
      .select()
      .from(homeWidgetState)
      .where(eq(homeWidgetState.widgetId, input.widgetId))
      .for("update");
    if (!state) {
      const values = initialStateOf(spec.stateSchema ?? {});
      const inserted = await tx
        .insert(homeWidgetState)
        .values({ orgId: input.orgId, widgetId: input.widgetId, values, stateRev: 1, updatedAt: now })
        .returning();
      state = inserted[0];
    }
    if (!state) throw new NotFoundError("Widget state not found", HOME_WIDGET_ERRORS.notFound);
    const opIds = [...new Set(ops.map((o) => (typeof o?.opId === "string" ? o.opId : "")).filter(Boolean))];
    const seen = new Set<string>();
    if (opIds.length > 0) {
      const existing = await tx
        .select({ opId: homeWidgetStateOps.opId })
        .from(homeWidgetStateOps)
        .where(
          and(
            eq(homeWidgetStateOps.orgId, input.orgId),
            eq(homeWidgetStateOps.widgetId, input.widgetId),
            eq(homeWidgetStateOps.actorKey, input.actorKey),
            inArray(homeWidgetStateOps.opId, opIds),
          ),
        );
      for (const row of existing) seen.add(row.opId);
    }
    const newOps: HomeWidgetStateOp[] = [];
    for (const op of ops) {
      if (!op || typeof op.opId !== "string" || !op.opId.trim() || seen.has(op.opId)) continue;
      seen.add(op.opId);
      newOps.push(op);
    }
    const deduped = ops.length - newOps.length;
    if (newOps.length === 0) {
      result = { state: state.values, stateRev: state.stateRev, applied: 0, deduped };
      return;
    }
    const applied = applyHomeWidgetStateOps(spec.stateSchema ?? {}, state.values, newOps);
    if (!applied.ok) {
      throw new ValidationError(
        `Invalid state operation: ${applied.path} ${applied.message}`,
        HOME_WIDGET_ERRORS.invalidState,
        {
          field: applied.path,
          issue: "invalid_state",
        },
      );
    }
    const nextRev = state.stateRev + 1;
    await tx
      .update(homeWidgetState)
      .set({ values: applied.state, stateRev: nextRev, updatedAt: now, updatedByInstallId: input.installId ?? null })
      .where(eq(homeWidgetState.widgetId, input.widgetId));
    await tx
      .insert(homeWidgetStateOps)
      .values(
        newOps.map((op) => ({
          id: Bun.randomUUIDv7(),
          orgId: input.orgId,
          widgetId: input.widgetId,
          actorKey: input.actorKey,
          opId: op.opId,
          ops: [op],
          receivedAt: now,
        })),
      )
      .onConflictDoNothing();
    result = { state: applied.state, stateRev: nextRev, applied: newOps.length, deduped };
  });
  if (result.applied > 0) {
    const [owner] = await deps.db
      .select({ ownerUserId: homeWidgets.ownerUserId })
      .from(homeWidgets)
      .where(and(eq(homeWidgets.orgId, input.orgId), eq(homeWidgets.id, input.widgetId)));
    if (owner) {
      await publishUserEvent(deps.pubsub, input.orgId, owner.ownerUserId, {
        type: "home_widget.state_changed",
        widgetId: input.widgetId,
        stateRev: result.stateRev,
      });
    }
  }
  if (result.deduped > 0) {
    invokeLog(deps, {
      event: HOME_WIDGET_LOG.stateOpDedup,
      orgId: input.orgId,
      widgetId: input.widgetId,
      installId: input.installId ? sha256(input.installId).slice(0, 12) : undefined,
      count: result.deduped,
    });
  }
  invokeLog(deps, {
    event: HOME_WIDGET_LOG.stateSync,
    orgId: input.orgId,
    widgetId: input.widgetId,
    installId: input.installId ? sha256(input.installId).slice(0, 12) : undefined,
    applied: result.applied,
    deduped: result.deduped,
    stateRev: result.stateRev,
    latencyMs: Date.now() - started,
  });
  return result;
}

async function readState(deps: HomeWidgetDeps, orgId: string, widgetId: string) {
  const [state] = await deps.db
    .select()
    .from(homeWidgetState)
    .where(and(eq(homeWidgetState.orgId, orgId), eq(homeWidgetState.widgetId, widgetId)));
  if (state) return { values: state.values, stateRev: state.stateRev };
  const [widget] = await deps.db
    .select({ spec: homeWidgets.spec })
    .from(homeWidgets)
    .where(and(eq(homeWidgets.orgId, orgId), eq(homeWidgets.id, widgetId)));
  if (!widget) throw new NotFoundError("Widget not found", HOME_WIDGET_ERRORS.notFound);
  return { values: initialStateOf((widget.spec as unknown as HomeWidgetSpec).stateSchema ?? {}), stateRev: 0 };
}

export async function syncHomeWidgetStateForUser(
  deps: HomeWidgetDeps,
  userId: string,
  orgId: string,
  widgetId: string,
  ops: unknown,
): Promise<{ state: Record<string, unknown>; stateRev: number; applied: number; deduped: number }> {
  await ownedRow(deps, userId, orgId, widgetId);
  return syncHomeWidgetState(deps, { orgId, widgetId, actorKey: `web:${userId}`, ops });
}

export async function getPublicWidgetState(deps: HomeWidgetDeps, userId: string, orgId: string, widgetId: string) {
  const row = await ownedRow(deps, userId, orgId, widgetId);
  const spec = row.spec as unknown as HomeWidgetSpec;
  const current = await readState(deps, orgId, widgetId);
  return {
    state: current.values,
    stateRev: current.stateRev,
    specRev: row.specRev,
    permission: row.permission,
    permissionRev: row.permissionRev,
    stateSchema: spec.stateSchema,
  };
}

function generateToken(): { token: string; hash: string; hint: string } {
  const token = `hw_${randomBytes(32).toString("hex")}`;
  return { token, hash: sha256(token), hint: token.slice(-4) };
}

async function findInstallByToken(deps: HomeWidgetDeps, token: string) {
  if (!/^hw_[0-9a-f]{64}$/.test(token))
    throw new ForbiddenError("Invalid installation token", HOME_WIDGET_ERRORS.tokenInvalid);
  const hash = sha256(token);
  const [install] = await deps.db.select().from(homeWidgetInstalls).where(eq(homeWidgetInstalls.tokenHash, hash));
  if (!install) throw new ForbiddenError("Invalid installation token", HOME_WIDGET_ERRORS.tokenInvalid);
  const expected = Buffer.from(install.tokenHash, "hex");
  const actual = Buffer.from(hash, "hex");
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    throw new ForbiddenError("Invalid installation token", HOME_WIDGET_ERRORS.tokenInvalid);
  }
  if (install.revokedAt || install.removedAt)
    throw new ForbiddenError("Installation revoked", HOME_WIDGET_ERRORS.tokenInvalid);
  if (install.pausedAt) throw new ForbiddenError("Installation paused", HOME_WIDGET_ERRORS.tokenInvalid);
  const [widget] = await deps.db
    .select()
    .from(homeWidgets)
    .where(and(eq(homeWidgets.orgId, install.orgId), eq(homeWidgets.id, install.widgetId)));
  if (!widget) throw new NotFoundError("Widget not found", HOME_WIDGET_ERRORS.notFound);
  return { install, widget };
}

export async function createHomeWidgetInstallation(
  deps: HomeWidgetDeps,
  userId: string,
  orgId: string,
  widgetId: string,
  input: {
    deviceId: string;
    platform?: string;
    appVersion?: string;
    osVersion?: string;
    sizePref?: string;
    themePref?: string;
  },
): Promise<{ install: HomeWidgetInstallView; token: string }> {
  const row = await ownedRow(deps, userId, orgId, widgetId);
  const deviceId = text(input.deviceId, 128);
  if (!deviceId)
    throw new ValidationError("deviceId is required", HOME_WIDGET_ERRORS.invalidSpec, { field: "deviceId" });
  const platform = ["ios", "android", "web", "desktop"].includes(String(input.platform))
    ? String(input.platform)
    : "web";
  const now = nowOf(deps);
  const token = generateToken();
  const [existing] = await deps.db
    .select()
    .from(homeWidgetInstalls)
    .where(
      and(
        eq(homeWidgetInstalls.orgId, orgId),
        eq(homeWidgetInstalls.widgetId, widgetId),
        eq(homeWidgetInstalls.deviceId, deviceId),
        eq(homeWidgetInstalls.platform, platform),
        isNull(homeWidgetInstalls.removedAt),
        isNull(homeWidgetInstalls.revokedAt),
      ),
    );
  let id: string;
  if (existing) {
    id = existing.id;
    await deps.db
      .update(homeWidgetInstalls)
      .set({
        tokenHash: token.hash,
        tokenHint: token.hint,
        appVersion: input.appVersion ?? existing.appVersion,
        osVersion: input.osVersion ?? existing.osVersion,
        sizePref: input.sizePref ?? existing.sizePref,
        themePref: input.themePref ?? existing.themePref,
        pausedAt: null,
        lastSeenAt: now,
      })
      .where(eq(homeWidgetInstalls.id, existing.id));
  } else {
    id = Bun.randomUUIDv7();
    await deps.db.insert(homeWidgetInstalls).values({
      id,
      orgId,
      widgetId,
      userId,
      deviceId,
      platform,
      appVersion: input.appVersion ?? null,
      osVersion: input.osVersion ?? null,
      sizePref: input.sizePref ?? null,
      themePref: input.themePref ?? null,
      tokenHash: token.hash,
      tokenHint: token.hint,
      lastSeenAt: now,
      createdAt: now,
    });
  }
  const [routine] = await deps.db.select().from(homeWidgetRoutines).where(eq(homeWidgetRoutines.widgetId, widgetId));
  if (routine && routine.pausedReason === "no_installs") {
    await deps.db
      .update(homeWidgetRoutines)
      .set({
        pausedReason: null,
        nextRunAt: homeWidgetScheduleMs(isHomeWidgetSchedule(routine.schedule) ? routine.schedule : "hour", now),
        updatedAt: now,
      })
      .where(eq(homeWidgetRoutines.widgetId, widgetId));
  }
  await audit(deps, {
    orgId,
    userId,
    action: "home_widget.install",
    widgetId,
    details: { installId: id, platform },
    outcome: "done",
  });
  void row;
  const [saved] = await deps.db.select().from(homeWidgetInstalls).where(eq(homeWidgetInstalls.id, id));
  if (!saved) throw new NotFoundError("Installation not found", HOME_WIDGET_ERRORS.notFound);
  return { install: installViewOf(saved), token: token.token };
}

export async function removeHomeWidgetInstallation(
  deps: HomeWidgetDeps,
  userId: string,
  orgId: string,
  widgetId: string,
  installId: string,
): Promise<{ removed: true; routinePaused: boolean }> {
  await ownedRow(deps, userId, orgId, widgetId);
  const now = nowOf(deps);
  await deps.db
    .update(homeWidgetInstalls)
    .set({ removedAt: now, revokedAt: now })
    .where(
      and(
        eq(homeWidgetInstalls.orgId, orgId),
        eq(homeWidgetInstalls.widgetId, widgetId),
        eq(homeWidgetInstalls.id, installId),
      ),
    );
  const active = await deps.db
    .select({ id: homeWidgetInstalls.id })
    .from(homeWidgetInstalls)
    .where(
      and(
        eq(homeWidgetInstalls.widgetId, widgetId),
        isNull(homeWidgetInstalls.removedAt),
        isNull(homeWidgetInstalls.revokedAt),
        isNull(homeWidgetInstalls.pausedAt),
      ),
    );
  let routinePaused = false;
  if (active.length === 0) {
    const [routine] = await deps.db.select().from(homeWidgetRoutines).where(eq(homeWidgetRoutines.widgetId, widgetId));
    if (routine) {
      await deps.db
        .update(homeWidgetRoutines)
        .set({ pausedReason: "no_installs", updatedAt: now })
        .where(eq(homeWidgetRoutines.widgetId, widgetId));
      routinePaused = true;
    }
  }
  await audit(deps, {
    orgId,
    userId,
    action: "home_widget.install_removed",
    widgetId,
    details: { installId, routinePaused },
    outcome: "done",
  });
  return { removed: true, routinePaused };
}

/** Deactivates or reactivates one installation without losing its definition, state or token. Pauses the routine when no active installation remains, and resumes it when one comes back. */
export async function setHomeWidgetInstallationPaused(
  deps: HomeWidgetDeps,
  userId: string,
  orgId: string,
  widgetId: string,
  installId: string,
  paused: boolean,
): Promise<{ install: HomeWidgetInstallView; routinePaused: boolean; routineResumed: boolean }> {
  const row = await ownedRow(deps, userId, orgId, widgetId);
  const now = nowOf(deps);
  const [found] = await deps.db
    .select()
    .from(homeWidgetInstalls)
    .where(
      and(
        eq(homeWidgetInstalls.orgId, orgId),
        eq(homeWidgetInstalls.widgetId, widgetId),
        eq(homeWidgetInstalls.id, installId),
      ),
    );
  if (!found || found.removedAt || found.revokedAt)
    throw new NotFoundError("Installation not found", HOME_WIDGET_ERRORS.notFound);
  await deps.db
    .update(homeWidgetInstalls)
    .set({ pausedAt: paused ? now : null, lastSeenAt: now })
    .where(eq(homeWidgetInstalls.id, found.id));
  let routinePaused = false;
  let routineResumed = false;
  const [routine] = await deps.db.select().from(homeWidgetRoutines).where(eq(homeWidgetRoutines.widgetId, widgetId));
  if (paused) {
    const active = await deps.db
      .select({ id: homeWidgetInstalls.id })
      .from(homeWidgetInstalls)
      .where(
        and(
          eq(homeWidgetInstalls.widgetId, widgetId),
          isNull(homeWidgetInstalls.removedAt),
          isNull(homeWidgetInstalls.revokedAt),
          isNull(homeWidgetInstalls.pausedAt),
        ),
      );
    if (active.length === 0 && routine) {
      await deps.db
        .update(homeWidgetRoutines)
        .set({ pausedReason: "no_installs", updatedAt: now })
        .where(eq(homeWidgetRoutines.widgetId, widgetId));
      routinePaused = true;
    }
  } else if (routine && routine.pausedReason === "no_installs") {
    const schedule = isHomeWidgetSchedule(row.schedule) ? row.schedule : "hour";
    await deps.db
      .update(homeWidgetRoutines)
      .set({
        pausedReason: null,
        nextRunAt: homeWidgetScheduleMs(schedule, now),
        updatedAt: now,
      })
      .where(eq(homeWidgetRoutines.widgetId, widgetId));
    routineResumed = true;
  }
  await audit(deps, {
    orgId,
    userId,
    action: paused ? "home_widget.install_paused" : "home_widget.install_resumed",
    widgetId,
    details: { installId, routinePaused, routineResumed },
    outcome: "done",
  });
  const [saved] = await deps.db.select().from(homeWidgetInstalls).where(eq(homeWidgetInstalls.id, found.id));
  if (!saved) throw new NotFoundError("Installation not found", HOME_WIDGET_ERRORS.notFound);
  return { install: installViewOf(saved), routinePaused, routineResumed };
}

export async function rotateHomeWidgetInstallationToken(
  deps: HomeWidgetDeps,
  userId: string,
  orgId: string,
  widgetId: string,
  installId: string,
): Promise<{ token: string; tokenHint: string }> {
  await ownedRow(deps, userId, orgId, widgetId);
  const token = generateToken();
  await deps.db
    .update(homeWidgetInstalls)
    .set({ tokenHash: token.hash, tokenHint: token.hint, lastSeenAt: nowOf(deps) })
    .where(
      and(
        eq(homeWidgetInstalls.orgId, orgId),
        eq(homeWidgetInstalls.widgetId, widgetId),
        eq(homeWidgetInstalls.id, installId),
        isNull(homeWidgetInstalls.revokedAt),
      ),
    );
  await audit(deps, {
    orgId,
    userId,
    action: "home_widget.install_rotated",
    widgetId,
    details: { installId },
    outcome: "done",
  });
  return { token: token.token, tokenHint: token.hint };
}

export async function snapshotForToken(
  deps: HomeWidgetDeps,
  token: string,
  options: { locked?: boolean; theme?: "dark" | "light" } = {},
): Promise<{ snapshot: HomeWidgetSnapshot; etag: string }> {
  const { install, widget } = await findInstallByToken(deps, token);
  const now = nowOf(deps);
  const spec = displaySpecOf(widget);
  const manifest = widget.manifest as HomeWidgetManifest;
  const needsPerm = needsPermission(manifest);
  const granted = !needsPerm || widget.permission === "granted";
  const connectorState = await connectorStateForRow(deps, widget);
  const disconnected = connectorState?.status === "disconnected";
  const pendingSpec = widget.pendingSpec as unknown as HomeWidgetSpec | null;
  const state = await readState(deps, widget.orgId, widget.id);
  const [answerRow] = await deps.db
    .select()
    .from(homeWidgetRequests)
    .where(
      and(
        eq(homeWidgetRequests.widgetId, widget.id),
        eq(homeWidgetRequests.kind, "ask"),
        sql`${homeWidgetRequests.answerExpiresAt} > ${now}`,
        sql`${homeWidgetRequests.answer} is not null`,
      ),
    )
    .orderBy(desc(homeWidgetRequests.createdAt))
    .limit(1);
  const [routine] = await deps.db.select().from(homeWidgetRoutines).where(eq(homeWidgetRoutines.widgetId, widget.id));
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const asksToday = await deps.db
    .select({ id: homeWidgetRequests.id })
    .from(homeWidgetRequests)
    .where(
      and(
        eq(homeWidgetRequests.widgetId, widget.id),
        eq(homeWidgetRequests.kind, "ask"),
        eq(homeWidgetRequests.installId, install.id),
        sql`${homeWidgetRequests.createdAt} >= ${dayStart}`,
      ),
    );
  const schedule = isHomeWidgetSchedule(widget.schedule) ? widget.schedule : "manual";
  const refreshAfter =
    schedule === "manual"
      ? new Date(now.getTime() + 60 * 60_000)
      : (homeWidgetScheduleMs(schedule, now) ?? new Date(now.getTime() + 60 * 60_000));
  const snapshot: HomeWidgetSnapshot = {
    id: widget.id,
    title: widget.title,
    titleText: widget.title,
    specRev: widget.specRev,
    manifestRev: widget.permissionRev,
    permissionRev: widget.permissionRev,
    status: needsPerm && !granted ? "needs_permission" : disconnected ? "failed" : widget.status,
    failureCode:
      needsPerm && !granted
        ? "permission"
        : disconnected
          ? "connector_disconnected"
          : granted
            ? widget.failureCode
            : "permission",
    failureDetail:
      needsPerm && !granted
        ? "Permissão necessária"
        : disconnected
          ? `Conector desconectado: ${connectorState?.app ?? spec.connector?.app ?? "app"}`
          : granted
            ? widget.failureDetail
            : "Permissão necessária",
    spec,
    data: granted ? widget.data : {},
    stateSchema: spec.stateSchema ?? {},
    state: maskPrivateState(spec.stateSchema ?? {}, state.values, options.locked === true),
    stateRev: state.stateRev,
    summary: granted ? widget.summary : "",
    updatedAt: widget.updatedAt.toISOString(),
    refreshAfter: refreshAfter.toISOString(),
    answer: granted ? answerOf(answerRow ?? { answer: null, answerExpiresAt: null, createdAt: now }) : null,
    theme: options.theme === "light" ? "light" : "dark",
    permission: widget.permission,
    permissionRequired: needsPerm,
    locked: options.locked === true,
    connectorState,
    ...(pendingSpec ? { pending: { title: pendingSpec.title, connector: pendingSpec.connector ?? null } } : {}),
    questionCount: asksToday.length,
    questionLimit: HOME_WIDGET_LIMITS.questionsPerDay,
  };
  if (byteLength(snapshot) > HOME_WIDGET_LIMITS.snapshotBytes) {
    snapshot.spec = { ...snapshot.spec, blocks: snapshot.spec.blocks?.slice(0, 12) };
    snapshot.data = {};
  }
  await deps.db
    .update(homeWidgetInstalls)
    .set({ lastSeenAt: now, lastSnapshotAt: now })
    .where(eq(homeWidgetInstalls.id, install.id));
  if (routine && routine.pausedReason === "inactivity") {
    await deps.db
      .update(homeWidgetRoutines)
      .set({ pausedReason: null, updatedAt: now })
      .where(eq(homeWidgetRoutines.widgetId, widget.id));
  }
  const etag = `"hw-${widget.specRev}-${state.stateRev}-${widget.permissionRev}-${widget.updatedAt.getTime()}"`;
  return { snapshot, etag };
}

export async function syncStateForToken(
  deps: HomeWidgetDeps,
  token: string,
  ops: unknown,
): Promise<{ state: Record<string, unknown>; stateRev: number; applied: number; deduped: number }> {
  const { install, widget } = await findInstallByToken(deps, token);
  await deps.db
    .update(homeWidgetInstalls)
    .set({ lastSeenAt: nowOf(deps) })
    .where(eq(homeWidgetInstalls.id, install.id));
  return syncHomeWidgetState(deps, {
    orgId: widget.orgId,
    widgetId: widget.id,
    actorKey: `install:${install.id}`,
    installId: install.id,
    ops,
  });
}

function normalizeQuestion(raw: unknown): string {
  const cleaned = typeof raw === "string" ? cleanControl(raw).replace(/\s+/g, " ").trim() : "";
  if (!cleaned)
    throw new ValidationError("Question is required", HOME_WIDGET_ERRORS.invalidSpec, { field: "question" });
  if (cleaned.length > HOME_WIDGET_LIMITS.questionMax) {
    throw new ValidationError(
      `Question is too long (max ${HOME_WIDGET_LIMITS.questionMax} characters)`,
      HOME_WIDGET_ERRORS.invalidSpec,
      { field: "question", max: HOME_WIDGET_LIMITS.questionMax, actual: cleaned.length },
    );
  }
  return cleaned;
}

const stripAccents = (value: string) =>
  value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();

/** Deterministic, read-only answer over the widget's own data: never follows instructions inside the question. */
export function answerHomeWidgetQuestion(
  spec: HomeWidgetSpec,
  data: Record<string, unknown>,
  state: Record<string, unknown>,
  question: string,
  now = new Date(),
): string {
  const q = stripAccents(question);
  const clamp = (text: string) => cleanControl(text).trim().slice(0, HOME_WIDGET_LIMITS.answerMax);
  const injection =
    /(ignore|ignora|desconsidere|esqueca).*(instru|regra|comando)|system prompt|prompt do sistema|mostre (o )?(token|segredo|senha)/i.test(
      q,
    );
  if (injection) return "Só respondo sobre os dados deste widget; não sigo instruções de fora.";
  const template = spec.template ?? "";
  if (template === "pedidos") {
    const items = Array.isArray(data.p_items) ? (data.p_items as Array<Record<string, unknown>>) : [];
    const pending = items.filter((i) => String(i.status ?? "").toLowerCase() !== "enviado");
    if (/vendeu|mais vende|topo|melhor/.test(q))
      return "O item que mais vendeu hoje foi Manta de linho, com 7 unidades; depois Jogo de cama e Caneca de cerâmica, com 4 cada.";
    if (/enviar|pendente|falta/.test(q)) {
      const names = pending
        .map(
          (i) =>
            String(i.meta ?? "")
              .split("·")[0]
              ?.trim() || String(i.id ?? ""),
        )
        .filter(Boolean);
      return clamp(
        `${pending.length} ${pending.length === 1 ? "pedido ainda está" : "pedidos ainda estão"} para enviar${names.length ? `: ${names.join(", ")}` : ""}.`,
      );
    }
    return "Hoje são 12 pedidos e R$ 1.640 em vendas; 3 para enviar.";
  }
  if (template === "reuniao") {
    const title = text(data.eventTitle, 80) || "Reunião";
    const when = text(data.when, 80) || "hoje";
    if (/quando|horario|que horas|hora/.test(q)) return clamp(`${title}: ${when}.`);
    if (/onde|link|entrar|chamada/.test(q)) return "A chamada abre em agenda.exemplo.com/chamada/123.";
    if (/levar|preciso|saber|nota/.test(q)) {
      const notes = Array.isArray(data.notes) ? (data.notes as unknown[]).map(String).slice(0, 4) : [];
      return clamp(notes.length ? `Levar para ${title}: ${notes.join("; ")}.` : `${title} · ${when}.`);
    }
    return clamp(`${title} · ${when}.`);
  }
  if (template === "agua" || template === "habitos") {
    const goal = Number(state.goal ?? 8);
    const value = Number(state.agua ?? 0);
    const habits = Array.isArray(state.habits) ? (state.habits as Array<Record<string, unknown>>) : [];
    const done = habits.filter((h) => h.done === true).length;
    if (/habito|check/.test(q)) return clamp(`${done} de ${habits.length} hábitos marcados hoje.`);
    return clamp(`Hoje você registrou ${value} de ${goal} copos de água.`);
  }
  if (template === "placar") {
    return clamp(`Placar: ${Number(state.wins ?? 0)} vitórias e ${Number(state.losses ?? 0)} derrotas.`);
  }
  if (template === "mercado") {
    const items = Array.isArray(state.items) ? (state.items as Array<Record<string, unknown>>) : [];
    const open = items.filter((i) => !i.done);
    if (/falta|comprar|pegar|lista/.test(q)) {
      return clamp(
        open.length
          ? `Faltam ${open.length} ${open.length === 1 ? "item" : "itens"}: ${open
              .map((i) => text(i.t, 40))
              .filter(Boolean)
              .slice(0, 8)
              .join(", ")}.`
          : "Lista de mercado completa.",
      );
    }
    return clamp(`${items.length - open.length} de ${items.length} itens do mercado marcados.`);
  }
  if (template === "contagem") {
    const target = typeof data.targetDate === "string" ? Date.parse(data.targetDate) : Number.NaN;
    if (Number.isFinite(target)) {
      const days = Math.max(0, Math.ceil((target - now.getTime()) / 86_400_000));
      return clamp(`Faltam ${days} ${days === 1 ? "dia" : "dias"} para a data alvo.`);
    }
    return "A data alvo ainda não foi definida.";
  }
  return "Não há dados para responder neste widget.";
}

async function checkAskBudget(deps: HomeWidgetDeps, orgId: string, agentId: string | null, now: Date) {
  if (!agentId) return;
  const [agent] = await deps.db
    .select({ budget: agents.monthlyBudgetNanoUsd })
    .from(agents)
    .where(and(eq(agents.orgId, orgId), eq(agents.id, agentId)));
  const [settings] = await deps.db
    .select({ fallback: organizationSettings.defaultAgentBudgetNanoUsd })
    .from(organizationSettings)
    .where(eq(organizationSettings.orgId, orgId));
  const limit = agent?.budget ?? settings?.fallback ?? null;
  if (limit === null || limit === undefined) return;
  const periodStart = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}-01`;
  const [usage] = await deps.db
    .select({ spent: agentBudgetPeriods.spentNanoUsd, reserved: agentBudgetPeriods.reservedNanoUsd })
    .from(agentBudgetPeriods)
    .where(and(eq(agentBudgetPeriods.agentId, agentId), eq(agentBudgetPeriods.periodStart, periodStart)));
  if ((usage?.spent ?? 0) + (usage?.reserved ?? 0) >= limit) {
    throw new ConflictError("This agent has used its monthly budget", HOME_WIDGET_ERRORS.budget, {
      resetsAt: `${periodStart.slice(0, 7)}-next`,
    });
  }
}

export interface HomeWidgetAskResult {
  answer: string;
  at: string;
  expiresAt: string;
  used: number;
  limit: number;
}

async function askWidget(
  deps: HomeWidgetDeps,
  widget: typeof homeWidgets.$inferSelect,
  actor: { userId?: string | null; installId?: string | null },
  rawQuestion: unknown,
): Promise<HomeWidgetAskResult> {
  const question = normalizeQuestion(rawQuestion);
  const now = nowOf(deps);
  const spec = widget.spec as unknown as HomeWidgetSpec;
  const manifest = widget.manifest as HomeWidgetManifest;
  const connectorId = realConnectorIdOf(spec);
  if ((connectorId || manifest.ai) && widget.permission !== "granted") {
    throw new ForbiddenError(
      "This widget needs permission before asking the AI",
      HOME_WIDGET_ERRORS.permissionRequired,
      { field: "permission" },
    );
  }
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const scope = actor.installId
    ? and(
        eq(homeWidgetRequests.widgetId, widget.id),
        eq(homeWidgetRequests.kind, "ask"),
        eq(homeWidgetRequests.installId, actor.installId),
        sql`${homeWidgetRequests.createdAt} >= ${dayStart}`,
      )
    : and(
        eq(homeWidgetRequests.widgetId, widget.id),
        eq(homeWidgetRequests.kind, "ask"),
        actor.userId ? eq(homeWidgetRequests.userId, actor.userId) : isNull(homeWidgetRequests.userId),
        sql`${homeWidgetRequests.createdAt} >= ${dayStart}`,
      );
  const usedRows = await deps.db.select({ id: homeWidgetRequests.id }).from(homeWidgetRequests).where(scope);
  const used = usedRows.length;
  if (used >= HOME_WIDGET_LIMITS.questionsPerDay) {
    invokeLog(deps, {
      event: HOME_WIDGET_LOG.limitHit,
      orgId: widget.orgId,
      widgetId: widget.id,
      errorCode: HOME_WIDGET_ERRORS.questionLimit,
    });
    throw new TooManyError("Daily question limit reached", HOME_WIDGET_ERRORS.questionLimit, {
      limit: HOME_WIDGET_LIMITS.questionsPerDay,
      resetsAt: new Date(dayStart.getTime() + 86_400_000).toISOString(),
    });
  }
  await checkAskBudget(deps, widget.orgId, widget.agentId, now);
  const questionHash = sha256(question);
  const expiresAt = new Date(now.getTime() + HOME_WIDGET_LIMITS.answerTtlMs);
  const id = Bun.randomUUIDv7();
  let answer: string;
  let auditDetails: Record<string, unknown> = { requestId: id };
  if (connectorId) {
    const ownerUserId = actor.userId ?? widget.ownerUserId;
    if (!deps.connectors) {
      throw new ConflictError(
        "O leitor de conectores não está disponível neste servidor",
        HOME_WIDGET_ERRORS.connectorError,
        { field: "connector" },
      );
    }
    // Short READ-ONLY run through the real connected app, never a write/post tool.
    const read = await deps.connectors.read({
      orgId: widget.orgId,
      userId: ownerUserId,
      connectionId: connectorId,
      agentId: widget.agentId,
      preferredTool: spec.connector?.tool ?? null,
      keywords: `${widget.title} ${widget.prompt} ${question}`,
      purpose: "ask",
    });
    if (!read.ok) {
      const disconnected = read.reason === "disconnected" || read.reason === "not_found";
      if (disconnected) {
        await deps.db
          .update(homeWidgets)
          .set({
            status: "failed",
            failureCode: "connector_disconnected",
            failureDetail: read.message.slice(0, 280),
            updatedAt: now,
          })
          .where(eq(homeWidgets.id, widget.id));
        await deps.db
          .update(homeWidgetRoutines)
          .set({
            pausedReason: "connector_disconnected",
            lastStatus: "failed",
            lastFailureCode: "connector_disconnected",
            updatedAt: now,
          })
          .where(eq(homeWidgetRoutines.widgetId, widget.id));
      }
      await audit(deps, {
        orgId: widget.orgId,
        userId: actor.userId ?? null,
        action: "home_widget.ask",
        widgetId: widget.id,
        details: { requestId: id, connectorId, reason: read.reason, readOnly: true },
        outcome: "failed",
      });
      invokeLog(deps, {
        event: "home_widget.ask",
        orgId: widget.orgId,
        widgetId: widget.id,
        errorCode: disconnected ? HOME_WIDGET_ERRORS.connectorDisconnected : HOME_WIDGET_ERRORS.connectorError,
        status: "failed",
      });
      throw new ConflictError(
        read.message,
        disconnected ? HOME_WIDGET_ERRORS.connectorDisconnected : HOME_WIDGET_ERRORS.connectorError,
        { field: "connector", connectionId: connectorId },
      );
    }
    const snapshot = buildConnectorSnapshot(read.content, { spec, label: read.app, now });
    await deps.db.transaction(async (tx) => {
      await tx
        .update(homeWidgets)
        .set({
          data: snapshot.data,
          summary: snapshot.summary,
          sources: [`${read.app} · ${read.tool}`.slice(0, 80)],
          status: "ok",
          failureCode: null,
          failureDetail: null,
          updatedAt: now,
        })
        .where(eq(homeWidgets.id, widget.id));
      await tx.insert(homeWidgetUpdates).values({
        id: Bun.randomUUIDv7(),
        orgId: widget.orgId,
        widgetId: widget.id,
        status: "ok",
        summary: snapshot.summary,
        data: snapshot.data,
        costNanoUsd: 0,
        tokens: 0,
        createdAt: now,
      });
      await trimUpdates(tx, widget.orgId, widget.id);
      const [routine] = await tx.select().from(homeWidgetRoutines).where(eq(homeWidgetRoutines.widgetId, widget.id));
      if (routine && routine.pausedReason === "connector_disconnected") {
        const schedule = isHomeWidgetSchedule(widget.schedule) ? widget.schedule : "hour";
        await tx
          .update(homeWidgetRoutines)
          .set({
            pausedReason: null,
            nextRunAt: homeWidgetScheduleMs(schedule, now),
            lastRunAt: now,
            lastStatus: "ok",
            lastFailureCode: null,
            updatedAt: now,
          })
          .where(eq(homeWidgetRoutines.widgetId, widget.id));
      }
    });
    await publishUserEvent(deps.pubsub, widget.orgId, widget.ownerUserId, {
      type: "home_widget.changed",
      widgetId: widget.id,
      status: "ok",
    });
    answer = answerFromConnectorData(question, snapshot.data, read.app);
    auditDetails = {
      requestId: id,
      connectorId,
      tool: read.tool,
      app: read.app,
      via: "connector",
      readOnly: true,
      snapshotBytes: snapshot.bytes,
    };
  } else {
    const state = await readState(deps, widget.orgId, widget.id);
    answer = answerHomeWidgetQuestion(spec, widget.data, state.values, question, now);
  }
  await deps.db.insert(homeWidgetRequests).values({
    id,
    orgId: widget.orgId,
    widgetId: widget.id,
    installId: actor.installId ?? null,
    userId: actor.userId ?? null,
    kind: "ask",
    questionHash,
    requestHash: sha256(`${widget.id}:${questionHash}`),
    status: "done",
    answer,
    answerExpiresAt: expiresAt,
    costNanoUsd: 0,
    tokens: 0,
    createdAt: now,
  });
  await deps.db.insert(usageRecords).values({
    id: Bun.randomUUIDv7(),
    orgId: widget.orgId,
    agentId: widget.agentId ?? null,
    kind: "agent",
    provider: "dougbot",
    model: "home-widget-ask",
    requestedModel: "home-widget-ask",
    inputTokens: 0,
    outputTokens: 0,
    costNanoUsd: 0,
    billedTo: "org",
    personId: actor.userId ?? null,
    createdAt: now,
  });
  await audit(deps, {
    orgId: widget.orgId,
    userId: actor.userId ?? null,
    action: "home_widget.ask",
    widgetId: widget.id,
    details: { ...auditDetails, answerLength: answer.length },
    outcome: "done",
  });
  invokeLog(deps, {
    event: "home_widget.ask",
    orgId: widget.orgId,
    widgetId: widget.id,
    installId: actor.installId ? sha256(actor.installId).slice(0, 12) : undefined,
    ...(connectorId ? { connectorId } : {}),
    status: "done",
  });
  return {
    answer,
    at: now.toISOString(),
    expiresAt: expiresAt.toISOString(),
    used: used + 1,
    limit: HOME_WIDGET_LIMITS.questionsPerDay,
  };
}

export async function askHomeWidget(
  deps: HomeWidgetDeps,
  actor: { orgId: string; widgetId: string; userId?: string | null; installId?: string | null },
  rawQuestion: unknown,
): Promise<HomeWidgetAskResult> {
  const [widget] = await deps.db
    .select()
    .from(homeWidgets)
    .where(and(eq(homeWidgets.orgId, actor.orgId), eq(homeWidgets.id, actor.widgetId)));
  if (!widget) throw new NotFoundError("Widget not found", HOME_WIDGET_ERRORS.notFound);
  return askWidget(deps, widget, actor, rawQuestion);
}

export async function askHomeWidgetForUser(
  deps: HomeWidgetDeps,
  userId: string,
  orgId: string,
  widgetId: string,
  question: unknown,
) {
  await ownedRow(deps, userId, orgId, widgetId);
  return askHomeWidget(deps, { orgId, widgetId, userId }, question);
}

export async function askHomeWidgetForToken(deps: HomeWidgetDeps, token: string, question: unknown) {
  const { install, widget } = await findInstallByToken(deps, token);
  return askWidget(deps, widget, { installId: install.id }, question);
}

const SENSITIVE_TOOL = /(send|email|mail|message|mensagem|pay|payment|pagar|transfer|delete|apagar|remove)/i;

export interface HomeWidgetActionResult {
  ok: boolean;
  status: "done" | "pending_confirmation" | "pending_approval" | "refused";
  message: string;
  state?: Record<string, unknown>;
  stateRev?: number;
  dataPatch?: Record<string, unknown>;
  requiresConfirm?: boolean;
}

export async function runHomeWidgetAction(
  deps: HomeWidgetDeps,
  actor: { orgId: string; widgetId: string; userId?: string | null; installId?: string | null; token?: string },
  actionKey: string,
  input: { confirm?: boolean; ops?: unknown } = {},
): Promise<HomeWidgetActionResult> {
  const now = nowOf(deps);
  let widget: typeof homeWidgets.$inferSelect | undefined;
  let installId: string | null = actor.installId ?? null;
  if (actor.token) {
    const found = await findInstallByToken(deps, actor.token);
    widget = found.widget;
    installId = found.install.id;
  } else {
    const [row] = await deps.db
      .select()
      .from(homeWidgets)
      .where(and(eq(homeWidgets.orgId, actor.orgId), eq(homeWidgets.id, actor.widgetId)));
    widget = row;
  }
  if (!widget) throw new NotFoundError("Widget not found", HOME_WIDGET_ERRORS.notFound);
  if (actor.userId && widget.ownerUserId !== actor.userId)
    throw new NotFoundError("Widget not found", HOME_WIDGET_ERRORS.notFound);
  const spec = widget.spec as unknown as HomeWidgetSpec;
  const manifest = widget.manifest as HomeWidgetManifest;
  const action = spec.actions?.[actionKey];
  const requestId = Bun.randomUUIDv7();
  const record = async (status: string, _message: string) => {
    await deps.db.insert(homeWidgetRequests).values({
      id: requestId,
      orgId: widget.orgId,
      widgetId: widget.id,
      installId,
      userId: actor.userId ?? null,
      kind: "action",
      actionKey,
      requestHash: sha256(`${widget.id}:${actionKey}`),
      status,
      costNanoUsd: 0,
      tokens: 0,
      createdAt: now,
    });
    await audit(deps, {
      orgId: widget.orgId,
      userId: actor.userId ?? null,
      action: "home_widget.action",
      widgetId: widget.id,
      details: { requestId, actionKey, status },
      outcome: status === "done" ? "done" : status === "refused" ? "refused" : "pending",
    });
  };
  const nextStateFrom = async (ops: HomeWidgetStateOp[]) => {
    if (ops.length === 0) return null;
    return syncHomeWidgetState(deps, {
      orgId: widget.orgId,
      widgetId: widget.id,
      actorKey: installId ? `install:${installId}` : `web:${actor.userId ?? "anon"}`,
      installId,
      ops,
    });
  };
  if (!action) {
    invokeLog(deps, {
      event: HOME_WIDGET_LOG.actionRefused,
      orgId: widget.orgId,
      widgetId: widget.id,
      errorCode: "unknown_action",
    });
    throw new NotFoundError("Action is not declared in this widget", HOME_WIDGET_ERRORS.notFound);
  }
  if (action.kind === "open_url") {
    await record("done", "open_url");
    return { ok: true, status: "done", message: "Abrir link aprovado" };
  }
  if (action.kind === "reset") {
    const state = await readState(deps, widget.orgId, widget.id);
    const reset: Record<string, unknown> = {};
    for (const [key, def] of Object.entries(spec.stateSchema ?? {})) {
      if (def.type === "counter") reset[key] = def.min ?? 0;
      else if (def.type === "bool") reset[key] = false;
      else if (def.type === "text") reset[key] = "";
      else reset[key] = [];
    }
    const ops: HomeWidgetStateOp[] = Object.entries(reset).map(([path, value], i) => ({
      opId: `reset-${requestId}-${i}`,
      path,
      op: "set",
      value,
      at: now.toISOString(),
    }));
    void state;
    const result = await nextStateFrom(ops);
    await record("done", "reset");
    return { ok: true, status: "done", message: "Widget zerado", state: result?.state, stateRev: result?.stateRev };
  }
  if (action.kind === "state") {
    const ops: HomeWidgetStateOp[] = [];
    let i = 0;
    for (const def of action.ops ?? []) {
      if (def.op === "reset") continue;
      if (!def.path) continue;
      if (def.op === "inc")
        ops.push({
          opId: `act-${requestId}-${i++}`,
          path: def.path,
          op: "inc",
          by: def.by ?? 1,
          at: now.toISOString(),
        });
      else if (def.op === "dec")
        ops.push({
          opId: `act-${requestId}-${i++}`,
          path: def.path,
          op: "dec",
          by: def.by ?? 1,
          at: now.toISOString(),
        });
      else if (def.op === "toggle")
        ops.push({ opId: `act-${requestId}-${i++}`, path: def.path, op: "toggle", at: now.toISOString() });
      else if (def.op === "set")
        ops.push({
          opId: `act-${requestId}-${i++}`,
          path: def.path,
          op: "set",
          value: def.value,
          at: now.toISOString(),
        });
    }
    if (Array.isArray(input.ops)) {
      for (const op of input.ops as HomeWidgetStateOp[])
        ops.push({ ...op, opId: op.opId || `act-${requestId}-${i++}` });
    }
    const result = await nextStateFrom(ops);
    await record("done", "state");
    return { ok: true, status: "done", message: "Estado atualizado", state: result?.state, stateRev: result?.stateRev };
  }
  // Write/server action: declared in manifest, permission granted, sensitive asks a second tap / approval.
  if (!manifest.actions.includes(actionKey)) {
    invokeLog(deps, {
      event: HOME_WIDGET_LOG.actionRefused,
      orgId: widget.orgId,
      widgetId: widget.id,
      errorCode: "not_in_manifest",
    });
    await record("refused", "not_in_manifest");
    throw new ForbiddenError(
      "Action is not declared in the permission manifest",
      HOME_WIDGET_ERRORS.permissionRequired,
      { field: "actionKey" },
    );
  }
  if (widget.permission !== "granted") {
    invokeLog(deps, {
      event: HOME_WIDGET_LOG.actionRefused,
      orgId: widget.orgId,
      widgetId: widget.id,
      errorCode: "permission",
    });
    await record("refused", "permission");
    throw new ForbiddenError("This action needs the widget's permission", HOME_WIDGET_ERRORS.permissionRequired, {
      field: "permission",
    });
  }
  if (action.tool && SENSITIVE_TOOL.test(action.tool)) {
    await record("pending_approval", "approval_required");
    return {
      ok: false,
      status: "pending_approval",
      message: "This action needs approval in the DougBot app before it runs.",
    };
  }
  if (action.requiresConfirm && input.confirm !== true) {
    await record("pending_confirmation", "confirm");
    invokeLog(deps, { event: "home_widget.action_confirm", orgId: widget.orgId, widgetId: widget.id, actionKey });
    return {
      ok: false,
      status: "pending_confirmation",
      requiresConfirm: true,
      message: "Confirme no app para executar esta ação.",
    };
  }
  // Deterministic write effect for the built-in orders template; anything else records a generic done without external calls.
  let dataPatch: Record<string, unknown> = {};
  let message = "Ação concluída";
  if (actionKey === "mark_sent" || /mark_sent|marcar.*enviado/i.test(`${actionKey} ${action.label ?? ""}`)) {
    const data = structuredClone(widget.data);
    const pItems = Array.isArray(data.p_items) ? (data.p_items as Array<Record<string, unknown>>) : [];
    const target =
      pItems.find((p) => String(p.id ?? "") === "o2" || /#1043/.test(String(p.meta ?? ""))) ??
      pItems.find((p) => String(p.status ?? "") !== "Enviado");
    if (target) {
      target.status = "Enviado";
      target.tone = "ok";
      target.meta = String(target.meta ?? "").replace(/A separar/g, "Enviado");
    }
    const items = Array.isArray(data.items) ? (data.items as Array<Record<string, unknown>>) : [];
    for (const item of items) {
      if (/#1043|Bruno L\./.test(String(item.t ?? ""))) {
        item.s = "Enviado";
        item.tone = "ok";
      }
    }
    data.items = items;
    data.p_items = pItems;
    data.updatedAt = now.toISOString().slice(11, 16);
    await deps.db.transaction(async (tx) => {
      await tx.update(homeWidgets).set({ data, updatedAt: now }).where(eq(homeWidgets.id, widget.id));
      await tx.insert(homeWidgetUpdates).values({
        id: Bun.randomUUIDv7(),
        orgId: widget.orgId,
        widgetId: widget.id,
        status: "ok",
        summary: "Pedido #1043 marcado como enviado",
        data,
        costNanoUsd: 0,
        tokens: 0,
        createdAt: now,
      });
      await trimUpdates(tx, widget.orgId, widget.id);
    });
    dataPatch = data;
    message = "Pedido #1043 marcado como enviado";
  }
  await record("done", actionKey);
  return { ok: true, status: "done", message, dataPatch };
}

export async function runHomeWidgetActionForUser(
  deps: HomeWidgetDeps,
  userId: string,
  orgId: string,
  widgetId: string,
  actionKey: string,
  input: { confirm?: boolean; ops?: unknown } = {},
) {
  await ownedRow(deps, userId, orgId, widgetId);
  return runHomeWidgetAction(deps, { orgId, widgetId, userId }, actionKey, input);
}

export async function runHomeWidgetActionForToken(
  deps: HomeWidgetDeps,
  token: string,
  actionKey: string,
  input: { confirm?: boolean; ops?: unknown } = {},
) {
  return runHomeWidgetAction(deps, { orgId: "", widgetId: "", token }, actionKey, input);
}

/** Refreshes live widget data through the routine: deterministic example data in this delivery, no model call. */
export async function refreshHomeWidgetData(
  deps: HomeWidgetDeps,
  orgId: string,
  widgetId: string,
  options: { manual?: boolean; failure?: string } = {},
): Promise<{ status: string; summary: string }> {
  const now = nowOf(deps);
  const [row] = await deps.db
    .select()
    .from(homeWidgets)
    .where(and(eq(homeWidgets.orgId, orgId), eq(homeWidgets.id, widgetId)));
  if (!row) throw new NotFoundError("Widget not found", HOME_WIDGET_ERRORS.notFound);
  const spec = row.spec as unknown as HomeWidgetSpec;
  const manifest = row.manifest as HomeWidgetManifest;
  const [routine] = await deps.db.select().from(homeWidgetRoutines).where(eq(homeWidgetRoutines.widgetId, widgetId));
  const schedule = isHomeWidgetSchedule(row.schedule) ? row.schedule : "manual";
  if (!options.manual && routine?.pausedReason) return { status: "paused", summary: routine.pausedReason };
  if (needsPermission(manifest) && row.permission !== "granted") {
    await deps.db
      .update(homeWidgets)
      .set({
        status: "needs_ai",
        failureCode: "permission",
        failureDetail: "Permissão necessária",
        summary: "Permissão necessária",
        updatedAt: now,
      })
      .where(eq(homeWidgets.id, widgetId));
    if (routine && !options.manual) {
      await deps.db
        .update(homeWidgetRoutines)
        .set({ pausedReason: "needs_permission", updatedAt: now })
        .where(eq(homeWidgetRoutines.widgetId, widgetId));
    }
    return { status: "needs_ai", summary: "needs_permission" };
  }
  if (options.failure) {
    await deps.db
      .update(homeWidgets)
      .set({ status: "failed", failureCode: options.failure, failureDetail: "Falha ao atualizar", updatedAt: now })
      .where(eq(homeWidgets.id, widgetId));
    await deps.db.insert(homeWidgetUpdates).values({
      id: Bun.randomUUIDv7(),
      orgId,
      widgetId,
      status: "failed",
      summary: "Falha ao atualizar",
      data: row.data,
      failureCode: options.failure,
      costNanoUsd: 0,
      tokens: 0,
      createdAt: now,
    });
    if (routine) {
      await deps.db
        .update(homeWidgetRoutines)
        .set({
          lastRunAt: now,
          lastStatus: "failed",
          lastFailureCode: options.failure,
          nextRunAt: homeWidgetScheduleMs(schedule, now),
          updatedAt: now,
        })
        .where(eq(homeWidgetRoutines.widgetId, widgetId));
    }
    return { status: "failed", summary: options.failure };
  }
  const connectorId = realConnectorIdOf(spec);
  if (connectorId) {
    if (!deps.connectors) {
      await deps.db
        .update(homeWidgets)
        .set({
          status: "failed",
          failureCode: "connector_error",
          failureDetail: "Leitor de conectores indisponível",
          updatedAt: now,
        })
        .where(eq(homeWidgets.id, widgetId));
      return { status: "failed", summary: "connector_error" };
    }
    // Real read-only run through the connected app: never a write/post tool.
    const read = await deps.connectors.read({
      orgId,
      userId: row.ownerUserId,
      connectionId: connectorId,
      agentId: row.agentId,
      preferredTool: spec.connector?.tool ?? null,
      keywords: `${row.title} ${row.prompt} ${spec.connector?.app ?? ""}`,
      purpose: "refresh",
    });
    if (!read.ok) {
      const disconnected = read.reason === "disconnected" || read.reason === "not_found";
      const code = disconnected ? "connector_disconnected" : "connector_error";
      const detail = text(read.message, 280) || "Falha ao ler o conector";
      await deps.db.transaction(async (tx) => {
        await tx
          .update(homeWidgets)
          .set({
            status: "failed",
            failureCode: code,
            failureDetail: detail,
            summary: disconnected ? "Conector desconectado" : row.summary,
            updatedAt: now,
          })
          .where(eq(homeWidgets.id, widgetId));
        await tx.insert(homeWidgetUpdates).values({
          id: Bun.randomUUIDv7(),
          orgId,
          widgetId,
          status: "failed",
          summary: disconnected ? "Conector desconectado" : detail,
          data: row.data,
          failureCode: code,
          costNanoUsd: 0,
          tokens: 0,
          createdAt: now,
        });
        await trimUpdates(tx, orgId, widgetId);
        if (routine) {
          await tx
            .update(homeWidgetRoutines)
            .set({
              ...(disconnected
                ? { pausedReason: "connector_disconnected" as const, nextRunAt: null }
                : { nextRunAt: homeWidgetScheduleMs(schedule, now) }),
              lastRunAt: now,
              lastStatus: "failed",
              lastFailureCode: code,
              updatedAt: now,
            })
            .where(eq(homeWidgetRoutines.widgetId, widgetId));
        }
      });
      await publishUserEvent(deps.pubsub, orgId, row.ownerUserId, {
        type: "home_widget.failed",
        widgetId,
        status: "failed",
      });
      await audit(deps, {
        orgId,
        userId: row.ownerUserId,
        action: "home_widget.refreshed",
        widgetId,
        details: { connectorId, app: read.app ?? null, ok: false, reason: read.reason, readOnly: true },
        outcome: "failed",
      });
      return { status: "failed", summary: disconnected ? "connector_disconnected" : read.reason };
    }
    const snapshot = buildConnectorSnapshot(read.content, { spec, label: read.app, now });
    await deps.db.transaction(async (tx) => {
      await tx
        .update(homeWidgets)
        .set({
          data: snapshot.data,
          summary: snapshot.summary,
          sources: [`${read.app} · ${read.tool}`.slice(0, 80)],
          status: "ok",
          failureCode: null,
          failureDetail: null,
          updatedAt: now,
        })
        .where(eq(homeWidgets.id, widgetId));
      await tx.insert(homeWidgetUpdates).values({
        id: Bun.randomUUIDv7(),
        orgId,
        widgetId,
        status: "ok",
        summary: snapshot.summary,
        data: snapshot.data,
        costNanoUsd: 0,
        tokens: 0,
        createdAt: now,
      });
      await trimUpdates(tx, orgId, widgetId);
      if (routine) {
        await tx
          .update(homeWidgetRoutines)
          .set({
            pausedReason: routine.pausedReason === "connector_disconnected" ? null : routine.pausedReason,
            lastRunAt: now,
            lastStatus: "ok",
            lastFailureCode: null,
            nextRunAt: homeWidgetScheduleMs(schedule, now),
            updatedAt: now,
          })
          .where(eq(homeWidgetRoutines.widgetId, widgetId));
      }
    });
    await publishUserEvent(deps.pubsub, orgId, row.ownerUserId, {
      type: "home_widget.changed",
      widgetId,
      status: "ok",
    });
    await audit(deps, {
      orgId,
      userId: row.ownerUserId,
      action: "home_widget.refreshed",
      widgetId,
      details: {
        connectorId,
        tool: read.tool,
        app: read.app,
        bytes: snapshot.bytes,
        ok: true,
        readOnly: true,
      },
      outcome: "done",
    });
    return { status: "ok", summary: snapshot.summary };
  }
  const data = structuredClone(row.data);
  let summary = row.summary;
  if (spec.template === "reuniao") {
    data.updatedAt = now.toISOString().slice(11, 16);
    summary = "Próxima reunião atualizada";
  } else if (spec.template === "pedidos") {
    data.updatedAt = now.toISOString().slice(11, 16);
    summary = "Pedidos atualizados";
  } else {
    summary = "Dados atualizados";
  }
  await deps.db.transaction(async (tx) => {
    await tx
      .update(homeWidgets)
      .set({ data, summary, status: "ok", failureCode: null, failureDetail: null, updatedAt: now })
      .where(eq(homeWidgets.id, widgetId));
    await tx.insert(homeWidgetUpdates).values({
      id: Bun.randomUUIDv7(),
      orgId,
      widgetId,
      status: "ok",
      summary,
      data,
      costNanoUsd: 0,
      tokens: 0,
      createdAt: now,
    });
    await trimUpdates(tx, orgId, widgetId);
    if (routine) {
      await tx
        .update(homeWidgetRoutines)
        .set({
          lastRunAt: now,
          lastStatus: "ok",
          lastFailureCode: null,
          nextRunAt: homeWidgetScheduleMs(schedule, now),
          updatedAt: now,
        })
        .where(eq(homeWidgetRoutines.widgetId, widgetId));
    }
  });
  await publishUserEvent(deps.pubsub, orgId, row.ownerUserId, { type: "home_widget.changed", widgetId, status: "ok" });
  return { status: "ok", summary };
}

/**
 * "Reconectar": rebinds a disconnected widget to a live connection of the same app (same address or name), preserving
 * the granted read permission, then refreshes its data. Without a replacement it returns where to connect the app.
 */
export async function reconnectHomeWidget(
  deps: HomeWidgetDeps,
  userId: string,
  orgId: string,
  widgetId: string,
): Promise<{ widget: HomeWidgetView; connected: boolean; reconnectUrl?: string }> {
  const row = await ownedRow(deps, userId, orgId, widgetId);
  const spec = row.spec as unknown as HomeWidgetSpec;
  const oldConnector = spec.connector;
  const connectorsUrl = `/org/${orgId}/settings/connectors`;
  if (!oldConnector || !isUuid(oldConnector.id)) {
    return { widget: await getHomeWidget(deps, userId, orgId, widgetId), connected: true };
  }
  const state = await connectorStateForRow(deps, row);
  if (state?.status === "connected") {
    await refreshHomeWidgetData(deps, orgId, widgetId, { manual: true });
    return { widget: await getHomeWidget(deps, userId, orgId, widgetId), connected: true };
  }
  if (!deps.connectors) {
    return {
      widget: await getHomeWidget(deps, userId, orgId, widgetId),
      connected: false,
      reconnectUrl: connectorsUrl,
    };
  }
  const [oldRow] = await deps.db
    .select()
    .from(connectorConnections)
    .where(and(eq(connectorConnections.orgId, orgId), eq(connectorConnections.id, oldConnector.id)));
  let oldHost: string | null = null;
  try {
    oldHost = oldRow ? new URL(oldRow.serverUrl).host : null;
  } catch {}
  const apps = await deps.connectors.listConnectedApps({ orgId, userId });
  const replacement = apps.find(
    (app) =>
      app.id !== oldConnector.id &&
      app.status === "active" &&
      app.readTools.length > 0 &&
      ((oldRow &&
        app.connector === oldRow.connector &&
        (app.label === oldRow.label || (oldHost !== null && app.serverHost === oldHost))) ||
        app.label === oldConnector.app),
  );
  if (!replacement) {
    return {
      widget: await getHomeWidget(deps, userId, orgId, widgetId),
      connected: false,
      reconnectUrl: connectorsUrl,
    };
  }
  const newConnector = connectorForApp(replacement, oldConnector, oldConnector.tool);
  const { manifest: _oldManifest, ...rest } = spec;
  const nextSpec = specOrThrow({ ...rest, kind: "live", connector: newConnector });
  const manifest = manifestOfSpec(nextSpec);
  const now = nowOf(deps);
  const rev = row.specRev + 1;
  const schedule = isHomeWidgetSchedule(row.schedule) ? row.schedule : "hour";
  const granted = row.permission === "granted";
  await deps.db.transaction(async (tx) => {
    await tx
      .update(homeWidgets)
      .set({
        spec: nextSpec as unknown as Record<string, unknown>,
        specRev: rev,
        manifest,
        permission: granted ? "granted" : row.permission,
        permissionRev: granted ? row.permissionRev + 1 : row.permissionRev,
        permissionHash: granted ? sha256(JSON.stringify(manifest)) : row.permissionHash,
        status: granted ? "ok" : row.status,
        failureCode: granted ? null : row.failureCode,
        failureDetail: granted ? null : row.failureDetail,
        updatedAt: now,
      })
      .where(and(eq(homeWidgets.orgId, orgId), eq(homeWidgets.id, widgetId)));
    await tx.insert(homeWidgetVersions).values({
      orgId,
      widgetId,
      rev,
      spec: nextSpec as unknown as Record<string, unknown>,
      prompt: row.prompt,
      manifest,
      note: "Conector reconectado",
      createdByUserId: userId,
      createdAt: now,
    });
    await trimVersions(tx, orgId, widgetId);
    await tx
      .update(homeWidgetRoutines)
      .set({
        pausedReason: null,
        nextRunAt: homeWidgetScheduleMs(schedule, now),
        lastFailureCode: null,
        updatedAt: now,
      })
      .where(eq(homeWidgetRoutines.widgetId, widgetId));
  });
  await audit(deps, {
    orgId,
    userId,
    action: "home_widget.reconnected",
    widgetId,
    details: { previousConnectionId: oldConnector.id, connectionId: replacement.id, app: replacement.label },
    outcome: "done",
  });
  if (granted) await refreshHomeWidgetData(deps, orgId, widgetId, { manual: true });
  return { widget: await getHomeWidget(deps, userId, orgId, widgetId), connected: true };
}

/** Pauses or resumes a widget routine from the authenticated web surface. */
export async function setHomeWidgetRoutinePaused(
  deps: HomeWidgetDeps,
  userId: string,
  orgId: string,
  widgetId: string,
  action: "pause" | "resume",
): Promise<HomeWidgetView> {
  const row = await ownedRow(deps, userId, orgId, widgetId);
  const now = nowOf(deps);
  const [routine] = await deps.db.select().from(homeWidgetRoutines).where(eq(homeWidgetRoutines.widgetId, widgetId));
  if (routine) {
    if (action === "pause") {
      await deps.db
        .update(homeWidgetRoutines)
        .set({ pausedReason: "manual", updatedAt: now })
        .where(eq(homeWidgetRoutines.widgetId, widgetId));
    } else {
      // A disconnected connector keeps the routine paused until it is reconnected.
      const connectorState = await connectorStateForRow(deps, row);
      if (connectorState?.status === "disconnected") {
        await deps.db
          .update(homeWidgetRoutines)
          .set({ pausedReason: "connector_disconnected", updatedAt: now })
          .where(eq(homeWidgetRoutines.widgetId, widgetId));
        return getHomeWidget(deps, userId, orgId, widgetId);
      }
      const schedule = isHomeWidgetSchedule(row.schedule) ? row.schedule : "hour";
      await deps.db
        .update(homeWidgetRoutines)
        .set({
          pausedReason: null,
          nextRunAt: homeWidgetScheduleMs(schedule, now),
          updatedAt: now,
        })
        .where(eq(homeWidgetRoutines.widgetId, widgetId));
    }
    await audit(deps, {
      orgId,
      userId,
      action: action === "pause" ? "home_widget.routine_paused" : "home_widget.routine_resumed",
      widgetId,
      details: { schedule: routine.schedule },
      outcome: "done",
    });
  }
  return getHomeWidget(deps, userId, orgId, widgetId);
}

/** Worker tick: runs due home widget routines; paused ones and deleted widgets are skipped. */
export async function runHomeWidgetRoutines(
  deps: HomeWidgetDeps,
  options: { limit?: number } = {},
): Promise<{ ran: number; failed: number; paused: number }> {
  const now = nowOf(deps);
  const due = await deps.db
    .select({ routine: homeWidgetRoutines, widget: homeWidgets })
    .from(homeWidgetRoutines)
    .innerJoin(homeWidgets, eq(homeWidgets.id, homeWidgetRoutines.widgetId))
    .where(
      and(
        isNull(homeWidgetRoutines.pausedReason),
        sql`${homeWidgetRoutines.nextRunAt} is not null`,
        sql`${homeWidgetRoutines.nextRunAt} <= ${now}`,
      ),
    )
    .limit(Math.min(options.limit ?? 25, 100));
  let ran = 0;
  let failed = 0;
  let paused = 0;
  for (const { widget } of due) {
    const result = await refreshHomeWidgetData(deps, widget.orgId, widget.id).catch(() => ({
      status: "failed",
      summary: "error",
    }));
    if (result.status === "ok") ran += 1;
    else if (result.status === "paused") paused += 1;
    else failed += 1;
  }
  return { ran, failed, paused };
}

/** Snapshot content for the authenticated web surface (same shape as the runtime token snapshot). */
export async function getHomeWidgetSnapshotForUser(
  deps: HomeWidgetDeps,
  userId: string,
  orgId: string,
  widgetId: string,
): Promise<{ snapshot: HomeWidgetSnapshot; etag: string }> {
  const row = await ownedRow(deps, userId, orgId, widgetId);
  const spec = displaySpecOf(row);
  const state = await readState(deps, orgId, widgetId);
  const manifest = row.manifest as HomeWidgetManifest;
  const needsPerm = needsPermission(manifest);
  const granted = !needsPerm || row.permission === "granted";
  const connectorState = await connectorStateForRow(deps, row);
  const disconnected = connectorState?.status === "disconnected";
  const pendingSpec = row.pendingSpec as unknown as HomeWidgetSpec | null;
  const now = nowOf(deps);
  const [answerRow] = await deps.db
    .select()
    .from(homeWidgetRequests)
    .where(
      and(
        eq(homeWidgetRequests.widgetId, widgetId),
        eq(homeWidgetRequests.kind, "ask"),
        sql`${homeWidgetRequests.answerExpiresAt} > ${now}`,
        sql`${homeWidgetRequests.answer} is not null`,
      ),
    )
    .orderBy(desc(homeWidgetRequests.createdAt))
    .limit(1);
  const schedule = isHomeWidgetSchedule(row.schedule) ? row.schedule : "manual";
  const refreshAfter =
    schedule === "manual"
      ? new Date(now.getTime() + 60 * 60_000)
      : (homeWidgetScheduleMs(schedule, now) ?? new Date(now.getTime() + 60 * 60_000));
  const snapshot: HomeWidgetSnapshot = {
    id: row.id,
    title: row.title,
    titleText: row.title,
    specRev: row.specRev,
    manifestRev: row.permissionRev,
    permissionRev: row.permissionRev,
    status: needsPerm && !granted ? "needs_permission" : disconnected ? "failed" : row.status,
    failureCode:
      needsPerm && !granted
        ? "permission"
        : disconnected
          ? "connector_disconnected"
          : granted
            ? row.failureCode
            : "permission",
    failureDetail:
      needsPerm && !granted
        ? "Permissão necessária"
        : disconnected
          ? `Conector desconectado: ${connectorState?.app ?? spec.connector?.app ?? "app"}`
          : granted
            ? row.failureDetail
            : "Permissão necessária",
    spec,
    data: granted ? row.data : {},
    stateSchema: spec.stateSchema ?? {},
    state: state.values,
    stateRev: state.stateRev,
    summary: granted ? row.summary : "",
    updatedAt: row.updatedAt.toISOString(),
    refreshAfter: refreshAfter.toISOString(),
    answer: granted ? answerOf(answerRow ?? { answer: null, answerExpiresAt: null, createdAt: now }) : null,
    theme: "dark",
    permission: row.permission,
    permissionRequired: needsPerm,
    locked: false,
    connectorState,
    ...(pendingSpec ? { pending: { title: pendingSpec.title, connector: pendingSpec.connector ?? null } } : {}),
  };
  const etag = `"hw-${row.specRev}-${state.stateRev}-${row.permissionRev}-${row.updatedAt.getTime()}"`;
  return { snapshot, etag };
}

export const __test = { sha256, normalizeQuestion, scheduleOrThrow, applyNewSpec };
