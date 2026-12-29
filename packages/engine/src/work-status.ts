import { and, desc, type Executor, eq, gt, gte, inArray, isNull, lt, or, schema, sql } from "@dougbot/db";
import { serverText } from "@dougbot/i18n";
import { inSessionSql, sessionWindowAt } from "./conversation-sessions";
import { ownTyped } from "./message-origin";
import { messagePosition, PLACE_KEPT_MS } from "./message-place";
import type { Message } from "./messages";
import type { AgentRun } from "./runs";
import { type WorkView, workView } from "./works";

const { agentWorks, approvals, mailSends, messages } = schema;
type Question = { language: "pt-BR" | "en"; kind: "progress" | "email" | "specificEmail" };

export function statusQuestion(body: string): Question | null {
  if (body.length > 150) return null;
  const text = body
    .trim()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .replace(/\?+$/, "")
    .trim();
  if (
    /^(?:(?:ja )?(?:acabou|terminou|concluiu)|como (?:esta|ta|anda) (?:o andamento|o progresso|a tarefa|isso)|qual (?:e )?o status|em que pe esta|alguma novidade)$/.test(
      text,
    )
  )
    return { language: "pt-BR", kind: "progress" };
  if (
    /^(?:(?:are you done|have you finished|did you finish)(?: yet)?|how(?:'s| is) it going|any updates?|what(?:'s| is) the status)$/.test(
      text,
    )
  )
    return { language: "en", kind: "progress" };
  const pt = /^(?:(?:voce|vc) )?(?:ja )?(?:mandou|enviou) (?:o )?e-?mail(?: com ([\p{L}\d -]{1,80}))?$/u.exec(text);
  const en = /^(?:did you send|have you sent) (?:the )?e-?mail(?: with ([\p{L}\d -]{1,80}?))?(?: yet)?$/u.exec(text);
  if (!pt && !en) return null;
  const details = pt?.[1] ?? en?.[1];
  if (details && /\b(?:e|ou|se|mas|tambem|manda|mande|envia|envie|and|or|if|but|also|send|resend)\b/.test(details))
    return null;
  return { language: pt ? "pt-BR" : "en", kind: details ? "specificEmail" : "email" };
}

function progress(work: WorkView, { language, kind }: Question) {
  const wait = {
    waiting_approval: "approval",
    waiting_input: "answer",
    waiting_computer: "computer",
    paused: "plan",
    queued: "line",
  };
  if (work.state && work.state !== "working") return serverText(language, `work.status.wait.${wait[work.state]}`);
  if (!work.state) return "";
  const step = work.plan.find((item) => item.state === "doing")?.text || work.title;
  return kind === "progress" && /^[\p{L}\p{M}\d ,()-]{1,120}$/u.test(step)
    ? serverText(language, "work.status.one", { subject: step })
    : serverText(language, "work.status.oneUntitled");
}

