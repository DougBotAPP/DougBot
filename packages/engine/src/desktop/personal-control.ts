import { and, eq, gte, isNull, lt, schema } from "@dougbot/db";
import { steeredInChannels, UUID } from "../authority";
import { ownTyped } from "../message-origin";
import { answeredByOthers } from "../personal-use";
import { isRightHand, readsAlone } from "../right-hand";
import { accountInUse } from "../standing";
import { APPROVAL_DETAIL_CHARS } from "../tools/gateway";
import { canonicalJson } from "../tools/json-schema";
import { onceInListing } from "../tools/listing-memo";
import type { ToolContext } from "../tools/types";

const { agentRuns, agents, liveVoiceSessions, messages, organizationMembers, users } = schema;

export const OWNER_ONLY =
  "Only the person who connected this computer can use their apps and screen, on their own interactive request. Never a teammate, admin or routine.";

const UUIDV7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MIN_UUIDV7_MS = Date.UTC(2020, 0, 1);
const MAX_UUIDV7_MS = Date.UTC(2100, 0, 1);

/** Extracts a padded `created_at` range from a UUIDv7 message id so PostgreSQL prunes monthly `messages` partitions. */
function uuidv7Bounds(id: string, padMs = 60 * 60_000): { from: Date; to: Date } | null {
  if (!UUIDV7.test(id)) return null;
  const ms = Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
  if (!Number.isFinite(ms) || ms < MIN_UUIDV7_MS || ms > MAX_UUIDV7_MS) return null;
  return { from: new Date(ms - padMs), to: new Date(ms + padMs) };
}

export function interactivePerson(ctx: ToolContext): Promise<string | null> {
  if (ctx.background || !UUID.test(ctx.runId) || !UUID.test(ctx.triggerMessageId)) return Promise.resolve(null);
  return onceInListing(`interactive:${ctx.orgId}:${ctx.agentId}:${ctx.runId}:${ctx.triggerMessageId}`, async () => {
    const bounds = uuidv7Bounds(ctx.triggerMessageId);
    const [trigger] = await ctx.db
      .select({
        builtin: agents.builtin,
        authorType: messages.authorType,
        person: messages.authorUserId,
        origin: messages.origin,
        meta: messages.meta,
        since: agentRuns.createdAt,
      })
      .from(agentRuns)
      .innerJoin(messages, and(eq(messages.orgId, agentRuns.orgId), eq(messages.id, agentRuns.triggerMessageId)))
      .innerJoin(agents, and(eq(agents.orgId, agentRuns.orgId), eq(agents.id, agentRuns.agentId)))
      .innerJoin(
        organizationMembers,
        and(eq(organizationMembers.orgId, agentRuns.orgId), eq(organizationMembers.userId, messages.authorUserId)),
      )
      .innerJoin(users, eq(users.id, organizationMembers.userId))
      .where(
        and(
          accountInUse,
          isNull(agents.archivedAt),
          isNull(agents.deletedAt),
          eq(agentRuns.orgId, ctx.orgId),
          eq(agentRuns.id, ctx.runId),
          eq(agentRuns.agentId, ctx.agentId),
          eq(agentRuns.channelId, ctx.channelId),
          eq(agentRuns.background, false),
          ctx.personalControl ? isNull(agentRuns.workId) : undefined,
          eq(messages.id, ctx.triggerMessageId),
          eq(messages.channelId, agentRuns.channelId),
          bounds ? gte(messages.createdAt, bounds.from) : undefined,
          bounds ? lt(messages.createdAt, bounds.to) : undefined,
        ),
      );
    if (!trigger?.person || !ownTyped(trigger)) return null;
    const { person, meta } = trigger;
    if (
      ctx.personalControl &&
      (meta.via !== "call" || meta.personalControl !== true || meta.controlMachineId !== ctx.personalControl.machineId)
    )
      return null;
    if (meta.background || meta.routineBrief || meta.callSummary || meta.liveRoomId) return null;
    if (meta.via === "call" || meta.liveSessionId !== undefined) {
      const sessionId = meta.liveSessionId;
      if (typeof sessionId !== "string" || !UUID.test(sessionId)) return null;
      const [session] = await ctx.db
        .select({ id: liveVoiceSessions.id })
        .from(liveVoiceSessions)
        .where(
          and(
            eq(liveVoiceSessions.id, sessionId),
            eq(liveVoiceSessions.orgId, ctx.orgId),
            eq(liveVoiceSessions.userId, person),
            eq(liveVoiceSessions.kind, "agent"),
            eq(liveVoiceSessions.agentId, ctx.agentId),
            eq(liveVoiceSessions.channelId, ctx.channelId),
            isNull(liveVoiceSessions.endedAt),
          ),
        );
      if (!session) return null;
    }
    const { db, orgId, agentId, runId, channelId } = ctx;
    // The trigger itself must be the member's direct request. No delegated or background authority can qualify.
    if (isRightHand(trigger) && !(await readsAlone(db, channelId, person, agentId))) return null;
    if (await steeredInChannels(db, orgId, person, [runId], [channelId], trigger.since)) return null;
    return (await answeredByOthers(db, orgId, person, [runId])) ? null : person;
  });
}

export interface PersonalComputer {
  machineId: string;
  machineName: string;
  ownerUserId: string;
}

export function controlCheck(input: Record<string, unknown>, computer: PersonalComputer) {
  const { personalMachineId, ...params } = input;
  if (personalMachineId !== undefined && personalMachineId !== computer.machineId)
    return { ok: false as const, message: OWNER_ONLY };
  if (canonicalJson(params).length > APPROVAL_DETAIL_CHARS)
    return { ok: false as const, message: "Shorten the action so the entire input fits on the approval card." };
  return { ok: true as const, data: { personalMachineId: computer.machineId } };
}

export function personalApprovers(computer: PersonalComputer, requestedBy: string | null) {
  if (requestedBy !== computer.ownerUserId) return { ok: false as const, message: OWNER_ONLY };
  return {
    ok: true as const,
    approvers: {
      userIds: [computer.ownerUserId],
      label: computer.machineName,
      requestedBy,
      requesterDecides: true,
      required: true,
      personal: true,
    },
  };
}

export function approvedControl(ctx: ToolContext, input: Record<string, unknown>, computer: PersonalComputer) {
  return (
    ctx.approved === true && ctx.approvedBy === computer.ownerUserId && input.personalMachineId === computer.machineId
  );
}
