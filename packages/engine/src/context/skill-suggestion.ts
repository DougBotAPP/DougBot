import { type Database, rowsOf, schema, sql } from "@dougbot/db";
import { formatReviewTranscript, promptJson, type ReviewChatMessage, redactForReview } from "./memory-review-prompt";

/**
 * Work-step collection for skill learning and fallback note injection for Ask-first suggestions
 * (docs/adr/doug-0096-memory-reviewer.md).
 */

export const WORK_STEP_LIMIT = 80;
export const WORK_STEP_CHARS = 300;
export const CLEARED_CHAT_CHARS = 24_000;

export interface WorkStep {
  step: string;
  attempts?: number;
  failed?: true;
  error?: string;
}

export interface SkillSuggestionMeta {
  action: "create" | "update" | "note";
  skillId?: string;
  name: string;
  lesson: string;
  status: "pending" | "saved" | "dismissed";
  savedSkillId?: string;
  savedRevision?: number;
  /** Session boundary id when the review ran (for cleared-chat transcript fallback). */
  sessionId?: string | null;
}

function summarizeToolStep(name: string, input: Record<string, unknown> | undefined): string {
  const parts = [name];
  if (input) {
    const interesting = input.command ?? input.path ?? input.name ?? input.url ?? input.query;
    if (typeof interesting === "string" && interesting.trim()) parts.push(interesting.trim());
  }
  return redactForReview(parts.join(" ")).slice(0, WORK_STEP_CHARS);
}

/**
 * Collects tool call steps from the reviewed runs (`agent_run_steps`), prioritizing failed steps and the
 * immediately following step when total steps exceed `WORK_STEP_LIMIT`. All text is redacted.
 */
