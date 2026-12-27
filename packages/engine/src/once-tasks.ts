import type { PubSub } from "@dougbot/adapters";
import { and, type Database, type Executor, eq, isNull, rowsOf, schema, sql } from "@dougbot/db";
import { openPersonAgentDm } from "./dms";
import { publishMessageCreated } from "./events";
import { insertMessageWithRuns, messageView } from "./messages";
import { notifyRoutinePaused } from "./notification-producers";
import { can, getMembership, type Membership } from "./organizations";
import { enqueue } from "./outbox";
import { personCanPost, type RoutinePausedReason, routineCodeText } from "./routine-state";

/**
 * One-off scheduled tasks (docs/adr/doug-0153-one-off-scheduled-tasks.md): "envie uma mensagem pro John às 17h" is a
 * routine with `trigger_type` `once` that names its recipient when the person sets it up. Here: who it may reach, and
 * how its words go out by themselves at that time (`send_exact`).
 */

/** Who a one-off task is for, as the person named them when they set it up (ids, never names: checked then). */
export type OnceRecipient =
  | { kind: "dm"; userId: string }
  | { kind: "channel"; channelId: string }
  | { kind: "whatsapp"; chatId?: string; phone?: string; number?: string };

/** `send_exact`: its text goes out as it is, with no run; `run_agent`: the agent is asked to do it then. */
export type OnceDelivery = "run_agent" | "send_exact";

export const ONCE_DELIVERIES: readonly OnceDelivery[] = ["run_agent", "send_exact"];

const { routines, routineRuns, channelMembers } = schema;

type RoutineRow = typeof routines.$inferSelect;
type OnceTarget = {
  type: "conversation";
  channelId: string;
  threadId: string | null;
  recipient?: OnceRecipient;
  delivery?: OnceDelivery;
  cancelIf?: OnceCancelIf;
};

/** A one-off task's recipient from its stored target, when well formed; null for any other routine. */
export function onceRecipientOf(row: Pick<RoutineRow, "triggerType" | "target">): OnceRecipient | null {
  if (row.triggerType !== "once") return null;
  const t = row.target as { type?: unknown; recipient?: Record<string, unknown> };
  const r = t.type === "conversation" ? t.recipient : undefined;
  if (!r || typeof r !== "object") return null;
  if (r.kind === "dm" && typeof r.userId === "string") return { kind: "dm", userId: r.userId };
  if (r.kind === "channel" && typeof r.channelId === "string") return { kind: "channel", channelId: r.channelId };
  if (r.kind === "whatsapp") {
    const s = (v: unknown) => (typeof v === "string" && v ? v : undefined);
    return {
      kind: "whatsapp",
      ...(s(r.chatId) ? { chatId: s(r.chatId) } : {}),
      ...(s(r.phone) ? { phone: s(r.phone) } : {}),
      ...(s(r.number) ? { number: s(r.number) } : {}),
    };
  }
  return null;
}

/**
 * The one-off task a routine run works for, when a person set it up and it is still there: its row and recipient.
 * Recurring routines, reminders and anything without a creator are null, so nothing here widens their reach.
 */
export async function oneOffTaskOf(db: Executor, orgId: string, routineId: string) {
  const [row] = await db
    .select({
      id: routines.id,
      orgId: routines.orgId,
      triggerType: routines.triggerType,
      target: routines.target,
      createdByUserId: routines.createdByUserId,
    })
    .from(routines)
    .where(and(eq(routines.id, routineId), eq(routines.orgId, orgId), isNull(routines.deletedAt)));
  if (row?.triggerType !== "once" || !row.createdByUserId) return null;
  const recipient = onceRecipientOf(row);
  return recipient ? { row, recipient, creatorUserId: row.createdByUserId } : null;
}

/**
 * The person a one-off task's run may DM besides its creator: the one its creator named when setting it up, while
 * both are still active members (a blocked account or one waiting for its deletion is nobody, `getMembership`). Null
 * when the run isn't a one-off task's or it names nobody.
 */
