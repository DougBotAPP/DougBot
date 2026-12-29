import { bareJid, isGroupJid, type PortalItem, type WhatsAppMessage } from "@dougbot/adapters";
import {
  and,
  asc,
  type Database,
  desc,
  eq,
  inArray,
  isNull,
  lt,
  rowsOf,
  type SQL,
  schema,
  sql,
  textArray,
} from "@dougbot/db";
import { NotFoundError, ValidationError } from "./errors";
import { requirePermission } from "./organizations";
import { timecode } from "./video-reviews";
import { accountToken, gatewayOrNull, type WhatsAppDeps } from "./whatsapp/accounts";
import { whatsappText } from "./whatsapp/contacts";
import { storeWhatsAppMessage } from "./whatsapp/inbound";

const {
  issues,
  organizationMembers,
  reviewWhatsapp,
  users,
  videoReviewNotes,
  videoReviewRounds,
  videoReviews,
  whatsappAccounts,
  whatsappChats,
} = schema;
type ReviewRow = typeof videoReviews.$inferSelect;
type RoundRow = typeof videoReviewRounds.$inferSelect;

/*
 * Rounds of changes asked of the person who sent work for review (docs/adr/doug-0012-editor-delivery.md §10–§12): a
 * round opens when the team asks for changes or the client asks at the portal, is seen when that person opens the
 * review, and is answered by their next version. Each is a row, the log the team reads of how the work goes. The
 * person is told in the app (the decision names them) and, when the team set one, in a WhatsApp conversation of a
 * number the workspace has: a line written here, never by a model. Nothing in it is about video: any person who sends
 * work for review gets the same.
 */

export const ROUND_NOTIFY_JOB = "review_round.notify";

export interface ReviewRoundView {
  id: string;
  version: number;
  askedBy: string;
  fromClient: boolean;
  notes: number;
  askedAt: string;
  /** Told beyond the app: where and when, or why it couldn't be. */
  notified: { whatsapp?: { at: string; chat: string }; error?: string; none?: boolean } | null;
  seenAt: string | null;
  answeredAt: string | null;
  answeredVersion: number | null;
}

const view = (r: RoundRow): ReviewRoundView => ({
  id: r.id,
  version: r.version,
  askedBy: r.askedByName,
  fromClient: r.fromClient,
  notes: r.notes,
  askedAt: r.askedAt.toISOString(),
  notified: (r.notified as ReviewRoundView["notified"]) ?? null,
  seenAt: r.seenAt?.toISOString() ?? null,
  answeredAt: r.answeredAt?.toISOString() ?? null,
  answeredVersion: r.answeredVersion,
});

/** A review's rounds, oldest first. */
export async function roundsOf(db: Database, reviewId: string): Promise<ReviewRoundView[]> {
  const rows = await db
    .select()
    .from(videoReviewRounds)
    .where(eq(videoReviewRounds.reviewId, reviewId))
    .orderBy(asc(videoReviewRounds.askedAt));
  return rows.map(view);
}

/** The newest round of each review, for the lists. */
export async function latestRounds(db: Database, reviewIds: string[]): Promise<Map<string, ReviewRoundView>> {
  if (reviewIds.length === 0) return new Map();
  const rows = await db
    .selectDistinctOn([videoReviewRounds.reviewId])
    .from(videoReviewRounds)
    .where(inArray(videoReviewRounds.reviewId, reviewIds))
    .orderBy(videoReviewRounds.reviewId, desc(videoReviewRounds.askedAt), desc(videoReviewRounds.id));
  return new Map(rows.map((r) => [r.reviewId, view(r)]));
}

/** Opens a round for the review's sender and asks for them to be told. Nothing for a review an agent sent. */
export async function openRound(
  db: Database,
  review: Pick<ReviewRow, "id" | "orgId" | "senderUserId" | "version">,
  input: { askedByUserId: string | null; askedByName: string; fromClient: boolean; notes: number },
) {
  if (!review.senderUserId) return null;
  const id = crypto.randomUUID();
  await db.execute(
    sql`with ${roundJobs(sql`
    select ${id}::uuid, ${review.orgId}::uuid, ${review.id}::uuid, ${review.version}::int,
      ${review.senderUserId}, ${input.askedByUserId}, ${input.askedByName.slice(0, 120)}, ${input.fromClient}::boolean, ${input.notes}::int
  `)} select id from opened`,
  );
  return id;
}

/** One job for every new round, in the same statement as its cause. */
function roundJobs(source: SQL) {
  return sql`opened as (
    insert into video_review_rounds (id,org_id,review_id,version,for_user_id,asked_by_user_id,asked_by_name,from_client,notes)
    ${source} returning org_id,id
  ), queued as (
    insert into outbox (id,org_id,kind,payload,max_attempts)
    select gen_random_uuid(),org_id,${ROUND_NOTIFY_JOB},jsonb_build_object('roundId',id),4 from opened
  )`;
}

