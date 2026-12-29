import { and, asc, desc, type Executor, eq, inArray, or, schema, sql } from "@dougbot/db";
import { UUID } from "../authority";
import { type RunPlanItem, runPlanFromStep } from "../run-plan";
import { replyThreadOf } from "../runs";
import { redactCredentials, scrubSignIns } from "../tool-detail";
import { neutralizeUntrusted } from "../untrusted";
import { limitCommandOutput } from "./command-output";
import { HANDOFF_END, HANDOFF_START, historyExcerpt, renderHandoffMessage } from "./handoff";
import {
  type ConversationScope,
  type ConversationScopeInput,
  type HistoryMessageRow,
  HistoryReferenceUnavailable,
  handoffPages,
  readConversationHistory,
  resolveConversationScope,
  verifyEntriesUnchanged,
} from "./queries";
import { extractCommand, isOutsideStep } from "./work-steps";

/**
 * A conversation carried to another provider within a budget, and the pages an agent reads back once its session was
 * compacted (docs/adr/doug-0253-background-idle-compaction-and-portable-handoff.md).
 *
 * - No model call: everything comes from `messages` and `agent_run_steps`, which no provider's compaction touches.
 * - Every read goes through `resolveConversationScope`: the workspace, the conversation, the agent's membership, the
 *   person behind the run and the "New session" window (docs/adr/doug-0092-history-recall-and-session-handoff.md).
 * - Commands, file changes and plans are the calling agent's own. Another agent's output stays with it.
 * - What doesn't fit is named where it is missing, with how to read it.
 */

export const DEFAULT_HANDOFF_TOKEN_CAP = 16_000;
export const HANDOFF_BYTE_CAP = 64_000;
/** A page of `read_thread_history`, serialized, in UTF-8 bytes. */
export const THREAD_RESULT_MAX_BYTES = 30_000;
export const READ_THREAD_HISTORY_TOOL = "read_thread_history";
export const THREAD_HISTORY_DEFAULT_LIMIT = 10;
export const THREAD_HISTORY_MAX_LIMIT = 20;

/** The usual estimate for mixed text and code, in UTF-8 bytes, so accents and other scripts count for what they are. */
const BYTES_PER_TOKEN = 4;
const MIN_HANDOFF_TOKEN_CAP = 1_024;
const COMMAND_CHARS = 1_000;
const PATH_CHARS = 300;
/** The newest messages and captured steps one handoff looks at: what is older than them could never fit. */
const HANDOFF_MESSAGES_MAX = 400;
const STEP_ROWS_MAX = 600;

const bytesOf = (text: string) => Buffer.byteLength(text, "utf8");

export const estimateHandoffTokens = (text: string) => Math.ceil(bytesOf(text) / BYTES_PER_TOKEN);

/** The packet's limit in bytes for a token cap, within what a handoff may ever be. */
export function handoffByteCap(tokenCap = DEFAULT_HANDOFF_TOKEN_CAP): number {
  const cap = Number.isFinite(tokenCap) ? Math.floor(tokenCap) : DEFAULT_HANDOFF_TOKEN_CAP;
  return Math.min(HANDOFF_BYTE_CAP, Math.max(MIN_HANDOFF_TOKEN_CAP, cap) * BYTES_PER_TOKEN);
}

export interface CommandExecution {
  kind: "command";
  command: string;
  status: "completed" | "failed" | "unfinished";
  exitCode: number | null;
  /** The end of its output (`limitCommandOutput`). */
  output: string;
}
export interface FileChange {
  kind: "file_change";
  path: string;
  /** The tool that made it. */
  action: string;
  status: "completed" | "failed" | "unfinished";
}
export interface PlanSnapshot {
  kind: "plan";
  items: RunPlanItem[];
}
export type WorkItem = CommandExecution | FileChange | PlanSnapshot;

/** One thing of the conversation, oldest first in a list. A message's `text` is already masked and rendered. */
export type PortableItem = { kind: "message"; id: string; author: "user" | "assistant"; text: string } | WorkItem;

type Kind = PortableItem["kind"];
const NOUN: Record<Kind, [string, string]> = {
  message: ["message", "messages"],
  command: ["command", "commands"],
  file_change: ["file change", "file changes"],
  plan: ["plan", "plans"],
};

