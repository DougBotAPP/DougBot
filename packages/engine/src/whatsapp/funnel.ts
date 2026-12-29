import { holdEvents, jidPhone } from "@dougbot/adapters";
import { and, type Database, eq, inArray, lte, rowsOf, schema, sql } from "@dougbot/db";
import { recordAudit } from "../audit";
import { actingFor } from "../audit-chain";
import { ConflictError, NotFoundError, ValidationError } from "../errors";
import { type NotificationDeps, resolveNotifications } from "../notifications";
import { insertNotificationsBatch } from "../notify-batch";
import { publishWhatsAppChanged, requireWhatsAppUse } from "./accounts";

const { whatsappChats: chats, whatsappAccounts: accounts } = schema;
export const WHATSAPP_DEAL_STAGES = ["new", "contacted", "proposal", "negotiation", "won", "lost"] as const;
type Stage = (typeof WHATSAPP_DEAL_STAGES)[number];
type DealEdit = Omit<schema.WhatsAppDeal, "version" | "closedAt"> & { version: string | null };
interface Lead {
  chatId: string;
  name: string;
  jid: string;
  firstAt: string;
  adOrigin: schema.WhatsAppMessageAdOrigin | null;
  stage: Stage;
  deal: schema.WhatsAppDeal | null;
}
interface Funnel {
  leads: Lead[];
  totals: { stage: Stage; count: number; cents: number }[];
  due: number;
  matched: number;
}
const pageSize = 40;

// The same gate for the funnel, the editor and reminders. A phone history import and a live delivery have
// the same durable proof of an inbound lead. Joining on all three keys also excludes a mismatched message.
const eligible = sql`not ${chats.group} and not ${chats.ignored} and ${chats.memberUserId} is null
  and ${chats.jid} is distinct from ${accounts.jid} and ${chats.jid} is distinct from ${accounts.lid}`;
const related = sql`m.chat_id = ${chats.id} and m.account_id = ${chats.accountId} and m.org_id = ${chats.orgId}`;
const accountJoin = and(eq(accounts.id, chats.accountId), eq(accounts.orgId, chats.orgId));

/** One opportunity per inbound contact, including older conversations outside the inbox's loaded pages.
 * A successful first reply advances an untouched lead. A person's explicit stage always wins. */
export async function whatsAppFunnel(
  db: Database,
  userId: string,
  orgId: string,
  accountId: string,
  options: { chatId?: string; q?: string; stage?: Stage | "due" | "ads"; offset?: number } = {},
) {
  await requireWhatsAppUse(db, userId, orgId, accountId);
  const term = options.q?.trim();
  const offset = options.offset ?? 0;
  const filter = options.stage;
  const [result] = rowsOf<Funnel>(
    await db.execute(sql`
    with leads as (
      select ${chats.id} as "chatId", ${chats.jid}, ${chats.name}, ${chats.deal}, ${chats.lastAt},
        first_in.at as "firstAt",
        (select m.ad_origin from whatsapp_messages m where ${related} and not m.from_me and m.ad_origin is not null
          order by m.at, m.id limit 1) as "adOrigin",
        coalesce(${chats.deal}->>'stage', case when exists (
          select 1 from whatsapp_messages m where ${related} and m.from_me and m.status <> 'failed' and m.at >= first_in.at
        ) then 'contacted' else 'new' end) as stage,
        (${chats.deal}->>'followUpAt')::timestamptz as follow_up
      from ${chats} join ${accounts} on ${accountJoin}
      cross join lateral (select m.at from whatsapp_messages m where ${related} and not m.from_me
        order by m.at, m.id limit 1) first_in
      where ${chats.orgId} = ${orgId} and ${chats.accountId} = ${accountId} and ${eligible}
        and ${userId} = any(${accounts.people})
        ${options.chatId ? sql`and ${chats.id} = ${options.chatId}` : sql``}
    ), contacts as (
      select * from leads ${
        term
          ? sql`where strpos(lower(concat_ws(' ', name, split_part(jid,'@',1),
        "adOrigin"->>'sourceId', "adOrigin"->>'campaignId')), lower(${term})) > 0`
          : sql``
      }
    ), filtered as (
      select * from contacts where ${filter === "due" ? sql`follow_up <= now()` : filter === "ads" ? sql`"adOrigin" is not null` : filter ? sql`stage = ${filter}` : sql`true`}
    ), page as (
      select "chatId", jid, name, deal, "firstAt", "adOrigin", stage from filtered
      order by (follow_up <= now()) desc nulls last, follow_up, last_at desc, "chatId" limit ${pageSize} offset ${offset}
    ), stages as (
      select stage, count(*) as count, coalesce(sum((deal->>'amountCents')::bigint),0) as cents from contacts group by stage
    )
    select coalesce((select jsonb_agg(page) from page), '[]'::jsonb) as leads,
      coalesce((select jsonb_agg(stages) from stages), '[]'::jsonb) as totals,
      (select count(*)::int from contacts where follow_up <= now()) as due,
      (select count(*)::int from filtered) as matched
  `),
  );
  if (!result) throw new Error("Missing WhatsApp funnel");
  return {
    ...result,
    leads: result.leads.map(({ jid, ...lead }) => ({ ...lead, phone: jidPhone(jid) })),
    next: result.matched > offset + pageSize ? offset + pageSize : null,
  };
}

