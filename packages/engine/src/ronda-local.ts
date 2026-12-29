import type { PubSub } from "@dougbot/adapters";
import { and, type Database, eq, isNull, schema, sql } from "@dougbot/db";
import { en, proactivityEn, proactivityPtBR, ptBR } from "@dougbot/i18n";
import { PROACTIVE_TOPICS } from "@dougbot/ui/proactivity";
import { reviewOwner } from "./connection-review";
import { publishMessageCreated } from "./events";
import { routineDeliveryBlock } from "./hand-off";
import { insertMessageWithRuns, messageView } from "./messages";
import { type ClaimMemo, claimInitiative, type planInitiatives } from "./proactive-delivery";
import { proactiveSettings } from "./proactivity";
import { personLocale } from "./requester";
import { readsAlone } from "./right-hand";
import { localCheck, localRondaEvent } from "./ronda";
import { isRondaTarget } from "./ronda-changes";
import type { RoutineBrief } from "./routine-brief";
import { afterRoutineRunEnded } from "./routine-ledger";

const { routineRuns, routines } = schema;
type Plan = Awaited<ReturnType<typeof planInitiatives>>;

/** Re-read the current choice on every claim, including a model turn or report waiting for a reset. */
export async function scheduledCheckRevoked(db: Database, orgId: string, slotId: string) {
  const [row] = await db
    .select({
      trigger: routineRuns.trigger,
      event: routineRuns.event,
      agentId: routines.agentId,
      target: routines.target,
      proactivity: routines.proactivity,
      active: routines.active,
      deleted: routines.deletedAt,
      userId: routines.createdByUserId,
    })
    .from(routineRuns)
    .innerJoin(routines, eq(routines.id, routineRuns.routineId))
    .where(and(eq(routineRuns.orgId, orgId), eq(routineRuns.id, slotId)));
  if (!row) return false;
  const review = row.proactivity?.reviewId;
  if (typeof review === "string") {
    // Older clients created a first "manual" turn even when the offer was on by default.
    if (!row.userId || row.deleted || !row.active || !reviewAuthorized(row.proactivity, row)) return true;
    return !(await reviewOwner(db, orgId, row.userId, review, row.agentId));
  }
  if (row.trigger === "manual") return false;
  if (!isRondaTarget(row.target)) return row.event?.type === "ronda.changes";
  if (localCheck(row, row.trigger) || !row.active || row.deleted || !row.userId || row.proactivity?.level === "off")
    return true;
  const { prefs } = await proactiveSettings(db, orgId, row.userId);
  return !prefs.enabled || !prefs.sources.length || PROACTIVE_TOPICS.every((topic) => prefs.topics[topic] === "off");
}

export function reviewAuthorized(
  proactivity: typeof routines.$inferSelect.proactivity,
  slot: Pick<typeof routineRuns.$inferSelect, "trigger" | "event">,
) {
  return proactivity?.scheduledAi === true || (slot.trigger === "manual" && slot.event?.reviewRequested === true);
}

/**
 * A scheduled pass ends here, before a brief, judge or agent can be started. Use only labels and
 * counts for the private notice. Source text can contain third-party instructions and mentions.
 */