/** The sender sent the next version: each open round on a previous version is answered by it. */
export async function answerRounds(db: Database, reviewId: string, version: number) {
  await db
    .update(videoReviewRounds)
    .set({ answeredAt: new Date(), answeredVersion: version })
    .where(
      and(
        eq(videoReviewRounds.reviewId, reviewId),
        lt(videoReviewRounds.version, version),
        isNull(videoReviewRounds.answeredAt),
      ),
    );
}

/** The person a round is for opened the review: the first time is kept. */
export async function seeRounds(db: Database, reviewId: string, userId: string) {
  await db
    .update(videoReviewRounds)
    .set({ seenAt: new Date() })
    .where(
      and(
        eq(videoReviewRounds.reviewId, reviewId),
        eq(videoReviewRounds.forUserId, userId),
        isNull(videoReviewRounds.seenAt),
      ),
    );
}

// ---------- where a person is told ----------

export interface ReviewWhatsAppTarget {
  userId: string;
  accountId: string;
  accountLabel: string;
  chatId: string;
  chatName: string;
}

/** Every person's WhatsApp conversation for the changes asked of them, in this workspace. */
export async function reviewWhatsAppTargets(db: Database, orgId: string): Promise<ReviewWhatsAppTarget[]> {
  const rows = await db
    .select({
      userId: reviewWhatsapp.userId,
      accountId: reviewWhatsapp.accountId,
      accountLabel: whatsappAccounts.label,
      chatId: reviewWhatsapp.chatId,
      chatName: whatsappChats.name,
      jid: whatsappChats.jid,
    })
    .from(reviewWhatsapp)
    .innerJoin(whatsappAccounts, eq(whatsappAccounts.id, reviewWhatsapp.accountId))
    .innerJoin(whatsappChats, eq(whatsappChats.id, reviewWhatsapp.chatId))
    .where(eq(reviewWhatsapp.orgId, orgId));
  return rows.map(({ jid, ...r }) => ({ ...r, chatName: r.chatName || bareJid(jid) }));
}

/**
 * Where a member is told of the changes asked of them: a conversation (a group, or a person) of one of the workspace's
 * WhatsApp numbers; null takes it away. Whoever may give work sets it.
 */
export async function setReviewWhatsApp(
  db: Database,
  actorId: string,
  orgId: string,
  userId: string,
  target: { accountId: string; chatId: string } | null,
) {
  await requirePermission(db, actorId, orgId, "assign_work");
  const [member] = await db
    .select({ userId: organizationMembers.userId })
    .from(organizationMembers)
    .where(and(eq(organizationMembers.orgId, orgId), eq(organizationMembers.userId, userId)));
  if (!member) throw new NotFoundError("No such member");
  if (!target) {
    await db.delete(reviewWhatsapp).where(and(eq(reviewWhatsapp.orgId, orgId), eq(reviewWhatsapp.userId, userId)));
    return null;
  }
  const [chat] = await db
    .select({ id: whatsappChats.id })
    .from(whatsappChats)
    .innerJoin(whatsappAccounts, eq(whatsappAccounts.id, whatsappChats.accountId))
    .where(
      and(
        eq(whatsappAccounts.orgId, orgId),
        eq(whatsappAccounts.id, target.accountId),
        eq(whatsappChats.id, target.chatId),
      ),
    );
  if (!chat)
    throw new ValidationError("That conversation isn't one of this workspace's numbers", "review.bad_whatsapp");
  await db
    .insert(reviewWhatsapp)
    .values({ orgId, userId, accountId: target.accountId, chatId: target.chatId, updatedBy: actorId })
    .onConflictDoUpdate({
      target: [reviewWhatsapp.orgId, reviewWhatsapp.userId],
      set: { accountId: target.accountId, chatId: target.chatId, updatedBy: actorId, updatedAt: new Date() },
    });
  return (await reviewWhatsAppTargets(db, orgId)).find((t) => t.userId === userId) ?? null;
}