export async function workStatusReply(db: Executor, run: AgentRun, trigger: Message) {
  if (
    !ownTyped(trigger) ||
    !trigger.authorUserId ||
    trigger.deletedAt ||
    trigger.threadId ||
    trigger.channelId !== run.channelId ||
    Object.keys(trigger.meta).some((key) => key !== "clientId")
  )
    return null;
  const question = statusQuestion(trigger.body);
  if (!question) return null;
  const { language, kind } = question;
  const pt = language === "pt-BR";
  const session = await sessionWindowAt(db, run.orgId, run.channelId, run.createdAt, run.id);
  const triggerEnd = new Date(trigger.createdAt.getTime() + 1);
  const fifteenMinAgo = new Date(trigger.createdAt.getTime() - 15 * 60_000);
  const answerFloor = new Date(fifteenMinAgo.getTime() - PLACE_KEPT_MS);
  const answerCeiling = new Date(Math.max(Date.now(), trigger.createdAt.getTime()) + 60_000);
  const sessionFloor = (() => {
    if (!session) return null;
    let minMs = session.from.getTime();
    for (const s of session.spans) {
      const t = new Date(s.from).getTime();
      if (Number.isFinite(t) && t < minMs) minMs = t;
    }
    return minMs > 0 ? new Date(minMs) : null;
  })();
  // Single partition-pruned lookup of the trigger's exact microsecond created_at, reused by outer messages
  // and intervening checks so Postgres prunes monthly partitions instead of scanning every partition.
  const anchorPos = db.$with("anchor_pos").as(
    db
      .select({ ts: messages.createdAt })
      .from(messages)
      .where(
        and(
          eq(messages.orgId, run.orgId),
          eq(messages.channelId, run.channelId),
          eq(messages.id, trigger.id),
          gte(messages.createdAt, trigger.createdAt),
          lt(messages.createdAt, triggerEnd),
        ),
      )
      .limit(1),
  );
  const live = inArray(agentWorks.status, ["queued", "live"]);
  const recent =
    kind !== "progress"
      ? and(
          gte(agentWorks.finishedAt, fifteenMinAgo),
          sql`not exists (select 1 from ${messages} intervening where intervening.org_id = ${run.orgId}::uuid
      and intervening.channel_id = ${run.channelId}::uuid and intervening.thread_id is null and intervening.author_type = 'person'
      and intervening.created_at >= ${fifteenMinAgo.toISOString()}::timestamptz
      and intervening.created_at < ${triggerEnd.toISOString()}::timestamptz
      and intervening.created_at > ${agentWorks.finishedAt} and (intervening.created_at, intervening.id) < (${anchorPos.ts}, ${trigger.id}::uuid)
      and not exists (select 1 from ${schema.agentRuns} previous join ${messages} answer on answer.id = previous.reply_message_id
        and answer.org_id = ${run.orgId}::uuid and answer.channel_id = ${run.channelId}::uuid
        and answer.created_at >= ${answerFloor.toISOString()}::timestamptz
        and answer.created_at <= ${answerCeiling.toISOString()}::timestamptz
        where previous.trigger_message_id = intervening.id and previous.org_id = ${run.orgId}::uuid
        and previous.agent_id = ${run.agentId}::uuid and answer.meta ? 'workStatusMs'))`,
        )
      : undefined;
  const [first, other] = await db
    .with(anchorPos)
    .select({ id: agentWorks.id, status: agentWorks.status })
    .from(agentWorks)
    .innerJoin(anchorPos, sql`true`)
    .innerJoin(messages, eq(messages.id, agentWorks.anchorMessageId))
    .where(
      and(
        eq(agentWorks.orgId, run.orgId),
        eq(agentWorks.agentId, run.agentId),
        eq(agentWorks.channelId, run.channelId),
        eq(agentWorks.requestedByUserId, trigger.authorUserId),
        isNull(agentWorks.homeThreadId),
        eq(messages.orgId, run.orgId),
        eq(messages.channelId, run.channelId),
        isNull(messages.deletedAt),
        lt(messages.createdAt, triggerEnd),
        sessionFloor ? gte(messages.createdAt, sessionFloor) : undefined,
        sql`${messages.createdAt} >= ${agentWorks.createdAt} - ${PLACE_KEPT_MS / 1000}::int * interval '1 second'`,
        sql`${messagePosition} <= (${anchorPos.ts}, ${trigger.id}::uuid)`,
        session ? inSessionSql(session) : undefined,
        or(live, recent),
      ),
    )
    .orderBy(desc(live), desc(agentWorks.finishedAt))
    .limit(2);
  if (!first) return null;
  if (other && (other.status === "live" || other.status === "queued"))
    return pt
      ? "Há mais de uma tarefa em andamento. Qual delas você quer consultar?"
      : "Several tasks are in progress. Which one do you mean?";
  const work = await workView(db, run.orgId, first.id);
  if (!work?.runId) return null;
  const line = progress(work, question);
  if (kind === "progress") return line ? `${line}.` : null;
  const [[pending], [sent]] = await Promise.all([
    db
      .select({ id: approvals.id })
      .from(approvals)
      .where(
        and(
          eq(approvals.orgId, run.orgId),
          eq(approvals.runId, work.runId),
          eq(approvals.status, "pending"),
          gt(approvals.expiresAt, new Date()),
          isNull(approvals.runAt),
          sql`${approvals.tool} ~ '^mail_.+_(send|reply|forward)$'`,
        ),
      )
      .limit(1),
    db
      .select({ id: mailSends.id })
      .from(mailSends)
      .where(and(eq(mailSends.orgId, run.orgId), eq(mailSends.agentId, run.agentId), eq(mailSends.runId, work.runId)))
      .limit(1),
  ]);
  if (pending)
    return pt ? "Há um e-mail aguardando aprovação nesta tarefa." : "An email is awaiting approval for this task.";
  if (sent) {
    const confirmed = pt
      ? "O serviço de e-mail confirmou um envio nesta tarefa."
      : "The email service confirmed a send for this task.";
    if (kind === "email") return confirmed;
    return `${confirmed} ${pt ? "O registro não confirma o conteúdo." : "The record doesn't confirm the contents."}`;
  }
  const unknown = pt ? "Ainda não tenho confirmação do envio." : "I don't have confirmation that the email was sent.";
  return line ? `${unknown} ${line}.` : unknown;
}
