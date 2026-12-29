import { type Database, type Executor, rowsOf, sql } from "@dougbot/db";
import type { ProactiveTopic, ProactivityPrefs } from "@dougbot/ui/proactivity";
import { reviewSource, reviewTopic } from "./connection-review";
import { zonedParts } from "./cron";
import { sha256 } from "./crypto";
import { cutText } from "./format";
import { inMeeting } from "./proactive-agenda";
import { currentSources } from "./proactive-source";
import { activeInitiatives, proactiveSettings } from "./proactivity";
import type { RondaSignal } from "./ronda-changes";
import type { RoutineBrief } from "./routine-brief";
import { localDate } from "./rrule";
import { taskSeenSql } from "./task-access";
import { maskCredentials } from "./tool-detail";
import { untrustedBlock } from "./untrusted";

type Settings = Awaited<ReturnType<typeof proactiveSettings>>;
const DAY = 86400000;
export function inProactiveWindow(prefs: ProactivityPrefs, hour: number) {
  const { startHour: start, endHour: end } = prefs;
  return start < end ? hour >= start && hour < end : hour >= start || hour < end;
}

interface Outcome {
  topic: ProactiveTopic;
  hour: number;
  status: string;
  ignored: boolean;
  snoozed: boolean;
}

// Three negative observations on the same agent and subject move ordinary suggestions into the digest.
// A few successful interactions at a similar hour count towards ranking, never override explicit switches.
export function relevance(history: Outcome[], topic: ProactiveTopic, hour: number) {
  let score = 0,
    nearby = 0,
    accepted = 0,
    negative = 0;
  for (const entry of history) {
    if (entry.topic !== topic) continue;
    const good = entry.status === "accepted";
    const bad = entry.status === "dismissed" || entry.ignored;
    if (good) accepted++;
    if (bad) negative++;
    if (Math.abs(entry.hour - hour) <= 1) nearby += good ? 1 : bad || entry.snoozed ? -1 : 0;
    score += good ? 2 : bad ? -1 : entry.snoozed ? -0.5 : 0;
  }
  return { score: Math.max(-5, Math.min(5, score + nearby)), digest: negative >= 3 + 2 * accepted || nearby <= -3 };
}

const specialization: Partial<Record<ProactiveTopic, RegExp>> = {
  opportunities: /vendas|comercial|sales|growth|marketing|ventas/i,
  replies: /suporte|atendimento|support|customer|soporte|sales|comercial/i,
  blocked: /operações|operations|projetos|project|engineer|desenvolv|tecnologia/i,
  deadlines: /finance|financ|projetos|project|operations/i,
  ideas: /marketing|criativ|creative|content|conteúdo/i,
};

export async function planInitiatives(
  db: Database,
  q: {
    orgId: string;
    userId: string;
    agentId: string;
    role: string;
    now: Date;
    settings: Settings;
    signals: RondaSignal[];
    opening: boolean;
    scoped?: boolean;
  },
) {
  const {
    orgId,
    userId,
    agentId,
    now,
    settings: { prefs, zone, resetAt },
  } = q;
  const signals = q.signals
    .filter((s) => prefs.topics[s.topic] !== "off" && (!s.expiresAt || Date.parse(s.expiresAt) > +now))
    .slice(0, 100);
  const [digestRows, seenRows, history] = await Promise.all([
    q.opening ? activeInitiatives(db, orgId, userId, now, { digestFor: agentId }) : Promise.resolve([]),
    signals.length
      ? db
          .execute(sql`
            select event_key from proactive_initiatives where org_id=${orgId} and user_id=${userId}
             and event_key in (${sql.join(
               signals.map((s) => sql`${s.key}`),
               sql`,`,
             )})`)
          .then((r) => rowsOf<{ event_key: string }>(r))
      : Promise.resolve([]),
    signals.length && prefs.learning
      ? db
          .execute(sql`
            select topic,status,extract(hour from sent_at at time zone ${zone})::int as hour,
              (status='open' and acted_at is null and sent_at<${new Date(+now - 2 * DAY)}) as ignored, snoozed_at is not null as snoozed
            from proactive_initiatives where org_id=${orgId} and user_id=${userId} and agent_id=${agentId}
              and sent_at>=${new Date(Math.max(+now - 30 * DAY, resetAt ? Date.parse(resetAt) : 0))}
            order by sent_at desc limit 100`)
          .then((r) => rowsOf<Outcome>(r))
      : Promise.resolve([]),
  ]);
  const digest = q.opening
    ? digestRows
        .filter((x) => !q.scoped || x.agentId === agentId)
        .filter((x) => prefs.topics[x.topic] !== "off" && (!x.source || prefs.sources.includes(x.source)))
        .slice(0, 8)
        .map((x) => ({ id: x.id, text: cutText(x.text, 450), localNotice: x.localNotice }))
    : [];
  if (!signals.length) return { picks: [], digest };
  const seen = new Set(seenRows.map((s) => s.event_key));
  const hour = zonedParts(now, zone).hour;
  const relevanceByTopic = new Map<ProactiveTopic, ReturnType<typeof relevance>>();
  const learnedFor = (topic: ProactiveTopic) => {
    let hit = relevanceByTopic.get(topic);
    if (!hit) {
      hit = relevance(history, topic, hour);
      relevanceByTopic.set(topic, hit);
    }
    return hit;
  };
  const ranked = signals
    .filter((s) => !seen.has(s.key))
    .map((s) => {
      const learned = learnedFor(s.topic);
      const digestOnly = prefs.topics[s.topic] === "digest" || (!s.urgent && learned.digest);
      const affinity = s.ownerAgentId === agentId ? 20 : specialization[s.topic]?.test(q.role) ? 12 : 0;
      const score =
        (s.urgent ? 100 : 0) +
        (digestOnly ? 0 : 30) +
        affinity +
        learned.score +
        Math.min(12, (s.notice?.rank ?? 0) / 8);
      return { signal: { ...s, text: cutText(maskCredentials(s.text), 700), digestOnly, affinity }, score };
    })
    .sort((a, b) => b.score - a.score);
  return { picks: ranked.slice(0, 8).map((x) => x.signal), digest };
}

