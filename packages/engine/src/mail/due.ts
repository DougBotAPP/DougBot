import type { MailProvider, PubSub } from "@dougbot/adapters";
import { and, type Executor, eq, rowsOf, schema, sql } from "@dougbot/db";
import { canTalkTo, speakerOf } from "../audience";
import { reviewOwner } from "../connection-review";
import { sha256 } from "../crypto";
import { openPersonAgentDm } from "../dms";
import { NotFoundError } from "../errors";
import { publishMessageCreated } from "../events";
import { checkGuardrailPause } from "../guardrails";
import { insertMessageWithRuns, messageView } from "../messages";
import { can, getMembership } from "../organizations";
import { canInterrupt, claimInitiative } from "../proactive-delivery";
import { currentSources } from "../proactive-source";
import { proactiveSettings } from "../proactivity";
import { personLocale } from "../requester";
import { readsAlone } from "../right-hand";
import { resolveProactivity } from "../ronda";
import { isRondaTarget, type RondaSignal } from "../ronda-changes";
import { localDate } from "../rrule";
import { standingRefusal } from "../standing";
import { type MailAccountRow, type MailDeps, mailboxAddresses, openMailProvider } from "./accounts";
import { senderName } from "./attention";
import {
  canReadBody,
  confirmedDetails,
  type FollowUp,
  followTopic,
  inspectMail,
  outsideInbox,
  ownMail,
  readableMail,
  rememberAppointment,
  senderKey,
  threadKey,
} from "./follow-ups";
import { agentMailPolicy } from "./policies";
import { isEmailAddress, matchesAddressRules } from "./text";
import { messageRefusal } from "./tools";

const { routines, agents, mailAccounts } = schema;
const MINUTE = 60000;
type Deps = MailDeps & { pubsub: PubSub };

// No raw sender, subject, medical procedure, booking code, recipient, or free-form mail in a push.
function words(row: FollowUp, now: Date, zone: string, pt: boolean, firstName?: string) {
  const when = new Date(row.starts_at);
  const locale = pt ? "pt-BR" : "en-US";
  const day =
    localDate(when, zone) === localDate(now, zone)
      ? pt
        ? "hoje"
        : "today"
      : when.toLocaleDateString(locale, { timeZone: zone, day: "numeric", month: "short" });
  const clock = when.toLocaleTimeString(locale, { timeZone: zone, hour: "2-digit", minute: "2-digit" });
  const time = pt ? `${day} às ${clock}` : `${day} at ${clock}`;
  const { kind, label, leadMinutes, prepHours } = row.facts;
  const early = leadMinutes
    ? pt
      ? ` O e-mail pede que você chegue ${leadMinutes} min antes.`
      : ` The email requests arrival ${leadMinutes} minutes early.`
    : "";
  const source = early || (pt ? " Vi a confirmação no seu e-mail." : " I saw the confirmation in your email.");
  if (kind === "deadline") {
    const sender = firstName ? (pt ? ` de ${firstName}` : ` from ${firstName}`) : "";
    return pt
      ? `O prazo pedido no e-mail${sender} é ${time}. Ainda não encontrei sua resposta. Quer ajuda para responder?`
      : `The email${sender} asks for a response by ${time}. I haven't seen a reply yet. Want help replying?`;
  }
  if (kind === "flight") {
    const flight = label ? ` ${label}` : "";
    return (pt ? `Seu voo${flight} sai ${time}.` : `Your flight${flight} departs ${time}.`) + source;
  }
  if (kind === "exam") {
    const prep = prepHours
      ? pt
        ? ` A mensagem menciona ${prepHours} horas de jejum. Confira as instruções originais.`
        : ` The email mentions a ${prepHours}-hour fast. Check the original instructions.`
      : "";
    return (
      (pt ? `Seu exame está marcado para ${time}.` : `Your exam is scheduled for ${time}.`) +
      (prep ? prep + early : source)
    );
  }
  const haircut = label && /barb|corte|haircut/i.test(label);
  return (
    (pt
      ? `Você tem ${haircut ? "horário na barbearia" : "um compromisso"} ${time}.`
      : `You have ${haircut ? "a haircut" : "an appointment"} ${time}.`) + source
  );
}

