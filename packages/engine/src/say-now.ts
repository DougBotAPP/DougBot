import type { PubSub } from "@dougbot/adapters";
import {
  and,
  type Database,
  desc,
  type Executor,
  eq,
  gt,
  gte,
  isNotNull,
  isNull,
  notInArray,
  schema,
  sql,
} from "@dougbot/db";
import { transcriptKeys } from "./authority";
import { publishMessageCreated } from "./events";
import { cutText } from "./format";
import { insertMessage, markMessageResources, messageView } from "./messages";
import { runReadOutside } from "./outside";
import { endsWithSentinel, stripSentinel } from "./reply-policy";
import { personAmong } from "./run-inbox";
import { type AgentRun, isTerminal, replyThreadOf } from "./runs";
import { runStretchOf } from "./stretch";
import { maskCredentials, scrubSignIns } from "./tool-detail";
import type { ToolContext, ToolDefinition, ToolOutput, ToolSource } from "./tools/types";
import { openTurnThreadAfterWork, TURN_THREAD_AFTER_MS } from "./turn-thread";
import { withWikiLinks } from "./wiki-links";
import { sayNowConversation } from "./works";

const { agentRuns, messages } = schema;

/**
 * Before work that takes a while, the agent tells the person in one short line what it will do, at once, in the
 * conversation it answers (ADR 0207). The only words of a run that reach the chat before its reply.
 */
export const SAY_NOW_TOOL = "say_now";

/** The line is short: one sentence or two, never a report. */
export const SAY_NOW_MAX = 200;

/** An answer to what a person wrote mid-work: longer than a heads-up, still not a report (longer waits for the reply). */
export const SAY_ANSWER_MAX = 600;

/** A call of `say_now`, by its name as a computer brain's bridge or the gateway records it. */
export const isSayNow = (name: string) => name === SAY_NOW_TOOL || name.endsWith(`__${SAY_NOW_TOOL}`);

/** What a run told them on the way (`Transcript.saidNow`): the line, its message, and its assistant turn (model loop). */
export interface SaidNow {
  text: string;
  messageId: string;
  /** The transcript's assistant message that called it: what the model wrote up to it was said, never the reply. */
  at?: number;
  /** Posted in a channel's main timeline: a second message of the run goes under it (`Transcript.turnLine`). */
  main?: true;
}

type SayNowRun = Pick<
  AgentRun,
  | "id"
  | "orgId"
  | "agentId"
  | "channelId"
  | "threadRootId"
  | "triggerMessageId"
  | "background"
  | "workId"
  | "status"
  | "transcript"
> & { replyInThread?: boolean };

/**
 * Where the line may go: a person's run, in a conversation people read as it goes (a channel or a DM, or a task's own
 * conversation, which everyone who sees the task follows; not an agents' DM, a mission's thread, background work or a
 * routine's run). Elsewhere the tool refuses with the reason, and the prompt doesn't speak of it.
 */
export async function sayNowApplies(db: Executor, run: SayNowRun) {
  if (run.background || run.workId) return false;
  return sayNowConversation(db, run);
}

/** The words people read, as the line goes out: one line, no secret, no mention, cut to `max`. */
export function sayNowText(raw: unknown, max = SAY_NOW_MAX): string {
  const line = maskCredentials(typeof raw === "string" ? raw : "")
    .replace(/\s+/g, " ")
    // An @ before a name would mention someone (accented names too): the line wakes nobody.
    .replace(/(^|[^\p{L}\p{N}_@.])@(?=[\p{L}\p{N}])/gu, "$1")
    .trim();
  return line.length > max ? `${cutText(line, max - 1).trimEnd()}…` : line;
}