type Plan = Awaited<ReturnType<typeof planInitiatives>>;
export function initiativeBrief(event: Record<string, unknown>) {
  const plan = event.proactive as (Plan & { allowed?: string[]; disabledTopics?: string[] }) | undefined;
  if (!plan) return "";
  const lines = plan.picks.map((s, i) => `[${i + 1}] ${s.topic}${s.digestOnly ? " (digest only)" : ""}: ${s.text}`);
  const digest = plan.digest.map((d) => `- ${d.text}`);
  return [
    ...(plan.allowed
      ? [
          `Personal limits apply to all instructions, including the opening. Use only these sources within your own permissions: ${plan.allowed.join(", ") || "none"}. Omit disabled subjects: ${plan.disabledTopics?.join(", ") || "none"}.`,
        ]
      : []),
    "Bring work already done, never a notice alone. Before you write, do the reversible part yourself: the reply drafted, the file read and compared, the numbers checked, the options narrowed to one you recommend. Then write what needs deciding in the first line, what you prepared right after it, and end with one question a yes answers. When you can prepare nothing and nothing is urgent, stay quiet. Focus on one actionable item in your specialty. When reporting an item from the list, set hand_off.signal to its number. The first is preferred. Group related evidence, leave unrelated work to its specialist. Check the original source again before reporting, skip resolved or stale work. Use only the selected sources. Do not send an unsolicited external message. Use draft_message with a verified recipient and grounded details for an unanswered message, or propose a reversible next step for approval. Preparing a draft never authorizes sending it. For meetings include the decision, open questions and relevant evidence. After a scheduled end verify what actually happened before proposing tasks. For conflicts propose a free slot without moving anything. Never repeat a reminder without a new action. Use checks for unresolved dependencies.",
    ...(lines.length ? [untrustedBlock("ranked opportunities", lines.join("\n"), 6000)] : []),
    ...(digest.length
      ? [
          "Consolidate these deferred suggestions in the opening briefing, only after confirming they still matter.",
          untrustedBlock("digest", digest.join("\n"), 4000),
        ]
      : []),
  ].join("\n");
}

async function liveSignal(tx: Executor, orgId: string, userId: string, agentId: string, s: RondaSignal, now: Date) {
  if (s.expiresAt && !(Date.parse(s.expiresAt) > +now)) return false;
  if (
    s.channelId &&
    !rowsOf(
      await tx.execute(
        sql`select 1 from channel_members where org_id=${orgId} and user_id=${userId} and channel_id=${s.channelId}`,
      ),
    ).length
  )
    return false;
  if (
    s.sourceRef &&
    !(await currentSources(tx, orgId, userId, [{ id: s.key, agentId, sourceRef: s.sourceRef }])).has(s.key)
  )
    return false;
  if (s.taskId) {
    const [task] = rowsOf<{ reminded: boolean }>(
      await tx.execute(sql`select exists(select 1 from issue_assignees ia
       where ia.org_id=t.org_id and ia.issue_id=t.id and ia.assignee_type='person' and ia.assignee_id=${userId}
       and ia.plan_at=ia.plan_reminded_at and ia.plan_at between ${new Date(+now - 1800000)} and ${new Date(+now + 600000)}) as reminded
      from issues t where t.org_id=${orgId} and t.id=${s.taskId} and t.status not in ('done','canceled')
        and (${s.taskUpdatedAt ?? null}::timestamptz is null or date_trunc('milliseconds',t.updated_at)=${s.taskUpdatedAt ?? null})
        and (${s.planAt ?? null}::timestamptz is null or exists(select 1 from issue_assignees ia where ia.org_id=t.org_id
          and ia.issue_id=t.id and ia.assignee_type='person' and ia.assignee_id=${userId} and ia.plan_at=${s.planAt ?? null}))
        and ${taskSeenSql("t", sql`${userId}::text`)}`),
    );
    if (!task || (task.reminded && s.topic === "deadlines")) return false;
  }
  return true;
}