// A slot isn't a permanent grant. Recheck before any provider I/O and after that I/O, inside the delivery transaction.
// Project only non-TOAST columns (skipping `routines.prompt`, `agents.instructions`, `mail_accounts.secret_ciphertext`).
async function authority(db: Executor, row: FollowUp, lock = false) {
  const { org_id: orgId, user_id: userId, agent_id: agentId, account_id: accountId } = row;
  const [result] = await db
    .select({
      routine: {
        id: routines.id,
        name: routines.name,
        active: routines.active,
        deletedAt: routines.deletedAt,
        target: routines.target,
        proactivity: routines.proactivity,
      },
      agent: {
        id: agents.id,
        deletedAt: agents.deletedAt,
        archivedAt: agents.archivedAt,
        proactivity: agents.proactivity,
        ownerUserId: agents.ownerUserId,
      },
      account: {
        id: mailAccounts.id,
        orgId: mailAccounts.orgId,
        provider: mailAccounts.provider,
        via: mailAccounts.via,
        address: mailAccounts.address,
        aliases: mailAccounts.aliases,
        status: mailAccounts.status,
        revokedAt: mailAccounts.revokedAt,
        createdByUserId: mailAccounts.createdByUserId,
        offActions: mailAccounts.offActions,
        askActions: mailAccounts.askActions,
        sentFolder: mailAccounts.sentFolder,
      },
    })
    .from(routines)
    .innerJoin(agents, and(eq(agents.orgId, orgId), eq(agents.id, agentId)))
    .innerJoin(mailAccounts, and(eq(mailAccounts.orgId, orgId), eq(mailAccounts.id, accountId)))
    .where(
      and(
        eq(routines.orgId, orgId),
        eq(routines.id, row.routine_id),
        eq(routines.agentId, agentId),
        eq(routines.createdByUserId, userId),
      ),
    );
  if (!result) return null;
  const { routine, agent } = result;
  // Projected subset of `MailAccountRow`: `readableMail`/`canReadBody`/`ownMail`/`inspectMail`/`rememberAppointment`
  // only read these non-TOAST columns; mailbox opens load credentials once per account via `openMailProvider`.
  const account = result.account as MailAccountRow;
  if (
    !routine.active ||
    routine.deletedAt ||
    agent.deletedAt ||
    agent.archivedAt ||
    account.createdByUserId !== userId ||
    !readableMail(account) ||
    !canReadBody(account)
  )
    return null;
  const pro = resolveProactivity(agent.proactivity, routine.proactivity, "daily");
  if (
    pro.level === "off" ||
    (pro.sources.sectors?.length &&
      !pro.sources.sectors.some((s) => ["mail", "inbox", "email"].includes(s.toLowerCase()))) ||
    (pro.sources.mailAccounts?.length && !pro.sources.mailAccounts.includes(accountId))
  )
    return null;
  const needsReviewOwner = !isRondaTarget(routine.target);
  if (needsReviewOwner && routine.proactivity?.reviewId !== accountId) return null;
  const [ownerOk, member, standing, paused, settings, sources] = await Promise.all([
    needsReviewOwner ? reviewOwner(db, orgId, userId, accountId, agentId) : Promise.resolve(true),
    getMembership(db, userId, orgId),
    standingRefusal(db, orgId, agentId),
    checkGuardrailPause(db, orgId, { agentId, personWaiting: false }),
    proactiveSettings(db, orgId, userId, lock).catch((error) => {
      if (error instanceof NotFoundError) return null;
      throw error;
    }),
    currentSources(db, orgId, userId, [{ id: row.id, agentId, sourceRef: row.source_ref }]),
  ]);
  if (
    !ownerOk ||
    !member ||
    !settings ||
    !can(member, "read") ||
    !can(member, "post") ||
    !canTalkTo(agent, userId, speakerOf(member)) ||
    standing ||
    paused
  )
    return null;
  const { prefs } = settings;
  if (
    !prefs.enabled ||
    !prefs.sources.includes("mail") ||
    prefs.topics[followTopic(row.facts.kind)] === "off" ||
    settings.declined.includes(accountId)
  )
    return null;
  if (!sources.has(row.id)) return null;
  return { settings, account, routine };
}

type ProviderLoader = (orgId: string, accountId: string) => Promise<MailProvider>;

