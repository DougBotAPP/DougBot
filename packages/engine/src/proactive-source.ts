import { and, type Executor, eq, inArray, isNull, rowsOf, schema, sql } from "@dougbot/db";
import { messageFileOf } from "@dougbot/ui/message-file";
import { withoutQuotes } from "@dougbot/ui/quote";
import { decidableBySql } from "./approvals";
import { UUID } from "./authority";
import { readsOrMayJoin } from "./channels";
import { reviewOwnersForIds } from "./connection-review";
import { sha256 } from "./crypto";
import { visibleBoardIdsFor } from "./kanban-access";
import { DEFAULT_MAIL_POLICY, type MailPolicy } from "./mail/policies";
import { rondaMailReaders } from "./mail/ronda-access";
import { readableBody } from "./message-preview";
import { noticeOn, readNoticePrefs } from "./notice-prefs";
import { can, getMembership } from "./organizations";
import { notArchivedSql } from "./portal-archive";
import { rightHandId } from "./right-hand";
import { connectorSignalsValidBatch } from "./ronda-connectors";
import { readRefusal } from "./standing";
import { activeWhatsAppChat } from "./whatsapp/auto-reply";

// Keep IDs and fingerprints in the event, never another copy of a message or its sender.
export type SourceRef =
  | { kind: "drive" | "card" | "portal"; id: string; stamp: string }
  | { kind: "message"; id: string; stamp: string; personal?: boolean }
  | { kind: "whatsapp" | "whatsapp_commitment"; id: string; stamp: string; chosen?: boolean; customer?: boolean }
  | { kind: "connector"; id: string; stamp: string }
  | { kind: "review"; id: string }
  | { kind: "approval"; id: string }
  | { kind: "bottleneck"; id: string; hours: number; count: number; at: number }
  | { kind: "mail"; id: string; stamp: string; date: string; replyKey: string };

export const sourceStamp = (...values: unknown[]) => sha256(JSON.stringify(values));
// A change of allowed folders or senders requires a fresh scan. No provider lookup here.
export const mailReadStamp = (policy: Pick<MailPolicy, "folders" | "senders">) =>
  sourceStamp(policy.folders, policy.senders);

