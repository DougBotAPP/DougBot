import { and, type Executor, eq, inArray, isNull, rowsOf, schema, sql } from "@dougbot/db";
import { decidableBySql } from "./approvals";
import { UUID } from "./authority";
import { readsOrMayJoin } from "./channels";
import { reviewOwner } from "./connection-review";
import { sha256 } from "./crypto";
import { visibleBoardIdsFor } from "./kanban-access";
import { levelOf, mailGrants } from "./mail/accounts";
import { DEFAULT_MAIL_POLICY, type MailPolicy } from "./mail/policies";
import { readableBody } from "./message-preview";
import { can, getMembership } from "./organizations";
import { notArchivedSql } from "./portal-archive";
import { readRefusal } from "./standing";
import { activeWhatsAppChat } from "./whatsapp/auto-reply";

// Keep IDs and fingerprints in the event, never another copy of a message or its sender.
export type SourceRef =
  | { kind: "drive" | "whatsapp" | "card" | "portal" | "message"; id: string; stamp: string }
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
const completion =
  /^(?:(?:eu |yo |i |ja |ya |already |have |lo |te )*)(?:enviei|mandei|entreguei|revisei|fiz|conclui|resolvi|paguei|liguei|respondi|feito|resolvido|enviado|sent|delivered|reviewed|finished|done|resolved|paid|called|replied|envie|mande|entregue|hice|hecho|resuelto|listo|pague|llame)\b/;
const normalized = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();

export interface ChatLine {
  id: string;
  channel_id: string;
  thread_id: string | null;
  author_user_id: string | null;
  created_at: Date | string;
  body: string;
  meta: Record<string, unknown> | null;
  who?: string | null;
}

// A bare "done" closes at most the nearest promise in this conversation. A named
// delivery needs a shared object ("proposal"), never merely the same action.
function resolves(done: string, commitment: string) {
  const words = (done.replace(completion, "").match(/[a-z0-9]{3,}/g) ?? []).filter(
    (word) => !/^(?:the|for|para|uma|una|los|las|you|hoje|today|hoy)$/.test(word),
  );
  const terms = new Set(commitment.split(/\W+/));
  return !words.length || words.some((word) => terms.has(word));
}

// Both the initial scan and later checks walk a channel newest first.
export function conversationProgress(userId: string) {
  const completed: { message: ChatLine; text: string }[] = [];
  const answered = new Set<string>();
  return (m: ChatLine, body: string) => {
    const own = m.author_user_id === userId;
    const words = normalized(body.slice(0, 500)).replace(/\s+/g, " ");
    let commitment = false;
    let resolved = false;
    if (own) {
      if (m.thread_id) answered.add(m.thread_id);
      if (!words.includes("?") && promise.test(words)) {
        commitment = true;
        const match = completed.findIndex(
          ({ message, text }) =>
            (message.thread_id === m.thread_id || message.thread_id === m.id) && resolves(text, words),
        );
        if (match >= 0) {
          completed.splice(match, 1);
          resolved = true;
        }
      } else if (completion.test(words) && !words.includes("?")) {
        completed.push({ message: m, text: words });
      }
    } else resolved = answered.has(m.thread_id ?? m.id);
    return { words, commitment, resolved };
  };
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
  const reviews = new Map<string, boolean>();
  for (const item of ofKind("review")) {
    const key = `${item.agentId}:${item.sourceRef.id}`;
    if (!reviews.has(key)) reviews.set(key, !!(await reviewOwner(db, orgId, userId, item.sourceRef.id, item.agentId)));
    if (reviews.get(key)) valid.add(item.id);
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

  const whatsapp = ofKind("whatsapp");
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
      })
      .from(w)
      .innerJoin(wa, and(eq(wa.id, w.accountId), eq(wa.orgId, w.orgId)))
      .where(
        and(
          eq(w.orgId, orgId),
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
        sourceStamp(c.accountId, c.lastAt, c.lastText, c.needsPerson, c.lastFromMe, c.agentNote),
      ]),
    );
    for (const { id, sourceRef: r } of whatsapp) if (r.stamp && stamps.get(r.id) === r.stamp) valid.add(id);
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
    [...ids].map((id) => sql`${id}`),
    sql`,`,
  );
  const rows = rowsOf<ChatLine>(
    await db.execute(sql`
    with originals as (
      select m.channel_id,min(m.created_at) as since from messages m
      join channels c on c.id=m.channel_id and c.org_id=m.org_id
      where m.org_id=${orgId} and m.id in (${wanted}) and m.deleted_at is null
        and c.kind='channel' and c.archived_at is null and c.deleted_at is null
      group by m.channel_id
    )
    select m.id,m.channel_id,m.author_user_id,m.thread_id,m.created_at,m.body,m.meta
    from originals o join messages m on m.channel_id=o.channel_id and m.created_at>=o.since
    where m.org_id=${orgId} and m.deleted_at is null and (m.author_user_id=${userId} or m.id in (${wanted}))
      and not exists(select 1 from threads t where t.org_id=m.org_id and t.root_message_id=coalesce(m.thread_id,m.id)
        and t.state in ('closed','archived'))
    order by m.channel_id,m.created_at desc,m.id desc`),
  );
  if (!rows.length) return;
  const channels = [...new Set(rows.map((m) => m.channel_id))];
  const visible = await readsOrMayJoin(db, orgId, userId, channels);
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
  const open = new Map<string, { channel: string; stamp: string }>();
  for (const m of rows) {
    if (!visible.has(m.channel_id)) continue;
    const body = readableBody(m.body, m.meta);
    if (!body) continue;
    const progress = tracking.get(m.channel_id) ?? conversationProgress(userId);
    tracking.set(m.channel_id, progress);
    const { resolved } = progress(m, body);
    if (!resolved && ids.has(m.id))
      open.set(m.id, { channel: m.channel_id, stamp: sourceStamp(m.channel_id, m.thread_id, m.author_user_id, body) });
  }
  for (const { id, agentId, sourceRef: r } of items) {
    const source = open.get(r.id);
    if (source && source.stamp === r.stamp && agents.some((a) => a.channel === source.channel && a.agent === agentId))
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
        inArray(a.id, idsOf(items)),
        sql`(${a.createdByUserId} is null or ${a.createdByUserId}=${userId})`,
      ),
    );
  const ids = accounts.map((a) => a.id);
  if (!ids.length) return;
  const grants = await mailGrants(db, orgId, ids);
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
  const replied = rowsOf<{ key: string }>(
    await db.execute(sql`
    select s.data->>'mailReplyKey' as key from mail_sends m
    join agent_run_steps s on s.org_id=m.org_id and s.run_id=m.run_id and s.kind='context'
      and s.data->>'replySendId'=m.id::text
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
    const scopes = grants.get(r.id)?.get(agentId);
    if (!scopes || levelOf(scopes).level === "none") continue;
    const policy = policies.get(`${agentId}:${r.id}`) ?? DEFAULT_MAIL_POLICY;
    if (mailReadStamp(policy) !== r.stamp) continue;
    if (policy.windowDays !== null && Date.parse(r.date) < Date.now() - policy.windowDays * 86400000) continue;
    valid.add(id);
  }
}
