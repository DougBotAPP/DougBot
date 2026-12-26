import type { PubSub } from "@dougbot/adapters";
import { and, type Executor, eq, isNull, schema } from "@dougbot/db";
import type * as AppApi from "@dougbot/ui/app-api";
import { readableChannelIds } from "./channels";
import { openDm } from "./dms";
import { NotFoundError, ValidationError } from "./errors";
import { publishUserEvent } from "./events";
import type { Judge } from "./judge";
import { selectOneMessagePruned } from "./message-partition-query";
import { postPersonMessage } from "./messages";
import {
  type NotificationDeps,
  type NotificationLatest,
  type NotificationSource,
  type NotificationView,
  notificationCounts,
  notificationSnippet,
} from "./notifications";
import { requirePermission } from "./organizations";
import { maskCredentials } from "./tool-detail";

const { approvals, artifacts, issues, kanbanCards, messages, notifications } = schema;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_CARD_ITEMS = 6;

export const ROUTINE_ALERT_REF_KINDS = ["approval", "task", "file", "card", "message", "url"] as const;
export type RoutineAlertRefKind = (typeof ROUTINE_ALERT_REF_KINDS)[number];

/** Typed reference to where a routine alert's pending item lives (validated server-side, doug-0165 addendum). */
export interface RoutineAlertRef {
  kind: RoutineAlertRefKind;
  id?: string;
  url?: string;
  label?: string;
}

export interface RoutineAlertCardDiff {
  kind: "diff";
  before: { title: string; detail?: string };
  after: { title: string; detail?: string };
  primaryAction?: string;
  secondaryAction?: string;
  whereLabel?: string;
}

export interface RoutineAlertCardConversation {
  kind: "conversation";
  from: string;
  channel?: string;
  incoming?: string;
  draft: string;
  time?: string;
  primaryAction?: string;
  secondaryAction?: string;
  whereLabel?: string;
}

export interface RoutineAlertCardBudget {
  kind: "budget";
  current: string;
  proposed: string;
  note?: string;
  series?: number[];
  seriesLabel?: string;
  primaryAction?: string;
  secondaryAction?: string;
  whereLabel?: string;
}

export interface RoutineAlertCardChoices {
  kind: "choices";
  options: { label: string; detail?: string; recommended?: boolean }[];
  primaryAction?: string;
  secondaryAction?: string;
  whereLabel?: string;
}

export interface RoutineAlertCardChecklist {
  kind: "checklist";
  items: { label: string; detail?: string; tag?: string }[];
  primaryAction?: string;
  secondaryAction?: string;
  whereLabel?: string;
}

export interface RoutineAlertCardRelease {
  kind: "release";
  branch: string;
  summary?: string;
  checks?: { label: string; tone?: "ok" | "warn" | "bad" }[];
  primaryAction?: string;
  secondaryAction?: string;
  whereLabel?: string;
}

export interface RoutineAlertCardAccess {
  kind: "access";
  target: string;
  scopes?: string[];
  primaryAction?: string;
  secondaryAction?: string;
  whereLabel?: string;
}

export interface RoutineAlertCardMedia {
  kind: "media";
  items: { title: string; channel?: string; when?: string; preview?: string }[];
  primaryAction?: string;
  secondaryAction?: string;
  whereLabel?: string;
}

/** Structured, sanitized visual card payload for ready-to-decide routine alerts (doug-0165 addendum). */
export type RoutineAlertCard =
  | RoutineAlertCardDiff
  | RoutineAlertCardConversation
  | RoutineAlertCardBudget
  | RoutineAlertCardChoices
  | RoutineAlertCardChecklist
  | RoutineAlertCardRelease
  | RoutineAlertCardAccess
  | RoutineAlertCardMedia;

/** The person's latest reply to a routine alert, kept on the notification row and fed into the next run's brief. */
export type RoutineAlertReply = AppApi.RoutineAlertReply;

/** Carried on `message.meta.alertRef` when a person replies to a `routine_alert` in the agent's DM. */
export type AlertMessageRef = AppApi.AlertMessageRef;

const cleanStr = (v: unknown, max: number): string =>
  typeof v === "string" ? maskCredentials(v.trim()).slice(0, max) : "";