export async function oneOffDmRecipient(db: Database, orgId: string, routineId: string): Promise<string | null> {
  const task = await oneOffTaskOf(db, orgId, routineId);
  if (task?.recipient.kind !== "dm") return null;
  const [creator, recipient] = await Promise.all([
    getMembership(db, task.creatorUserId, orgId),
    getMembership(db, task.recipient.userId, orgId),
  ]);
  return creator && can(creator, "post") && recipient ? task.recipient.userId : null;
}

/** Where its words go at that time; `pause`/`skip` when they can't any more. */
type Delivery =
  | { channelId: string; threadId: string | null; dmWith: string | null }
  | { pause: RoutinePausedReason }
  | { skip: "recipient_unreachable" };

async function agentIn(db: Executor, channelId: string, agentId: string) {
  const [row] = await db
    .select({ id: channelMembers.id })
    .from(channelMembers)
    .where(and(eq(channelMembers.channelId, channelId), eq(channelMembers.agentId, agentId)));
  return Boolean(row);
}

/** Where a `send_exact` one-off posts, checked again now: its creator may still post there, its recipient is still here. */
async function deliveryOf(
  db: Database,
  orgId: string,
  agentId: string,
  creator: string,
  creatorMembership: Membership,
  target: OnceTarget,
): Promise<Delivery> {
  const recipient = target.recipient;
  if (!recipient || recipient.kind === "channel") {
    const channelId = recipient?.kind === "channel" ? recipient.channelId : target.channelId;
    const [canPost, inChannel] = await Promise.all([
      personCanPost(db, orgId, creator, channelId),
      agentIn(db, channelId, agentId),
    ]);
    if (!canPost) return { pause: "creator_no_access" };
    if (!inChannel) return { pause: "agent_not_in_channel" };
    return { channelId, threadId: recipient ? null : target.threadId, dmWith: null };
  }
  if (recipient.kind === "dm") {
    if (!can(creatorMembership, "post")) return { pause: "creator_no_access" };
    if (!(await getMembership(db, recipient.userId, orgId))) return { skip: "recipient_unreachable" };
    const dm = await openPersonAgentDm(db, orgId, recipient.userId, agentId);
    return { channelId: dm.id, threadId: null, dmWith: recipient.userId };
  }
  // WhatsApp leaves only through its tool, approved ahead (`run_agent`): never here.
  return { skip: "recipient_unreachable" };
}

/**
 * Fires a `send_exact` one-off: its text, as the person wrote it when setting it up, posted by the agent where they
 * said (a DM with the person they named, a channel, or the conversation it was asked in). No run, so nothing can
 * change the words or the recipient; the run's row is `reported` with `once_sent`. A recipient who left skips it
 * (`recipient_unreachable`) and tells its creator.
 */
export async function deliverOnceExact(
  deps: { db: Database; pubsub: PubSub },
  input: {
    routine: RoutineRow;
    run: { id: string };
    agentId: string;
    creator: string;
    creatorMembership: Membership;
    target: OnceTarget;
  },
): Promise<{ sent: true } | { pause: RoutinePausedReason } | { skip: "recipient_unreachable" }> {
  const { db } = deps;
  const { routine, run, agentId, creator } = input;
  const where = await deliveryOf(db, routine.orgId, agentId, creator, input.creatorMembership, input.target);
  if ("pause" in where) return where;
  if ("skip" in where) {
    await notifyRoutinePaused(deps, {
      orgId: routine.orgId,
      routineId: routine.id,
      name: routine.name,
      agentId,
      creatorUserId: creator,
      reason: where.skip,
      text: routineCodeText(where.skip),
      key: run.id,
    }).catch(() => {});
    return where;
  }
  const message = await db.transaction(async (tx) => {
    const written = await insertMessageWithRuns(
      tx,
      {
        orgId: routine.orgId,
        channelId: where.channelId,
        threadId: where.threadId,
        author: { type: "agent", agentId, runId: null, hop: 0, stretchId: null },
        body: routine.prompt,
        meta: {
          routineId: routine.id,
          routineRunId: run.id,
          routine: { id: routine.id, name: routine.name, runId: run.id },
          onceTask: { byUserId: creator },
          // Sent on someone's behalf: the person it is for is notified, as for `send_dm`.
          ...(where.dmWith ? { agentDm: { onceTask: routine.id } } : {}),
        },
      },
      { startRuns: false },
    );
    await tx
      .update(routineRuns)
      .set({ status: "reported", code: "once_sent", messageId: written.message.id, finishedAt: new Date() })
      .where(eq(routineRuns.id, run.id));
    await enqueue(tx, {
      orgId: routine.orgId,
      kind: "notifications.message",
      payload: { messageId: written.message.id },
      dedupeKey: `notifications.message:${written.message.id}`,
      maxAttempts: 4,
    });
    return written.message;
  });
  await publishMessageCreated(deps.pubsub, messageView(message));
  return { sent: true };
}