export async function collectWorkSteps(db: Database, orgId: string, runIds: readonly string[]): Promise<WorkStep[]> {
  if (runIds.length === 0) return [];
  const runIdList = sql.join(
    runIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  // Project only the scalar fields needed by `summarizeWorkSteps`: non-error `tool_result` content is never read or
  // sent over the wire, and error / interesting inputs are capped at 2,000 chars before `redactForReview(...).slice(0, 300)`.
  const rows = rowsOf<{
    run_id: string;
    kind: string;
    call_id: string | null;
    tool_name: string | null;
    interesting: string | null;
    is_error: boolean | null;
    completed: boolean | null;
    err_text: string | null;
  }>(
    await db.execute(sql`
      select
        s.run_id,
        s.kind,
        coalesce(
          case when jsonb_typeof(d."toolUseId") = 'string' then nullif(d."toolUseId" #>> '{}', '') end,
          case when jsonb_typeof(d.id) = 'string' then nullif(d.id #>> '{}', '') end,
          case when jsonb_typeof(d."callId") = 'string' then nullif(d."callId" #>> '{}', '') end
        ) as call_id,
        case
          when s.kind = 'tool_call' and jsonb_typeof(d.name) = 'string' then d.name #>> '{}'
        end as tool_name,
        case
          when jsonb_typeof(inp.val) = 'string' then left(btrim(inp.val #>> '{}', E' \\t\\n\\r\\f\\v'), 2000)
        end as interesting,
        case
          when s.kind = 'tool_result' then (d."isError" = 'true'::jsonb or d.error = 'true'::jsonb)
        end as is_error,
        case
          when s.kind = 'tool_result' then (d."isError" = 'false'::jsonb)
        end as completed,
        case
          when s.kind = 'tool_result' and (d."isError" = 'true'::jsonb or d.error = 'true'::jsonb) then
            left(btrim(coalesce(
              case when jsonb_typeof(d.content) = 'string' then d.content #>> '{}' end,
              case when jsonb_typeof(d."errorMessage") = 'string' then d."errorMessage" #>> '{}' end
            ), E' \\t\\n\\r\\f\\v'), 2000)
        end as err_text
      from ${schema.agentRunSteps} s
      left join lateral jsonb_to_record(s.data) as d(
        "toolUseId" jsonb,
        id jsonb,
        "callId" jsonb,
        name jsonb,
        input jsonb,
        "isError" jsonb,
        error jsonb,
        content jsonb,
        "errorMessage" jsonb
      ) on true
      left join lateral (
        select coalesce(
          nullif(d.input -> 'command', 'null'::jsonb),
          nullif(d.input -> 'path', 'null'::jsonb),
          nullif(d.input -> 'name', 'null'::jsonb),
          nullif(d.input -> 'url', 'null'::jsonb),
          nullif(d.input -> 'query', 'null'::jsonb)
        ) as val
      ) inp on s.kind = 'tool_call' and jsonb_typeof(d.input) = 'object'
      where s.org_id = ${orgId}::uuid
        and s.run_id in (${runIdList})
        and s.kind in ('tool_call', 'tool_result')
      order by s.created_at asc, s.seq asc
    `),
  );

  return summarizeWorkSteps(
    rows.map((r) => ({
      runId: r.run_id,
      kind: r.kind,
      data:
        r.kind === "tool_call"
          ? {
              toolUseId: r.call_id ?? undefined,
              name: r.tool_name ?? "",
              input: r.interesting !== null ? { command: r.interesting } : undefined,
            }
          : {
              toolUseId: r.call_id ?? undefined,
              isError: r.is_error === true ? true : r.completed === true ? false : undefined,
              content: r.err_text ?? undefined,
            },
    })),
  );
}

/** Tool identifiers are local to a run. Older traces sometimes have no identifier at all. */
export function summarizeWorkSteps(rows: readonly { runId: string; kind: string; data: unknown }[]): WorkStep[] {
  const byCallId = new Map<string, WorkStep>();
  const last = new Map<string, WorkStep>();
  const completed = new Set<WorkStep>();
  const runs = new Map<WorkStep, string>();
  const all: WorkStep[] = [];

  for (const row of rows) {
    const data = (row.data ?? {}) as Record<string, unknown>;
    const callId = [data.toolUseId, data.id, data.callId].find(
      (id): id is string => typeof id === "string" && id.length > 0,
    );
    if (row.kind === "tool_call") {
      const name = typeof data.name === "string" ? data.name : "";
      if (!name) continue;
      const input =
        data.input && typeof data.input === "object" && !Array.isArray(data.input)
          ? (data.input as Record<string, unknown>)
          : undefined;
      const step: WorkStep = { step: summarizeToolStep(name, input) };
      all.push(step);
      runs.set(step, row.runId);
      last.set(row.runId, step);
      if (callId) byCallId.set(`${row.runId}:${callId}`, step);
    } else if (row.kind === "tool_result") {
      const isError = data.isError === true || data.error === true;
      const target = callId ? byCallId.get(`${row.runId}:${callId}`) : last.get(row.runId);
      if (!target) continue;
      if (target === last.get(row.runId)) last.delete(row.runId);
      if (!isError) {
        if (data.isError === false) completed.add(target);
        continue;
      }
      target.failed = true;
      const rawErr =
        typeof data.content === "string"
          ? data.content
          : typeof data.errorMessage === "string"
            ? data.errorMessage
            : "";
      if (rawErr.trim()) target.error = redactForReview(rawErr.trim()).slice(0, WORK_STEP_CHARS);
    }
  }

  // Collapse adjacent successful summaries only. A retry after a failure and an
  // unanswered call remain separate evidence for the skill writer.
  const compact: WorkStep[] = [];
  for (const step of all) {
    const prior = compact.at(-1);
    if (
      prior &&
      !prior.failed &&
      !step.failed &&
      completed.has(prior) &&
      completed.has(step) &&
      runs.get(step) === runs.get(prior) &&
      prior.step === step.step
    ) {
      prior.attempts = (prior.attempts ?? 1) + 1;
    } else compact.push(step);
  }
  return trimWorkSteps(compact);
}

/** Bounds work steps to `WORK_STEP_LIMIT`, prioritizing failed steps + the step immediately after each failure. */
export function trimWorkSteps(all: readonly WorkStep[]): WorkStep[] {
  if (all.length <= WORK_STEP_LIMIT) return [...all];
  const kept = new Set<number>();
  all.forEach((step, index) => {
    if (!step.failed || kept.size >= WORK_STEP_LIMIT) return;
    kept.add(index);
    if (index + 1 < all.length && kept.size < WORK_STEP_LIMIT) kept.add(index + 1);
  });
  for (let index = all.length - 1; index >= 0 && kept.size < WORK_STEP_LIMIT; index--) kept.add(index);
  return all.filter((_, index) => kept.has(index));
}

/**
 * Builds the one-shot fallback note when the user replies directly in chat to an unsaved `Ask first` skill
 * suggestion instead of clicking the Save button. Includes a bounded transcript (≤ 24,000 chars) if the user
 * opened a new session after the suggestion.
 */
export function pendingSkillSuggestionNote(input: {
  agentName: string;
  suggestion: SkillSuggestionMeta;
  questionText: string;
  clearedChat?: readonly ReviewChatMessage[];
  clearedWorkSteps?: readonly WorkStep[];
}): string | null {
  if (input.suggestion.status !== "pending") return null;
  const save =
    input.suggestion.action === "create"
      ? `make the skill with create_skill (suggested name: "${redactForReview(input.suggestion.name)}").`
      : `load skill "${redactForReview(input.suggestion.name)}" with load_skill and revise it with update_skill.`;

  const chatBlocks: string[] = [];
  if (input.clearedChat && input.clearedChat.length > 0) {
    const transcript = formatReviewTranscript(input.agentName, input.clearedChat, CLEARED_CHAT_CHARS);
    if (transcript.length > 0) {
      chatBlocks.push(
        "The user started a new session after it, so you no longer have the earlier chat in context. Here it is:",
        "<reviewed_chat>",
        promptJson(transcript),
        "</reviewed_chat>",
      );
      if (input.clearedWorkSteps && input.clearedWorkSteps.length > 0) {
        chatBlocks.push("<reviewed_work_steps>", promptJson(input.clearedWorkSteps), "</reviewed_work_steps>");
      }
    }
  }

  return [
    "After your last answer, a background review asked the user this question in your name:",
    "--- suggestion ---",
    redactForReview(input.questionText),
    "--- end suggestion ---",
    ...chatBlocks,
    `If the user's message below agrees, ${save}`,
    "- Write the procedure first: the steps in their order, with the commands, tools and decision points that worked. Attach each pitfall to its step, as a rule with one clause of why.",
    "- Keep the rules general: no dates, PR or issue numbers, or quotes of the user, and no failed attempts as a method.",
    "- Do not repeat what your instructions or tool descriptions already say.",
    "- When updating an existing skill, keep every part that still holds and state each lesson once.",
    "If the user declines or writes about something else, do not save it and do not ask again.",
  ].join("\n");
}