/** What the WhatsApp line says, written here: who asked, what, and the two links. */
export function roundMessage(input: {
  name: string;
  title: string;
  version: number;
  askedBy: string;
  fromClient: boolean;
  client: string;
  notes: { atMs: number | null; body: string }[];
  reviewLink: string;
  taskLink: string | null;
}) {
  const first = input.name.split(" ")[0] || input.name;
  const lines = [
    input.fromClient
      ? `Olá, ${first}! O cliente${input.client ? ` ${input.client}` : ""} pediu um ajuste em *${input.title}* (V${input.version}).`
      : `Olá, ${first}! Chegou um novo ajuste para você em *${input.title}* (V${input.version}), pedido por ${input.askedBy}.`,
  ];
  const shown = input.notes.slice(0, 8);
  if (shown.length > 0) {
    lines.push("");
    for (const n of shown) {
      const body = n.body.replace(/\s+/g, " ").trim().slice(0, 240);
      lines.push(`• ${n.atMs === null ? "" : `[${timecode(n.atMs)}] `}${body}`);
    }
    if (input.notes.length > shown.length) lines.push(`• e mais ${input.notes.length - shown.length} no player`);
  }
  lines.push("", `Ver as notas no player: ${input.reviewLink}`);
  if (input.taskLink) {
    lines.push(
      input.fromClient
        ? `Quando terminar, mande a V${input.version + 1} na tarefa (Enviar vídeo), ela vai direto para o cliente: ${input.taskLink}`
        : `Quando terminar, mande a V${input.version + 1} na tarefa (Enviar vídeo): ${input.taskLink}`,
    );
  }
  return whatsappText(lines.join("\n"));
}

/**
 * Job `review_round.notify`: the round's person is told in their WhatsApp conversation, from the number the team
 * chose, as that number's agent. What happened is kept on the round (the log shows it).
 */
export async function notifyRound(
  deps: {
    db: Database;
    publicUrl: string;
    whatsapp?: Pick<WhatsAppDeps, "db" | "gateway" | "metaGateway" | "keyWrappers"> | null;
  },
  roundId: string,
  options: { finalAttempt: boolean },
) {
  const { db } = deps;
  const [round] = await db.select().from(videoReviewRounds).where(eq(videoReviewRounds.id, roundId));
  if (!round || round.notified || !round.forUserId) return;
  const settle = (notified: Record<string, unknown>) =>
    db.update(videoReviewRounds).set({ notified }).where(eq(videoReviewRounds.id, round.id));
  const [target] = await db
    .select()
    .from(reviewWhatsapp)
    .where(and(eq(reviewWhatsapp.orgId, round.orgId), eq(reviewWhatsapp.userId, round.forUserId)));
  if (!target || !deps.whatsapp) {
    await settle({ none: true });
    return;
  }
  const [review] = await db.select().from(videoReviews).where(eq(videoReviews.id, round.reviewId));
  const [account] = await db.select().from(whatsappAccounts).where(eq(whatsappAccounts.id, target.accountId));
  const [chat] = await db.select().from(whatsappChats).where(eq(whatsappChats.id, target.chatId));
  const [person] = await db.select({ name: users.name }).from(users).where(eq(users.id, round.forUserId));
  if (!review || !account || !chat) {
    await settle({ error: "a conversa do WhatsApp não existe mais" });
    return;
  }
  // A number of Meta's Cloud API goes out with no gateway; one connected by QR code needs the server's.
  const gateway = gatewayOrNull(deps.whatsapp, account);
  if (!gateway) {
    await settle({ none: true });
    return;
  }
  if (account.status !== "connected") {
    if (options.finalAttempt) await settle({ error: "o número do WhatsApp está desconectado" });
    throw new Error("the WhatsApp number is not connected");
  }
  const notes = await db
    .select({ atMs: videoReviewNotes.atMs, body: videoReviewNotes.body })
    .from(videoReviewNotes)
    .where(and(eq(videoReviewNotes.reviewId, review.id), eq(videoReviewNotes.version, round.version)))
    .orderBy(sql`${videoReviewNotes.atMs} asc nulls first`, asc(videoReviewNotes.createdAt));
  const [task] = review.taskId
    ? await db.select({ number: issues.number }).from(issues).where(eq(issues.id, review.taskId))
    : [];
  const base = deps.publicUrl.replace(/\/+$/, "");
  const text = roundMessage({
    name: person?.name ?? "",
    title: review.title,
    version: round.version,
    askedBy: round.askedByName,
    fromClient: round.fromClient,
    client: review.client,
    notes,
    reviewLink: `${base}/org/${review.orgId}/review/${review.id}`,
    taskLink: task ? `${base}/org/${review.orgId}/issues/${task.number}` : null,
  });
  try {
    const sent = await gateway.sendText(await accountToken(deps.whatsapp as WhatsAppDeps, account), {
      to: chat.jid,
      text,
    });
    const message: WhatsAppMessage = {
      id: sent.id,
      chat: bareJid(chat.jid),
      sender: account.jid ?? "",
      senderName: account.pushName,
      fromMe: true,
      group: isGroupJid(chat.jid),
      groupName: "",
      at: sent.at,
      kind: "text",
      text,
      replyTo: null,
      media: null,
      raw: null,
    };
    await storeWhatsAppMessage(db, account, message, { agentId: account.agentId });
    await settle({ whatsapp: { at: new Date().toISOString(), chat: chat.name || bareJid(chat.jid) } });
  } catch (error) {
    if (options.finalAttempt) {
      await settle({ error: error instanceof Error ? error.message.slice(0, 200) : String(error) });
    }
    throw error;
  }
}

