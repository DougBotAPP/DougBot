import type { MailMessage, MailProvider, MailSummary } from "@dougbot/adapters";
import { type Database, rowsOf, sql } from "@dougbot/db";
import type { ProactiveTopic } from "@dougbot/ui/proactivity";
import { zonedParts } from "../cron";
import { sha256 } from "../crypto";
import { mailReadStamp, type SourceRef } from "../proactive-source";
import { type MailAccountRow, mailboxAddresses } from "./accounts";
import { mailAppointment } from "./appointment";
import type { MailPolicy } from "./policies";
import { messageRefusal } from "./tools";

export type Appointment = NonNullable<ReturnType<typeof mailAppointment>>;
export interface MailSchedule {
  routineId: string;
  runId: string;
  zone: string;
  declined: readonly string[];
  catchUp?: boolean;
  startHour: number;
  endHour: number;
}
export interface MailReader {
  orgId: string;
  personId: string;
  agentId: string;
  now: Date;
  disabledTopics?: readonly ProactiveTopic[];
  schedule: MailSchedule;
}
export type MailRef = Extract<SourceRef, { kind: "mail" }>;
export function mailSource(accountId: string, m: MailSummary, policy: MailPolicy): MailRef {
  return {
    kind: "mail",
    id: accountId,
    date: m.date,
    stamp: mailReadStamp(policy),
    replyKey: sha256(`${accountId}:${m.id}`),
  };
}

const MIN = 60000;
const DAY = 1440 * MIN;
export function followTopic(kind: Appointment["kind"]) {
  return kind === "deadline" ? "deadlines" : "commitments";
}

// Choose the last permitted time BEFORE the preparation window for an early event.
// Walk absolute minutes to cross a repeated or missing local hour correctly.
export function reminderTime(fact: Appointment & { at: Date }, schedule: MailSchedule) {
  const { zone, startHour: start, endHour: end } = schedule;
  const ahead = fact.kind === "flight" ? 180 : fact.kind === "deadline" ? 60 : 120;
  const minutes = Math.max(ahead, (fact.leadMinutes ?? 0) + 45, (fact.prepHours ?? 0) * 60 + 60);
  const target = +fact.at - minutes * MIN;
  if (start === end) return new Date(target);
  const hour = zonedParts(new Date(target), zone).hour;
  const allowed = (h: number) => (start < end ? h >= start && h < end : h >= start || h < end);
  if (allowed(hour)) return new Date(target);
  // If the day opens before the appointment, prefer that morning to the previous evening.
  const latest = +fact.at - Math.max(30, (fact.prepHours ?? 0) * 60 + 15, (fact.leadMinutes ?? 0) + 15) * MIN;
  const first = Math.ceil(target / (15 * MIN)) * 15 * MIN;
  for (let t = first; t <= latest; t += 15 * MIN) if (allowed(zonedParts(new Date(t), zone).hour)) return new Date(t);
  for (let t = first - 15 * MIN; t >= target - 2 * DAY; t -= 15 * MIN)
    if (allowed(zonedParts(new Date(t), zone).hour)) return new Date(t);
  return new Date(target);
}

export const outsideInbox = (m: MailSummary) =>
  m.promotional ||
  /(?:^|\/)(?:spam|drafts?|sent(?: mail| items)?|trash|junk(?: e-mail)?|promotions|category_promotions)$/i.test(
    m.folder ?? "",
  );
export const ownMail = (a: MailAccountRow, m: MailSummary) =>
  !!m.from && mailboxAddresses(a).includes(m.from.address.toLowerCase());
export const readableMail = (a: MailAccountRow) =>
  a.status === "active" && !a.revokedAt && !a.offActions.includes("search") && !a.askActions.includes("search");
export const canReadBody = (a: MailAccountRow) => !a.offActions.includes("read") && !a.askActions.includes("read");

// Search snippets often end before the date. Open only plausible confirmations,
// bounded per mailbox. Never follow links, run tools from the message or mark it read.
const candidate =
  /agendament|lembrete|confirm|barbe|corte de cabelo|exame|consulta|coleta|voo\b|embarque|reserva|alterad|remarc|cancel|prazo|respost|at[eé] (?:as|às|hoje|\d)|booking|appointment|reminder|flight|schedul|deadline|meeting|invite|convite|\.ics\b/i;
export async function inspectMail(
  account: MailAccountRow,
  provider: MailProvider,
  policy: MailPolicy,
  m: MailSummary,
  q: MailReader,
  budget: { left: number },
) {
  if (!m.from?.address || outsideInbox(m) || ownMail(account, m) || messageRefusal(policy, m, q.now)) return null;
  const input = { subject: m.subject, text: m.snippet, sent: new Date(m.date), zone: q.schedule.zone };
  const fromSummary = mailAppointment(input);
  if (!canReadBody(account) || budget.left <= 0 || (!fromSummary && !candidate.test(`${m.subject} ${m.snippet}`)))
    return fromSummary;
  budget.left--;
  try {
    const full = await provider.read(m.id);
    if (full.from?.address !== m.from.address || outsideInbox(full) || messageRefusal(policy, full, q.now)) return null;
    return await confirmedDetails(provider, full, q.schedule.zone);
  } catch {
    return fromSummary;
  }
}

