import { and, asc, desc, type Executor, eq, inArray, isNotNull, isNull, ne, schema, sql } from "@dougbot/db";
import { modelInfo } from "@dougbot/providers";
import { BRAIN_NAMES, type ComputerBrainKind } from "../brains/types";
import { caches, cachesEnabled } from "../cache";
import { memoryFocus } from "../context/memory-focus";
import { runInSessionSql } from "../conversation-sessions";
import { goalOf } from "../run-goal";
import { inChannelRun } from "../run-scope";
import { replyThreadOf } from "../runs";
import { redactCredentials, scrubSignIns } from "../tool-detail";
import { neutralizeUntrusted } from "../untrusted";
import { agentModelUsage } from "../usage";
import {
  type ConversationScope,
  type HistoryMessageRow,
  handoffPages,
  readConversationHistory,
  resolveConversationScope,
} from "./queries";
import { recordFields } from "./record-fields";
import { reportRanges } from "./report-ranges";
import { reportView } from "./reports";
import { tableLookup } from "./table-lookup";
import { loadCapturedWorkSteps } from "./work-steps";

/**
 * Deterministic replacement-session history handoff builder
 * (docs/adr/doug-0092-history-recall-and-session-handoff.md).
 *
 * Budget invariants:
 * - Total packet <= 32,000 characters (`HANDOFF_CHARACTERS`):
 *   - 24,000 chars recent messages (`RECENT_CHARACTERS`)
 *   - 4,000 chars older excerpts (`OLDER_CHARACTERS`, 600 chars each)
 *   - 2,000 chars captured work steps (`STEPS_CHARACTERS`, up to 1,000 chars per message)
 *   - 2,000 chars instructions, header, and messageId references (`HEADER_CHARACTERS`)
 * - Unused steps/header/older budget goes to recent messages (expanding the latest user & assistant messages with
 *   head+tail preservation via `historyExcerpt`).
 * - Routine runs in their own room use an 8,000-character cap (`ROUTINE_HANDOFF_CHARACTERS`, 2,000 chars per message),
 *   up to 3,000 of them the last firing's steps (`ROUTINE_STEPS_CHARACTERS`, doug-0068 addendum 2026-12-06).
 * - Zero model calls; stops paging database history as soon as `RECENT_CHARACTERS + OLDER_CHARACTERS` (28,000 chars)
 *   is reached; reads captured work steps from `agent_run_steps` without spawning any old provider process.
 */

export const HANDOFF_CHARACTERS = 32_000;
export const RECENT_CHARACTERS = 24_000;
export const OLDER_CHARACTERS = 4_000;
export const STEPS_CHARACTERS = 2_000;
export const HEADER_CHARACTERS = 2_000;
export const ROUTINE_HANDOFF_CHARACTERS = 8_000;
export const ROUTINE_MESSAGE_CHARACTERS = 2_000;
export const ROUTINE_STEPS_CHARACTERS = 3_000;
/** A command of the last firing kept whole up to this (a routine's own commands run 100–400 characters). */
export const ROUTINE_COMMAND_CHARACTERS = 600;
export const ROUTINE_STEPS_HEADER =
  "--- the last firing's steps (they worked: reuse them instead of looking for the way again) ---";

export const HANDOFF_START = "Continue this DougBot conversation.";
export const HANDOFF_END = "--- end previous transcript ---";
export const NEW_CHAT_NOTE =
  "A new chat started. Messages from before it are not in your context. Do not bring them up yourself. When the user refers to earlier work, find it with history_search.";
export const NEW_CHAT_ONLY_HISTORY = [HANDOFF_START, NEW_CHAT_NOTE].join("\n\n");
/** What a session replaced at `CONVERSATION_SESSION_CAP` gets besides the messages and steps (doug-0068 addendum 2026-12-06). */
export const SESSION_CAP_NOTE =
  "Your previous session here grew too long and was closed. This new one continues the same conversation: pick up where it left off.";
export const SUMMARY_HEADER = "--- conversation summary ---";
export const IN_PROGRESS_HEADER = "--- your work here (newest first) ---";
/** The conversation's saved summary in a capped session's handoff, at most this (taken from the recent messages). */
export const SUMMARY_CHARACTERS = 2_000;
/**
 * The tab's earlier stretches as they were compacted when each closed (`session_summaries`, docs/adr/doug-0056 addendum
 * 2026-12-18): what the excerpts can't hold, read with no model call. At most this, taken from the recent messages.
 */
export const COMPACTED_HEADER = "--- this conversation's earlier parts, compacted (oldest first) ---";
export const COMPACTED_CHARACTERS = 3_000;
/** The goals of the last runs here in a capped session's handoff, at most this. */
export const IN_PROGRESS_CHARACTERS = 1_000;

export type HandoffReason =
  | "provider_switch"
  | "account_switch"
  | "machine_switch"
  | "session_lost"
  | "rotation"
  | "busy_parallel"
  | "model_refused"
  /** A conversation's session past `CONVERSATION_SESSION_CAP` (doug-0068 addendum 2026-12-06). */
  | "session_cap"
  /** A verified stage checkpoint rotated the session mid-run (docs/adr/doug-0198-stage-checkpoints-and-session-rotation.md). */
  | "stage_complete"
  | "first";

export interface HandoffStats {
  chars: number;
  recent: number;
  older: number;
  steps: number;
  hasOlder: boolean;
}

export interface BuiltHandoff {
  text: string;
  stats: HandoffStats;
}

export interface HandoffHistory {
  recent: HistoryMessageRow[];
  latest: HistoryMessageRow[];
  hasOlder: boolean;
  resetSessionId: string | null;
}