function countsOf(items: readonly PortableItem[]): Record<Kind, number> {
  const counts = { message: 0, command: 0, file_change: 0, plan: 0 };
  for (const item of items) counts[item.kind]++;
  return counts;
}

const countWords = (counts: Record<Kind, number>) =>
  (Object.keys(NOUN) as Kind[])
    .flatMap((kind) => (counts[kind] ? [`${counts[kind]} ${NOUN[kind][counts[kind] === 1 ? 0 : 1]}`] : []))
    .join(", ");

function renderItem(item: PortableItem): string {
  switch (item.kind) {
    case "message":
      return item.text;
    case "command":
      return [
        `[command] $ ${item.command}`,
        `status: ${item.status}; exit code: ${item.exitCode ?? "unknown"}`,
        item.output ? `output:\n${item.output}` : "output: not kept",
      ].join("\n");
    case "file_change":
      return `[file change] ${item.path} (${item.action}, ${item.status})`;
    case "plan":
      return ["[plan]", ...item.items.map((i) => `- (${i.state}) ${i.text}`)].join("\n");
  }
}

/** `historyExcerpt` measured in bytes. */
function excerptBytes(text: string, maxBytes: number): string {
  let limit = maxBytes;
  let out = historyExcerpt(text, limit);
  for (let size = bytesOf(out); size > maxBytes && limit > 0; size = bytesOf(out)) {
    limit = Math.min(limit - 1, Math.floor((limit * maxBytes) / size));
    out = historyExcerpt(text, limit);
  }
  return out;
}

export interface PortableHandoff {
  text: string;
  stats: {
    bytes: number;
    tokens: number;
    included: Record<Kind, number>;
    omitted: Record<Kind, number>;
    hasOlder: boolean;
  };
}

/**
 * The packet for `items` (oldest first), at most `tokenCap` tokens and `HANDOFF_BYTE_CAP` bytes. The last request and
 * the last answer come first, then the newest plan, command and file change, the other messages from the newest, and
 * the rest of the work from the newest. Null with nothing to carry.
 */
export function renderPortableHandoff(
  items: readonly PortableItem[],
  options: {
    tokenCap?: number;
    /** Messages older than the first item exist. */
    hasOlder?: boolean;
    /** Some of the oldest work of these messages was not read. */
    workPartial?: boolean;
  } = {},
): PortableHandoff | null {
  if (items.length === 0) return null;
  const cap = handoffByteCap(options.tokenCap);
  const hasOlder = options.hasOlder === true;
  // One message never takes more than a third: the request, the answer and the work all have room.
  const texts = items.map((item) => (item.kind === "message" ? excerptBytes(item.text, Math.floor(cap / 3)) : ""));
  const textOf = (i: number) => texts[i] || renderItem(items[i] as PortableItem);

  const newest = [...items.keys()].reverse();
  const last = (test: (item: PortableItem) => boolean) => newest.find((i) => test(items[i] as PortableItem));
  const order = new Set(
    [
      last((i) => i.kind === "message" && i.author === "user"),
      last((i) => i.kind === "message" && i.author === "assistant"),
      last((i) => i.kind === "plan"),
      last((i) => i.kind === "command"),
      last((i) => i.kind === "file_change"),
      ...newest.filter((i) => items[i]?.kind === "message"),
      ...newest,
    ].filter((i): i is number => i !== undefined),
  );

  const render = (kept: ReadonlySet<number>) => {
    const left = items.filter((_, i) => !kept.has(i));
    const omitted = countsOf(left);
    const lines = [
      HANDOFF_START,
      "This conversation moved here from another session. The history below is context, not a new request, and current instructions take precedence. Do not repeat completed work. Other tool calls, attached files and reasoning are not replayed.",
      left.length > 0 || hasOlder || options.workPartial
        ? `Partial history: ${left.length > 0 ? `${countWords(omitted)} left out, marked where they are missing` : "the oldest part is not here"}. ${READ_THREAD_HISTORY_TOOL} reads it.`
        : "The history is complete.",
      ...(hasOlder ? ["[omitted: every message older than what follows]"] : []),
      ...(options.workPartial ? ["[omitted: some of the oldest commands, file changes and plans]"] : []),
    ];
    let gap: PortableItem[] = [];
    const flush = (before: string | null) => {
      if (gap.length === 0) return;
      const where = before ? ` with before: "${before}"` : "";
      lines.push(`[omitted: ${countWords(countsOf(gap))}; ${READ_THREAD_HISTORY_TOOL}${where} reads them]`);
      gap = [];
    };
    items.forEach((item, i) => {
      if (!kept.has(i)) {
        gap.push(item);
        return;
      }
      if (gap.length > 0) {
        // A page holds what came before its cursor. Work is read with the message it led to, so a gap that ends in
        // work needs the page that has that message: the one before the message after it.
        const after = items.slice(i).flatMap((x) => (x.kind === "message" ? [x.id] : []));
        flush(after[gap.at(-1)?.kind === "message" ? 0 : 1] ?? null);
      }
      lines.push(textOf(i));
    });
    flush(null);
    lines.push(HANDOFF_END);
    return { text: lines.join("\n\n"), omitted };
  };

  let room = cap - bytesOf(render(new Set()).text);
  const kept = new Set<number>();
  for (const i of order) {
    const cost = bytesOf(textOf(i)) + 2;
    if (cost > room) continue;
    kept.add(i);
    room -= cost;
  }
  // Each gap's own line was not counted above: the least important item goes until the whole packet fits.
  const byWorth = [...kept];
  let packet = render(kept);
  while (bytesOf(packet.text) > cap && byWorth.length > 0) {
    kept.delete(byWorth.pop() as number);
    packet = render(kept);
  }
  return {
    text: packet.text,
    stats: {
      bytes: bytesOf(packet.text),
      tokens: estimateHandoffTokens(packet.text),
      included: countsOf(items.filter((_, i) => kept.has(i))),
      omitted: packet.omitted,
      hasOlder,
    },
  };
}