// Look for a concrete first-person action at a clause boundary. Quoted examples,
// negations, and questions ("vou enviar?" / "will I send?") aren't promises.
const promise =
  /(?:^|[,.!;]\s+)(?:(?:eu )?vou (?:te |lhe )?|(?:yo )?(?:te )?voy a )(?:enviar|mandar|entregar|revisar|preparar|fazer|hacer|confirmar|resolver|pagar|ligar|llamar|responder|finalizar|concluir|agendar|compartilhar|compartir)\b|(?:^|[,.!;]\s+)(?:i(?: will|['’]ll| am going to|'m going to) (?:send|deliver|review|prepare|make|confirm|resolve|pay|call|reply|finish|schedule|share|follow up|get back)\b|(?:te )?(?:enviare|mandare|entregare|revisare|preparare|hare|confirmare|llamare|respondere)\b)/;
const sendPromise =
  /^(?:(?:eu (?:te |lhe )?|te |lhe )(?:envio|mando)|(?:eu )?(?:te |lhe )?(?:enviarei|mandarei)|(?:eu )?(?:prometo|me comprometo a) (?:te |lhe )?(?:enviar|mandar|entregar))\b/;
const completion =
  /^(?:(?:eu |yo |i |ja |ya |already |have |lo |te |lhe |i['’]ve )*)(?:enviei|mandei|entreguei|revisei|fiz|conclui|resolvi|paguei|liguei|respondi|feito|resolvido|enviad[oa]|segue(?= (?:[ao]|em anexo) )|sent|delivered|reviewed|finished|done|resolved|paid|called|replied|envie|mande|entregue|hice|hecho|resuelto|listo|pague|llame)\b/;
const normalized = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();

export const conversationWords = (s: string) => normalized(withoutQuotes(s.slice(0, 500))).replace(/\s+/g, " ");
function personalPromise(words: string) {
  const clause = words.replace(/^(?:amanha|hoje|today|tomorrow|manana|hoy),? /, "");
  return !words.includes("?") && (promise.test(clause) || sendPromise.test(clause));
}

export interface ChatLine {
  id: string;
  channel_id: string;
  thread_id: string | null;
  author_user_id: string | null;
  created_at: Date | string;
  body: string;
  meta: Record<string, unknown> | null;
  who?: string | null;
  direct?: boolean;
  addressed?: boolean;
  muted?: boolean;
}

// A bare "done" closes at most the nearest promise in this conversation. A named
// delivery needs a shared object ("proposal"), never merely the same action.
function resolves(done: string, commitment: string, requireObject = false) {
  const words = (done.replace(completion, "").match(/[a-z0-9]{3,}/g) ?? []).filter(
    (word) => !/^(?:the|for|para|uma|una|los|las|you|hoje|today|hoy)$/.test(word),
  );
  const terms = new Set(commitment.split(/\W+/));
  return (!requireObject && !words.length) || words.some((word) => terms.has(word));
}

// Both the initial scan and later checks walk a channel newest first.
export function conversationProgress(userId: string) {
  const completed: { message: ChatLine; text: string; quote: unknown }[] = [];
  const answered = new Set<string>();
  return (m: ChatLine, body: string) => {
    const own = m.author_user_id === userId;
    const words = m.body.trim() ? conversationWords(body) : "";
    let commitment = false;
    let resolved = false;
    if (own) {
      if (m.thread_id) answered.add(m.thread_id);
      const quote = (m.meta?.replyTo as { messageId?: unknown } | undefined)?.messageId;
      if (typeof quote === "string") answered.add(quote);
      if (personalPromise(words)) {
        commitment = true;
        const match = completed.findIndex(
          ({ message, text, quote }) =>
            (quote ? quote === m.id : message.thread_id === m.thread_id || message.thread_id === m.id) &&
            resolves(text, words),
        );
        if (match >= 0) {
          completed.splice(match, 1);
          resolved = true;
        }
      } else if (completion.test(words) && !words.includes("?")) {
        completed.push({ message: m, text: words, quote });
      } else {
        const file = messageFileOf(m.meta);
        if (file) completed.push({ message: m, text: conversationWords(file.name), quote });
      }
    } else {
      resolved =
        answered.has(m.id) ||
        (!!m.thread_id && answered.has(m.thread_id)) ||
        (!m.thread_id &&
          completed.some(({ message, text, quote }) => !message.thread_id && !quote && resolves(text, words, true)));
    }
    return { words, commitment, resolved };
  };
}

// A shared number or a message sent directly from a phone doesn't identify its author.
// Only an attributed send can be a personal promise. A later successful send, including
// a file from a teammate, makes an automatic "no delivery seen" reminder unsafe.
export async function whatsAppCommitments(
  db: Executor,
  orgId: string,
  userId: string,
  scope: { accounts: string[]; from: Date; to: Date } | { messages: string[] },
) {
  const { whatsappMessages: m, whatsappChats: c, whatsappAccounts: a } = schema;
  const rows = await db
    .select({
      id: m.id,
      accountId: m.accountId,
      chatId: m.chatId,
      at: m.at,
      body: m.body,
      lastText: c.lastText,
      lastFromMe: c.lastFromMe,
    })
    .from(m)
    .innerJoin(c, and(eq(c.id, m.chatId), eq(c.accountId, m.accountId), eq(c.orgId, m.orgId)))
    .innerJoin(a, and(eq(a.id, c.accountId), eq(a.orgId, c.orgId)))
    .where(
      and(
        eq(m.orgId, orgId),
        eq(a.status, "connected"),
        sql`${userId}=any(${a.people})`,
        activeWhatsAppChat,
        eq(c.group, false),
        sql`${c.lastKind}<>'deleted'`,
        sql`(${c.restoredAt} is null or ${m.at}>${c.restoredAt})`,
        eq(m.sentByUserId, userId),
        isNull(m.sentByAgentId),
        eq(m.fromMe, true),
        eq(m.kind, "text"),
        inArray(m.status, ["sent", "delivered", "read"]),
        "messages" in scope
          ? inArray(m.id, scope.messages)
          : and(
              inArray(m.accountId, scope.accounts),
              sql`${c.lastAt}>=${scope.from} and ${m.at}>=${scope.from} and ${m.at}<${scope.to}`,
            ),
        sql`not exists (select 1 from whatsapp_messages later where later.org_id=${m.orgId}
        and later.chat_id=${m.chatId} and later.account_id=${m.accountId} and later.from_me
        and (later.at,later.id)>(${m.at},${m.id}) and later.status<>'failed' and later.kind<>'deleted')`,
      ),
    )
    .orderBy(sql`${m.at} desc`)
    .limit(200);
  return rows.flatMap((m) => {
    const words = conversationWords(m.body);
    if (!personalPromise(words)) return [];
    if (
      !m.lastFromMe &&
      /^(?:ja recebi|recebi|got it|received|nao precisa mais|no longer needed)\b/.test(conversationWords(m.lastText))
    )
      return [];
    return [{ id: m.id, chatId: m.chatId, at: m.at, words, stamp: sourceStamp(m.accountId, m.chatId, m.at, m.body) }];
  });
}

type Item = { id: string; agentId: string; sourceRef?: SourceRef | null };
type WithRef<K extends SourceRef["kind"]> = Item & { sourceRef: SourceRef & { kind: K } };
const idsOf = (items: { sourceRef: { id: string } }[]) => [...new Set(items.map((x) => x.sourceRef.id))];

/** Only trust a queued suggestion while the person can still see the same unresolved fact. */
export async function currentSources(db: Executor, orgId: string, userId: string, items: Item[]): Promise<Set<string>> {
  const valid = new Set(items.filter((x) => x.sourceRef == null).map((x) => x.id));
  if (valid.size === items.length) return valid;
  const member = await getMembership(db, userId, orgId);
  if (!member || !can(member, "read") || readRefusal(member.standing)) return valid;
  const ofKind = <K extends SourceRef["kind"]>(kind: K) =>
    items.filter((x): x is WithRef<K> => x.sourceRef?.kind === kind && UUID.test(x.sourceRef.id));
  const { artifacts: a, whatsappChats: w, whatsappAccounts: wa, portalPosts: p, approvals } = schema;
  const connectors = ofKind("connector");
  if (connectors.length) {
    for (const id of await connectorSignalsValidBatch(db, orgId, userId, member, connectors)) valid.add(id);
  }
  const reviews = ofKind("review");
  if (reviews.length) {
    const validReviews = await reviewOwnersForIds(
      db,
      orgId,
      userId,
      reviews.map((item) => ({ id: item.sourceRef.id, agentId: item.agentId })),
    );
    for (const item of reviews) {
      if (validReviews.has(`${item.agentId}:${item.sourceRef.id}`)) valid.add(item.id);
    }
  }
  const drive = ofKind("drive");
  if (drive.length) {
    const files = await db
      .select({ id: a.id, version: a.currentVersion, title: a.title })
      .from(a)
      .where(
        and(
          eq(a.orgId, orgId),
          inArray(a.id, idsOf(drive)),
          eq(a.share, "everyone"),
          eq(a.inDrive, true),
          isNull(a.deletedAt),
          isNull(a.expiresAt),
        ),
      );
    const stamps = new Map(files.map((f) => [f.id, sourceStamp(f.version, f.title)]));
    for (const { id, sourceRef: r } of drive) if (r.stamp && stamps.get(r.id) === r.stamp) valid.add(id);
  }

  const promises = ofKind("whatsapp_commitment");
  const whatsapp = ofKind("whatsapp");
  const muted =
    (whatsapp.length || promises.length) &&
    !noticeOn(await readNoticePrefs(db, orgId, userId), "whatsapp_message", false);
  if (promises.length) {
    const rows = await whatsAppCommitments(db, orgId, userId, { messages: idsOf(promises) });
    const stamps = new Map(rows.map((m) => [m.id, m.stamp]));
    for (const { id, sourceRef: r } of promises)
      if ((!muted || r.chosen) && r.stamp && stamps.get(r.id) === r.stamp) valid.add(id);
  }
  if (whatsapp.length) {
    const chats = await db
      .select({
        id: w.id,
        accountId: w.accountId,
        lastAt: w.lastAt,
        lastText: w.lastText,
        needsPerson: w.needsPerson,
        lastFromMe: w.lastFromMe,
        agentNote: w.agentNote,
        customer: sql<boolean>`${w.portalClient} is not null and not ${w.group}`,
      })
      .from(w)
      .innerJoin(wa, and(eq(wa.id, w.accountId), eq(wa.orgId, w.orgId)))
      .where(
        and(
          eq(w.orgId, orgId),
          eq(wa.status, "connected"),
          inArray(w.id, idsOf(whatsapp)),
          activeWhatsAppChat,
          sql`${w.lastKind} <> 'deleted'`,
          sql`${userId}=any(${wa.people})`,
          sql`(${w.needsPerson} or not ${w.lastFromMe})`,
        ),
      );
    const stamps = new Map(
      chats.map((c) => [
        c.id,
        {
          stamp: sourceStamp(c.accountId, c.lastAt, c.lastText, c.needsPerson, c.lastFromMe, c.agentNote),
          customer: c.customer,
          handover: c.needsPerson,
        },
      ]),
    );
    for (const { id, sourceRef: r } of whatsapp) {
      const state = stamps.get(r.id);
      if (state && (!muted || r.chosen || state.handover) && (!r.customer || state.customer) && state.stamp === r.stamp)
        valid.add(id);
    }
  }

  const portal = ofKind("portal");
  if (portal.length) {
    const posts = await db
      .select({
        id: p.id,
        client: p.client,
        title: p.title,
        status: p.status,
        version: p.version,
        updated: p.updatedAt,
        feedback: sql<
          string | null
        >`(select n.text from portal_post_notes n where n.org_id=${p.orgId} and n.post_id=${p.id} order by n.at desc,n.id desc limit 1)`,
      })
      .from(p)
      .where(
        and(
          eq(p.orgId, orgId),
          inArray(p.id, idsOf(portal)),
          notArchivedSql,
          inArray(p.status, ["adjust_requested", "adjusting", "approved"]),
        ),
      );
    const stamps = new Map(
      posts.map((r) => [r.id, sourceStamp(r.client, r.title, r.status, r.version, +r.updated, r.feedback)]),
    );
    for (const { id, sourceRef: r } of portal) if (r.stamp && stamps.get(r.id) === r.stamp) valid.add(id);
  }

  const pending = ofKind("approval");
  if (pending.length) {
    const allowed = await db
      .select({ id: approvals.id })
      .from(approvals)
      .where(
        and(
          eq(approvals.orgId, orgId),
          inArray(approvals.id, idsOf(pending)),
          eq(approvals.status, "pending"),
          sql`${approvals.expiresAt}>now()`,
          decidableBySql(userId),
        ),
      );
    const open = new Set(allowed.map((x) => x.id));
    for (const item of pending) if (open.has(item.sourceRef.id)) valid.add(item.id);
  }

  const cards = ofKind("card"),
    lists = ofKind("bottleneck");
  if (cards.length || lists.length) await currentKanban(db, orgId, userId, cards, lists, valid);
  const messages = ofKind("message");
  if (messages.length) await currentMessages(db, orgId, userId, messages, valid);
  const mail = ofKind("mail").filter(({ sourceRef: r }) => r.replyKey && Number.isFinite(Date.parse(r.date)));
  if (mail.length) await currentMail(db, orgId, userId, mail, valid);
  return valid;
}

async function currentKanban(
  db: Executor,
  orgId: string,
  userId: string,
  cards: WithRef<"card">[],
  lists: WithRef<"bottleneck">[],
  valid: Set<string>,
) {
  const boards = await visibleBoardIdsFor(db, { type: "person", userId }, orgId);
  const { kanbanCards: c, kanbanLists: l } = schema;
  const open = and(
    eq(c.orgId, orgId),
    eq(c.done, false),
    isNull(c.archivedAt),
    sql`coalesce(${l.stageKind},'open')='open'`,
  );
  const onList = and(eq(c.listId, l.id), eq(c.boardId, l.boardId), eq(c.orgId, l.orgId));
  if (cards.length) {
    const rows = await db
      .select({ id: c.id, board: c.boardId, list: c.listId, title: c.title, due: c.due, entered: c.stageEnteredAt })
      .from(c)
      .innerJoin(l, onList)
      .where(and(open, inArray(c.id, idsOf(cards))));
    const stamps = new Map(
      rows
        .filter((r) => boards.has(r.board))
        .map((r) => [r.id, sourceStamp(r.board, r.list, r.title, r.due, +r.entered)]),
    );
    for (const { id, sourceRef: r } of cards) if (r.stamp && stamps.get(r.id) === r.stamp) valid.add(id);
  }
  if (lists.length) {
    // Recount only cards that were already stalled when this bottleneck was observed.
    const rows = await db
      .select({ board: c.boardId, list: c.listId, hours: l.staleAfterHours, entered: c.stageEnteredAt })
      .from(c)
      .innerJoin(l, onList)
      .where(and(open, inArray(c.listId, idsOf(lists))));
    for (const { id, sourceRef: r } of lists) {
      const stalled = rows.filter(
        (x) =>
          x.list === r.id &&
          boards.has(x.board) &&
          (x.hours ?? r.hours) === r.hours &&
          +x.entered + r.hours * 3600000 <= r.at,
      );
      if (stalled.length === r.count && r.count >= 2) valid.add(id);
    }
  }
}

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const UUIDV7_MIN_EPOCH = Date.UTC(2020, 0, 1);
// Covers PLACE_KEPT_MS (10 min) and clock skew while staying inside 1 monthly partition almost everywhere.
const UUIDV7_SKEW_MS = 2 * 3600_000;

function uuidV7Bounds(ids: Iterable<string>): { minAt: Date; maxAt: Date } | null {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const id of ids) {
    if (!UUID_V7.test(id)) return null;
    const ms = Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
    if (!Number.isFinite(ms) || ms < UUIDV7_MIN_EPOCH) return null;
    if (ms < min) min = ms;
    if (ms > max) max = ms;
  }
  if (!Number.isFinite(min)) return null;
  return { minAt: new Date(min - UUIDV7_SKEW_MS), maxAt: new Date(max + UUIDV7_SKEW_MS) };
}

async function currentMessages(
  db: Executor,
  orgId: string,
  userId: string,
  items: WithRef<"message">[],
  valid: Set<string>,
) {
  // Include intervening commitments too. A single "done" must not close every older promise.
  const ids = new Set(idsOf(items));
  const wanted = sql.join(
    [...ids].map((id) => sql`${id}::uuid`),
    sql`,`,
  );
  const bounds = uuidV7Bounds(ids);
  let rows: ChatLine[];
  if (bounds) {
    type PrunedRow = ChatLine & { seen_ids: string[] | null };
    const pruned = rowsOf<PrunedRow>(
      await db.execute(sql`
      with seen as (
        select m.id, m.channel_id, m.created_at,
          (m.deleted_at is null and c.id is not null and mine.user_id is not null) as eligible
        from messages m
        left join channels c on c.id=m.channel_id and c.org_id=m.org_id
          and c.kind='channel' and c.archived_at is null and c.deleted_at is null
        left join channel_members mine on mine.channel_id=m.channel_id and mine.org_id=m.org_id and mine.user_id=${userId}
        where m.org_id=${orgId} and m.id in (${wanted})
          and m.created_at>=${bounds.minAt} and m.created_at<=${bounds.maxAt}
      ),
      originals as (
        select channel_id, min(created_at) as since from seen where eligible group by channel_id
      ),
      matched as (
        select m.id,m.channel_id,m.author_user_id,m.thread_id,m.created_at,m.body,m.meta,
          ${userId}=any(m.mentioned_user_ids) as direct,
          not (${userId}=any(m.mentioned_user_ids)) and exists(select 1 from channel_reads cr
            where cr.org_id=m.org_id and cr.channel_id=m.channel_id and cr.user_id=${userId} and cr.muted) as muted
        from originals o join messages m on m.channel_id=o.channel_id and m.created_at>=o.since
        where m.org_id=${orgId} and m.created_at>=${bounds.minAt} and m.deleted_at is null
          and (m.author_user_id=${userId} or m.id in (${wanted}))
          and not exists(select 1 from threads t where t.org_id=m.org_id and t.root_message_id=coalesce(m.thread_id,m.id)
            and t.state in ('closed','archived'))
      )
      select 0 as ord, id,channel_id,author_user_id,thread_id,created_at,body,meta,direct,muted,null::uuid[] as seen_ids
      from matched
      union all
      select 1 as ord, null::uuid,null::uuid,null::text,null::uuid,null::timestamptz,null::text,null::jsonb,null::boolean,null::boolean,
        coalesce((select array_agg(id) from seen), '{}'::uuid[])
      order by ord, channel_id, created_at desc, id desc`),
    );
    const sentinel = pruned.pop();
    const seenIds = new Set(sentinel?.seen_ids ?? []);
    const allSeen = [...ids].every((id) => seenIds.has(id));
    if (allSeen) {
      rows = pruned;
    } else {
      // Fallback for non-UUIDv7 timestamps (e.g. explicitly backdated messages outside their UUIDv7 partition window).
      rows = rowsOf<ChatLine>(
        await db.execute(sql`
        with originals as (
          select m.channel_id,min(m.created_at) as since from messages m
          join channels c on c.id=m.channel_id and c.org_id=m.org_id
          join channel_members mine on mine.channel_id=m.channel_id and mine.org_id=m.org_id and mine.user_id=${userId}
          where m.org_id=${orgId} and m.id in (${wanted}) and m.deleted_at is null
            and c.kind='channel' and c.archived_at is null and c.deleted_at is null
          group by m.channel_id
        )
        select m.id,m.channel_id,m.author_user_id,m.thread_id,m.created_at,m.body,m.meta,
          ${userId}=any(m.mentioned_user_ids) as direct,
          not (${userId}=any(m.mentioned_user_ids)) and exists(select 1 from channel_reads cr
            where cr.org_id=m.org_id and cr.channel_id=m.channel_id and cr.user_id=${userId} and cr.muted) as muted
        from originals o join messages m on m.channel_id=o.channel_id and m.created_at>=o.since
        where m.org_id=${orgId} and m.deleted_at is null and (m.author_user_id=${userId} or m.id in (${wanted}))
          and not exists(select 1 from threads t where t.org_id=m.org_id and t.root_message_id=coalesce(m.thread_id,m.id)
            and t.state in ('closed','archived'))
        order by m.channel_id,m.created_at desc,m.id desc`),
      );
    }
  } else {
    rows = rowsOf<ChatLine>(
      await db.execute(sql`
      with originals as (
        select m.channel_id,min(m.created_at) as since from messages m
        join channels c on c.id=m.channel_id and c.org_id=m.org_id
        join channel_members mine on mine.channel_id=m.channel_id and mine.org_id=m.org_id and mine.user_id=${userId}
        where m.org_id=${orgId} and m.id in (${wanted}) and m.deleted_at is null
          and c.kind='channel' and c.archived_at is null and c.deleted_at is null
        group by m.channel_id
      )
      select m.id,m.channel_id,m.author_user_id,m.thread_id,m.created_at,m.body,m.meta,
        ${userId}=any(m.mentioned_user_ids) as direct,
        not (${userId}=any(m.mentioned_user_ids)) and exists(select 1 from channel_reads cr
          where cr.org_id=m.org_id and cr.channel_id=m.channel_id and cr.user_id=${userId} and cr.muted) as muted
      from originals o join messages m on m.channel_id=o.channel_id and m.created_at>=o.since
      where m.org_id=${orgId} and m.deleted_at is null and (m.author_user_id=${userId} or m.id in (${wanted}))
        and not exists(select 1 from threads t where t.org_id=m.org_id and t.root_message_id=coalesce(m.thread_id,m.id)
          and t.state in ('closed','archived'))
      order by m.channel_id,m.created_at desc,m.id desc`),
    );
  }
  if (!rows.length) return;
  const channels = [...new Set(rows.map((m) => m.channel_id))];
  const visible = await readsOrMayJoin(db, orgId, userId, channels);
  const doug = items.some((item) => item.sourceRef.personal) ? await rightHandId(db, orgId) : null;
  const cm = schema.channelMembers;
  const agents = await db
    .select({ channel: cm.channelId, agent: cm.agentId })
    .from(cm)
    .where(
      and(
        eq(cm.orgId, orgId),
        inArray(cm.channelId, channels),
        inArray(
          cm.agentId,
          items.map((x) => x.agentId),
        ),
      ),
    );
  const tracking = new Map<string, ReturnType<typeof conversationProgress>>();
  const open = new Map<string, { channel: string; stamp: string; personal: boolean }>();
  for (const m of rows) {
    if (!visible.has(m.channel_id)) continue;
    const body = readableBody(m.body, m.meta);
    if (!body) continue;
    const progress = tracking.get(m.channel_id) ?? conversationProgress(userId);
    tracking.set(m.channel_id, progress);
    const { resolved } = progress(m, body);
    if (!resolved && !m.muted && ids.has(m.id))
      open.set(m.id, {
        channel: m.channel_id,
        stamp: sourceStamp(m.channel_id, m.thread_id, m.author_user_id, body),
        personal: m.author_user_id === userId || !!m.direct,
      });
  }
  for (const { id, agentId, sourceRef: r } of items) {
    const source = open.get(r.id);
    if (!source || source.stamp !== r.stamp) continue;
    if (
      r.personal
        ? source.personal && agentId === doug
        : agents.some((a) => a.channel === source.channel && a.agent === agentId)
    )
      valid.add(id);
  }
}

async function currentMail(db: Executor, orgId: string, userId: string, items: WithRef<"mail">[], valid: Set<string>) {
  const a = schema.mailAccounts;
  const accounts = await db
    .select({ id: a.id })
    .from(a)
    .where(
      and(
        eq(a.orgId, orgId),
        eq(a.status, "active"),
        isNull(a.revokedAt),
        sql`not ('search'=any(${a.offActions})) and not ('search'=any(${a.askActions}))`,
        inArray(a.id, idsOf(items)),
        sql`(${a.createdByUserId} is null or ${a.createdByUserId}=${userId})`,
      ),
    );
  const ids = accounts.map((a) => a.id);
  if (!ids.length) return;
  const mayRead = await rondaMailReaders(db, orgId, userId, ids);
  const policy = schema.mailAgentPolicies;
  const rows = await db
    .select({
      agent: policy.agentId,
      account: policy.accountId,
      folders: policy.folders,
      senders: policy.senders,
      windowDays: policy.windowDays,
    })
    .from(policy)
    .where(
      and(
        eq(policy.orgId, orgId),
        inArray(policy.accountId, ids),
        inArray(policy.agentId, [...new Set(items.map((x) => x.agentId))]),
      ),
    );
  const policies = new Map(rows.map((p) => [`${p.agent}:${p.account}`, p]));
  // Only a successful local reply has both a mail/reply-claim step and a send receipt.
  // Cast replySendId (UUID-guarded) to uuid so Postgres can use mail_sends_pkey instead of scanning mail_sends.
  const replied = rowsOf<{ key: string }>(
    await db.execute(sql`
    select s.data->>'mailReplyKey' as key from mail_sends m
    join agent_run_steps s on s.org_id=m.org_id and s.run_id=m.run_id and s.kind='context'
      and (case when s.data->>'replySendId' ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
        then (s.data->>'replySendId')::uuid end)=m.id
    where m.org_id=${orgId} and m.kind='reply' and m.account_id in (${sql.join(
      ids.map((id) => sql`${id}`),
      sql`,`,
    )})
      and s.data->>'mailReplyKey' in (${sql.join(
        items.map((x) => sql`${x.sourceRef.replyKey}`),
        sql`,`,
      )})
      and m.sent_at>=${new Date(Math.min(...items.map((x) => Date.parse(x.sourceRef.date))))}`),
  );
  const closed = new Set(replied.map((x) => x.key));
  for (const { id, agentId, sourceRef: r } of items) {
    if (closed.has(r.replyKey)) continue;
    if (!mayRead(r.id, agentId)) continue;
    const policy = policies.get(`${agentId}:${r.id}`) ?? DEFAULT_MAIL_POLICY;
    if (mailReadStamp(policy) !== r.stamp) continue;
    if (policy.windowDays !== null && Date.parse(r.date) < Date.now() - policy.windowDays * 86400000) continue;
    valid.add(id);
  }
}