function splitsPair(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return false;
  const before = text.charCodeAt(index - 1);
  const after = text.charCodeAt(index);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

/**
 * Truncates `text` to at most `limit` UTF-16 code units, preserving both the beginning and the end with an omission
 * marker pointing to `history_read`, and never splitting a UTF-16 surrogate pair.
 */
export function historyExcerpt(text: string, limit: number, question?: string): string {
  if (text.length <= limit) return text;
  let marker = "\n[... omitted; use history_read with this messageId ...]\n";
  if (question && limit >= 600) {
    // Keep room for the message id, time and author even in an older 600-character excerpt.
    const room = limit < 800 ? 220 : 300;
    const label = "[Matching passage] ";
    const gap = "\n[...]\n";
    // Account for how much each end shrinks when the passage is inserted.
    const half = (limit - marker.length) / 2;
    const match = memoryFocus(question).missingPassage(
      text,
      Math.ceil(half),
      text.length - Math.floor(half),
      room,
      Math.ceil((label.length + room + gap.length) / 2),
    );
    if (match) marker += label + match + gap;
  }
  const headEnd = limit <= marker.length ? Math.max(0, limit) : Math.ceil((limit - marker.length) / 2);
  const head = text.slice(0, splitsPair(text, headEnd) ? headEnd - 1 : headEnd);
  if (limit <= marker.length) return head;
  const tailStart = text.length - Math.floor((limit - marker.length) / 2);
  return `${head}${marker}${text.slice(splitsPair(text, tailStart) ? tailStart + 1 : tailStart)}`;
}

function cleanText(text: string, untrusted: boolean): string {
  const scrubbed = scrubSignIns(redactCredentials(text), "••••").text;
  return untrusted ? neutralizeUntrusted(scrubbed) : scrubbed;
}

const renderedHandoffCache = new WeakMap<
  HistoryMessageRow,
  {
    id: string;
    createdAt: number;
    author: HistoryMessageRow["author"];
    authorType: HistoryMessageRow["authorType"];
    authorAgentId: string | null;
    body: string;
    editedAt: number | null;
    authorName: string;
    attachments: readonly HistoryMessageRow["attachments"][number][];
    untrusted: boolean;
    rendered: string;
  }
>();

/** Formats one message for a replacement-session handoff packet, tagged with `[messageId: <id>]`. */
export function renderHandoffMessage(row: HistoryMessageRow): string {
  const untrusted = row.meta?.readOutside === true;
  const createdAt = row.createdAt.getTime();
  const editedAt = row.editedAt?.getTime() ?? null;
  const cached = renderedHandoffCache.get(row);
  if (
    cached &&
    cached.id === row.id &&
    cached.createdAt === createdAt &&
    cached.author === row.author &&
    cached.authorType === row.authorType &&
    cached.authorAgentId === row.authorAgentId &&
    cached.body === row.body &&
    cached.editedAt === editedAt &&
    cached.authorName === row.authorName &&
    cached.attachments === row.attachments &&
    cached.untrusted === untrusted
  ) {
    return cached.rendered;
  }
  const body = cleanText(row.body, untrusted);
  const attachmentMetadata = row.attachments
    .map((a) => `[attachment: ${cleanText(a.name, false)}; ${cleanText(a.mimeType, false)}; ${a.size} bytes]`)
    .join("\n");
  const sender =
    row.authorType === "agent" && row.authorAgentId && row.author === "user"
      ? ` agent:${cleanText(row.authorName, false)} (${row.authorAgentId})`
      : row.author === "user"
        ? ` (${cleanText(row.authorName, false)})`
        : "";
  const rendered = [
    `[messageId: ${row.id}]`,
    `[${row.createdAt.toISOString()}] ${row.author}${sender}:`,
    body,
    attachmentMetadata,
  ]
    .filter(Boolean)
    .join("\n");
  renderedHandoffCache.set(row, {
    id: row.id,
    createdAt,
    author: row.author,
    authorType: row.authorType,
    authorAgentId: row.authorAgentId,
    body: row.body,
    editedAt,
    authorName: row.authorName,
    attachments: row.attachments,
    untrusted,
    rendered,
  });
  return rendered;
}

/** Charge the view that will be sent against the page budget. Counting raw lines
 * first can discard an older correction even when all reports fit after rendering.
 * Keep the original rows for cross-references, redaction and table selection. */
function packetRenderer(
  options: {
    readReports?: Pick<ConversationScope, "channelId" | "threadRootId">;
    triggerMessageId?: string;
    question?: string;
  } = {},
) {
  const { readReports: scope, triggerMessageId, question } = options;
  const ranges =
    scope && question && triggerMessageId
      ? reportRanges(question, triggerMessageId, scope.channelId, scope.threadRootId)
      : undefined;
  const measured = new Map<HistoryMessageRow, string>();
  const compactedIds = new Set<string>();
  const render = (row: HistoryMessageRow) => {
    const known = measured.get(row);
    if (known !== undefined) return known;
    let text = renderHandoffMessage(row);
    if (ranges && !row.attachments.length && !row.blockTitle && text.endsWith(`\n${row.body}`)) {
      const body = ranges(row);
      if (body) {
        compactedIds.add(row.id);
        text = renderHandoffMessage({
          ...row,
          body: `[Consecutive lines compacted. Use history_read for the original.]\n${body}`,
        });
      }
    }
    measured.set(row, text);
    return text;
  };
  return Object.assign(render, { compactedIds });
}

function sortChronological(rows: readonly HistoryMessageRow[]): HistoryMessageRow[] {
  return [...rows].sort((a, b) => {
    const diff = a.createdAt.getTime() - b.createdAt.getTime();
    if (diff !== 0) return diff;
    return (a.micros ?? 0) - (b.micros ?? 0) || a.id.localeCompare(b.id);
  });
}

/**
 * Incrementally pages conversation history (20 messages per page, newest first) until accumulating
 * `RECENT_CHARACTERS + OLDER_CHARACTERS` (28,000 chars) or exhausting the active session window.
 */
export async function readHandoffHistory(
  db: Executor,
  scope: ConversationScope,
  options: { excludeMessageId?: string | null; burstIds?: string[] } = {},
  render = renderHandoffMessage,
): Promise<HandoffHistory> {
  const excludeIds = options.excludeMessageId
    ? [options.excludeMessageId, ...(options.burstIds ?? [])]
    : options.burstIds;
  const recent: HistoryMessageRow[] = [];
  let size = 0;
  let hasOlder = false;
  const targetChars = RECENT_CHARACTERS + OLDER_CHARACTERS;

  for await (const page of handoffPages(db, scope, excludeIds)) {
    for (const row of page) {
      recent.push(row);
      size += Math.min(render(row).length, RECENT_CHARACTERS / 2);
      if (size >= targetChars) {
        hasOlder = true;
        break;
      }
    }
    if (size >= targetChars) break;
  }

  // The pages are newest first and already scoped to this reader. Only look beyond them
  // when the budget cut off one side of the conversation, keeping the latest of both.
  const latestOf = async (author: HistoryMessageRow["author"]) => {
    const found = recent.find((row) => row.author === author);
    if (found || !hasOlder) return found;
    const page = await readConversationHistory(db, scope, { author, limit: 1, excludeIds });
    return page.messages[0];
  };
  const latest = await Promise.all([latestOf("user"), latestOf("assistant")]);
  return {
    recent,
    latest: latest.filter((row): row is HistoryMessageRow => Boolean(row)),
    hasOlder,
    resetSessionId: scope.resetSessionId,
  };
}

/**
 * Renders the <= 32,000-character replacement-session handoff packet from `history` and `stepsByMessageId`.
 */
export function renderReplacementHandoff(
  history: HandoffHistory,
  stepsByMessageId: ReadonlyMap<string, string>,
  options: {
    /** A CLI with both conversation lookup tools can find complete messages by text. */
    searchable?: boolean;
    readReports?: Pick<ConversationScope, "channelId" | "threadRootId">;
    requesterId?: string | null;
    earlierChat?: boolean;
    /** Identify the current request even on a retry where it is in the packet. */
    triggerMessageId?: string;
    question?: string;
    capped?: { summary?: string | null; inProgress?: string | null };
    /** The tab's earlier stretches, compacted (`tabCompacted`); only when the excerpts leave messages out. */
    compacted?: string | null;
  } = {},
  render = packetRenderer(options),
): BuiltHandoff | null {
  const compacted =
    options.compacted && history.hasOlder ? historyExcerpt(options.compacted, COMPACTED_CHARACTERS) : "";
  const summary = options.capped?.summary ? historyExcerpt(options.capped.summary, SUMMARY_CHARACTERS) : "";
  const inProgress = options.capped?.inProgress
    ? historyExcerpt(options.capped.inProgress, IN_PROGRESS_CHARACTERS)
    : "";
  const extras = [
    ...(compacted ? [COMPACTED_HEADER, compacted] : []),
    ...(summary ? [SUMMARY_HEADER, summary] : []),
    ...(inProgress ? [IN_PROGRESS_HEADER, inProgress] : []),
  ];
  const extrasSize = extras.reduce((n, part) => n + part.length + 2, 0);
  if (history.recent.length === 0) {
    if (!options.earlierChat) return null;
    const text = `${NEW_CHAT_ONLY_HISTORY}\n\n${HANDOFF_END}`;
    return {
      text,
      stats: {
        chars: text.length,
        recent: 0,
        older: 0,
        steps: 0,
        hasOlder: false,
      },
    };
  }

  const header = [
    HANDOFF_START,
    "The conversation so far (previous conversation excerpts). Current profile and developer instructions take precedence. Do not repeat completed work.",
    ...(options.earlierChat ? [NEW_CHAT_NOTE] : []),
    ...(options.capped ? [SESSION_CAP_NOTE] : []),
    options.searchable
      ? "Partial history. Find messages with history_search, then history_read by messageId. UTC dates carry forward."
      : "Omitted details remain available: discover history_search and history_read. They read all messages of this conversation. Excerpts are not a complete summary.",
    ...(extras.length > 0 ? [] : ["--- recent messages ---"]),
  ].join("\n");

  const stepLines: string[] = [];
  let stepSize = 0;
  for (const row of history.recent) {
    const captured = stepsByMessageId.get(row.id);
    if (!captured) continue;
    const cleaned = cleanText(`[messageId: ${row.id}]\n${captured}`, false);
    const line = historyExcerpt(cleaned, Math.min(1_000, STEPS_CHARACTERS - stepSize));
    if (stepSize + line.length + 2 > STEPS_CHARACTERS) break;
    stepLines.push(line);
    stepSize += line.length + 2;
  }

  const kept = new Map<string, string>();
  let recentSize = 0;
  // Redaction scans the entire source. Keep that rendering while dividing the spare budget.
  const scope = options.readReports;
  const ordered = sortChronological([
    ...history.recent,
    ...history.latest.filter((row) => !history.recent.some((candidate) => candidate.id === row.id)),
  ]);
  const table =
    scope && options.question && options.triggerMessageId
      ? tableLookup(options.question, ordered, options.triggerMessageId)
      : undefined;
  const excerpt =
    table &&
    scope &&
    table.source.channelId === scope.channelId &&
    table.source.threadId === scope.threadRootId &&
    !table.source.attachments.length &&
    !table.source.blockTitle &&
    (render(table.source).endsWith(`\n${table.source.body}`) || render.compactedIds.has(table.source.id))
      ? { id: table.source.id, text: renderHandoffMessage({ ...table.source, body: table.body }) }
      : undefined;
  const { compactedIds } = render;
  const textFor = (row: HistoryMessageRow) => (excerpt?.id === row.id ? excerpt.text : render(row));
  const latest = history.latest.map((row) => ({ row, full: textFor(row) }));
  for (const { row, full } of latest) {
    const text = historyExcerpt(full, 8_000);
    kept.set(row.id, text);
    recentSize += text.length + 2;
  }

  const older: string[] = [];
  let olderSize = 0;
  const questionFor = (row: HistoryMessageRow) =>
    row.origin === "app" &&
    row.authorType === "person" &&
    row.meta?.readOutside !== true &&
    row.id !== options.triggerMessageId
      ? options.question
      : undefined;
  const recentBudget = RECENT_CHARACTERS + (STEPS_CHARACTERS - stepSize) - extrasSize;
  for (const row of history.recent) {
    if (kept.has(row.id)) continue;
    const text = textFor(row);
    if (recentSize + text.length + 2 <= recentBudget) {
      kept.set(row.id, text);
      recentSize += text.length + 2;
    } else if (olderSize + 600 + 2 <= OLDER_CHARACTERS) {
      const readable = compactedIds.has(row.id) || (!row.attachments.length && text.endsWith(`\n${row.body}`));
      const excerpt = historyExcerpt(text, 600, readable ? questionFor(row) : undefined);
      older.push(excerpt);
      olderSize += excerpt.length + 2;
    }
  }

  let spare = HANDOFF_CHARACTERS - HEADER_CHARACTERS - stepSize - olderSize - recentSize - extrasSize;
  for (const { row, full } of latest) {
    const previous = kept.get(row.id) ?? "";
    if (previous === full) continue;
    const expanded = historyExcerpt(full, previous.length + Math.max(0, spare), questionFor(row));
    kept.set(row.id, expanded);
    spare -= expanded.length - previous.length;
  }

  // Only after budgeting: the full source must have survived both omission and redaction.
  // Work from the rows themselves. Text pasted into a message, even a whole transcript,
  // must never be treated as a new message or rewritten as part of the header.
  const reports = reportView();
  const latestIds = new Set(latest.map(({ row }) => row.id));
  let day = "";
  const recentText = ordered
    .flatMap((row) => {
      const text = kept.get(row.id);
      const body = reports(
        row,
        !!options.triggerMessageId &&
          row.id !== options.triggerMessageId &&
          !row.attachments.length &&
          !!text?.endsWith(`\n${row.body}`),
      );
      if (!text) return [];
      const line = body === row.body ? text : renderHandoffMessage({ ...row, body });
      if (!options.searchable) return [line];
      const id = `[messageId: ${row.id}]\n`;
      const date = row.createdAt.toISOString().slice(0, 10);
      const prefix = `${id}[${date}T`;
      if (!line.startsWith(prefix)) {
        day = "";
        return [line];
      }
      const keepId =
        latestIds.has(row.id) ||
        excerpt?.id === row.id ||
        compactedIds.has(row.id) ||
        row.id === options.triggerMessageId ||
        row.attachments.length > 0 ||
        stepsByMessageId.has(row.id) ||
        line.includes("[... omitted");
      const content = day === date ? `[${line.slice(prefix.length)}` : line.slice(id.length);
      day = date;
      return [keepId ? id + content : content];
    })
    .join("\n\n");

  const fields =
    scope && options.question && !history.hasOlder && !older.length
      ? recordFields(
          options.question,
          options.requesterId,
          ordered,
          compactedIds,
          (row) =>
            !row.attachments.length &&
            !row.blockTitle &&
            kept.get(row.id) === render(row) &&
            (compactedIds.has(row.id) || render(row).endsWith(`\n${row.body}`)),
        )
      : undefined;
  const packet = [
    header,
    ...(extras.length > 0 ? [...extras, "--- recent messages ---"] : []),
    recentText,
    ...(fields && fields.length + 2 <= spare ? [fields] : []),
    ...(!options.searchable || older.length ? ["--- older excerpts ---"] : []),
    ...[...older].reverse(),
    "--- captured work steps ---",
    ...(stepLines.length > 0 ? stepLines : ["Captured work steps are unavailable."]),
    ...(history.hasOlder ? ["More history is available through history_search/history_read."] : []),
    HANDOFF_END,
  ].join("\n\n");

  if (packet.length > HANDOFF_CHARACTERS) {
    throw new Error("The history handoff exceeds its character budget.");
  }

  return {
    text: packet,
    stats: {
      chars: packet.length,
      recent: kept.size,
      older: older.length,
      steps: stepLines.length,
      hasOlder: history.hasOlder,
    },
  };
}

/** A `[work steps]` block cut at a line to `limit` characters, marked when cut. */
function clipSteps(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const tail = "(later steps left out)\n[end work steps]";
  const lines = text.split("\n");
  const out: string[] = [];
  let size = tail.length + 1;
  for (const line of lines) {
    if (line === "[end work steps]") break;
    if (size + line.length + 1 > limit) break;
    out.push(line);
    size += line.length + 1;
  }
  return [...out, tail].join("\n");
}

/**
 * The last firing's steps of the routine `run` works for (docs/adr/doug-0068-agent-as-cli-session.md, addendum
 * 2026-12-06): the latest finished run of the same agent and routine with steps, its commands whole up to
 * `ROUTINE_COMMAND_CHARACTERS`. A new session of a routine reads them instead of finding its way again. Null when the
 * run isn't a routine's or no earlier firing ran a step.
 */
export async function lastFiringSteps(
  db: Executor,
  run: { id: string; orgId: string; agentId: string; triggerMessageId: string },
): Promise<string | null> {
  const [trigger] = await db
    .select({ meta: schema.messages.meta })
    .from(schema.messages)
    .where(and(eq(schema.messages.orgId, run.orgId), eq(schema.messages.id, run.triggerMessageId)))
    .limit(1);
  const meta = (trigger?.meta ?? {}) as { routineBrief?: { routineId?: unknown }; routine?: { id?: unknown } };
  const routineId =
    typeof meta.routineBrief?.routineId === "string"
      ? meta.routineBrief.routineId
      : typeof meta.routine?.id === "string"
        ? meta.routine.id
        : null;
  if (!routineId) return null;
  const { agentRuns, agentRunSteps, messages, routineRuns } = schema;
  // Fast indexed path: look up prior firings via `routine_runs` (scoped to this routine only) instead of scanning
  // every run of the agent with a correlated `messages` subquery. Fall back only when no `routine_runs` row exists.
  let [last] = await db
    .select({ id: agentRuns.id, channelId: agentRuns.channelId })
    .from(routineRuns)
    .innerJoin(agentRuns, eq(agentRuns.id, routineRuns.agentRunId))
    .where(
      and(
        eq(routineRuns.orgId, run.orgId),
        eq(routineRuns.routineId, routineId),
        eq(agentRuns.orgId, run.orgId),
        eq(agentRuns.agentId, run.agentId),
        ne(agentRuns.id, run.id),
        eq(agentRuns.status, "done"),
        sql`exists (select 1 from ${agentRunSteps} s where s.run_id = ${agentRuns.id} and s.kind = 'tool_call')`,
      ),
    )
    .orderBy(desc(agentRuns.createdAt))
    .limit(1);
  if (!last) {
    [last] = await db
      .select({ id: agentRuns.id, channelId: agentRuns.channelId })
      .from(agentRuns)
      .where(
        and(
          eq(agentRuns.orgId, run.orgId),
          eq(agentRuns.agentId, run.agentId),
          ne(agentRuns.id, run.id),
          eq(agentRuns.status, "done"),
          // Each run's trigger read by its id, newest run first: joined, the planner reads every workspace's messages for
          // the routine. A value and not `exists` or `in`, which it may turn back into that join; `limit 1` because a
          // message's id is unique only with its date.
          sql`(select coalesce(m.meta->'routineBrief'->>'routineId', m.meta->'routine'->>'id') from ${messages} m where m.org_id = ${agentRuns.orgId} and m.id = ${agentRuns.triggerMessageId} limit 1) = ${routineId}`,
          sql`exists (select 1 from ${agentRunSteps} s where s.run_id = ${agentRuns.id} and s.kind = 'tool_call')`,
        ),
      )
      .orderBy(desc(agentRuns.createdAt))
      .limit(1);
  }
  if (!last) return null;
  const steps = await loadCapturedWorkSteps(
    db,
    { orgId: run.orgId, channelId: last.channelId, runIds: [last.id] },
    { commandMax: ROUTINE_COMMAND_CHARACTERS, withCode: true },
  );
  return steps.get(last.id) ?? null;
}

/**
 * Renders the <= 8,000-character routine handoff packet for a routine's own conversation room.
 */
export function renderRoutineHandoff(
  history: HandoffHistory,
  lastSteps?: string | null,
  render = renderHandoffMessage,
): BuiltHandoff | null {
  const steps = lastSteps ? clipSteps(lastSteps, ROUTINE_STEPS_CHARACTERS) : null;
  if (history.recent.length === 0 && !steps) return null;
  const header = [
    HANDOFF_START,
    "This routine run has its own session. These are the newest messages of your conversation. Do not repeat completed work.",
    "When a newer message shows that what the routine task asks for is done, has changed, or is not possible, do not repeat the outdated request or steps. Unless the user asked to stop or skip it, still give a requested reminder, and say that newer result in it.",
    "Omitted details remain available: discover history_search and history_read.",
  ].join("\n");
  const chatHeader = "--- recent messages ---";
  const stepsBlock = steps ? `${ROUTINE_STEPS_HEADER}\n\n${steps}` : null;
  const budget =
    ROUTINE_HANDOFF_CHARACTERS -
    header.length -
    chatHeader.length -
    HANDOFF_END.length -
    8 -
    (stepsBlock ? stepsBlock.length + 2 : 0);

  const kept = new Map<string, string>();
  let size = 0;
  for (const row of history.recent) {
    const text = historyExcerpt(render(row), ROUTINE_MESSAGE_CHARACTERS);
    if (size + text.length + 2 > budget) break;
    kept.set(row.id, text);
    size += text.length + 2;
  }
  if (kept.size === 0 && !stepsBlock) return null;

  const ordered = sortChronological(history.recent);
  const recentText = ordered.flatMap((row) => (kept.has(row.id) ? [kept.get(row.id)] : [])).join("\n\n");
  const packet = [
    header,
    ...(kept.size > 0 ? [chatHeader, recentText] : []),
    ...(stepsBlock ? [stepsBlock] : []),
    HANDOFF_END,
  ].join("\n\n");
  if (packet.length > ROUTINE_HANDOFF_CHARACTERS) {
    throw new Error("The routine history handoff exceeds its character budget.");
  }

  return {
    text: packet,
    stats: {
      chars: packet.length,
      recent: kept.size,
      older: 0,
      steps: steps ? steps.split("\n").filter((l) => l.startsWith("$ ") || l.startsWith("tool ")).length : 0,
      hasOlder: kept.size < history.recent.length || history.hasOlder,
    },
  };
}

/**
 * Builds the deterministic replacement-session handoff packet for `run`, or `null` when the conversation has no
 * prior messages (and no earlier chat before a "Nova sessão" boundary).
 */
export async function buildReplacementHandoff(
  db: Executor,
  run: {
    id: string;
    orgId: string;
    agentId: string;
    channelId: string;
    threadRootId: string;
    triggerMessageId: string;
    background?: boolean;
  },
  options: {
    excludeMessageId?: string | null;
    burstIds?: string[];
    routine?: boolean;
    capped?: boolean;
    searchable?: boolean;
    readReports?: boolean;
    requesterId?: string | null;
    question?: string;
  } = {},
): Promise<BuiltHandoff | null> {
  let scope: ConversationScope;
  try {
    scope = await resolveConversationScope(db, {
      orgId: run.orgId,
      agentId: run.agentId,
      channelId: run.channelId,
      threadRootId: replyThreadOf(run),
      runId: run.id,
    });
  } catch {
    return null;
  }

  const isRoutine = options.routine === true || Boolean(run.background) || scope.routineRoom;

  const render = packetRenderer({
    readReports: options.readReports && !isRoutine ? scope : undefined,
    triggerMessageId: run.triggerMessageId,
    question: options.question,
  });

  if (isRoutine) {
    const [history, lastSteps] = await Promise.all([
      readHandoffHistory(
        db,
        scope,
        {
          excludeMessageId: options.excludeMessageId,
          burstIds: options.burstIds,
        },
        render,
      ),
      lastFiringSteps(db, run).catch(() => null),
    ]);
    return renderRoutineHandoff(history, lastSteps, render);
  }

  const history = await readHandoffHistory(
    db,
    scope,
    {
      excludeMessageId: options.excludeMessageId,
      burstIds: options.burstIds,
    },
    render,
  );
  // Batch-load captured work steps for the recent messages' runs without spawning any provider process.
  const runIds: string[] = [];
  const messageByRunId = new Map<string, string>();
  for (const row of history.recent) {
    if (row.agentRunId && !messageByRunId.has(row.agentRunId)) {
      messageByRunId.set(row.agentRunId, row.id);
      runIds.push(row.agentRunId);
    }
  }

  const [stepsByRun, capped, compacted] = await Promise.all([
    loadCapturedWorkSteps(db, {
      orgId: scope.orgId,
      channelId: scope.channelId,
      runIds,
      dmReads: scope.dmReads,
    }),
    options.capped
      ? Promise.all([conversationSummary(db, run).catch(() => null), workInProgress(db, scope).catch(() => null)]).then(
          ([summary, inProgress]) => ({ summary, inProgress }),
        )
      : undefined,
    history.hasOlder && scope.kind === "channel" && scope.sessionWindow?.spans.length
      ? tabCompacted(db, scope.orgId, scope.channelId, scope.sessionWindow.spans).catch(() => null)
      : null,
  ]);
  const stepsByMessageId = new Map<string, string>();
  for (const [runId, stepText] of stepsByRun) {
    const messageId = messageByRunId.get(runId);
    if (messageId) stepsByMessageId.set(messageId, stepText);
  }

  return renderReplacementHandoff(
    history,
    stepsByMessageId,
    {
      searchable: options.searchable,
      readReports: options.readReports ? scope : undefined,
      requesterId: options.requesterId,
      earlierChat: scope.hasEarlierChat,
      triggerMessageId: run.triggerMessageId,
      question: options.question,
      ...(capped ? { capped } : {}),
      ...(compacted ? { compacted } : {}),
    },
    render,
  );
}

/**
 * The conversation's newest messages for a run that goes on in a fresh session mid-run
 * (docs/adr/doug-0198-stage-checkpoints-and-session-rotation.md), oldest first, within `limit` characters: what was
 * agreed before the request, and what people wrote or answered since. `excludeMessageId` is the request, sent apart.
 */
export async function recentConversation(
  db: Executor,
  run: {
    id: string;
    orgId: string;
    agentId: string;
    channelId: string;
    threadRootId: string;
    triggerMessageId: string;
  },
  options: { excludeMessageId?: string | null; limit: number; perMessage: number },
): Promise<string[]> {
  const scope = await resolveConversationScope(db, {
    orgId: run.orgId,
    agentId: run.agentId,
    channelId: run.channelId,
    threadRootId: replyThreadOf(run),
    runId: run.id,
  });
  const render = packetRenderer();
  const history = await readHandoffHistory(db, scope, { excludeMessageId: options.excludeMessageId }, render);
  const kept: string[] = [];
  let size = 0;
  for (const row of sortChronological(history.recent).reverse()) {
    const text = historyExcerpt(render(row), options.perMessage);
    if (size + text.length + 2 > options.limit) break;
    kept.push(text);
    size += text.length + 2;
  }
  return kept.reverse();
}

/**
 * The summaries of the stretches a tab carries (docs/adr/doug-0056-conversation-sessions.md, addendum 2026-12-18): each
 * was compacted when it closed (`session.compact`), so a new session of the tab (another AI, another account, the tab
 * opened again) starts from them besides the newest messages, as T3 Code hands a thread over compacted. Oldest first;
 * null when none was written. No model call.
 */
async function tabCompacted(
  db: Executor,
  orgId: string,
  channelId: string,
  spans: readonly { from: string; until: string }[],
): Promise<string | null> {
  const { sessionSummaries } = schema;
  const until = spans.map((s) => new Date(s.until));
  if (until.length === 0) return null;
  const rows = await db
    .select({ title: sessionSummaries.title, summary: sessionSummaries.summary, digest: sessionSummaries.digest })
    .from(sessionSummaries)
    .where(
      and(
        eq(sessionSummaries.orgId, orgId),
        eq(sessionSummaries.channelId, channelId),
        eq(sessionSummaries.status, "done"),
        inArray(sessionSummaries.untilAt, until),
      ),
    )
    .orderBy(asc(sessionSummaries.untilAt));
  const parts = rows.flatMap((r) => {
    if (!r.summary) return [];
    const open = r.digest?.openItems.length ? `\nStill open: ${r.digest.openItems.join("; ")}` : "";
    const decided = r.digest?.decisions.length ? `\nDecided: ${r.digest.decisions.join("; ")}` : "";
    return [cleanText(`${r.title ? `"${r.title}": ` : ""}${r.summary}${decided}${open}`, true)];
  });
  return parts.length > 0 ? parts.join("\n\n") : null;
}

/**
 * The conversation's saved summary (`thread_summary`, written beside long threads' runs), read as it is: no model call.
 * Null when none was written. Outside text in it stays marked as such.
 */
async function conversationSummary(db: Executor, run: { orgId: string; threadRootId: string }) {
  const { contextItems } = schema;
  const [row] = await db
    .select({ content: contextItems.content, trust: contextItems.trust })
    .from(contextItems)
    .where(
      and(
        eq(contextItems.orgId, run.orgId),
        eq(contextItems.kind, "thread_summary"),
        eq(contextItems.scopeType, "thread"),
        eq(contextItems.scopeId, run.threadRootId),
        isNull(contextItems.supersededBy),
      ),
    )
    .orderBy(desc(contextItems.createdAt))
    .limit(1);
  const content = row?.content?.trim();
  return content ? cleanText(content, row?.trust === "low") : null;
}

/**
 * What the agent was doing here: the goals (`set_goal`) of its last runs in this conversation, newest first, with how
 * each stands. The steps are the handoff's own block. Null when no recent run set a goal.
 */
async function workInProgress(db: Executor, scope: ConversationScope) {
  const { agentRuns } = schema;
  const { threadRootId, sessionWindow, dmReads } = scope;
  const rows = await db
    .select({ id: agentRuns.id, status: agentRuns.status, goal: sql<unknown>`${agentRuns.transcript}->'goal'` })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.orgId, scope.orgId),
        eq(agentRuns.agentId, scope.agentId),
        eq(agentRuns.channelId, scope.channelId),
        threadRootId ? eq(agentRuns.threadRootId, threadRootId) : inChannelRun(sql`${agentRuns}`),
        ne(agentRuns.id, scope.runId),
        sessionWindow ? runInSessionSql(sessionWindow) : undefined,
      ),
    )
    .orderBy(desc(agentRuns.createdAt))
    .limit(5);
  const visible = dmReads ? await Promise.all(rows.map((r) => dmReads.ofRun(r.id))) : null;
  const lines = rows.flatMap((r, i) => {
    if (visible && !visible[i]) return [];
    const g = goalOf(r.goal);
    if (!g) return [];
    return [
      `- (${r.status}) ${cleanText(g.goal, false)}; done when: ${g.doneWhen.map((c) => cleanText(c, false)).join("; ")}`,
    ];
  });
  return lines.length > 0 ? lines.slice(0, 3).join("\n") : null;
}