/** Transaction-scoped memo shared across multiple `claimInitiative` calls for the same person and instant. */
export interface ClaimMemo {
  settings?: Settings;
  inMeeting?: boolean;
  digest?: Awaited<ReturnType<typeof activeInitiatives>>;
}

async function memoInMeeting(tx: Executor, orgId: string, userId: string, now: Date, memo?: ClaimMemo) {
  if (memo?.inMeeting !== undefined) return memo.inMeeting;
  const busy = await inMeeting(tx, orgId, userId, now);
  if (memo) memo.inMeeting = busy;
  return busy;
}

export async function canInterrupt(
  tx: Executor,
  orgId: string,
  userId: string,
  settings: Settings,
  now: Date,
  urgent: boolean,
  append = false,
  memo?: ClaimMemo,
) {
  const { prefs, zone } = settings;
  if (!prefs.enabled) return false;
  if (!(urgent && prefs.allowUrgent)) {
    if (!inProactiveWindow(prefs, zonedParts(now, zone).hour)) return false;
    if (prefs.quietMeetings && (await memoInMeeting(tx, orgId, userId, now, memo))) return false;
  }
  // Further lines of the same DM already used one interruption under the membership lock.
  if (append) return true;
  const [day] = rowsOf<{ n: number }>(
    await tx.execute(sql`select count(*)::int as n from proactive_initiatives
    where org_id=${orgId} and user_id=${userId} and sent_at>=${new Date(+now - 2 * DAY)}
    and (sent_at at time zone ${zone})::date=${localDate(now, zone)}::date`),
  );
  return (day?.n ?? 0) < prefs.dailyLimit;
}