// ---------- the client's notes from the portal ----------

/** First post wins. Both keys are opaque and can contain separators or inherited property names. */
export function indexEditorPosts<T extends Pick<PortalItem, "client" | "id">, U>(items: T[], value: (item: T) => U) {
  const posts: Record<string, Record<string, U>> = Object.create(null);
  for (const item of items) {
    const { client, id } = item;
    posts[client] ??= Object.create(null) as Record<string, U>;
    posts[client][id] ??= value(item);
  }
  return posts;
}

/** Import read-only client notes, opening one round per post with fresh changes on the current cut. */
export async function bringClientNotes(
  db: Database,
  orgId: string,
  items: Pick<PortalItem, "id" | "client" | "status" | "version" | "clientNotes">[],
) {
  const ids = items.filter((i) => i.clientNotes?.length).map((i) => i.id);
  if (!ids.length) return 0;
  const posts = indexEditorPosts(items, (i) => i);
  return db.transaction(async (tx) => {
    // Serialize with the next cut. Skip old marks before building attachments or writing any rows.
    const reviews = await tx
      .select({
        id: videoReviews.id,
        version: videoReviews.version,
        versions: videoReviews.portalVersions,
        client: videoReviews.client,
        portal: videoReviews.portalClient,
        item: sql<string>`${videoReviews.delivery}->>'item'`,
        known: sql`(select json_agg(external_id)::text from video_review_notes
          where review_id=video_reviews.id and external_id is not null)`.mapWith((value): string[] =>
          JSON.parse(value),
        ),
      })
      .from(videoReviews)
      .where(sql`${videoReviews.orgId}=${orgId} and ${videoReviews.senderUserId} is not null
        and jsonb_typeof(${videoReviews.delivery}->'item')='string' and ${videoReviews.delivery}->>'item'=any(${textArray(ids)})`)
      .orderBy(videoReviews.id)
      .for("update");
    const notes = [];
    for (const r of reviews) {
      if (r.portal === null) continue;
      const item = posts[r.portal]?.[r.item];
      if (!item?.clientNotes) continue;
      const seen = new Set(r.known);
      const client = `Cliente${r.client ? ` (${r.client})` : ""}`;
      for (const n of item.clientNotes) {
        const external = `portal:${n.id}`;
        if (seen.has(external)) continue;
        seen.add(external);
        const version = Math.min(r.versions?.[String(n.version)] ?? r.version, r.version);
        const request =
          (item.status === "adjust_requested" || item.status === "adjusting") &&
          version === r.version &&
          n.kind !== "approve" &&
          (item.version == null || item.version === n.version);
        notes.push({
          id: Bun.randomUUIDv7(),
          request,
          review: r.id,
          version,
          external,
          body: n.text,
          voice: n.voice ?? false,
          ms: n.atSeconds === null ? null : Math.max(0, Math.round(n.atSeconds * 1000)),
          page: n.page,
          x: n.x,
          y: n.x === null ? null : n.y,
          author: `${client}${n.by && n.by !== r.client ? ` · ${n.by}` : ""}`.slice(0, 120),
          attachments: n.files.slice(0, 8).map((url, i) => ({ type: "link", url, label: `Anexo do cliente ${i + 1}` })),
        });
      }
    }
    if (!notes.length) return 0;
    // A concurrent import may have committed after the snapshot. Only returned ids can start a round.
    const result = await tx.execute(sql`with marks as (
      select * from jsonb_to_recordset(${JSON.stringify(notes)}::jsonb)
        n(id uuid,review uuid,version int,external text,body text,voice boolean,ms int,page int,
          x real,y real,author text,attachments jsonb,request boolean)
    ), added as (
      insert into video_review_notes (id,org_id,review_id,version,external_id,body,voice,at_ms,page,x,y,
        author_name,attachments,from_client,sent_at)
      select id,${orgId},review,version,external,body,voice,ms,page,x,y,author,attachments,true,now() from marks
      on conflict (review_id,external_id) do nothing returning id
    ), changed as (
      update video_reviews r set status='changes', decided_by=null, decided_at=now(), updated_at=now()
      from (select review,count(*)::int as notes from marks join added using(id) where request group by review) a
      where r.id=a.review and r.org_id=${orgId}
      returning r.id,r.org_id,r.version,r.sender_user_id,r.client,a.notes as requested
    ), ${roundJobs(sql`
      select gen_random_uuid(),org_id,id,version,sender_user_id,null,
        left(case when client='' then 'Cliente' else 'Cliente ('||client||')' end,120),true,requested from changed
    `)} select count(*)::int as n from added`);
    return rowsOf<{ n: number }>(result)[0]?.n ?? 0;
  });
}