interface ConversationRun {
  id: string;
  orgId: string;
  agentId: string;
  channelId: string;
  threadRootId: string;
  triggerMessageId: string;
}

/** One snapshot of the previous run and its last model call, even when web reads arrived later.
 * The label follows the last brain, while rotation follows the last computer session. */
function previousTurn(db: Executor, run: ConversationRun, purpose: "label" | "rotation") {
  const conversation = replyThreadOf(run) ?? run.channelId;
  const { agentRuns, usageRecords } = schema;
  const session = purpose === "rotation";
  const prev = db
    .select({
      id: agentRuns.id,
      brain: agentRuns.brain,
      sessionId: agentRuns.brainSessionId,
      status: agentRuns.status,
      workId: agentRuns.workId,
    })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.orgId, run.orgId),
        eq(agentRuns.agentId, run.agentId),
        eq(agentRuns.channelId, run.channelId),
        conversation === run.channelId ? inChannelRun(sql`${agentRuns}`) : eq(agentRuns.threadRootId, conversation),
        session ? isNotNull(agentRuns.brainSessionId) : isNotNull(agentRuns.brain),
        ne(agentRuns.id, run.id),
      ),
    )
    .orderBy(desc(agentRuns.createdAt), desc(agentRuns.id))
    .limit(1)
    .as("previous_run");
  const call = db
    .select({
      id: usageRecords.id,
      model: usageRecords.model,
      machineId: usageRecords.machineId,
      accountId: usageRecords.brainAccountId,
    })
    .from(usageRecords)
    .where(
      and(
        eq(usageRecords.orgId, run.orgId),
        eq(usageRecords.runId, prev.id),
        agentModelUsage(),
        session ? undefined : eq(prev.brain, "model"),
      ),
    )
    .orderBy(desc(usageRecords.createdAt), desc(usageRecords.id))
    .limit(1)
    .as("model_call");
  const busy = session
    ? sql<boolean>`exists (select 1 from ${agentRuns}
    where ${agentRuns.orgId} = ${run.orgId} and ${agentRuns.agentId} = ${run.agentId}
      and ${agentRuns.brainSessionId} = ${prev.sessionId} and ${agentRuns.id} <> ${run.id}
      and (${agentRuns.workId} is not null or ${agentRuns.status} in ('queued', 'running', 'waiting_input', 'waiting_approval')))`
    : sql<boolean>`false`;
  return db
    .select({
      runId: prev.id,
      purpose: sql<string>`${purpose}::text`,
      brain: prev.brain,
      status: prev.status,
      workId: prev.workId,
      busy,
      callId: call.id,
      model: call.model,
      machineId: call.machineId,
      accountId: call.accountId,
    })
    .from(prev)
    .leftJoinLateral(call, sql`true`);
}