/**
 * A one-off that cancels itself ("se a Bia não mandar o cartaz até 17h, cobra ela"): it goes only while the person it
 * waits on hasn't answered (`reply`) or sent a file (`file`) since it was set up. Checked again in the database right
 * before it fires (`onceConditionMet`), never trusted from the time it was scheduled.
 */
export interface OnceCancelIf {
  userId: string;
  waitFor: "reply" | "file";
  /** When it was set up (ISO): only what came after counts. */
  since: string;
}

export const ONCE_WAITS_FOR: readonly OnceCancelIf["waitFor"][] = ["reply", "file"];

/** The condition stored on a one-off's target, when well formed; null for any other routine. */
export function onceCancelIfOf(target: unknown): OnceCancelIf | null {
  const c = (target as { cancelIf?: Record<string, unknown> } | null)?.cancelIf;
  if (!c || typeof c !== "object") return null;
  if (typeof c.userId !== "string" || !c.userId || typeof c.since !== "string") return null;
  if (Number.isNaN(Date.parse(c.since))) return null;
  if (c.waitFor !== "reply" && c.waitFor !== "file") return null;
  return { userId: c.userId, waitFor: c.waitFor, since: c.since };
}

/**
 * Whether what a self-cancelling one-off waits on already happened: a message (with a file, for `file`) by that person
 * since it was set up, in the conversation it was asked in, in the channel it posts to, or in a DM with its agent.
 * Deleted messages don't count.
 */