async function verified(deps: Deps, row: FollowUp, now: Date, loadProvider: ProviderLoader) {
  const { db } = deps;
  const auth = await authority(db, row);
  if (!auth) return "stop";
  const { account, settings } = auth;
  const { zone, prefs } = settings;
  const { org_id: orgId, user_id: personId, agent_id: agentId } = row;
  const needsInterrupt = prefs.topics[followTopic(row.facts.kind)] === "instant";
  const [interruptOk, policy] = await Promise.all([
    needsInterrupt ? canInterrupt(db, orgId, personId, settings, now, true) : Promise.resolve(true),
    agentMailPolicy(db, orgId, agentId, account.id),
  ]);
  if (!interruptOk) return "later";
  const provider = await loadProvider(orgId, account.id);
  const original = await provider.read(row.message_key);
  if (
    !original.from ||
    !isEmailAddress(original.from.address) ||
    senderKey(original) !== row.sender_key ||
    original.id !== row.message_key ||
    messageRefusal(policy, original, now) ||
    outsideInbox(original)
  )
    return "stop";
  const observed = +new Date(row.observed_at);
  // A clipped preview may omit a second time, a tentative status or a qualification.
  // Never ring on the preview alone, even if a bounded scan ran out of full reads.
  const current = await confirmedDetails(provider, original, zone);
  if (
    !current?.at ||
    current.kind !== row.facts.kind ||
    current.state === "cancelled" ||
    +current.at !== +new Date(row.starts_at)
  )
    return "stop";
  const since = new Date(observed).toISOString().slice(0, 10);
  const sentFolder =
    row.facts.kind === "deadline"
      ? account.sentFolder ||
        (account.provider === "gmail" ? "SENT" : account.provider === "outlook" ? "sentitems" : null)
      : null;
  const canSearchSent =
    row.facts.kind === "deadline" &&
    Boolean(sentFolder) &&
    (!policy.folders.length || policy.folders.includes("ALL") || policy.folders.includes(sentFolder as string)) &&
    (!policy.senders.length ||
      mailboxAddresses(account).every((address) => matchesAddressRules(policy.senders, address)));
  // Catch a last-minute cancellation, even after the day's last regular inbox sweep, and check sent replies in parallel.
  const [recent, replies] = await Promise.all([
    provider.search({ from: original.from.address, since, limit: 25 }),
    canSearchSent && sentFolder
      ? provider.search({ folder: sentFolder, to: original.from.address, since, limit: 25 })
      : Promise.resolve(null),
  ]);
  const q = {
    orgId,
    personId,
    agentId,
    now,
    schedule: {
      routineId: row.routine_id,
      runId: row.run_id,
      zone,
      declined: settings.declined,
      startHour: prefs.startHour,
      endHour: prefs.endHour,
    },
  };
  const budget = { left: 5 };
  for (const m of [...recent].reverse()) {
    if (Date.parse(m.date) <= observed || Date.parse(m.date) > +now || senderKey(m) !== row.sender_key) continue;
    const fact = await inspectMail(account, provider, policy, m, q, budget);
    if (fact?.kind === row.facts.kind) await rememberAppointment(db, q, account, policy, m, fact);
  }
  if (row.facts.kind === "deadline") {
    if (!canSearchSent || !replies) return "stop";
    const subject = (s: string) =>
      s
        .toLowerCase()
        .replace(/^(?:(?:re|res|aw):\s*)+/i, "")
        .trim();
    if (
      replies.some(
        (m) =>
          ownMail(account, m) &&
          !messageRefusal(policy, m, now) &&
          Date.parse(m.date) > observed &&
          (row.thread_key && m.threadId
            ? threadKey(m) === row.thread_key
            : !!original.subject && subject(m.subject) === subject(original.subject)),
      )
    )
      return "stop";
  }
  const { at: _, previousAt: _previous, reference: _reference, ...facts } = current;
  return { facts, firstName: senderName(original.from.name?.trim() ?? "") };
}

