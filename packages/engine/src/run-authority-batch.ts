import { and, type Executor, eq, gte, inArray, schema } from "@dougbot/db";
import {
  type AuthorityRun,
  type MessageRoot,
  type RunAuthority,
  type RunHeader,
  runAuthority,
  steeredByOf,
  transcriptKeys,
  UUID,
} from "./authority";
import { caches, cachesEnabled } from "./cache";
import { ownTyped } from "./message-origin";
import { minUuidv7PartitionFloor } from "./partition-bounds";
import { type RoutineBrief, routineBriefOf } from "./routine-brief";

const { agentRuns, messages } = schema;

/** Maximum batched BFS hops before falling back to per-run `runAuthority`. */
const MAX_BATCH_HOPS = 6;

type MessageLink = {
  id: string;
  authorType: string;
  authorUserId: string | null;
  agentRunId: string | null;
  meta: Record<string, unknown>;
  origin: schema.MessageOrigin;
};

const noticeOf = (meta: Record<string, unknown>) =>
  meta.notice as { kind?: unknown; refs?: Record<string, unknown> } | undefined;

function returnsTo(meta: Record<string, unknown>): string | null {
  for (const link of [noticeOf(meta)?.refs, meta.machineTask, meta.machineAccess, meta.usageWait]) {
    const runId = (link as { runId?: unknown } | undefined)?.runId;
    if (typeof runId === "string" && UUID.test(runId)) return runId;
  }
  return null;
}

function isRoutinePostRef(m: MessageLink): boolean {
  const routine = m.meta.routine as { runId?: unknown } | undefined;
  return !m.agentRunId && !m.meta.reminder && typeof routine?.runId === "string" && UUID.test(routine.runId);
}

/**
 * Classifies a message without following parent runs (`walkRoot` direct cases).
 * Returns `{ root }` when resolved immediately, `{ nextRunId }` when a parent run hop is needed,
 * or `"fallback"` for rare routine-post links handled by `runAuthority`.
 */
function classifyMessageLink(
  m: MessageLink,
): { kind: "resolved"; root: MessageRoot } | { kind: "hop"; nextRunId: string } | { kind: "fallback" } {
  if (m.authorType === "app") {
    const appId = (m.meta.app as { id?: unknown } | undefined)?.id;
    return { kind: "resolved", root: typeof appId === "string" ? { kind: "app", appId } : { kind: "agent" } };
  }
  if (m.authorType === "person") {
    if (routineBriefOf(m.meta) || m.meta.background === true) {
      return { kind: "resolved", root: { kind: "routine", briefMessageId: m.id } };
    }
    if (!m.authorUserId) return { kind: "resolved", root: { kind: "agent" } };
    return {
      kind: "resolved",
      root: ownTyped(m)
        ? { kind: "person", personId: m.authorUserId, ...(m.meta.googleDoc ? { docRequestId: m.id } : {}) }
        : { kind: "person", personId: m.authorUserId, relayed: true },
    };
  }
  const notice = noticeOf(m.meta);
  if (notice?.kind === "routine_handoff") {
    const runId = notice.refs?.runId;
    return {
      kind: "resolved",
      root: { kind: "routine_report", backgroundRunId: typeof runId === "string" ? runId : null },
    };
  }
  if (notice?.kind === "team_incident" && m.meta.incidentRetry !== true) {
    return { kind: "resolved", root: { kind: "agent" } };
  }
  const meetingSessionId = notice?.refs?.meetingSessionId;
  if (
    notice?.kind === "meeting_request" ||
    (notice?.kind === "wait_result" && typeof meetingSessionId === "string" && meetingSessionId)
  ) {
    const sessionId = typeof meetingSessionId === "string" ? meetingSessionId : "";
    return {
      kind: "resolved",
      root:
        notice.kind === "meeting_request" ? { kind: "meeting", sessionId, live: true } : { kind: "meeting", sessionId },
    };
  }
  if (
    notice?.kind === "github_event" ||
    notice?.kind === "work_follow_up" ||
    notice?.kind === "review_decision" ||
    notice?.kind === "portal_watch"
  ) {
    const personId = notice.refs?.personId;
    if (typeof personId !== "string" || !personId) return { kind: "resolved", root: { kind: "agent" } };
    return {
      kind: "resolved",
      root: notice.refs?.relayed === "1" ? { kind: "person", personId, relayed: true } : { kind: "person", personId },
    };
  }
  const nextRunId = returnsTo(m.meta) ?? m.agentRunId;
  if (nextRunId) return { kind: "hop", nextRunId };
  if (isRoutinePostRef(m)) return { kind: "fallback" };
  return { kind: "resolved", root: { kind: "agent" } };
}