export async function onceConditionMet(
  db: Executor,
  input: {
    orgId: string;
    agentId: string;
    channelId: string;
    recipient?: OnceRecipient | null;
    cancelIf: OnceCancelIf;
  },
): Promise<boolean> {
  const { cancelIf } = input;
  const dmRows = await db.execute<{ id: string }>(sql`
    select ch.id from channels ch
    join channel_members a on a.channel_id = ch.id and a.agent_id = ${input.agentId}::uuid
    join channel_members p on p.channel_id = ch.id and p.user_id = ${cancelIf.userId}
    where ch.org_id = ${input.orgId}::uuid and ch.kind = 'dm'
  `);
  const places = [
    ...new Set([
      input.channelId,
      ...(input.recipient?.kind === "channel" ? [input.recipient.channelId] : []),
      ...rowsOf<{ id: string }>(dmRows).map((r) => r.id),
    ]),
  ];
  const inPlaces = sql.join(
    places.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const withFile =
    cancelIf.waitFor === "file" ? sql`and jsonb_array_length(coalesce(m.meta->'artifacts', '[]'::jsonb)) > 0` : sql``;
  const rows = await db.execute<{ found: boolean }>(sql`select exists (
      select 1 from messages m
      where m.org_id = ${input.orgId}::uuid
        and m.channel_id = any(array[${inPlaces}]::uuid[])
        and m.author_type = 'person'
        and m.author_user_id = ${cancelIf.userId}
        and m.created_at > ${cancelIf.since}::timestamptz
        and m.deleted_at is null
        ${withFile}
    ) as found`);
  return Boolean(rowsOf<{ found: boolean }>(rows)[0]?.found);
}

/** How long a shown message that cancels itself waits for the person's yes. */
export const ONCE_PREVIEW_MS = 2 * 60 * 60_000;

/**
 * The key of a self-cancelling message shown to the person before it is set (`schedule_once` without `confirmed`):
 * its words, time, recipient and condition, in that agent's conversation. Any change makes another key, so what is
 * scheduled is exactly what was shown.
 */
export function oncePreviewKey(input: {
  personId: string;
  delivery: OnceDelivery;
  orgId: string;
  agentId: string;
  channelId: string;
  threadId: string | null;
  words: string;
  at: string;
  recipient: OnceRecipient | null;
  cancelIf: Omit<OnceCancelIf, "since">;
}): string {
  const shown = JSON.stringify([
    input.delivery,
    input.words,
    input.at,
    input.recipient,
    input.cancelIf.userId,
    input.cancelIf.waitFor,
  ]);
  const hash = new Bun.CryptoHasher("sha256").update(shown).digest("hex").slice(0, 32);
  const place = JSON.stringify([input.orgId, input.personId, input.agentId, input.channelId, input.threadId]);
  return `once-preview:${new Bun.CryptoHasher("sha256").update(place).digest("hex")}:${hash}`;
}

/** Notes that the person was shown this message: kept in Better Auth's short-lived `verifications`, never sent. */
export async function rememberOncePreview(db: Database, key: string, now = new Date()) {
  // One pending decision per requester and conversation. A newer preview replaces the older one.
  const id = key.slice(0, key.lastIndexOf(":"));
  const preview = {
    identifier: key,
    value: crypto.randomUUID(),
    expiresAt: new Date(now.getTime() + ONCE_PREVIEW_MS),
    createdAt: now,
    updatedAt: now,
  };
  await db
    .insert(schema.verifications)
    .values({ id, ...preview })
    .onConflictDoUpdate({ target: schema.verifications.id, set: preview });
}

const AFFIRMATIVE =
  /^(?:sim(?:,? pode (?:agendar|mandar|enviar))?|pode (?:agendar|mandar|enviar)|confirmo|yes(?:,? (?:please|schedule it))?|confirm|sí|oui|ja|sì|tak|да|evet|ya|はい|네|确认|是|👍)[.!。]*$/iu;

/** Only an affirmative answer from this person in this thread spends the latest preview, once. */
export async function takeOnceConfirmation(
  db: Database,
  input: { key: string; orgId: string; channelId: string; threadId: string | null; personId: string },
  now = new Date(),
): Promise<boolean> {
  const [shown] = await db
    .select({
      nonce: schema.verifications.value,
      id: schema.verifications.id,
      at: schema.verifications.createdAt,
      until: schema.verifications.expiresAt,
    })
    .from(schema.verifications)
    .where(eq(schema.verifications.identifier, input.key))
    .limit(1);
  if (!shown || shown.until <= now) return false;
  const inThread = input.threadId
    ? sql`and (m.thread_id = ${input.threadId}::uuid or m.id = ${input.threadId}::uuid)`
    : sql`and m.thread_id is null`;
  const result = await db.execute<{ body: string }>(sql`select m.body from messages m
      where m.org_id = ${input.orgId}::uuid
        and m.channel_id = ${input.channelId}::uuid
        and m.author_type = 'person'
        and m.author_user_id = ${input.personId}
        and m.deleted_at is null
        and m.created_at > ${shown.at.toISOString()}::timestamptz
        ${inThread}
      order by m.created_at desc, m.id desc limit 1`);
  const answer = rowsOf<{ body: string }>(result)[0]?.body.trim().replace(/\s+/g, " ");
  if (!answer || !AFFIRMATIVE.test(answer)) return false;
  const spent = await db
    .delete(schema.verifications)
    .where(and(eq(schema.verifications.id, shown.id), eq(schema.verifications.value, shown.nonce)))
    .returning({ id: schema.verifications.id });
  return spent.length === 1;
}
