import { type Executor, rowsOf, schema, sql } from "@dougbot/db";
import { RIGHT_HAND } from "./right-hand";
import { FIRST_TASK_BODY } from "./right-hand-welcome";

const { organizations, agents, channels, messages, agentRuns, ONBOARDING_STEPS } = schema;

interface Counts {
  workspaces: number;
  asked: number;
  requested: number;
  answered: number;
  second: number;
  continued: number;
  medianSeconds: number | null;
}

/**
 * One workspace per row before aggregation, even on a repeated prompt. The first request is the person's first
 * message in that DM. We never classify its text. Only a reply from the run it triggered can answer it, so a later
 * successful request cannot hide a missed first one. A second message can arrive while Doug is still working.
 */
export async function onboardingReport(db: Executor, since?: Date) {
  const result = await db.execute(sql`
    with cohort as (
      select id, onboarding_step from ${organizations}
      ${since ? sql`where created_at >= ${since.toISOString()}::timestamptz` : sql``}
    ), prompts as (
      select distinct on (m.org_id) m.org_id, m.channel_id, a.id as agent_id, c.dm_key,
        m.created_at, m.id
      from cohort o
      join ${agents} a on a.org_id = o.id and a.builtin = ${RIGHT_HAND}
      join ${messages} m on m.org_id = o.id and m.author_agent_id = a.id
      join ${channels} c on c.org_id = o.id and c.id = m.channel_id and c.kind = 'dm'
      where m.meta->>'bodyCode' = ${FIRST_TASK_BODY} and m.deleted_at is null
        ${since ? sql`and m.created_at >= ${since.toISOString()}::timestamptz` : sql``}
      order by m.org_id, m.created_at, m.id
    )
    select o.onboarding_step as step, count(*)::int as workspaces, count(p.id)::int as asked,
      count(q.id)::int as requested, count(reply.at)::int as answered,
      count(again.at)::int as second, count(*) filter (where again.at > reply.at)::int as continued,
      percentile_cont(0.5) within group (order by extract(epoch from reply.at - q.created_at)::float8) as "medianSeconds"
    from cohort o
    left join prompts p on p.org_id = o.id
    left join lateral (
      select m.id, m.created_at, m.author_user_id from ${messages} m
      where p.id is not null and m.org_id = p.org_id and m.channel_id = p.channel_id and m.deleted_at is null
        and m.author_type = 'person' and p.dm_key = 'a:' || p.agent_id || '|u:' || m.author_user_id
        and m.created_at >= p.created_at and (m.created_at, m.id) > (p.created_at, p.id)
      order by m.created_at, m.id limit 1
    ) q on true
    left join lateral (
      select min(m.created_at) as at from ${agentRuns} r
      join ${messages} m on m.agent_run_id = r.id and m.org_id = r.org_id and m.channel_id = r.channel_id
      where q.id is not null and r.org_id = p.org_id and r.channel_id = p.channel_id and r.agent_id = p.agent_id
        and r.trigger_message_id = q.id and m.author_agent_id = p.agent_id
        and m.created_at >= q.created_at and m.deleted_at is null
        and not (m.meta ?| array['ack', 'talker', 'notice', 'sayNow', 'bodyCode', 'workUpdate', 'mediaAfter',
          'approvalId', 'learned', 'memoryReview', 'skillSuggestion'])
        and m.meta->'longWork'->>'silent' is distinct from 'true'
    ) reply on true
    left join lateral (
      select m.created_at as at from ${messages} m
      where q.id is not null and m.org_id = p.org_id and m.channel_id = p.channel_id and m.deleted_at is null
        and m.author_user_id = q.author_user_id and m.created_at >= q.created_at
        and (m.created_at, m.id) > (q.created_at, q.id)
      order by m.created_at desc limit 1
    ) again on true
    group by rollup(o.onboarding_step)
  `);
  const rows = rowsOf<Counts & { step: string | null }>(result);
  const total = rows.find((row) => row.step === null);
  if (!total) throw new Error("Missing onboarding totals");
  const steps = ONBOARDING_STEPS.map((step) => ({
    step,
    count: rows.reduce(
      (n, row) => n + (row.step !== null && schema.onboardingStepOf(row.step) === step ? row.workspaces : 0),
      0,
    ),
  }));
  const { step: _step, ...counts } = total;
  return { ...counts, steps };
}

const rate = (n: number, base: number) => (base ? `${n}/${base} (${((100 * n) / base).toFixed(1)}%)` : "—");

export function onboardingTable(report: Awaited<ReturnType<typeof onboardingReport>>) {
  const { workspaces, steps, asked, requested, answered, second, continued, medianSeconds } = report;
  const line = (label: string, value: string) => `${label.padEnd(48)} ${value}`;
  return [
    `Etapa atual de onboarding · ${workspaces} ${workspaces === 1 ? "workspace" : "workspaces"}`,
    ...steps.map(({ step, count }) => `  ${step.padEnd(12)} ${rate(count, workspaces)}`),
    "",
    line("Doug pediu a primeira tarefa", rate(asked, workspaces)),
    line("Enviaram a primeira mensagem após o convite", rate(requested, asked)),
    line("Receberam resposta ao primeiro pedido", rate(answered, requested)),
    line("Dos convidados, enviaram e receberam resposta", rate(answered, asked)),
    line("Enviaram ao menos duas mensagens", rate(second, requested)),
    line("Voltaram a escrever após a resposta", rate(continued, answered)),
    line("Tempo mediano do pedido até a resposta", medianSeconds === null ? "—" : `${medianSeconds.toFixed(1)} s`),
  ].join("\n");
}