type Decision = { kind: "post"; id?: string } | { kind: "quiet"; deferred?: string };
// Called in the same transaction as the DM. The membership lock serializes the shared cap and preference edits.
export async function claimInitiative(
  tx: Executor,
  q: {
    orgId: string;
    agentId: string;
    runId: string;
    brief: RoutineBrief;
    event: Record<string, unknown> | null;
    text: string;
    signal?: unknown;
    privateWake?: boolean;
    localLine?: "first" | "append" | "digest";
    now: Date;
    memo?: ClaimMemo;
  },
): Promise<Decision> {
  const { orgId, agentId, runId, brief, now, memo } = q;
  const event = q.event ?? {};
  const userId = brief.creatorUserId;
  if ((!brief.review && event.type !== "ronda.changes") || brief.trigger !== "schedule") return { kind: "post" };
  if (!userId) return { kind: "quiet" };
  const settings = memo?.settings ?? (await proactiveSettings(tx, orgId, userId, true));
  if (memo) memo.settings = settings;
  const { prefs } = settings;
  const plan = event.proactive as Plan | undefined;
  let pick = plan?.picks[typeof q.signal === "number" ? q.signal - 1 : 0];
  if (brief.review) {
    const topic = reviewTopic(brief.review, settings);
    if (!topic || q.privateWake) return { kind: "quiet" };
    pick = {
      key: `review.${sha256(`${brief.review.id}:${q.text.toLowerCase().replace(/\s+/g, " ").trim()}`)}`,
      source: reviewSource(brief.review.kind),
      topic,
      urgent: false,
      affinity: 20,
      text: q.text,
      digestOnly: false,
      sourceRef: { kind: "review", id: brief.review.id },
      expiresAt: new Date(+now + 2 * DAY).toISOString(),
    };
  }
  const opening = event.opening === true && q.localLine !== "digest";
  if (q.signal !== undefined && !pick) return { kind: "quiet" };
  const inGoogleMeeting = prefs.quietMeetings && typeof event.busyUntil === "number" && event.busyUntil > +now;
  const urgent = pick?.urgent ?? event.urgent === true;
  if (!prefs.enabled || !prefs.sources.length) return { kind: "quiet" };
  if (
    pick &&
    (!prefs.sources.includes(pick.source) ||
      prefs.topics[pick.topic] === "off" ||
      (pick.taskId && !prefs.sources.includes("tasks")) ||
      // A review already rechecked its connection and grants in routineDeliveryBlock in this transaction.
      (!brief.review && !(await liveSignal(tx, orgId, userId, agentId, pick, now))))
  )
    return { kind: "quiet" };
  // A briefing is scheduled explicitly. It can include the digest, and never uses an extra interruption.
  if (opening) {
    if (
      inGoogleMeeting ||
      (settings.configured && !inProactiveWindow(prefs, zonedParts(now, settings.zone).hour)) ||
      (prefs.quietMeetings && (await memoInMeeting(tx, orgId, userId, now, memo)))
    )
      return { kind: "quiet" };
    if (plan?.digest.length) {
      const current = memo?.digest ?? (await activeInitiatives(tx, orgId, userId, now, { digestFor: agentId }));
      if (memo) memo.digest = current;
      const validDigestIds = new Set<string>();
      for (const c of current) {
        if (prefs.topics[c.topic] !== "off" && (!c.source || prefs.sources.includes(c.source))) {
          validDigestIds.add(c.id);
        }
      }
      if (plan.digest.some((d) => !validDigestIds.has(d.id))) return { kind: "quiet" };
      if (!q.privateWake && !pick) {
        await markDigest(tx, orgId, userId, now, plan.digest);
        if (memo) memo.digest = undefined;
      }
    }
    if (q.privateWake || !pick) return { kind: "post" };
  }
  if (q.privateWake) return { kind: "quiet" };
  // Yield only to a concurrently running specialist that independently found the same fact as its first choice.
  // Never wait for an inactive agent, a later schedule or speculative access to another person's source.
  if (!opening && pick && !pick.urgent && pick.affinity < 20) {
    const [specialist] = rowsOf(
      await tx.execute(sql`
      select 1 from routines r join routine_runs rr on rr.org_id=r.org_id and rr.routine_id=r.id
      where r.org_id=${orgId} and r.created_by_user_id=${userId} and r.agent_id<>${agentId}
        and r.active and r.deleted_at is null and r.target->>'ronda'='true'
        and rr.status='started' and rr.trigger='schedule' and rr.at >=${new Date(+now - 900000)}
        and rr.event #>> '{proactive,picks,0,key}'=${pick.key}
        and (rr.event #>> '{proactive,picks,0,affinity}')::int > ${pick.affinity}
      limit 1`),
    );
    if (specialist) return { kind: "quiet" };
  }
  const topic = pick?.topic ?? (event.review ? "commitments" : "next");
  if (prefs.topics[topic] === "off") return { kind: "quiet" };
  const key = pick?.key ?? `report.${sha256(q.text.toLowerCase().replace(/\s+/g, " ").trim())}`;
  const post =
    opening ||
    (q.localLine !== "digest" &&
      prefs.topics[topic] === "instant" &&
      !(prefs.learning && pick?.digestOnly) &&
      (!inGoogleMeeting || (prefs.allowUrgent && urgent)) &&
      (await canInterrupt(tx, orgId, userId, settings, now, urgent, q.localLine === "append", memo)));
  const ref =
    pick?.sourceRef && q.localLine && pick.notice ? { ...pick.sourceRef, localNotice: true } : pick?.sourceRef;
  const [row] = rowsOf<{ id: string }>(
    await tx.execute(sql`insert into proactive_initiatives
    (org_id,user_id,agent_id,routine_id,run_id,event_key,topic,source,source_channel_id,task_id,channel_id,source_ref,plan_at,
      body,status,expires_at,sent_at,created_at)
    values (${orgId},${userId},${agentId},${brief.routineId},${runId},${key},${topic},${pick?.source ?? null},
      ${pick?.channelId ?? null},${pick?.taskId ?? null},${brief.deliverTo.channelId},
      ${ref ? JSON.stringify(ref) : null}::jsonb,${pick?.planAt ?? null},${cutText(maskCredentials(q.text), 1600)},
      ${post ? "open" : "digest"},${pick?.expiresAt ?? null},${post && !opening && q.localLine !== "append" ? now : null},${now})
    on conflict(org_id,user_id,event_key) do nothing returning id`),
  );
  if (opening && row && plan?.digest.length) {
    await markDigest(tx, orgId, userId, now, plan.digest);
    if (memo) memo.digest = undefined;
  }
  return row && post ? { kind: "post", id: row.id } : { kind: "quiet", ...(row ? { deferred: row.id } : {}) };
}

async function markDigest(tx: Executor, orgId: string, userId: string, now: Date, digest: Plan["digest"]) {
  await tx.execute(sql`update proactive_initiatives set digest_at=${now}
    where org_id=${orgId} and user_id=${userId} and status='digest'
      and id in (${sql.join(
        digest.map((d) => sql`${d.id}::uuid`),
        sql`,`,
      )})`);
}