type Previous = Awaited<ReturnType<typeof previousTurn>>[number];

type HandoffPlan = {
  kind: string;
  session?: { id: string; machineId: string };
  account?: { id: string; standsInFor?: unknown };
  standIn?: unknown;
};

type HandoffFlags = {
  sessionLost?: boolean;
  modelRefused?: boolean;
  lockedStandIn?: boolean;
  spill?: boolean;
  accountMove?: boolean;
  sessionCap?: boolean;
  stageComplete?: boolean;
};

function knownReason(plan: HandoffPlan, flags: HandoffFlags): HandoffReason | undefined {
  if (flags.stageComplete) return "stage_complete";
  if (flags.sessionCap) return "session_cap";
  if (flags.sessionLost) return "session_lost";
  if (flags.modelRefused) return "model_refused";
  if (flags.lockedStandIn || plan.standIn) return "provider_switch";
  if (flags.spill) return "machine_switch";
  if (flags.accountMove || plan.account?.standsInFor) return "account_switch";
}

function rotationReason(plan: HandoffPlan, prevRun?: Previous): HandoffReason {
  if (!prevRun) return "first";
  if (prevRun.brain && prevRun.brain !== "model" && prevRun.brain !== plan.kind) {
    return "provider_switch";
  }
  if (
    prevRun.workId !== null ||
    prevRun.status === "queued" ||
    prevRun.status === "running" ||
    prevRun.status === "waiting_input" ||
    prevRun.status === "waiting_approval"
  ) {
    return "busy_parallel";
  }

  if (prevRun.machineId && plan.session?.machineId && prevRun.machineId !== plan.session.machineId) {
    return "machine_switch";
  }
  if (prevRun.callId && prevRun.accountId !== (plan.account?.id ?? null)) return "account_switch";
  if (prevRun.busy) return "busy_parallel";
  return "rotation";
}

