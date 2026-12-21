import { and, asc, type Database, eq, inArray, schema } from "@dougbot/db";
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
  const rows = await db
    .select({
      runId: schema.agentRunSteps.runId,
      seq: schema.agentRunSteps.seq,
      kind: schema.agentRunSteps.kind,
      data: schema.agentRunSteps.data,
    })
    .from(schema.agentRunSteps)
    .where(
      and(
        eq(schema.agentRunSteps.orgId, orgId),
        inArray(schema.agentRunSteps.runId, [...runIds]),
        inArray(schema.agentRunSteps.kind, ["tool_call", "tool_result"]),
      ),
    )
    .orderBy(asc(schema.agentRunSteps.createdAt), asc(schema.agentRunSteps.seq));

  return summarizeWorkSteps(rows);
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