/**
 * Inspects a mailbox's incoming messages using the exact same budget selection as `inspectMail`:
 * stateless HTTP providers fetch candidate bodies with bounded concurrency while IMAP stays strictly serial.
 */
export async function inspectMailBatch(
  account: MailAccountRow,
  provider: MailProvider,
  policy: MailPolicy,
  incoming: readonly MailSummary[],
  q: MailReader,
  maxReads = 8,
  concurrency = 4,
): Promise<Map<string, Appointment>> {
  const facts = new Map<string, Appointment>();
  const toRead: { m: MailSummary; fromSummary: Appointment | null }[] = [];
  let left = maxReads;
  for (const m of incoming) {
    if (!m.from?.address || outsideInbox(m) || ownMail(account, m) || messageRefusal(policy, m, q.now)) continue;
    const fromSummary = mailAppointment({
      subject: m.subject,
      text: m.snippet,
      sent: new Date(m.date),
      zone: q.schedule.zone,
    });
    if (!canReadBody(account) || left <= 0 || (!fromSummary && !candidate.test(`${m.subject} ${m.snippet}`))) {
      if (fromSummary) facts.set(m.id, fromSummary);
      continue;
    }
    left--;
    toRead.push({ m, fromSummary });
  }
  if (toRead.length === 0) return facts;
  const limit = account.via === "imap" ? 1 : Math.max(1, concurrency);
  const results = new Array<Appointment | null>(toRead.length);
  let next = 0;
  const worker = async () => {
    while (next < toRead.length) {
      const idx = next++;
      const entry = toRead[idx];
      if (!entry) continue;
      const { m, fromSummary } = entry;
      try {
        const full = await provider.read(m.id);
        if (full.from?.address !== m.from?.address || outsideInbox(full) || messageRefusal(policy, full, q.now)) {
          results[idx] = null;
        } else {
          results[idx] = await confirmedDetails(provider, full, q.schedule.zone);
        }
      } catch {
        results[idx] = fromSummary;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, toRead.length) }, worker));
  for (let i = 0; i < toRead.length; i++) {
    const fact = results[i];
    const entry = toRead[i];
    if (fact && entry) facts.set(entry.m.id, fact);
  }
  return facts;
}

export async function confirmedDetails(provider: MailProvider, full: MailMessage, zone: string) {
  let calendar: string | undefined;
  const file = full.attachments.find((a) => /^text\/calendar\b/i.test(a.contentType) || /\.ics$/i.test(a.filename));
  if (file && file.size > 0 && file.size <= 64000) {
    const item = await provider.attachment(full.id, file.id);
    if (item.data.byteLength <= 64000) calendar = new TextDecoder().decode(item.data);
  }
  return mailAppointment({
    subject: full.subject,
    text: full.text || full.snippet,
    sent: new Date(full.date),
    zone,
    calendar,
  });
}

export interface FollowUp {
  id: string;
  org_id: string;
  user_id: string;
  agent_id: string;
  account_id: string;
  routine_id: string;
  run_id: string;
  event_key: string;
  sender_key: string;
  thread_key: string | null;
  reference_key: string | null;
  message_key: string;
  source_ref: MailRef;
  facts: Omit<Appointment, "at" | "previousAt" | "reference">;
  starts_at: Date | string;
  due_at: Date | string | null;
  observed_at: Date | string;
}
export const senderKey = (m: MailSummary) => sha256(m.from?.address.toLowerCase() ?? "");
export const threadKey = (m: MailSummary) => (m.threadId ? sha256(m.threadId) : null);