/** A run's AI as the line under its reply names it: the computer brain's name, or the API model's label. */
function brainLabel(brain: string, model: string | null | undefined): string {
  if (brain !== "model") return BRAIN_NAMES[brain as ComputerBrainKind] ?? brain;
  return model ? (modelInfo(model)?.label ?? model) : "API";
}

type CachedLastBrain = { runId: string; label: string };

const lastBrainKey = (run: {
  orgId: string;
  agentId: string;
  channelId: string;
  threadRootId: string;
  triggerMessageId: string;
}) => `${run.orgId}:lastBrain:${run.agentId}:${replyThreadOf(run) ?? run.channelId}`;

/** Records this run's AI label for the conversation so subsequent turns skip querying `agent_runs` and `usage_records`. */
export function recordConversationBrain(
  run: {
    id: string;
    orgId: string;
    agentId: string;
    channelId: string;
    threadRootId: string;
    triggerMessageId: string;
  },
  now: { kind: string; model?: string | null },
) {
  if (!cachesEnabled()) return;
  caches.orgResources.updateAndNotify(lastBrainKey(run), {
    runId: run.id,
    label: brainLabel(now.kind, now.model),
  } satisfies CachedLastBrain);
}

/** Clears the cached last-brain label for this conversation (e.g. when a run's brain is reset to null). */
export function forgetConversationBrain(run: {
  orgId: string;
  agentId: string;
  channelId: string;
  threadRootId: string;
  triggerMessageId: string;
}) {
  if (!cachesEnabled()) return;
  caches.orgResources.delete(lastBrainKey(run));
}