const isSafeHttpsUrl = (raw: string): boolean => {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && Boolean(u.hostname);
  } catch {
    return false;
  }
};

/** Cleans an optional `alerts[].ref` from `hand_off`; invalid shapes are dropped quietly rather than blocking the alert. */
export function cleanAlertRef(raw: unknown): RoutineAlertRef | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const kind = typeof r.kind === "string" ? (r.kind.trim().toLowerCase() as RoutineAlertRefKind) : null;
  if (!kind || !(ROUTINE_ALERT_REF_KINDS as readonly string[]).includes(kind)) return undefined;
  const label = cleanStr(r.label, 80) || undefined;
  if (kind === "url") {
    const url = cleanStr(r.url, 500);
    if (!url || !isSafeHttpsUrl(url)) return undefined;
    return { kind, url, ...(label ? { label } : {}) };
  }
  const id = cleanStr(r.id, 80);
  if (!id) return undefined;
  return { kind, id, ...(label ? { label } : {}) };
}

/** Cleans an optional `alerts[].card` from `hand_off`; bounded and credential-masked. */
export function cleanAlertCard(raw: unknown): RoutineAlertCard | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const kind = typeof r.kind === "string" ? r.kind.trim().toLowerCase() : "";
  const primaryAction = cleanStr(r.primaryAction ?? r.primary_action, 60) || undefined;
  const secondaryAction = cleanStr(r.secondaryAction ?? r.secondary_action, 60) || undefined;
  const whereLabel = cleanStr(r.whereLabel ?? r.where_label, 80) || undefined;
  const common = {
    ...(primaryAction ? { primaryAction } : {}),
    ...(secondaryAction ? { secondaryAction } : {}),
    ...(whereLabel ? { whereLabel } : {}),
  };

  if (kind === "diff") {
    const b = r.before && typeof r.before === "object" ? (r.before as Record<string, unknown>) : null;
    const a = r.after && typeof r.after === "object" ? (r.after as Record<string, unknown>) : null;
    const bt = cleanStr(b?.title, 120);
    const at = cleanStr(a?.title, 120);
    if (!bt || !at) return undefined;
    const bd = cleanStr(b?.detail, 140) || undefined;
    const ad = cleanStr(a?.detail, 140) || undefined;
    return {
      kind: "diff",
      before: { title: bt, ...(bd ? { detail: bd } : {}) },
      after: { title: at, ...(ad ? { detail: ad } : {}) },
      ...common,
    };
  }

  if (kind === "conversation") {
    const from = cleanStr(r.from, 80);
    const draft = cleanStr(r.draft, 400);
    if (!from || !draft) return undefined;
    const channel = cleanStr(r.channel, 60) || undefined;
    const incoming = cleanStr(r.incoming, 320) || undefined;
    const time = cleanStr(r.time, 24) || undefined;
    return {
      kind: "conversation",
      from,
      draft,
      ...(channel ? { channel } : {}),
      ...(incoming ? { incoming } : {}),
      ...(time ? { time } : {}),
      ...common,
    };
  }

  if (kind === "budget") {
    const current = cleanStr(r.current, 48);
    const proposed = cleanStr(r.proposed, 48);
    if (!current || !proposed) return undefined;
    const note = cleanStr(r.note, 140) || undefined;
    const seriesLabel = cleanStr(r.seriesLabel ?? r.series_label, 80) || undefined;
    const series = Array.isArray(r.series)
      ? r.series.filter((n): n is number => typeof n === "number" && Number.isFinite(n)).slice(0, 12)
      : undefined;
    return {
      kind: "budget",
      current,
      proposed,
      ...(note ? { note } : {}),
      ...(series && series.length >= 2 ? { series } : {}),
      ...(seriesLabel ? { seriesLabel } : {}),
      ...common,
    };
  }

  if (kind === "choices" && Array.isArray(r.options)) {
    const options = r.options
      .slice(0, 4)
      .map((o) => {
        if (!o || typeof o !== "object") return null;
        const item = o as Record<string, unknown>;
        const label = cleanStr(item.label, 120);
        if (!label) return null;
        const detail = cleanStr(item.detail, 140) || undefined;
        return { label, ...(detail ? { detail } : {}), ...(item.recommended === true ? { recommended: true } : {}) };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
    if (options.length === 0) return undefined;
    return { kind: "choices", options, ...common };
  }

  if (kind === "checklist" && Array.isArray(r.items)) {
    const items = r.items
      .slice(0, MAX_CARD_ITEMS)
      .map((o) => {
        if (!o || typeof o !== "object") return null;
        const item = o as Record<string, unknown>;
        const label = cleanStr(item.label, 120);
        if (!label) return null;
        const detail = cleanStr(item.detail, 140) || undefined;
        const tag = cleanStr(item.tag, 32) || undefined;
        return { label, ...(detail ? { detail } : {}), ...(tag ? { tag } : {}) };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
    if (items.length === 0) return undefined;
    return { kind: "checklist", items, ...common };
  }

  if (kind === "release") {
    const branch = cleanStr(r.branch, 120);
    if (!branch) return undefined;
    const summary = cleanStr(r.summary, 160) || undefined;
    const checks = Array.isArray(r.checks)
      ? r.checks
          .slice(0, 5)
          .map((c) => {
            if (!c || typeof c !== "object") return null;
            const item = c as Record<string, unknown>;
            const label = cleanStr(item.label, 60);
            if (!label) return null;
            const tone: "ok" | "warn" | "bad" | undefined =
              item.tone === "ok" || item.tone === "warn" || item.tone === "bad" ? item.tone : undefined;
            return { label, ...(tone ? { tone } : {}) };
          })
          .filter((x): x is NonNullable<typeof x> => x !== null)
      : undefined;
    return {
      kind: "release",
      branch,
      ...(summary ? { summary } : {}),
      ...(checks && checks.length > 0 ? { checks } : {}),
      ...common,
    };
  }

  if (kind === "access") {
    const target = cleanStr(r.target, 140);
    if (!target) return undefined;
    const scopes = Array.isArray(r.scopes)
      ? r.scopes
          .map((s) => cleanStr(s, 60))
          .filter(Boolean)
          .slice(0, 6)
      : undefined;
    return { kind: "access", target, ...(scopes && scopes.length > 0 ? { scopes } : {}), ...common };
  }

  if (kind === "media" && Array.isArray(r.items)) {
    const items = r.items
      .slice(0, MAX_CARD_ITEMS)
      .map((o) => {
        if (!o || typeof o !== "object") return null;
        const item = o as Record<string, unknown>;
        const title = cleanStr(item.title, 100);
        if (!title) return null;
        const channel = cleanStr(item.channel, 48) || undefined;
        const when = cleanStr(item.when, 48) || undefined;
        const preview = cleanStr(item.preview, 120) || undefined;
        return {
          title,
          ...(channel ? { channel } : {}),
          ...(when ? { when } : {}),
          ...(preview ? { preview } : {}),
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
    if (items.length === 0) return undefined;
    return { kind: "media", items, ...common };
  }

  return undefined;
}

/**
 * Validates and resolves an alert's typed reference against the organization and recipient's visibility.
 * Invalid, cross-org or inaccessible references return `{}` so the alert still delivers safely.
 */
export async function resolveRoutineAlertRef(
  db: Executor,
  orgId: string,
  userId: string,
  ref: RoutineAlertRef | undefined,
): Promise<Partial<NotificationSource>> {
  if (!ref) return {};
  const label = ref.label ? { refLabel: ref.label } : {};

  if (ref.kind === "url") {
    if (!ref.url || !isSafeHttpsUrl(ref.url)) return {};
    return { url: ref.url, ...label };
  }

  const id = ref.id?.trim() ?? "";
  if (!id) return {};

  if (ref.kind === "approval") {
    if (!UUID_RE.test(id)) return {};
    const [row] = await db
      .select({ id: approvals.id, channelId: approvals.channelId, title: approvals.title })
      .from(approvals)
      .where(and(eq(approvals.id, id), eq(approvals.orgId, orgId)))
      .limit(1);
    if (!row) return {};
    const readable = await readableChannelIds(db, orgId, userId, [row.channelId]);
    if (!readable.has(row.channelId)) return {};
    return { approvalId: row.id, refLabel: ref.label ?? row.title.slice(0, 80) };
  }

  if (ref.kind === "task") {
    const byNum = /^\d+$/.test(id) ? Number(id) : null;
    if (byNum === null && !UUID_RE.test(id)) return {};
    const [row] = await db
      .select({ id: issues.id, number: issues.number, title: issues.title, channelId: issues.channelId })
      .from(issues)
      .where(and(eq(issues.orgId, orgId), byNum !== null ? eq(issues.number, byNum) : eq(issues.id, id)))
      .limit(1);
    if (!row) return {};
    if (row.channelId) {
      const readable = await readableChannelIds(db, orgId, userId, [row.channelId]);
      if (!readable.has(row.channelId)) return {};
    }
    return {
      issueId: row.id,
      issueNumber: row.number,
      refLabel: ref.label ?? `#${row.number} ${row.title}`.slice(0, 80),
    };
  }

  if (ref.kind === "file") {
    if (!UUID_RE.test(id)) return {};
    const [row] = await db
      .select({ id: artifacts.id, title: artifacts.title, channelId: artifacts.channelId, share: artifacts.share })
      .from(artifacts)
      .where(and(eq(artifacts.id, id), eq(artifacts.orgId, orgId), isNull(artifacts.deletedAt)))
      .limit(1);
    if (!row) return {};
    if (row.share === "conversation" && row.channelId) {
      const readable = await readableChannelIds(db, orgId, userId, [row.channelId]);
      if (!readable.has(row.channelId)) return {};
    }
    return { artifactId: row.id, refLabel: ref.label ?? row.title.slice(0, 80) };
  }

  if (ref.kind === "card") {
    if (!UUID_RE.test(id)) return {};
    const [row] = await db
      .select({ id: kanbanCards.id, boardId: kanbanCards.boardId, title: kanbanCards.title })
      .from(kanbanCards)
      .where(and(eq(kanbanCards.id, id), eq(kanbanCards.orgId, orgId), isNull(kanbanCards.archivedAt)))
      .limit(1);
    if (!row) return {};
    return { boardId: row.boardId, cardId: row.id, refLabel: ref.label ?? row.title.slice(0, 80) };
  }

  if (ref.kind === "message") {
    if (!UUID_RE.test(id)) return {};
    const row = await selectOneMessagePruned(id, (bound) =>
      db
        .select({ id: messages.id, channelId: messages.channelId, threadId: messages.threadId })
        .from(messages)
        .where(and(eq(messages.id, id), eq(messages.orgId, orgId), isNull(messages.deletedAt), bound))
        .limit(1),
    );
    if (!row) return {};
    const readable = await readableChannelIds(db, orgId, userId, [row.channelId]);
    if (!readable.has(row.channelId)) return {};
    return {
      channelId: row.channelId,
      ...(row.threadId ? { threadId: row.threadId } : {}),
      messageId: row.id,
      ...label,
    };
  }

  return {};
}

/** Reads `meta.alertRef` from a message when valid; null otherwise. */
export function alertRefOf(meta: unknown): AlertMessageRef | null {
  if (!meta || typeof meta !== "object") return null;
  const raw = (meta as Record<string, unknown>).alertRef;
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const key = typeof r.key === "string" ? r.key.trim() : "";
  const title = typeof r.title === "string" ? r.title.trim() : "";
  if (!key || !title) return null;
  return {
    key,
    title,
    ...(typeof r.routineId === "string" && r.routineId ? { routineId: r.routineId } : {}),
    ...(typeof r.routineName === "string" && r.routineName ? { routineName: r.routineName } : {}),
  };
}

/** Context note read by an agent woken by a person's reply to a `routine_alert` (`attachedLine` in `context.ts`). */
export function alertRefLine(meta: unknown): string {
  const ref = alertRefOf(meta);
  if (!ref) return "";
  const from = ref.routineName ? ` from "${ref.routineName}"` : "";
  return `\n(in reply to routine alert "${ref.title}"${from} [key: ${ref.key}])`;
}

/**
 * Replies to a `routine_alert` from Decisões / Início (doug-0165 addendum 2026-12-15):
 * opens the person's DM with the alert's agent (`openDm`, checking `post` and `canTalkTo`), posts through
 * `postPersonMessage` with `meta.alertRef` so burst, steer and run-inbox run normally, and saves `latest.reply` on
 * the person's alert row without resolving it (`Feito` or the next routine run still resolves it).
 */
export async function replyRoutineAlert(
  deps: NotificationDeps & { pubsub: PubSub; judge?: Judge },
  userId: string,
  orgId: string,
  notificationId: string,
  input: { text: string },
): Promise<{ notification: NotificationView; messageId: string; channelId: string }> {
  await requirePermission(deps.db, userId, orgId, "post");
  const body = input.text.trim();
  if (!body) throw new ValidationError("Reply cannot be empty", "notifications.empty_reply");
  const [row] = await deps.db
    .select()
    .from(notifications)
    .where(and(eq(notifications.id, notificationId), eq(notifications.orgId, orgId), eq(notifications.userId, userId)))
    .limit(1);
  if (!row) throw new NotFoundError("Notification not found");
  if (row.kind !== "routine_alert")
    throw new ValidationError("Only routine alerts accept direct alert replies", "notifications.not_routine_alert");

  const src = row.source as NotificationSource;
  const lat = row.latest as NotificationLatest;
  const agentId =
    (typeof lat.executorAgentId === "string" && UUID_RE.test(lat.executorAgentId) ? lat.executorAgentId : null) ??
    (typeof src.agentId === "string" && UUID_RE.test(src.agentId) ? src.agentId : null) ??
    (row.actors[0]?.type === "agent" ? row.actors[0].id : null);
  if (!agentId) throw new ValidationError("This alert has no agent to reply to", "notifications.no_agent");

  const dm = await openDm(deps.db, userId, orgId, { agentId }, { pubsub: deps.pubsub });
  const keyPrefix = src.routineId ? `routine-alert:${src.routineId}:` : "";
  const alertKey =
    keyPrefix && row.groupKey.startsWith(keyPrefix) ? row.groupKey.slice(keyPrefix.length) : row.groupKey;
  const alertRef: AlertMessageRef = {
    ...(src.routineId ? { routineId: src.routineId } : {}),
    key: alertKey,
    title: lat.title ?? lat.text ?? alertKey,
    ...(src.label ? { routineName: src.label } : {}),
  };

  const posted = await postPersonMessage(deps, userId, orgId, dm.id, {
    body,
    meta: { alertRef },
  });

  const now = deps.now?.() ?? new Date();
  const reply: RoutineAlertReply = {
    text: notificationSnippet(body),
    at: now.toISOString(),
    messageId: posted.id,
    channelId: dm.id,
  };
  const nextLatest: NotificationLatest = { ...lat, reply };
  const [updated] = await deps.db
    .update(notifications)
    .set({
      latest: nextLatest as Record<string, unknown>,
      readAt: row.readAt ?? now,
      updatedAt: now,
    })
    .where(eq(notifications.id, row.id))
    .returning();
  const finalRow = updated ?? {
    ...row,
    latest: nextLatest as Record<string, unknown>,
    readAt: row.readAt ?? now,
    updatedAt: now,
  };
  const view: NotificationView = {
    id: finalRow.id,
    kind: finalRow.kind as NotificationView["kind"],
    waiting: finalRow.waiting,
    actors: finalRow.actors,
    count: finalRow.count,
    source: finalRow.source as NotificationSource,
    latest: finalRow.latest as NotificationLatest,
    readAt: finalRow.readAt?.toISOString() ?? null,
    doneAt: finalRow.doneAt?.toISOString() ?? null,
    snoozedUntil: finalRow.snoozedUntil?.toISOString() ?? null,
    createdAt: finalRow.createdAt.toISOString(),
    updatedAt: finalRow.updatedAt.toISOString(),
  };

  if (!finalRow.doneAt) {
    await publishUserEvent(deps.pubsub, orgId, userId, {
      type: "notification.upserted",
      notification: view,
      alert: false,
    });
  }
  const counts = await notificationCounts(deps, userId, orgId);
  await publishUserEvent(deps.pubsub, orgId, userId, {
    type: "notification.counts",
    unread: counts.unread,
    waiting: counts.waiting,
  });
  return { notification: view, messageId: posted.id, channelId: dm.id };
}