/** Reconciles a mailbox's chronological appointment facts in one transaction and one advisory lock. */
export async function rememberAppointments(
  db: Database,
  q: MailReader,
  account: MailAccountRow,
  policy: MailPolicy,
  items: readonly { m: MailSummary; fact: Appointment }[],
) {
  const { schedule, orgId, personId, agentId, now } = q;
  if (account.createdByUserId !== personId || schedule.declined.includes(account.id)) return;
  const prepared: {
    m: MailSummary;
    fact: Appointment;
    facts: Omit<Appointment, "at" | "previousAt" | "reference">;
    at: Date | undefined;
    previousAt: Date | undefined;
    sender: string;
    thread: string | null;
    ref: string | null;
    source: MailRef;
    observed: Date;
  }[] = [];
  for (const { m, fact } of items) {
    if (q.disabledTopics?.includes(followTopic(fact.kind))) continue;
    const { at, previousAt, reference, ...facts } = fact;
    if (fact.state === "uncertain" || (!at && fact.state !== "cancelled") || (at && +at > +now + 366 * DAY)) continue;
    prepared.push({
      m,
      fact,
      facts,
      at,
      previousAt,
      sender: senderKey(m),
      thread: threadKey(m),
      ref: reference ? sha256(reference) : null,
      source: mailSource(account.id, m, policy),
      observed: new Date(m.date),
    });
  }
  if (prepared.length === 0) return;
  const senders = [...new Set(prepared.map((p) => p.sender))];
  const scope = sql`org_id=${orgId} and user_id=${personId} and routine_id=${schedule.routineId} and account_id=${account.id}`;
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`mail-facts:${schedule.routineId}:${account.id}`}))`);
    const allCandidates = rowsOf<FollowUp>(
      await tx.execute(sql`select * from mail_follow_ups where ${scope}
        and sender_key in (${sql.join(
          senders.map((s) => sql`${s}`),
          sql`,`,
        )}) and starts_at>${new Date(+now - DAY)}
        order by observed_at desc for update`),
    );
    for (const item of prepared) {
      const { m, fact, facts, at, previousAt, sender, thread, ref, source, observed } = item;
      const candidates = allCandidates
        .filter((r) => r.sender_key === sender && r.facts.kind === fact.kind)
        .sort((a, b) => +new Date(b.observed_at) - +new Date(a.observed_at));
      const same = candidates.filter((r) => !ref || !r.reference_key || ref === r.reference_key);
      const eventTime = previousAt ?? at;
      const exact = same.find(
        (r) =>
          eventTime &&
          +new Date(r.starts_at) === +eventTime &&
          (fact.kind !== "deadline" || (r.thread_key === thread && !!thread) || r.message_key === m.id),
      );
      const linked = same.filter((r) => (ref && r.reference_key === ref) || (thread && r.thread_key === thread));
      const update = fact.state === "changed" || fact.state === "cancelled";
      const old = exact ?? (update && linked.length === 1 ? linked[0] : undefined);
      // The change moved the event key. Replaying a wider window must not
      // recreate the superseded time under its old key.
      if (
        linked.some(
          (r) =>
            r.message_key === m.id ||
            (new Date(r.observed_at) > observed && (r.facts.state === "changed" || r.facts.state === "cancelled")),
        )
      )
        continue;
      if (
        old &&
        (+new Date(old.observed_at) > +observed ||
          old.message_key === m.id ||
          (+new Date(old.observed_at) === +observed && !update))
      )
        continue;
      if (fact.state === "cancelled") {
        if (old) {
          const [updated] = rowsOf<FollowUp>(
            await tx.execute(sql`update mail_follow_ups set due_at=null, observed_at=${observed},message_key=${m.id},
              facts=${JSON.stringify(facts)}::jsonb where ${scope} and id=${old.id} returning *`),
          );
          if (updated) {
            const idx = allCandidates.findIndex((r) => r.id === old.id);
            if (idx >= 0) allCandidates[idx] = updated;
          }
        }
        continue;
      }
      if (!at || +at <= +now) continue;
      // A replay, a new copy of the same booking or another authorized reader must not ring twice.
      const key = sha256(
        JSON.stringify([account.id, sender, fact.kind, at, fact.kind === "deadline" ? (thread ?? m.id) : ref]),
      );
      const due = reminderTime({ ...fact, at }, schedule);
      if (old) {
        if (!old.due_at && +new Date(old.starts_at) === +at) continue;
        const [updated] = rowsOf<FollowUp>(
          await tx.execute(sql`update mail_follow_ups set agent_id=${agentId},run_id=${schedule.runId},event_key=${key},
            thread_key=coalesce(${thread},thread_key),reference_key=coalesce(${ref},reference_key),message_key=${m.id},source_ref=${JSON.stringify(source)}::jsonb,
            observed_at=${observed},facts=${JSON.stringify(facts)}::jsonb,starts_at=${at},due_at=${due}
            where ${scope} and id=${old.id} returning *`),
        );
        if (updated) {
          const idx = allCandidates.findIndex((r) => r.id === old.id);
          if (idx >= 0) allCandidates[idx] = updated;
        }
      } else {
        const [inserted] = rowsOf<FollowUp>(
          await tx.execute(sql`insert into mail_follow_ups
            (org_id,user_id,agent_id,account_id,routine_id,run_id,event_key,sender_key,thread_key,reference_key,message_key,source_ref,observed_at,facts,starts_at,due_at)
            values(${orgId},${personId},${agentId},${account.id},${schedule.routineId},${schedule.runId},${key},${sender},${thread},${ref},${m.id},
            ${JSON.stringify(source)}::jsonb,${observed},${JSON.stringify(facts)}::jsonb,${at},${due}) on conflict do nothing returning *`),
        );
        if (inserted) allCandidates.push(inserted);
      }
    }
  });
}

export async function rememberAppointment(
  db: Database,
  q: MailReader,
  account: MailAccountRow,
  policy: MailPolicy,
  m: MailSummary,
  fact: Appointment,
) {
  await rememberAppointments(db, q, account, policy, [{ m, fact }]);
}