type BrainLabel = { kind: string; model?: string | null };

function switchOf(now: BrainLabel, from: string) {
  const to = brainLabel(now.kind, now.model);
  return from === to ? null : { from, to };
}

/** A rotation may follow a computer run even when the most recent reply used the
 * API. Fetch both previous turns in one snapshot, keeping their selectors distinct.
 * Do not consult usage for a known reason or a label that is already on the reply. */
export async function sessionHandoffInfo(
  db: Executor,
  run: ConversationRun,
  plan: HandoffPlan,
  options: {
    reason?: HandoffFlags;
    label?: BrainLabel;
  },
) {
  const reason = options.reason && knownReason(plan, options.reason);
  const rotation = options.reason && !reason ? previousTurn(db, run, "rotation") : undefined;
  const key = options.label && cachesEnabled() && !("rollback" in db) ? lastBrainKey(run) : undefined;
  const cached = key ? (caches.orgResources.get(key) as CachedLastBrain | undefined) : undefined;
  const previous = cached && cached.runId !== run.id ? cached.label : undefined;
  const label = options.label && !previous ? previousTurn(db, run, "label") : undefined;
  const rows = await (rotation && label ? rotation.unionAll(label) : (rotation ?? label ?? []));
  const last = rows.find((r) => r.purpose === "label");
  const from = last?.brain ? brainLabel(last.brain, last.model) : previous;
  // A recheck can read an older label after this turn has already published
  // its own. Only fill an empty cache, including across the awaited query.
  if (key && !cached && last && from && !caches.orgResources.get(key)) {
    caches.orgResources.set(key, { runId: last.runId, label: from } satisfies CachedLastBrain);
  }
  return {
    reason:
      reason ??
      rotationReason(
        plan,
        rows.find((r) => r.purpose === "rotation"),
      ),
    moved: options.label && from ? switchOf(options.label, from) : null,
  };
}

export async function classifyHandoffReason(
  db: Executor,
  run: ConversationRun,
  plan: HandoffPlan,
  flags: HandoffFlags = {},
): Promise<HandoffReason> {
  return (await sessionHandoffInfo(db, run, plan, { reason: flags })).reason;
}

/** The AI named under a reply when it changed, once per run (doug-0092). */
export async function brainSwitchOf(db: Executor, run: ConversationRun, now: BrainLabel) {
  return (await sessionHandoffInfo(db, run, now, { label: now })).moved;
}