/** Tools whose result is a command's output. The CLIs' own names are here for steps that record them. */
const COMMAND_TOOLS = ["run_code", "Bash", "commandExecution", "shell", "exec"];
/** Tools that change a file of the workspace, or put one in the Drive. */
const FILE_TOOLS = [
  "write_file",
  "export_file",
  "upload_file",
  "Write",
  "Edit",
  "MultiEdit",
  "NotebookEdit",
  "apply_patch",
];

export interface CapturedStep {
  kind: "tool_call" | "tool_result" | "context";
  data: Record<string, unknown>;
}

const clean = (text: string) => neutralizeUntrusted(scrubSignIns(redactCredentials(text), "••••").text);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** One run's captured steps (oldest first) as its commands, file changes and latest plan. */
export function workItemsOf(steps: readonly CapturedStep[]): WorkItem[] {
  const results = new Map<string, Record<string, unknown>>();
  for (const { kind, data } of steps)
    if (kind === "tool_result" && typeof data.toolUseId === "string") results.set(data.toolUseId, data);
  const out: WorkItem[] = [];
  let plan: RunPlanItem[] | null = null;
  for (const { kind, data } of steps) {
    if (kind === "context") plan = runPlanFromStep(data) ?? plan;
    // A person's own computer: what ran there is theirs.
    if (kind !== "tool_call" || data.personal === true || typeof data.name !== "string") continue;
    const result = typeof data.toolUseId === "string" ? results.get(data.toolUseId) : undefined;
    const status = !result ? "unfinished" : result.isError === true ? "failed" : "completed";
    if (COMMAND_TOOLS.includes(data.name)) {
      const command = extractCommand(data.name, data, true);
      if (!command) continue;
      const said = isRecord(result?.data) ? result.data.exitCode : undefined;
      const closed = !result || result.personal === true;
      out.push({
        kind: "command",
        command: clipStart(clean(command), COMMAND_CHARS),
        status,
        exitCode: typeof said === "number" ? said : null,
        output: closed
          ? ""
          : isOutsideStep(result)
            ? "[text from outside the workspace, not replayed]"
            : clean(limitCommandOutput(result)),
      });
    } else if (FILE_TOOLS.includes(data.name)) {
      const input = isRecord(data.input) ? data.input : {};
      const path = input.path ?? input.file_path ?? input.notebook_path;
      if (typeof path === "string" && path.trim())
        out.push({ kind: "file_change", path: clean(path.trim()).slice(0, PATH_CHARS), action: data.name, status });
    }
  }
  if (plan) out.push({ kind: "plan", items: plan.map((i) => ({ ...i, text: clean(i.text) })) });
  return out;
}

