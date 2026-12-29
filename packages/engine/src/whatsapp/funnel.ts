import { jidPhone } from "@dougbot/adapters";
import { and, type Database, eq, inArray, lte, or, rowsOf, schema, sql } from "@dougbot/db";
import { recordAudit } from "../audit";
import { actingFor } from "../audit-chain";
import { ConflictError, NotFoundError, ValidationError } from "../errors";
import { getBoard } from "../kanban";
import { type NotificationDeps, notify, resolveNotifications } from "../notifications";
import { requirePermission } from "../organizations";
import { publishWhatsAppChanged, requireWhatsAppUse } from "./accounts";

const { whatsappChats: chats, whatsappAccounts: accounts } = schema;
type FunnelConfig = schema.WhatsAppFunnelConfig;
/** The stages of a number nobody edited: `name` null reads in each person's language. */
const DEFAULT_FUNNEL: FunnelConfig = {
  version: null,
  stages: [
    ...["new", "contacted", "proposal", "negotiation"].map((id) => ({ id, name: null, kind: "open" as const })),
    { id: "won", name: null, kind: "won" },
    { id: "lost", name: null, kind: "lost" },
  ],
  entry: "new",
  replied: "contacted",
};
const DEFAULT_STAGE_IDS = new Set(DEFAULT_FUNNEL.stages.map((stage) => stage.id));
/** The list's own filters, which no stage may be called. */
const FILTERS = ["due", "ads"];
export const WHATSAPP_FUNNEL_STAGES_MAX = 22;
export const WHATSAPP_FUNNEL_STAGE_NAME_MAX = 60;
const funnelOf = (account: { funnel: FunnelConfig | null }) => account.funnel ?? DEFAULT_FUNNEL;
type DealEdit = Omit<schema.WhatsAppDeal, "version" | "closedAt"> & { version: string | null };
interface Lead {
  chatId: string;
  name: string;
  jid: string;
  firstAt: string;
  adOrigin: schema.WhatsAppMessageAdOrigin | null;
  stage: string;
  deal: schema.WhatsAppDeal | null;
}
interface Funnel {
  leads: Lead[];
  /** `saved`: the ones a person put there, which don't move by themselves. */
  totals: { stage: string; count: number; saved: number; cents: number }[];
  due: number;
  matched: number;
}
const pageSize = 40;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
  options: { chatId?: string; q?: string; stage?: string; offset?: number } = {},
) {
  const funnel = funnelOf(await requireWhatsAppUse(db, userId, orgId, accountId));
  const term = options.q?.trim();
  const offset = options.offset ?? 0;
  const filter = options.stage;
  // Compute `adOrigin` across all leads only when searching or filtering by ads; otherwise only for the page rows.
  const needsAdOriginUpfront = Boolean(term) || filter === "ads";
  const [result] = rowsOf<Funnel>(
    await db.execute(sql`
    with leads as (
      select ${chats.id} as "chatId", ${chats.jid}, ${chats.name}, ${chats.deal}, ${chats.lastAt},
        first_in.at as "firstAt",
        ${
          needsAdOriginUpfront
            ? sql`(select m.ad_origin from whatsapp_messages m where ${related} and not m.from_me and m.ad_origin is not null
          order by m.at, m.id limit 1) as "adOrigin",`
            : sql``
        }
        coalesce(${chats.deal}->>'stage', case when exists (
          select 1 from whatsapp_messages m where ${related} and m.from_me and m.status <> 'failed' and m.at >= first_in.at
        ) then ${funnel.replied}::text else ${funnel.entry}::text end) as stage,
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
    ), ${
      needsAdOriginUpfront
        ? sql`page as (
      select "chatId", jid, name, deal, "firstAt", "adOrigin", stage from filtered
      order by (follow_up <= now()) desc nulls last, follow_up, last_at desc, "chatId" limit ${pageSize} offset ${offset}
    )`
        : sql`page_rows as materialized (
      select "chatId", jid, name, deal, "firstAt", stage from filtered
      order by (follow_up <= now()) desc nulls last, follow_up, last_at desc, "chatId" limit ${pageSize} offset ${offset}
    ), page as (
      select "chatId", jid, name, deal, "firstAt",
        (select m.ad_origin from whatsapp_messages m
          where m.chat_id = page_rows."chatId" and m.account_id = ${accountId} and m.org_id = ${orgId}
            and not m.from_me and m.ad_origin is not null
          order by m.at, m.id limit 1) as "adOrigin",
        stage
      from page_rows
    )`
    }, stages as (
      select stage, count(*) as count, count(deal) as saved, coalesce(sum((deal->>'amountCents')::bigint),0) as cents from contacts group by stage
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
    funnel,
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
  const amount = input.amountCents;
  if (amount !== null && (!Number.isSafeInteger(amount) || amount <= 0 || amount > 99999999999))
    throw new ValidationError("Enter the sale amount", "whatsapp.sale_amount");
  const saved = await deps.db.transaction(async (tx) => {
    // Held while the deal is saved: a stage can't be removed between this check and the write.
    const [number] = await tx
      .select({ funnel: accounts.funnel })
      .from(accounts)
      .where(eq(accounts.id, accountId))
      .for("share");
    if (!number) throw new NotFoundError("WhatsApp number not found");
    const stage = funnelOf(number).stages.find((item) => item.id === input.stage);
    if (!stage) throw new ConflictError("That stage is gone", "version_conflict");
    if (stage.kind === "won" && !amount) throw new ValidationError("Enter the sale amount", "whatsapp.sale_amount");
    const closed = stage.kind !== "open";
    const due = !closed && input.followUpAt ? new Date(input.followUpAt) : null;
    if (due && !Number.isFinite(due.getTime())) throw new ValidationError("Invalid follow-up");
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

export interface WhatsAppFunnelEdit extends FunnelConfig {
  /** Where the contacts saved in a removed stage go: the removed stage's id to an open stage's. */
  moves: Record<string, string>;
  /** A board whose lists became stages (a stage's id is its list's): its linked conversations go where their card is. */
  boardId?: string | null;
}

/** The stages as they are kept: names clean and different, one win and one loss, always last. */
function cleanStages(input: WhatsAppFunnelEdit): FunnelConfig["stages"] {
  const bad = (message: string) => new ValidationError(message, "whatsapp.funnel_stages");
  const stages = input.stages.map((stage) => ({ ...stage, name: stage.name?.trim().replace(/\s+/g, " ") || null }));
  if (stages.length > WHATSAPP_FUNNEL_STAGES_MAX) throw bad("Too many stages");
  const names = stages.flatMap((stage) => (stage.name ? [stage.name.toLowerCase()] : []));
  if (new Set(names).size !== names.length) throw bad("Two stages have the same name");
  if (new Set(stages.map((stage) => stage.id)).size !== stages.length) throw bad("Two stages have the same id");
  for (const stage of stages) {
    if (FILTERS.includes(stage.id)) throw bad("That id is taken");
    if (!stage.name && !DEFAULT_STAGE_IDS.has(stage.id)) throw bad("Name every stage");
    if ((stage.name?.length ?? 0) > WHATSAPP_FUNNEL_STAGE_NAME_MAX) throw bad("A stage's name is too long");
  }
  const of = (kind: schema.WhatsAppFunnelStage["kind"]) => stages.filter((stage) => stage.kind === kind);
  // The two closing stages keep their ids, so a closed deal is never left in a stage that means something else.
  if (
    of("won")
      .map((s) => s.id)
      .join() !== "won" ||
    of("lost")
      .map((s) => s.id)
      .join() !== "lost"
  )
    throw bad("A funnel has one win and one loss");
  const open = new Set(of("open").map((stage) => stage.id));
  if (!open.has(input.entry) || !open.has(input.replied)) throw bad("Choose where contacts enter");
  return [...of("open"), ...of("won"), ...of("lost")];
}

/**
 * Saves a number's stages (`manage_connectors`, as its other settings). A stage that still holds saved contacts only
 * goes with a place to move them, in the same transaction. Nobody is contacted.
 */
export async function saveWhatsAppFunnelStages(
  deps: NotificationDeps,
  userId: string,
  orgId: string,
  accountId: string,
  input: WhatsAppFunnelEdit,
) {
  await requirePermission(deps.db, userId, orgId, "manage_connectors");
  // The board as this person sees it: one they can't open is not found, and none of its cards move anything.
  // Run account and board reads concurrently while preserving exact error precedence (account -> stages -> board).
  const [accountRes, boardRes] = await Promise.allSettled([
    requireWhatsAppUse(deps.db, userId, orgId, accountId),
    input.boardId ? getBoard(deps.db, { type: "person", userId }, orgId, input.boardId) : Promise.resolve(null),
  ]);
  if (accountRes.status === "rejected") throw accountRes.reason;
  const account = accountRes.value;
  const stages = cleanStages(input);
  if (boardRes.status === "rejected") throw boardRes.reason;
  const board = boardRes.value;
  const open = new Set(stages.filter((stage) => stage.kind === "open").map((stage) => stage.id));
  // A closed list's cards stay as they are: a win needs its amount, which a person enters. The latest card wins.
  const cards = (board?.lists ?? [])
    .filter((list) => open.has(list.id))
    .flatMap((list) => list.cards.map((card) => ({ ...card, stage: list.id })))
    .sort((x, y) => x.updatedAt.localeCompare(y.updatedAt));
  const stageOfCard = new Map(cards.map((card) => [card.id, card.stage]));
  const stageOfChat = new Map(
    cards.flatMap((card) => card.links.filter((l) => l.kind === "whatsapp").map((l) => [l.id, card.stage] as const)),
  );
  const validChatIds = [...stageOfChat.keys()].filter((id) => UUID_RE.test(id));
  const keptStageIds = new Set(stages.map((stage) => stage.id));
  const saved = await deps.db.transaction(async (tx) => {
    const [row] = await tx
      .select({ funnel: accounts.funnel })
      .from(accounts)
      .where(eq(accounts.id, accountId))
      .for("update");
    if (!row) throw new NotFoundError("WhatsApp number not found");
    const before = funnelOf(row);
    if (before.version !== input.version) throw new ConflictError("Stages changed", "version_conflict");
    const funnel: FunnelConfig = {
      version: Bun.randomUUIDv7(),
      stages,
      entry: input.entry,
      replied: input.replied,
    };
    await tx.update(accounts).set({ funnel }).where(eq(accounts.id, accountId));
    const mine = and(eq(chats.orgId, orgId), eq(chats.accountId, accountId));
    const stageOf = sql<string>`${chats.deal}->>'stage'`;
    // Cards first: a conversation with a card goes to its card's stage, whatever its old one was moved to.
    if (cards.length > 0) {
      const linked = await tx
        .select({ id: chats.id, cardId: chats.kanbanCardId })
        .from(chats)
        .where(
          and(
            mine,
            eq(chats.group, false),
            or(
              inArray(chats.kanbanCardId, [...stageOfCard.keys()]),
              validChatIds.length > 0 ? inArray(chats.id, validChatIds) : undefined,
            ),
            // A deal already won or lost here keeps its result.
            sql`coalesce(${stageOf}, '') not in ('won', 'lost')`,
          ),
        );
      const stageVersions = new Map<string, string>();
      const updates: { id: string; stage: string; version: string }[] = [];
      for (const chat of linked) {
        const stage = stageOfCard.get(chat.cardId ?? "") ?? stageOfChat.get(chat.id);
        if (!stage) continue;
        let version = stageVersions.get(stage);
        if (!version) {
          version = Bun.randomUUIDv7();
          stageVersions.set(stage, version);
        }
        updates.push({ id: chat.id, stage, version });
      }
      if (updates.length > 0) {
        await tx.execute(sql`
          update ${chats}
          set deal = case
            when ${chats.deal} is null then jsonb_build_object(
              'version', v.version,
              'stage', v.stage,
              'amountCents', null::integer,
              'proposal', ''::text,
              'nextStep', ''::text,
              'followUpAt', null::text,
              'closedAt', null::text
            )
            else jsonb_set(${chats.deal}, '{stage}', to_jsonb(v.stage))
          end
          from jsonb_to_recordset(${JSON.stringify(updates)}::jsonb) as v(id uuid, stage text, version text)
          where ${chats.id} = v.id and ${chats.orgId} = ${orgId} and ${chats.accountId} = ${accountId}
        `);
      }
    }
    const mapped: [string, string][] = [];
    const unmapped: string[] = [];
    for (const removed of before.stages) {
      if (keptStageIds.has(removed.id)) continue;
      const to = input.moves && Object.hasOwn(input.moves, removed.id) ? input.moves[removed.id] : undefined;
      if (to && open.has(to)) mapped.push([removed.id, to]);
      else unmapped.push(removed.id);
    }
    if (unmapped.length > 0) {
      const [inUse] = await tx
        .select({ id: chats.id })
        .from(chats)
        .where(and(mine, inArray(stageOf, unmapped)))
        .limit(1);
      if (inUse) throw new ValidationError("Choose where the stage's contacts go", "whatsapp.funnel_stage_in_use");
    }
    if (mapped.length > 0) {
      const cases = sql.join(
        mapped.map(([from, to]) => sql`when ${from} then ${to}::text`),
        sql` `,
      );
      await tx
        .update(chats)
        .set({
          deal: sql`jsonb_set(${chats.deal}, '{stage}', to_jsonb(case ${stageOf} ${cases} else ${stageOf} end))`,
        })
        .where(
          and(
            mine,
            inArray(
              stageOf,
              mapped.map(([from]) => from),
            ),
          ),
        );
    }
    await recordAudit(tx, {
      orgId,
      ...actingFor(userId),
      action: "whatsapp.funnel_updated",
      target: { type: "whatsapp_account", id: accountId },
      details: { stages: stages.length },
    });
    return funnel;
  });
  await publishWhatsAppChanged(deps, account, { scope: "account" });
  return saved;
}

/** One inbox reminder per date, for the current number's people only. Never contacts WhatsApp or an agent.
 * Lock and acknowledge in the same transaction so a failed insert can be retried on the next tick. */
export async function remindWhatsAppDeals(deps: NotificationDeps, now = new Date()) {
  const due = and(lte(chats.dealDueAt, now), eligible, sql`cardinality(${accounts.people}) > 0`);
  const pending = await deps.db
    .select({ id: chats.id })
    .from(chats)
    .innerJoin(accounts, accountJoin)
    .where(due)
    .orderBy(chats.dealDueAt)
    .limit(200);
  let count = 0;
  for (const { id } of pending) {
    count += await deps.db.transaction(async (tx) => {
      const [row] = await tx
        .select({
          orgId: chats.orgId,
          accountId: chats.accountId,
          deal: chats.deal,
          people: accounts.people,
        })
        .from(chats)
        .innerJoin(accounts, accountJoin)
        .where(and(eq(chats.id, id), due))
        .for("update", { of: chats, skipLocked: true });
      if (!row?.deal?.followUpAt) return 0;
      const notices = await notify(
        { ...deps, db: tx },
        {
          orgId: row.orgId,
          userIds: row.people,
          kind: "whatsapp_needs_person",
          silent: true,
          waiting: true,
          groupKey: reminderPrefix(id) + row.deal.version,
          source: { accountId: row.accountId, chatId: id },
          latest: { reason: "follow_up", dueAt: row.deal.followUpAt },
        },
      );
      await tx.update(chats).set({ dealDueAt: null }).where(eq(chats.id, id));
      return notices.length;
    });
  }
  return count;
}