export async function finishLocalCheck(
  deps: { db: Database; pubsub: PubSub },
  orgId: string,
  agentId: string,
  brief: RoutineBrief,
  event: Record<string, unknown>,
  cards: readonly string[],
  cardMessageId: string | null,
) {
  const { routineId, routineRunId, creatorUserId } = brief;
  if (!creatorUserId) return false;
  const plan = event.proactive as Plan;
  const now = new Date();
  const result = await deps.db.transaction(async (tx) => {
    const [slot] = await tx
      .select({ id: routineRuns.id })
      .from(routineRuns)
      .where(and(eq(routineRuns.id, routineRunId), eq(routineRuns.status, "starting"), isNull(routineRuns.finishedAt)))
      .for("update");
    if (!slot) return null;
    const [current] = await tx.select().from(routines).where(eq(routines.id, routineId)).for("update");
    if (
      !current?.active ||
      current.deletedAt ||
      current.createdByUserId !== creatorUserId ||
      current.agentId !== agentId ||
      !(await readsAlone(tx, brief.deliverTo.channelId, creatorUserId, agentId)) ||
      (await routineDeliveryBlock(tx, brief))
    )
      return null;

    const claimMemo: ClaimMemo = {};
    // Sector cards already covered these items. Group remaining notices into one DM.
    if (cardMessageId && cards.includes("whatsapp")) {
      // The per-account scan can see the same chat. Claim the shared keys under the briefing
      // without consuming a second interruption or marking the rest of the digest as read.
      const cardIds: string[] = [];
      for (const signal of plan.picks.filter((p) => p.source === "whatsapp" && p.topic !== "commitments")) {
        const decision = await claimInitiative(tx, {
          orgId,
          agentId,
          runId: routineRunId,
          brief,
          now,
          text: "WhatsApp",
          event: { ...event, proactive: { picks: [signal], digest: [] } },
          memo: claimMemo,
        });
        if (decision.kind === "post" && decision.id) cardIds.push(decision.id);
      }
      if (cardIds.length) {
        await tx.execute(sql`update proactive_initiatives set message_id=${cardMessageId}
          where id in (${sql.join(
            cardIds.map((id) => sql`${id}::uuid`),
            sql`,`,
          )}) and org_id=${orgId} and run_id=${routineRunId}`);
      }
    }
    const picks = plan.picks.filter(
      (p) =>
        (!cards.includes(p.source) || p.topic === "commitments") &&
        (event.level !== "conservative" || p.urgent || event.opening),
    );
    const digest = plan.digest;
    const post = async () => {
      if (!picks.length && !digest.length) return null;
      const pt = (await personLocale(tx, creatorUserId)).startsWith("pt");
      const labels = pt ? ptBR : en;
      const words = pt ? proactivityPtBR : proactivityEn;
      const lines: string[] = [];
      const ids: string[] = [];
      const { review: _review, ...signalBrief } = brief;
      // Claim each line independently. A revoked, duplicate or digest-only
      // item cannot block another source or appear in an immediate message.
      for (const pick of picks) {
        if (!pick.notice && lines.length) continue;
        const text = pick.notice
          ? pt
            ? pick.notice.pt
            : pick.notice.en
          : `${labels.ronda.sectors[pick.source]} · ${words.topics[pick.topic]}`;
        const decision = await claimInitiative(tx, {
          orgId,
          agentId,
          runId: routineRunId,
          brief: signalBrief,
          text,
          now,
          localLine: lines.length >= 3 ? "digest" : lines.length ? "append" : "first",
          event: { ...event, proactive: { picks: [pick], digest: lines.length ? [] : digest } },
          memo: claimMemo,
        });
        if (decision.kind !== "post" || !decision.id) continue;
        ids.push(decision.id);
        lines.push(text);
      }
      if (!lines.length) {
        if (!digest.length) return null;
        const decision = await claimInitiative(tx, {
          orgId,
          agentId,
          runId: routineRunId,
          brief: signalBrief,
          text: words.follow,
          now,
          event: { ...event, proactive: { picks: [], digest } },
          memo: claimMemo,
        });
        if (decision.kind !== "post") return null;
      }
      if (digest.length) {
        lines.push(`${words.follow} · ${digest.length}`);
        // Only local templates are suitable for a lock-screen preview.
        for (const entry of digest) if (entry.localNotice) lines.push(entry.text);
      }
      const body = lines.join("\n");
      const { message } = await insertMessageWithRuns(
        tx,
        {
          orgId,
          channelId: brief.deliverTo.channelId,
          threadId: null,
          author: { type: "agent", agentId, runId: null, hop: 0, stretchId: null },
          body,
          meta: {
            routine: { id: routineId, name: brief.name, runId: routineRunId },
            ...(ids[0] ? { proactiveId: ids[0] } : {}),
          },
        },
        { startRuns: false, localReport: true },
      );
      if (ids.length)
        await tx.execute(sql`update proactive_initiatives set message_id=${message.id}
        where id in (${sql.join(
          ids.map((id) => sql`${id}::uuid`),
          sql`,`,
        )}) and org_id=${orgId} and run_id=${routineRunId}`);
      return message;
    };
    const message = await post();
    const messageId = message?.id ?? cardMessageId;
    const status = messageId ? "reported" : "silent";
    await tx
      .update(routineRuns)
      .set({
        status,
        finishedAt: now,
        messageId,
        summary: message?.body ?? "",
        event: { ...localRondaEvent(event), ...(cards.length ? { cards } : {}) },
      })
      .where(eq(routineRuns.id, routineRunId));
    await tx.update(routines).set({ lastRunAt: now, updatedAt: now }).where(eq(routines.id, routineId));
    return { status, message };
  });
  if (!result) return false;
  if (result.message) await publishMessageCreated(deps.pubsub, messageView(result.message));
  await afterRoutineRunEnded(deps, { orgId, routineId, routineRunId, status: result.status, code: null, event });
  return true;
}
