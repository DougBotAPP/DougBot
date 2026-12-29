import { and, type Executor, eq, inArray, rowsOf, type SQL, schema, sql } from "@dougbot/db";
import { transcriptKeys } from "./authority";
import { CONNECTION_WAIT_PREFIX } from "./connection-check";
import { DEVICE_WAIT_PREFIX } from "./device-waits";
import type { StoredTranscript } from "./run-resume";
import type { AgentRun } from "./runs";
import { SIGNATURE_WAIT_PREFIX } from "./signatures/wait";
import { uuidFromText } from "./uuid";

const { agentConsultations, agentQuestions, agentRuns, browserHandoffs } = schema;

const outsidePrefixes = () => [DEVICE_WAIT_PREFIX, CONNECTION_WAIT_PREFIX, SIGNATURE_WAIT_PREFIX];

// Consultations are local to the asking run. A handoff is a card for an unquoted
// person, but a message to its task can move it. Stored wait IDs compare as text.
function blocksWait(org: SQL, run: SQL, wait: SQL, elsewhere = false) {
  const handoff = sql`exists (select 1 from ${browserHandoffs} bh where bh.org_id=${org}
    and bh.id=${uuidFromText(wait)} ${elsewhere ? sql`` : sql`and bh.id::text=${wait}`})`;
  const unknown = sql`not exists (select 1 from ${agentConsultations} ac where ac.org_id=${org}
    and ac.asker_run_id=${run} and ac.wait_id=${wait})`;
  return elsewhere ? sql`(${handoff} or ${unknown})` : sql`(${unknown} and not ${handoff})`;
}

/** holdsMessages without a sender for a waiting_input sibling. Ignore completed calls and question waits. */
export function holdsSibling(org: SQL, run: SQL, transcript: SQL) {
  const wait = sql`(c->>'waitId')`;
  const outside = sql.join(
    outsidePrefixes().map((prefix) => sql`starts_with(${wait}, ${prefix})`),
    sql` or `,
  );
  return sql`(select case when t."waitingForBrain" is not null then coalesce(t."waitingForBrain"->>'code'='usage_pause',false)
    else exists (select 1 from jsonb_path_query(t.pending,'$.calls[*] ? (!exists(@.result) || @.result == null)') c
      where nullif(c->>'approvalId','') is not null or nullif(c->>'secretRequestId','') is not null
        or (nullif(c->>'questionId','') is null and nullif(${wait},'') is not null
          and not (${outside}) and ${blocksWait(org, run, wait)})) end
    from jsonb_to_record(${transcript}) as t("waitingForBrain" jsonb, pending jsonb))`;
}

/**
 * Whether a run waits on something a new message can't move, so the message gets a run of its own and the waiting
 * task stays as it was (docs/adr/doug-0152-task-scoped-cards.md: a card holds its task, never the conversation).
 *
 * - Always: an approval, a secret, a mission's own wait (a blocking decision, a review), long work paused near a limit
 *   (ADR 0118). Text never decides those; the card does, or the person's own yes or no in words through another run's
 *   `decide_approvals` (docs/adr/doug-0162-approvals-in-words.md), which is why their message gets a run of its own.
 * - A person's message (`from`): also any card a person answers on the card itself: a question (`ask_user`), help in
 *   the browser or on the computer, a device (`wait_for_device`), an app to connect (`request_connection`). Unless it
 *   quotes this run (`quoted`: the card, or another message of the run), the person is asking something else; their
 *   quote of a handoff, a device or a connection card still reaches it (`onMessageWhileWaiting`). A question is
 *   answered on its card or by quoting it (`insertMessageWithRuns`), so a message that reaches its run here is never
 *   its answer.
 * - Without `from` (an agent's message, a notice): the waits a message moves take it (a handoff, a device, a
 *   connection), and questions do not block these messages.
 *
 * Another agent's answer (`ask_agent`) is no card: a run waiting only on it takes messages (it reads them now and the
 * answer comes later). Parked waiting for its computer, a run takes them too (a message makes it look again).
 * `transcript` left out: read here when it matters (only for `waiting_input`).
 */
export async function holdsMessages(
  db: Executor,
  run: Pick<AgentRun, "id" | "orgId" | "status"> & { transcript?: AgentRun["transcript"] },
  from?: string | null,
  quoted = false,
): Promise<boolean> {
  if (run.status === "waiting_approval") return true;
  if (run.status !== "waiting_input") return false;
  let transcript = run.transcript;
  if (transcript === undefined) {
    const [row] = await db
      .select({ transcript: transcriptKeys("pending", "waitingForBrain") })
      .from(agentRuns)
      .where(and(eq(agentRuns.id, run.id), eq(agentRuns.orgId, run.orgId)));
    transcript = row?.transcript ?? null;
  }
  const t = transcript as StoredTranscript | null;
  // Long work paused near a limit (ADR 0118): a person's message gets a quick run of its own, so the reserve left
  // goes to replies, not to the long job.
  if (t?.waitingForBrain?.code === "usage_pause") return true;
  // Parked waiting for its computer: a message makes it look again (`steering.ts`).
  if (t?.waitingForBrain) return false;
  const elsewhere = Boolean(from) && !quoted;
  const asked: string[] = [],
    waits: string[] = [];
  const prefixes = outsidePrefixes();
  for (const call of t?.pending?.calls ?? []) {
    if (call.result) continue;
    if (call.approvalId || call.secretRequestId) return true;
    if (call.questionId) {
      if (from) asked.push(call.questionId);
    } else if (call.waitId) {
      const id = call.waitId;
      if (!prefixes.some((prefix) => typeof id === "string" && id.startsWith(prefix))) waits.push(id);
      else if (elsewhere) return true;
    }
  }
  // One snapshot even when one call is a question and another awaits a colleague.
  const checks: SQL[] = [];
  if (asked.length)
    checks.push(sql`exists (select 1 from ${agentQuestions}
    where org_id=${run.orgId} and status='open' and ${inArray(agentQuestions.id, asked)})`);
  if (waits.length)
    checks.push(sql`exists (select 1 from jsonb_array_elements_text(${JSON.stringify(waits)}::jsonb) w(id)
    where ${blocksWait(sql`${run.orgId}::uuid`, sql`${run.id}::uuid`, sql`w.id`, elsewhere)})`);
  if (!checks.length) return false;
  const [row] = rowsOf<{ held: boolean }>(await db.execute(sql`select ${sql.join(checks, sql` or `)} as held`));
  return row?.held ?? true;
}