/** What a line for a person never holds: code-ish names (a tool, a function), a file path on a computer, backticks. */
const NOT_FOR_PEOPLE =
  /`|\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b|(?:^|\s)(?:~\/|\/(?:Users|home|tmp|var|etc|opt)\/|[A-Za-z]:\\)/;

const REFUSED = {
  nobody:
    "Nobody reads this conversation as it goes (an agents' conversation or a mission's thread): just do the work and answer.",
  work: "This is background work: tell them with post_update.",
  ended: "This run already ended.",
  wroteAgain:
    "They wrote again before your line went out (you read it next): skip the line, read what they said and answer all of it in your final message.",
  words:
    "Not posted: write one short line for a person, in their language, saying what you'll do. No tool or function names, no file paths, no code.",
  empty: "Not posted: the line is empty.",
} as const;

/** Why a line on the way goes out: the work's opening, or the answer to a message read mid-work. */
type LineKind = "opening" | "answer";

export type OnTheWay =
  | { kind: "posted"; said: SaidNow; line: LineKind }
  | { kind: "already"; body: string }
  | { kind: "ended" | "wroteAgain" | "nobody" | "work" | "words" | "empty" };

type MidWorkRun = Pick<
  AgentRun,
  | "orgId"
  | "channelId"
  | "threadRootId"
  | "replyInThread"
  | "triggerMessageId"
  | "pendingMessageIds"
  | "afterMessageIds"
  | "createdAt"
>;

/**
 * The newest message of a person this run read mid-work and hasn't answered on the way; null when nothing is owed.
 * Measured from the message last answered (`lastAnswers`, already read in the same pass as the latest line), never
 * from the last line: one sent just before the opening went out is read after it. Message ids are in time order
 * (UUIDv7).
 */
async function readMidWork(tx: Executor, run: MidWorkRun, lastAnswers: string | null) {
  const waiting = [run.triggerMessageId, ...run.pendingMessageIds, ...run.afterMessageIds];
  const thread = replyThreadOf(run);
  const [message] = await tx
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.orgId, run.orgId),
        eq(messages.channelId, run.channelId),
        thread ? eq(messages.threadId, thread) : isNull(messages.threadId),
        isNotNull(messages.authorUserId),
        isNull(messages.deletedAt),
        gte(messages.createdAt, run.createdAt),
        gt(messages.id, lastAnswers ?? run.triggerMessageId),
        notInArray(messages.id, waiting),
      ),
    )
    .orderBy(desc(messages.createdAt))
    .limit(1);
  return message?.id ?? null;
}

/**
 * Posts what a run says before its reply (docs/adr/doug-0256-agent-rhythm.md): its opening once, and one answer for
 * each time a person writes while it works. `raw` is the agent's own words, from `say_now` or from what it wrote right
 * before a call. Decided under the run's lock, so the tool and the text can never both post the same moment.
 */
export async function sayOnTheWay(
  deps: { db: Database; pubsub?: PubSub },
  run: SayNowRun,
  raw: unknown,
  options: { only?: LineKind } = {},
): Promise<OnTheWay> {
  const opening = sayNowText(raw);
  if (!opening) return { kind: "empty" };
  // A sign-in or a key is never a line for people (ADR 0137 §4), even masked.
  const signIn = typeof raw === "string" && scrubSignIns(raw, "").found > 0;
  // Check before joining lines or clipping the opening. A mid-work answer can carry 600 units.
  if (signIn || (typeof raw === "string" && stripSentinel(raw) !== raw.trim()) || endsWithSentinel(opening))
    return { kind: "words" };
  if (run.background) return { kind: "nobody" };
  if (run.workId) return { kind: "work" };
  if (!(await sayNowApplies(deps.db, run))) return { kind: "nobody" };
  const outcome = await deps.db.transaction(async (tx) => {
    // Under the run's lock: two calls at once post one line. Project only the scalar fields and transcript keys used
    // here so a multi-MB TOASTed transcript is not shipped across the wire on every line.
    const [locked] = await tx
      .select({
        id: agentRuns.id,
        orgId: agentRuns.orgId,
        agentId: agentRuns.agentId,
        channelId: agentRuns.channelId,
        threadRootId: agentRuns.threadRootId,
        replyInThread: agentRuns.replyInThread,
        triggerMessageId: agentRuns.triggerMessageId,
        hop: agentRuns.hop,
        stretchId: agentRuns.stretchId,
        status: agentRuns.status,
        background: agentRuns.background,
        pendingMessageIds: agentRuns.pendingMessageIds,
        afterMessageIds: agentRuns.afterMessageIds,
        createdAt: agentRuns.createdAt,
        transcript: sql<Record<
          string,
          unknown
        > | null>`case when ${agentRuns.status} in ('done', 'failed', 'canceled') then null else ${transcriptKeys("steeredBy", "steeredRelayed", "harnessTried", "answerOwed")} end`,
      })
      .from(agentRuns)
      .where(eq(agentRuns.id, run.id))
      .for("update");
    if (!locked || isTerminal(locked.status)) return { kind: "ended" } as const;
    // One scan over this run's sayNow messages reads both the newest body and the newest answered person message id.
    const [said] = await tx
      .select({
        body: sql<
          string | null
        >`(array_agg(${messages.body} order by ${messages.createdAt} desc, ${messages.id} desc))[1]`,
        answers: sql<
          string | null
        >`(array_agg(${messages.meta}->'sayNow'->>'answers' order by ${messages.createdAt} desc, ${messages.id} desc) filter (where ${messages.meta}->'sayNow' ? 'answers'))[1]`,
      })
      .from(messages)
      .where(
        and(
          eq(messages.orgId, locked.orgId),
          eq(messages.channelId, locked.channelId),
          eq(messages.authorAgentId, locked.agentId),
          gte(messages.createdAt, locked.createdAt),
          sql`${messages.meta}->'sayNow'->>'runId' = ${locked.id}`,
        ),
      );
    const before = said?.body != null ? { text: said.body } : undefined;
    const answers = await readMidWork(tx, locked, said?.answers ?? null);
    const line: LineKind = answers ? "answer" : "opening";
    if (before && !answers) return { kind: "already", body: before.text } as const;
    if (options.only && options.only !== line) return { kind: "wroteAgain" } as const;
    // A person wrote since the run last read: an opening would answer a conversation that has moved on.
    if (line === "opening" && (await personAmong(tx, locked.orgId, locked.pendingMessageIds)))
      return { kind: "wroteAgain" } as const;
    const text = line === "answer" ? sayNowText(raw, SAY_ANSWER_MAX) : opening;
    if (line === "opening" && NOT_FOR_PEOPLE.test(text)) return { kind: "words" } as const;
    const message = await insertMessage(tx, {
      orgId: locked.orgId,
      channelId: locked.channelId,
      threadId: replyThreadOf(locked),
      author: {
        type: "agent",
        agentId: locked.agentId,
        runId: null,
        hop: locked.hop,
        stretchId: runStretchOf(locked),
      },
      body: text,
      // A run that read outside content passes the mark on (ADR 0117): the next agent reads the line as relayed.
      meta: {
        sayNow: { runId: locked.id, ...(answers ? { answers } : {}) },
        ...((await runReadOutside(tx, locked)) ? { readOutside: true } : {}),
      },
    });
    // It promised something: the run can't end quiet now (`pass`, the quiet end read this on the row). Skip the
    // TOAST rewrite when `answerOwed` is already set (e.g. repeat mid-work answers).
    if (locked.transcript?.answerOwed !== true) {
      await tx
        .update(agentRuns)
        .set({ transcript: sql`coalesce(${agentRuns.transcript}, '{}'::jsonb) || '{"answerOwed":true}'::jsonb` })
        .where(eq(agentRuns.id, locked.id));
    }
    return { kind: "posted", message, text, line } as const;
  });
  if (outcome.kind !== "posted") return outcome;
  markMessageResources(outcome.message);
  const [view] = await withWikiLinks(deps.db, run.orgId, [messageView(outcome.message)]);
  if (view && deps.pubsub) await publishMessageCreated(deps.pubsub, view);
  const main = outcome.message.threadId === null;
  // Said in a channel's main timeline: work that goes on past a while goes on in this line's thread (ADR 0261).
  // ponytail: an in-process timer, lost if this server stops; the run's second message still opens the thread.
  if (main && outcome.line === "opening")
    setTimeout(
      () => void openTurnThreadAfterWork(deps.db, deps.pubsub, run.id, outcome.message.id).catch(() => false),
      TURN_THREAD_AFTER_MS,
    ).unref?.();
  return {
    kind: "posted",
    line: outcome.line,
    said: { text: outcome.text, messageId: outcome.message.id, ...(main ? { main: true } : {}) },
  };
}

const refused = (content: string, isError = true): ToolOutput => ({ content, isError });

/** The run the call comes from, as it is now (never a mission's task: those report to their mission). */
async function runOf(ctx: ToolContext): Promise<SayNowRun | null> {
  if (!ctx.runId || ctx.background || ctx.bridge?.taskId) return null;
  const [run] = await ctx.db
    .select({
      id: agentRuns.id,
      orgId: agentRuns.orgId,
      agentId: agentRuns.agentId,
      channelId: agentRuns.channelId,
      threadRootId: agentRuns.threadRootId,
      replyInThread: agentRuns.replyInThread,
      triggerMessageId: agentRuns.triggerMessageId,
      background: agentRuns.background,
      workId: agentRuns.workId,
      status: agentRuns.status,
      transcript: transcriptKeys("steeredBy", "steeredRelayed"),
    })
    .from(agentRuns)
    .where(and(eq(agentRuns.id, ctx.runId), eq(agentRuns.orgId, ctx.orgId), eq(agentRuns.agentId, ctx.agentId)));
  return run ?? null;
}

type LinesRun = Pick<AgentRun, "id" | "orgId" | "channelId" | "agentId" | "createdAt">;

/**
 * The lines this run posted on the way (`meta.sayNow.runId`), oldest first: the conversation's record, for the paths
 * that post what a run wrote before its transcript took in a computer turn's lines (a stop, a cut turn, a restart).
 */
export async function linesSaid(db: Executor, run: LinesRun, limit = 5, newest = false): Promise<{ text: string }[]> {
  const rows = await db
    .select({ body: messages.body })
    .from(messages)
    .where(
      and(
        eq(messages.orgId, run.orgId),
        eq(messages.channelId, run.channelId),
        // Bounded to the run's agent and time: the monthly partitions before the run aren't read.
        eq(messages.authorAgentId, run.agentId),
        gte(messages.createdAt, run.createdAt),
        sql`${messages.meta}->'sayNow'->>'runId' = ${run.id}`,
      ),
    )
    .orderBy(newest ? desc(messages.createdAt) : messages.createdAt)
    .limit(limit);
  return rows.map((r) => ({ text: r.body }));
}

/**
 * `say_now` (ADR 0207): one short line to the person, posted at once in the conversation the run answers, before work
 * that takes a while ("Bora! Vou abrir o navegador e já te mando."). Listed in every run with an id but background ones
 * (the run policy keeps it from a routine's, `HERE`), so the tool list stays the same from run to run; where it doesn't
 * apply it refuses with the reason. Once per run, and once more for each message a person sends while it works
 * (docs/adr/doug-0256-agent-rhythm.md): any other call answers what was said. The line is the agent's own
 * message with no run of its own (`runId` null, `meta.sayNow`), like the fast reply's: it is never the reply, the run
 * still owes its answer (`answerOwed`), it notifies nobody, routes to nobody, and the working row stays up.
 */
export function createSayNowToolSource(deps: { pubsub?: PubSub }): ToolSource {
  const tool: ToolDefinition = {
    name: SAY_NOW_TOOL,
    description:
      "One brief line in the requester's language, posted at once: a heads-up with the first tool call before slow work, or the answer to what they asked while you work. A heads-up omits steps, plans, timing, results and questions. Never for a quick answer, nor with work_in_background, nor to repeat a sentence you already wrote before a call.",
    scope: "",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string", minLength: 1, maxLength: SAY_ANSWER_MAX } },
      required: ["text"],
      additionalProperties: false,
    },
    describe: () => ({ title: "Tell them what's next" }),
    async execute(input, ctx) {
      const run = await runOf(ctx);
      if (!run) return refused(REFUSED.nobody);
      const outcome = await sayOnTheWay(
        { db: ctx.db as Database, pubsub: deps.pubsub },
        run,
        (input as { text?: unknown }).text,
      );
      if (outcome.kind === "wroteAgain") return refused(REFUSED.wroteAgain, false);
      if (outcome.kind === "already")
        return {
          content: `Already told them: "${outcome.body}". Do the work now; your final message brings the result.`,
        };
      if (outcome.kind !== "posted") return refused(REFUSED[outcome.kind]);
      return {
        content: "Posted. Do the work now; your final message brings the result, without repeating this line.",
        data: { saidNow: outcome.said },
      };
    },
  };
  return {
    name: "say-now",
    async tools(ctx) {
      // The same list in every run but a background one: where it doesn't apply, it says why.
      return ctx.runId && !ctx.background ? [tool] : [];
    },
  };
}

/** A sentence's words as they compare: lower case, no accents, no punctuation or emoji. */
const wordsOf = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/**
 * A reply without what it already told them on the way (`say_now`): models often write the line again as the first
 * words of the turn that called it, or open their final message with it. The leading sentences go when together they
 * repeat a line already said, word for word in its order (ignoring case, accents, punctuation and emoji), and are three
 * words or more or the whole line: "Passaram." after "I'll tell you if they passed" is an answer, not a repeat. Only
 * finished sentences (a heading that runs into a list stays), and never the whole reply unless it is a whole line.
 */
export function withoutSaidNow(text: string, said: readonly Pick<SaidNow, "text">[] | undefined): string {
  if (!said?.length || !text.trim()) return text;
  const lines = said.map((s) => wordsOf(s.text)).filter(Boolean);
  if (lines.length === 0) return text;
  const start = text.trimStart();
  let rest = start;
  let words = "";
  let cut: string | null = null;
  for (;;) {
    const match = /^([^\n.!?…]*)([.!?…]+|\n)(\s*)/u.exec(rest);
    if (!match) break;
    // A heading that runs into a list ("Os voos mais baratos:") leads the answer: it never repeats the line.
    if (match[2] === "\n" && /:\s*$/.test(match[1] ?? "")) break;
    const sentence = wordsOf(match[1] ?? "");
    rest = rest.slice(match[0].length);
    // Punctuation or emoji alone joins the sentences around it.
    if (!sentence) continue;
    words = words ? `${words} ${sentence}` : sentence;
    if (!lines.some((line) => ` ${line} `.includes(` ${words} `))) break;
    const whole = lines.includes(words);
    if (words.split(" ").length >= 3 || whole) cut = rest.trim() || whole ? rest : cut;
  }
  return cut === null ? text : cut.trimStart();
}