/** Fetches message links by id in one batch, using UUIDv7 partition pruning with an unpruned fallback for misses. */
async function fetchMessageLinks(
  db: Executor,
  orgId: string,
  ids: readonly string[],
  out: Map<string, MessageLink>,
): Promise<void> {
  const missing: string[] = [];
  const useCache = cachesEnabled() && !("rollback" in db);
  for (const id of ids) {
    if (out.has(id)) continue;
    if (useCache) {
      const cached = caches.recentMessages.get(`${orgId}:${id}`) as Omit<MessageLink, "id"> | undefined;
      if (cached) {
        out.set(id, { id, ...cached });
        continue;
      }
    }
    missing.push(id);
  }
  if (missing.length === 0) return;

  const unique = [...new Set(missing)];
  const floor = minUuidv7PartitionFloor(unique);
  const cols = {
    id: messages.id,
    authorType: messages.authorType,
    authorUserId: messages.authorUserId,
    agentRunId: messages.agentRunId,
    meta: messages.meta,
    origin: messages.origin,
  };
  const rows = await db
    .select(cols)
    .from(messages)
    .where(
      and(eq(messages.orgId, orgId), inArray(messages.id, unique), floor ? gte(messages.createdAt, floor) : undefined),
    );
  for (const r of rows) out.set(r.id, r as MessageLink);

  // Unpruned fallback only for ids not found inside the UUIDv7 window (backdated fixtures / imported rows).
  if (floor && rows.length < unique.length) {
    const stillMissing = unique.filter((id) => !out.has(id));
    if (stillMissing.length > 0) {
      const fallbackRows = await db
        .select(cols)
        .from(messages)
        .where(and(eq(messages.orgId, orgId), inArray(messages.id, stillMissing)));
      for (const r of fallbackRows) out.set(r.id, r as MessageLink);
    }
  }
}

async function fetchRunHeaders(
  db: Executor,
  orgId: string,
  ids: readonly string[],
  out: Map<string, RunHeader>,
): Promise<void> {
  const missing: string[] = [];
  const useCache = cachesEnabled() && !("rollback" in db);
  for (const id of ids) {
    if (out.has(id)) continue;
    if (useCache) {
      const cached = caches.runHeaders.get(`${orgId}:${id}`) as RunHeader | undefined;
      if (cached) {
        out.set(id, cached);
        continue;
      }
    }
    missing.push(id);
  }
  if (missing.length === 0) return;
  const unique = [...new Set(missing)];
  const rows = await db
    .select({
      id: agentRuns.id,
      orgId: agentRuns.orgId,
      agentId: agentRuns.agentId,
      channelId: agentRuns.channelId,
      threadRootId: agentRuns.threadRootId,
      triggerMessageId: agentRuns.triggerMessageId,
      background: agentRuns.background,
    })
    .from(agentRuns)
    .where(and(eq(agentRuns.orgId, orgId), inArray(agentRuns.id, unique)));
  for (const r of rows) out.set(r.id, r);
}

/**
 * Resolves `RunAuthority` for a batch of runs in `orgId` with O(hops) batched SQL queries instead of O(runs).
 * Matches `runAuthority` / `runAuthorityById` semantics for every direct, multi-hop, routine, steered, app and
 * meeting run, falling back to `runAuthority` only for unusual chains deeper than `MAX_BATCH_HOPS`.
 */