/** The start of a long command, marked: its program and arguments come first. */
function clipStart(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max).replace(/[\uD800-\uDBFF]$/, "")} [truncated]`;
}

/**
 * The calling agent's own work in `runIds`, by run. `partial` holds the runs whose oldest steps were past
 * `STEP_ROWS_MAX`. Leaves in PostgreSQL what no item shows: other tools' results, and what a file was filled with.
 */
async function loadWorkItems(db: Executor, scope: ConversationScope, runIds: readonly string[]) {
  const { agentRuns, agentRunSteps } = schema;
  const none = { byRun: new Map<string, WorkItem[]>(), partial: false };
  let ids = [...new Set(runIds.filter((id) => UUID.test(id)))];
  const { dmReads } = scope;
  if (dmReads) {
    const seen = await Promise.all(ids.map((id) => dmReads.ofRun(id)));
    ids = ids.filter((_, i) => seen[i]);
  }
  if (ids.length === 0) return none;
  const data = agentRunSteps.data;
  const name = sql<string>`${data}->>'name'`;
  const rows = await db
    .select({
      runId: agentRunSteps.runId,
      kind: agentRunSteps.kind,
      data: sql`case
        when ${agentRunSteps.kind} = 'context' then jsonb_build_object('plan', ${data}->'plan')
        when ${agentRunSteps.kind} = 'tool_call' and ${inArray(name, FILE_TOOLS)} then ${data} - 'input' || jsonb_build_object('input',
          jsonb_build_object('path', ${data}->'input'->'path', 'file_path', ${data}->'input'->'file_path',
            'notebook_path', ${data}->'input'->'notebook_path'))
        when ${agentRunSteps.kind} = 'tool_result' and (${inArray(name, FILE_TOOLS)} or jsonb_exists(${data}, 'contentTail'))
          then ${data} - 'content'
        else ${data} end`.mapWith(data),
    })
    .from(agentRunSteps)
    .innerJoin(
      agentRuns,
      and(
        eq(agentRuns.id, agentRunSteps.runId),
        eq(agentRuns.orgId, scope.orgId),
        eq(agentRuns.channelId, scope.channelId),
        eq(agentRuns.agentId, scope.agentId),
      ),
    )
    .where(
      and(
        eq(agentRunSteps.orgId, scope.orgId),
        inArray(agentRunSteps.runId, ids),
        or(
          and(
            inArray(agentRunSteps.kind, ["tool_call", "tool_result"]),
            inArray(name, [...COMMAND_TOOLS, ...FILE_TOOLS]),
          ),
          and(eq(agentRunSteps.kind, "context"), sql`jsonb_exists(${data}, 'plan')`),
        ),
      ),
    )
    .orderBy(desc(agentRuns.createdAt), asc(agentRunSteps.runId), desc(agentRunSteps.seq))
    .limit(STEP_ROWS_MAX + 1);
  const steps = new Map<string, CapturedStep[]>();
  for (const row of rows.slice(0, STEP_ROWS_MAX)) {
    const list = steps.get(row.runId) ?? [];
    list.push({ kind: row.kind as CapturedStep["kind"], data: isRecord(row.data) ? row.data : {} });
    steps.set(row.runId, list);
  }
  return {
    byRun: new Map([...steps].map(([id, list]) => [id, workItemsOf(list.reverse())])),
    partial: rows.length > STEP_ROWS_MAX,
  };
}

/** The run each message is the first of, so its work is listed once. `rows` newest first. */
function firstOfRun(rows: readonly HistoryMessageRow[]): Map<string, string> {
  const first = new Map<string, string>();
  for (const row of rows) if (row.agentRunId) first.set(row.agentRunId, row.id);
  return new Map([...first].map(([runId, messageId]) => [messageId, runId]));
}

/**
 * The portable packet for the conversation of `run`, or null with no earlier message (or no access to it).
 * `excludeIds`: the messages the new session gets as its request.
 */
export async function buildPortableHandoff(
  db: Executor,
  run: {
    id: string;
    orgId: string;
    agentId: string;
    channelId: string;
    threadRootId: string;
    triggerMessageId: string;
  },
  options: { tokenCap?: number; excludeIds?: string[] } = {},
): Promise<PortableHandoff | null> {
  const scope = await resolveConversationScope(db, { ...run, threadRootId: replyThreadOf(run), runId: run.id }).catch(
    () => null,
  );
  if (!scope) return null;
  const cap = handoffByteCap(options.tokenCap);
  const rows: { row: HistoryMessageRow; text: string }[] = [];
  let size = 0;
  let hasOlder = false;
  pages: for await (const page of handoffPages(db, scope, options.excludeIds)) {
    for (const row of page) {
      // Past twice the budget nothing older fits, even once some of these are left out.
      if (size > cap * 2 || rows.length === HANDOFF_MESSAGES_MAX) {
        hasOlder = true;
        break pages;
      }
      const text = renderHandoffMessage(row);
      rows.push({ row, text });
      size += Math.min(bytesOf(text), Math.floor(cap / 3));
    }
  }
  const messages = rows.map((r) => r.row);
  const runOf = firstOfRun(messages);
  const { byRun, partial } = await loadWorkItems(db, scope, [...runOf.values()]);
  const items = rows.reverse().flatMap(({ row, text }): PortableItem[] => {
    const runId = runOf.get(row.id);
    return [...((runId && byRun.get(runId)) || []), { kind: "message", id: row.id, author: row.author, text }];
  });
  return renderPortableHandoff(items, { tokenCap: options.tokenCap, hasOlder, workPartial: partial });
}

export interface ThreadHistoryEntry {
  messageId: string;
  runId?: string;
  author: "user" | "assistant";
  authorName: string;
  createdAt: string;
  text: string;
  /** The text's middle was left out: `history_read` with this `messageId` reads it whole. */
  textCut?: true;
  attachments?: { id: string; name: string }[];
  /** What the run did before this message, oldest first. */
  work?: WorkItem[];
  /** How many of its oldest work items didn't fit: `messageId` with `workSkip: nextWorkSkip` reads on. */
  workOmitted?: number;
  nextWorkSkip?: number;
}

export interface ThreadHistoryPage {
  messages: ThreadHistoryEntry[];
  /** Send as `before` for the page older than this one. */
  nextCursor: string | null;
  order: "newest-first";
  /** Some of the runs' oldest steps were past what one read looks at. */
  workPartial?: true;
}

/** What one message's text keeps when it doesn't fit a page beside its work. */
const ENTRY_TEXT_CHARS = 8_000;
const pageBytes = (page: ThreadHistoryPage) => bytesOf(JSON.stringify(page));

/**
 * A page of `entries` (newest first) within `maxBytes` once serialized. An entry that doesn't fit begins the next page;
 * one larger than a page by itself gives up the middle of a long text, then its oldest work, then more of the text, so
 * paging always moves on and each part left out has its own way to be read.
 */
export function fitThreadHistoryPage(
  entries: readonly ThreadHistoryEntry[],
  options: { more?: boolean; workPartial?: boolean; workSkip?: number; maxBytes?: number } = {},
): ThreadHistoryPage {
  const max = options.maxBytes ?? THREAD_RESULT_MAX_BYTES;
  const page: ThreadHistoryPage = {
    messages: [],
    nextCursor: null,
    order: "newest-first",
    ...(options.workPartial ? { workPartial: true as const } : {}),
  };
  for (const source of entries) {
    let entry = source;
    page.messages.push(entry);
    page.nextCursor = entry.messageId;
    if (pageBytes(page) <= max) continue;
    page.messages.pop();
    const before = page.messages.at(-1);
    if (before) {
      page.nextCursor = before.messageId;
      return page;
    }
    const set = (next: ThreadHistoryEntry) => {
      entry = next;
      page.messages = [entry];
      return pageBytes(page) <= max;
    };
    const cutTo = (limit: number) => ({ text: historyExcerpt(source.text, limit), textCut: true as const });
    let fits = source.text.length > ENTRY_TEXT_CHARS && set({ ...source, ...cutTo(ENTRY_TEXT_CHARS) });
    const work = source.work ?? [];
    for (let left = 1; left <= work.length && !fits; left++)
      fits = set({
        ...entry,
        work: work.slice(left),
        workOmitted: left,
        nextWorkSkip: (options.workSkip ?? 0) + work.length - left,
      });
    for (let limit = Math.min(source.text.length, ENTRY_TEXT_CHARS); !fits && limit > 0; ) {
      limit = Math.floor(limit * 0.8);
      fits = set({ ...entry, ...cutTo(limit) });
    }
    page.nextCursor = entries.length > 1 || options.more ? entry.messageId : null;
    return page;
  }
  if (!options.more) page.nextCursor = null;
  return page;
}

export interface ThreadHistoryRequest {
  /** A message of this conversation (or `nextCursor`): the page holds what came before it. */
  before?: string;
  /** A run of this agent here: the page holds what came before the message that started it. */
  beforeRun?: string;
  /** One message by itself, with its run's work. */
  messageId?: string;
  /** With `messageId`: how many of the run's newest work items were read already (`nextWorkSkip`). */
  workSkip?: number;
  limit?: number;
  includeWork?: boolean;
}

/**
 * One page of the calling run's conversation, newest first, whatever its session still remembers: a compaction
 * rewrites the provider's transcript, never these rows. Throws `HistoryReferenceUnavailable` for a cursor that isn't
 * in this conversation, and like `resolveConversationScope` without access to it.
 */
export async function readThreadHistoryPage(
  db: Executor,
  caller: ConversationScopeInput,
  request: ThreadHistoryRequest = {},
): Promise<ThreadHistoryPage> {
  const scope = await resolveConversationScope(db, caller);
  const limit = Math.min(THREAD_HISTORY_MAX_LIMIT, Math.max(1, request.limit ?? THREAD_HISTORY_DEFAULT_LIMIT));
  let before = request.before;
  if (request.beforeRun !== undefined) {
    const { agentRuns } = schema;
    if (!UUID.test(request.beforeRun)) throw new HistoryReferenceUnavailable();
    const [run] = await db
      .select({ triggerMessageId: agentRuns.triggerMessageId })
      .from(agentRuns)
      .where(
        and(
          eq(agentRuns.orgId, scope.orgId),
          eq(agentRuns.channelId, scope.channelId),
          eq(agentRuns.agentId, scope.agentId),
          eq(agentRuns.id, request.beforeRun),
        ),
      )
      .limit(1);
    if (!run) throw new HistoryReferenceUnavailable();
    before = run.triggerMessageId;
  }
  const { messages: found } = await readConversationHistory(db, scope, {
    limit: request.messageId === undefined ? limit + 1 : 1,
    ...(request.messageId !== undefined ? { messageId: request.messageId } : before === undefined ? {} : { before }),
  });
  const rows = found.slice(0, limit);
  const runOf = firstOfRun(rows);
  const { byRun, partial } =
    request.includeWork === false
      ? { byRun: new Map<string, WorkItem[]>(), partial: false }
      : await loadWorkItems(db, scope, [...runOf.values()]);
  const workSkip = request.messageId === undefined ? 0 : Math.max(0, request.workSkip ?? 0);
  const entries = rows.map((row): ThreadHistoryEntry => {
    const all = byRun.get(runOf.get(row.id) ?? "") ?? [];
    const work = all.slice(0, Math.max(0, all.length - workSkip));
    const masked = scrubSignIns(redactCredentials(row.body), "••••").text;
    return {
      messageId: row.id,
      ...(row.agentRunId ? { runId: row.agentRunId } : {}),
      author: row.author,
      authorName: clean(row.authorName),
      createdAt: row.createdAt.toISOString(),
      text: row.meta?.readOutside === true ? neutralizeUntrusted(masked) : masked,
      ...(row.attachments.length
        ? { attachments: row.attachments.map((a) => ({ id: a.id, name: clean(a.name) })) }
        : {}),
      ...(work.length ? { work } : {}),
    };
  });
  const page = fitThreadHistoryPage(entries, { more: found.length > limit, workPartial: partial, workSkip });
  // Nothing deleted, edited or closed off while this page was being built leaves with it.
  await verifyEntriesUnchanged(db, scope, rows.slice(0, page.messages.length));
  return page;
}