const reminderPrefix = (chatId: string) => `whatsapp_follow_up:${chatId}:`;

export function resolveWhatsAppFollowUps(deps: NotificationDeps, orgId: string, chatId: string) {
  return resolveNotifications(deps, orgId, { groupKeyPrefix: reminderPrefix(chatId) });
}

export async function saveWhatsAppDeal(
  deps: NotificationDeps,
  userId: string,
  orgId: string,
  accountId: string,
  chatId: string,
  input: DealEdit,
) {
  const account = await requireWhatsAppUse(deps.db, userId, orgId, accountId);
  const closed = input.stage === "won" || input.stage === "lost";
  const amount = input.amountCents;
  if (
    (amount !== null && (!Number.isSafeInteger(amount) || amount <= 0 || amount > 99999999999)) ||
    (input.stage === "won" && !amount)
  )
    throw new ValidationError("Enter the sale amount", "whatsapp.sale_amount");
  const due = !closed && input.followUpAt ? new Date(input.followUpAt) : null;
  if (due && !Number.isFinite(due.getTime())) throw new ValidationError("Invalid follow-up");
  const saved = await deps.db.transaction(async (tx) => {
    const [row] = await tx
      .select({ deal: chats.deal, due: chats.dealDueAt })
      .from(chats)
      .innerJoin(accounts, accountJoin)
      .where(
        and(
          eq(chats.orgId, orgId),
          eq(chats.accountId, accountId),
          eq(chats.id, chatId),
          sql`${userId} = any(${accounts.people})`,
          eligible,
          sql`exists (select 1 from whatsapp_messages m where ${related} and not m.from_me)`,
        ),
      )
      .for("update", { of: chats });
    if (!row) throw new NotFoundError("WhatsApp lead not found");
    if ((row.deal?.version ?? null) !== input.version) throw new ConflictError("Deal changed", "version_conflict");
    const followUpAt = due?.toISOString() ?? null;
    const sameReminder = followUpAt && followUpAt === row.deal?.followUpAt;
    const deal: schema.WhatsAppDeal = {
      version: Bun.randomUUIDv7(),
      stage: input.stage,
      amountCents: amount,
      proposal: input.proposal.trim(),
      nextStep: closed ? "" : input.nextStep.trim(),
      followUpAt,
      closedAt: closed ? (row.deal?.closedAt ?? new Date().toISOString()) : null,
    };
    await tx
      .update(chats)
      .set({ deal, dealDueAt: sameReminder ? row.due : due })
      .where(eq(chats.id, chatId));
    if (row.deal?.followUpAt && !sameReminder) await resolveWhatsAppFollowUps({ ...deps, db: tx }, orgId, chatId);
    await recordAudit(tx, {
      orgId,
      ...actingFor(userId),
      action: "whatsapp.deal_updated",
      target: { type: "whatsapp_chat", id: chatId },
      details: { accountId },
    });
    return deal;
  });
  await publishWhatsAppChanged(deps, account, { chatId, scope: "meta" });
  return saved;
}

/** One inbox reminder per date, for the current number's people only. Never contacts WhatsApp or an agent.
 * Lock and acknowledge in the same transaction so a failed insert can be retried on the next tick. */
export async function remindWhatsAppDeals(deps: NotificationDeps, now = new Date()) {
  const due = and(lte(chats.dealDueAt, now), eligible, sql`cardinality(${accounts.people}) > 0`);
  const events = holdEvents(deps.pubsub);
  const count = await deps.db.transaction(async (tx) => {
    const rows = await tx
      .select({
        id: chats.id,
        orgId: chats.orgId,
        accountId: chats.accountId,
        deal: chats.deal,
        people: accounts.people,
      })
      .from(chats)
      .innerJoin(accounts, accountJoin)
      .where(due)
      .orderBy(chats.dealDueAt)
      .limit(200)
      .for("update", { of: chats, skipLocked: true });
    const active = rows.filter((row): row is typeof row & { deal: schema.WhatsAppDeal & { followUpAt: string } } =>
      Boolean(row.deal?.followUpAt),
    );
    if (active.length === 0) return 0;
    const notices = await insertNotificationsBatch(
      { ...deps, db: tx, pubsub: events.pubsub },
      active.flatMap((row) =>
        row.people.map((userId) => ({
          orgId: row.orgId,
          userId,
          kind: "whatsapp_needs_person" as const,
          silent: true,
          waiting: true,
          groupKey: reminderPrefix(row.id) + row.deal.version,
          source: { accountId: row.accountId, chatId: row.id },
          latest: { reason: "follow_up", dueAt: row.deal.followUpAt },
        })),
      ),
    );
    await tx
      .update(chats)
      .set({ dealDueAt: null })
      .where(
        inArray(
          chats.id,
          active.map((r) => r.id),
        ),
      );
    return notices.length;
  });
  await events.flush();
  return count;
}