export async function runAuthoritiesBatch(
  db: Executor,
  orgId: string,
  runs: readonly (AuthorityRun & { transcriptLoaded?: boolean })[],
  options: {
    /** Skip `feedingBrief` resolution for unattended routine/routine_report roots when caller ignores `brief`. */
    skipFeedingBrief?: boolean;
    /** When true, load `steeredBy`/`steeredRelayed` in 1 batch for unattended runs whose transcript wasn't loaded. */
    loadMissingSteered?: boolean;
  } = {},
): Promise<Map<string, RunAuthority>> {
  const result = new Map<string, RunAuthority>();
  if (runs.length === 0) return result;

  const msgById = new Map<string, MessageLink>();
  const runById = new Map<string, RunHeader>();
  const useCache = cachesEnabled() && !("rollback" in db);

  // Active walks: runId -> current messageId being walked for non-background runs.
  const activeMessageForRun = new Map<string, string>();
  const rootByRun = new Map<string, MessageRoot>();
  const fallbackRunIds = new Set<string>();

  const initialMsgIds: string[] = [];
  for (const r of runs) {
    if (r.background) {
      initialMsgIds.push(r.triggerMessageId);
      continue;
    }
    if (useCache) {
      const known = caches.messageRoots.get(`${orgId}:${r.triggerMessageId}`) as MessageRoot | undefined;
      if (known) {
        rootByRun.set(r.id, known);
        continue;
      }
    }
    activeMessageForRun.set(r.id, r.triggerMessageId);
    initialMsgIds.push(r.triggerMessageId);
  }

  // Round 0 + multi-hop BFS (1 messages query + 1 runs query per hop level).
  await fetchMessageLinks(db, orgId, initialMsgIds, msgById);

  for (const r of runs) {
    if (r.background) {
      const trigger = msgById.get(r.triggerMessageId);
      result.set(r.id, { kind: "routine", personId: null, brief: routineBriefOf(trigger?.meta) });
    }
  }

  for (let hop = 0; hop < MAX_BATCH_HOPS && activeMessageForRun.size > 0; hop++) {
    const hopRunForRun = new Map<string, string>();
    for (const [runId, msgId] of [...activeMessageForRun]) {
      const m = msgById.get(msgId);
      if (!m) {
        // Broken chain -> messageRoot returns { kind: "agent" }
        rootByRun.set(runId, { kind: "agent" });
        activeMessageForRun.delete(runId);
        continue;
      }
      const step = classifyMessageLink(m);
      if (step.kind === "resolved") {
        rootByRun.set(runId, step.root);
        activeMessageForRun.delete(runId);
      } else if (step.kind === "fallback") {
        fallbackRunIds.add(runId);
        activeMessageForRun.delete(runId);
      } else {
        hopRunForRun.set(runId, step.nextRunId);
      }
    }
    if (hopRunForRun.size === 0) break;

    await fetchRunHeaders(db, orgId, [...hopRunForRun.values()], runById);
    const nextMsgIds: string[] = [];
    for (const [runId, parentRunId] of hopRunForRun) {
      const parent = runById.get(parentRunId);
      if (!parent) {
        rootByRun.set(runId, { kind: "agent" });
        activeMessageForRun.delete(runId);
        continue;
      }
      if (parent.background) {
        rootByRun.set(runId, { kind: "routine", briefMessageId: parent.triggerMessageId });
        activeMessageForRun.delete(runId);
        continue;
      }
      if (useCache) {
        const known = caches.messageRoots.get(`${orgId}:${parent.triggerMessageId}`) as MessageRoot | undefined;
        if (known) {
          rootByRun.set(runId, known);
          activeMessageForRun.delete(runId);
          continue;
        }
      }
      activeMessageForRun.set(runId, parent.triggerMessageId);
      nextMsgIds.push(parent.triggerMessageId);
    }
    if (nextMsgIds.length > 0) await fetchMessageLinks(db, orgId, nextMsgIds, msgById);
  }

  // Anything still walking after MAX_BATCH_HOPS falls back to `runAuthority`.
  for (const runId of activeMessageForRun.keys()) fallbackRunIds.add(runId);

  // Check which resolved unattended runs need `steeredBy`/`steeredRelayed` fetched.
  const runMetaById = new Map(runs.map((r) => [r.id, r]));
  const needSteeredIds: string[] = [];
  for (const [runId, root] of rootByRun) {
    if (root.kind === "person" || root.kind === "app" || root.kind === "meeting") continue;
    const r = runMetaById.get(runId);
    if (!r) continue;
    if (options.loadMissingSteered && !r.transcriptLoaded && r.transcript === undefined) {
      needSteeredIds.push(runId);
    }
  }

  const steeredByRunId = new Map<string, Record<string, unknown> | null>();
  if (needSteeredIds.length > 0) {
    const rows = await db
      .select({ id: agentRuns.id, transcript: transcriptKeys("steeredBy", "steeredRelayed") })
      .from(agentRuns)
      .where(and(eq(agentRuns.orgId, orgId), inArray(agentRuns.id, needSteeredIds)));
    for (const r of rows) steeredByRunId.set(r.id, r.transcript);
  }

  // Check if any non-steered routine / routine_report roots need `feedingBrief`.
  const needBriefMsgIds: string[] = [];
  const needBgRunIds: string[] = [];
  const pendingBriefRuns: { runId: string; root: Extract<MessageRoot, { kind: "routine" | "routine_report" }> }[] = [];

  for (const [runId, root] of rootByRun) {
    if (root.kind === "person") {
      result.set(runId, root);
      continue;
    }
    if (root.kind === "app") {
      result.set(runId, { kind: "unattended", personId: null, reason: "app", appId: root.appId });
      continue;
    }
    if (root.kind === "meeting") {
      result.set(runId, {
        kind: "unattended",
        personId: null,
        reason: "meeting",
        meetingSessionId: root.sessionId,
        ...(root.live ? { meetingLive: true as const } : {}),
      });
      continue;
    }
    const r = runMetaById.get(runId);
    const transcript = steeredByRunId.has(runId) ? steeredByRunId.get(runId) : r?.transcript;
    const steeredBy = steeredByOf(transcript);
    if (steeredBy) {
      const relayed = transcript?.steeredRelayed === true;
      result.set(
        runId,
        relayed ? { kind: "person", personId: steeredBy, relayed: true } : { kind: "person", personId: steeredBy },
      );
      continue;
    }
    if (root.kind === "agent") {
      result.set(runId, { kind: "unattended", personId: null, reason: "agent" });
      continue;
    }
    if (options.skipFeedingBrief) {
      result.set(runId, { kind: "unattended", personId: null, reason: root.kind, brief: null });
      continue;
    }
    pendingBriefRuns.push({ runId, root });
    if (root.kind === "routine" && root.briefMessageId && !msgById.has(root.briefMessageId)) {
      needBriefMsgIds.push(root.briefMessageId);
    } else if (root.kind === "routine_report" && root.backgroundRunId && UUID.test(root.backgroundRunId)) {
      needBgRunIds.push(root.backgroundRunId);
    }
  }

  if (pendingBriefRuns.length > 0) {
    const bgBriefByRunId = new Map<string, RoutineBrief | null>();
    await Promise.all([
      needBriefMsgIds.length > 0 ? fetchMessageLinks(db, orgId, needBriefMsgIds, msgById) : Promise.resolve(),
      needBgRunIds.length > 0
        ? db
            .select({ id: agentRuns.id, meta: messages.meta })
            .from(agentRuns)
            .innerJoin(messages, and(eq(messages.orgId, agentRuns.orgId), eq(messages.id, agentRuns.triggerMessageId)))
            .where(
              and(
                eq(agentRuns.orgId, orgId),
                inArray(agentRuns.id, [...new Set(needBgRunIds)]),
                eq(agentRuns.background, true),
              ),
            )
            .then((rows) => {
              for (const row of rows) bgBriefByRunId.set(row.id, routineBriefOf(row.meta));
            })
        : Promise.resolve(),
    ]);
    for (const { runId, root } of pendingBriefRuns) {
      const brief =
        root.kind === "routine"
          ? root.briefMessageId
            ? routineBriefOf(msgById.get(root.briefMessageId)?.meta)
            : null
          : root.backgroundRunId && UUID.test(root.backgroundRunId)
            ? (bgBriefByRunId.get(root.backgroundRunId) ?? null)
            : null;
      result.set(runId, { kind: "unattended", personId: null, reason: root.kind, brief });
    }
  }

  // Fallback for rare routine-post or >6-hop chains.
  if (fallbackRunIds.size > 0) {
    await Promise.all(
      [...fallbackRunIds].map(async (runId) => {
        const r = runMetaById.get(runId);
        if (!r) return;
        const auth = await runAuthority(db, r).catch(() => null);
        if (auth) result.set(runId, auth);
      }),
    );
  }

  return result;
}