async function deliver(deps: Deps, row: FollowUp, now: Date, loadProvider: ProviderLoader) {
  const { org_id: orgId, user_id: userId, agent_id: agentId, routine_id: routineId, run_id: runId } = row;
  const check = await verified(deps, row, now, loadProvider);
  if (check === "later") return false;
  const message = await deps.db.transaction(async (tx) => {
    // A concurrent reschedule or cancellation invalidates this exact claim.
    if (!row.due_at) return null;
    const [claimed] = rowsOf(
      await tx.execute(sql`update mail_follow_ups set due_at=null where org_id=${orgId} and id=${row.id}
   and due_at=${new Date(row.due_at)} and message_key=${row.message_key} and event_key=${row.event_key} returning id`),
    );
    if (!claimed || check === "stop") return null;
    const auth = await authority(tx, row, true);
    if (!auth) return null;
    const { routine, settings } = auth;
    const pt = (await personLocale(tx, userId)).startsWith("pt");
    const text = words({ ...row, facts: check.facts }, now, settings.zone, pt, check.firstName);
    const privatePreview =
      row.facts.kind === "exam"
        ? pt
          ? "Confira na conversa as instruções para seu compromisso."
          : "Check the conversation for your appointment instructions."
        : undefined;
    const signal: RondaSignal = {
      key: `booking.${sha256(row.event_key)}`,
      topic: followTopic(row.facts.kind),
      source: "mail",
      urgent: true,
      text,
      sourceRef: row.source_ref,
      expiresAt: new Date(row.starts_at).toISOString(),
    };
    const dm = await openPersonAgentDm(tx, orgId, userId, agentId);
    if (!(await readsAlone(tx, dm.id, userId, agentId))) return null;
    const decision = await claimInitiative(tx, {
      orgId,
      agentId,
      runId,
      now,
      text,
      brief: {
        routineId,
        routineRunId: runId,
        name: routine.name,
        creatorUserId: userId,
        deliverTo: { channelId: dm.id, threadId: null },
        trigger: "schedule",
        access: "read",
        report: "when_new",
        dueAt: now.toISOString(),
      },
      event: {
        type: "ronda.changes",
        proactive: { picks: [{ ...signal, affinity: 20, digestOnly: false }], digest: [] },
      },
    });
    if (decision.kind !== "post" || !decision.id) return null;
    const { message } = await insertMessageWithRuns(
      tx,
      {
        orgId,
        channelId: dm.id,
        threadId: null,
        author: { type: "agent", agentId, runId: null, hop: 0, stretchId: null },
        body: text,
        meta: {
          routine: { id: routineId, name: routine.name, runId },
          proactiveId: decision.id,
          ...(privatePreview ? { privatePreview } : {}),
        },
      },
      { startRuns: false, localReport: true },
    );
    await tx.execute(
      sql`update proactive_initiatives set message_id=${message.id} where id=${decision.id} and org_id=${orgId}`,
    );
    return message;
  });
  if (message) await publishMessageCreated(deps.pubsub, messageView(message));
  return !!message;
}

/** One short lease per row across replicas. No mailbox read holds a database lock. */
export async function remindMailFollowUps(deps: Deps, now = new Date()) {
  await deps.db.execute(sql`delete from mail_follow_ups where starts_at<=${now}`);
  const leased = rowsOf<FollowUp>(
    await deps.db.execute(sql`update mail_follow_ups set due_at=${new Date(+now + 5 * MINUTE)} where id in (
   select id from mail_follow_ups where due_at<=${now} and starts_at>${now} order by due_at limit 40 for update skip locked
 ) returning *`),
  );
  // Group leased follow-ups by (org_id, account_id) so each mailbox is opened at most once per tick
  // (lazily, only after authority and quiet-hour checks pass for an item in that group).
  const byAccount = new Map<string, FollowUp[]>();
  for (const item of leased) {
    const key = `${item.org_id}:${item.account_id}`;
    let group = byAccount.get(key);
    if (!group) {
      group = [];
      byAccount.set(key, group);
    }
    group.push(item);
  }
  const groups = [...byAccount.values()];
  let sent = 0,
    failed = 0;
  const run = async () => {
    for (let group = groups.pop(); group; group = groups.pop()) {
      const slot: { provider: MailProvider | null } = { provider: null };
      const loadProvider: ProviderLoader = async (orgId, accountId) => {
        if (!slot.provider) slot.provider = await openMailProvider(deps, orgId, accountId);
        return slot.provider;
      };
      try {
        for (const item of group) {
          try {
            if (await deliver(deps, item, now, loadProvider)) sent++;
          } catch {
            failed++;
          } // Retry an unreachable provider after the lease. Never log email or authentication data.
        }
      } finally {
        await slot.provider?.close().catch(() => {});
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, groups.length) }, run));
  return { sent, failed };
}
