import type { PubSub } from "@dougbot/adapters";
import { and, type Database, desc, type Executor, eq, gte, isNull, lte, type SQL, schema, sql } from "@dougbot/db";
import { runAuthorityById } from "./authority";
import { preparedFor } from "./cache";
import { type ChannelLeaver, readableChannelIds, readableChannelsQuery, requireChannelAccess } from "./channels";
import { findMember, plainName } from "./chat-tools";
import { consultedFor, NO_PERSON_READS } from "./consultations";
import { isAgentOnlyDm } from "./dms";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "./errors";
import { publishChannelEvent } from "./events";
import { hasQuestionMark } from "./format";
import { groupBy } from "./groups";
import type { ResourcefulDeps } from "./hand-off";
import { leftChannel } from "./notification-access";
import { notifyQuestion, resolveQuestionNotifications } from "./notification-producers";
import { publishRemoved } from "./notifications";
import { enqueueMany } from "./outbox";
import type { ToolDefinition, ToolSource } from "./tools/types";
import { uuidFromText } from "./uuid";
import { holdForVaultContact } from "./vault/contact-ask";
import type { VaultDeps } from "./vault/service";

const { agentQuestions, channelMembers, messages, notifications, organizationMembers, users } = schema;

export type AgentQuestionRow = typeof agentQuestions.$inferSelect;

/** How long a question waits for an answer before the run goes on without one. */
export const QUESTION_TTL_MS = 24 * 3600_000;
export const ASK_USER_TOOL = "ask_user";
/** A question card holds one short question: never a whole reply, and never one cut to fit. */
export const QUESTION_MAX_CHARS = 300;
export const questionTooLong = (length: number) =>
  `Not asked: this question is ${length} characters, and a card holds one short question (at most ${QUESTION_MAX_CHARS}). Write what you found and your plan in your text first (it is posted above the card), then call ask_user again with one short question, with choices when they fit (e.g. "Can I start filling in the form?" with Yes and Not yet, in the people's language).`;
/** What the run reads when its card would ask nothing: no question mark (`hasQuestionMark`) and no choices. */
export const NOT_A_QUESTION =
  "Not asked: this asks nothing, with no question mark and no choices to pick from. Put it in your reply, or end your turn if your reply already says it: nobody waits on a note. If you need an answer to go on, call ask_user again with one direct question.";

/** The shape the app renders (`meta.question`, `question.asked` / `question.answered`). */
export interface AgentQuestion {
  id: string;
  agentId: string;
  channelId: string;
  threadId: string | null;
  messageId: string | null;
  /** The run that asked: the app's receipt finds the message it answers (a channel question has no thread). */
  runId: string;
  text: string;
  choices: string[] | null;
  /** The one person it is for: only they answer it. Null: anyone in the conversation. */
  requestedForUserId: string | null;
  status: "open" | "answered";
  answer: string | null;
  answeredByUserId: string | null;
  /** When a person answered or skipped it. */
  answeredAt: string | null;
  /** The agent took it back (`withdraw_request`): it no longer needs an answer. Kept on the card by later syncs. */
  withdrawn?: true;
  /** A person skipped it (`answeredByUserId`): the agent went on without an answer. */
  dismissed?: true;
}

export function questionView(q: AgentQuestionRow): AgentQuestion {
  return {
    id: q.id,
    agentId: q.agentId,
    channelId: q.channelId,
    threadId: q.threadId,
    messageId: q.messageId,
    runId: q.runId,
    text: q.text,
    choices: q.choices && q.choices.length > 0 ? q.choices : null,
    requestedForUserId: q.requestedForUserId,
    // An expired question is closed for the app; it shows as answered without an answer.
    status: q.status === "open" ? "open" : "answered",
    answer: q.answer,
    answeredByUserId: q.answeredByUserId,
    answeredAt: q.answeredAt?.toISOString() ?? null,
    ...(q.status === "dismissed" ? { dismissed: true as const } : {}),
  };
}

/**
 * A question card's meta: the question as the app renders it, and the agent's required reason
 * (`why`, ADR 0053), which the gateway took out of the call. `syncQuestionMessage` only rewrites
 * `meta.question`, so the reason stays on the card.
 */
export const questionCardMeta = (q: AgentQuestionRow, why: string) => ({
  questionId: q.id,
  question: questionView(q),
  ...(why ? { why } : {}),
});

/**
 * The built-in `ask_user` tool: no scope needed (every agent may ask). It
 * doesn't run anything; the Tool Gateway hands the question (and its `why`)
 * to the executor, which posts it in the thread and suspends the run
 * (`waiting_input`). A consulted agent asks from the agents' DM, which no
 * person reads: its card goes where the person behind it asked (ADR 0034).
 * Text that asks nothing (no question mark, no choices) is refused with no judgment (`NOT_A_QUESTION`). With a
 * judge, a question for something the run could find, a secret asked in the chat, or one that asks for nothing the
 * run needs, is held first (`holdAsk`, ADR 0109 addendum).
 */
export function createAskUserToolSource(deps: ResourcefulDeps & { vault?: VaultDeps } = {}): ToolSource {
  const tool: ToolDefinition = {
    name: ASK_USER_TOOL,
    description:
      "Pause for one decision or step only they can take, or if still ambiguous after you looked with your tools. Never to approve an action whose own card asks: call it. Status and offers go in chat. Recommend a fix and act. Don't ask before what you can just do and undo (issues, memories, routines, draft forms). Question ≤300 characters, extra context in chat first, 2–4 short choices if useful. The card shows the question, its choices and your `why`: never write any of them in your text too. End your turn.",
    scope: "",
    inputSchema: {
      type: "object",
      properties: {
        // No maxLength: a longer question gets `questionTooLong`, which says what to do instead.
        question: { type: "string", minLength: 1 },
        choices: { type: "array", items: { type: "string", minLength: 1, maxLength: 200 }, minItems: 2, maxItems: 4 },
        person: {
          type: "string",
          maxLength: 200,
          description: "Name or @handle. Omit to let anyone here answer.",
        },
      },
      required: ["question"],
      additionalProperties: false,
    },
    async execute(input, ctx) {
      const [channel] = await ctx.db
        .select({ kind: schema.channels.kind, dmKey: schema.channels.dmKey })
        .from(schema.channels)
        .where(and(eq(schema.channels.id, ctx.channelId), eq(schema.channels.orgId, ctx.orgId)));
      // In an agents' DM only a run answering a question or note for a person it answers may ask (`consultedFor`).
      if (channel && isAgentOnlyDm(channel) && !(await consultedFor(ctx))) {
        return { content: NO_PERSON_READS, isError: true };
      }
      const named = typeof input.person === "string" ? input.person.trim() : "";
      const matches = named ? await findMember(ctx, named) : [];
      if (named && matches.length !== 1) {
        return {
          content:
            matches.length === 0
              ? `No one called "${named}" in this organization.`
              : `Several people match: ${matches.map((m) => m.name).join(", ")}. Say which one.`,
          isError: true,
        };
      }
      const requestedForUserId = matches[0]?.userId ?? null;
      // A consulted or background run's card goes elsewhere: `postPauseCards` checks that place.
      if (
        requestedForUserId &&
        !ctx.background &&
        !(channel && isAgentOnlyDm(channel)) &&
        !(await readableChannelIds(ctx.db, ctx.orgId, requestedForUserId, [ctx.channelId])).size
      ) {
        return { content: `${named} isn't in this conversation, so they wouldn't see the question.`, isError: true };
      }
      const text = typeof input.question === "string" ? input.question.trim() : "";
      if (text.length > QUESTION_MAX_CHARS) return { content: questionTooLong(text.length), isError: true };
      const choices = Array.isArray(input.choices)
        ? [...new Set((input.choices as unknown[]).map((c) => String(c).trim()).filter(Boolean))]
        : [];
      if (!hasQuestionMark(text) && choices.length < 2) return { content: NOT_A_QUESTION, isError: true };
      // An open question for contact details the Vault may hold: look there first, once (ADR 0144 §12).
      const hint = choices.length < 2 ? await holdForVaultContact(deps.vault, ctx, ASK_USER_TOOL, text) : null;
      if (hint) return { content: hint, data: { held: true } };
      // Loaded here: the check pulls in the controller, which imports most of the engine.
      const held = await (await import("./hand-off")).holdAsk(deps, ctx, text);
      if (held) return { content: held, data: { held: true } };
      return {
        content: "",
        waitForAnswer: { text, choices: choices.length >= 2 ? choices.slice(0, 4) : null, requestedForUserId },
      };
    },
  };
  return { name: "questions", tools: async () => [tool] };
}

/** The people of a conversation a question's text names: by @handle, full name or first name, as whole words. */
async function peopleNamedIn(db: Executor, orgId: string, channelId: string, text: string) {
  const people = await db
    .select({ userId: channelMembers.userId, name: users.name, handle: organizationMembers.handle })
    .from(channelMembers)
    .innerJoin(users, eq(users.id, channelMembers.userId))
    .innerJoin(
      organizationMembers,
      and(eq(organizationMembers.userId, channelMembers.userId), eq(organizationMembers.orgId, orgId)),
    )
    .where(eq(channelMembers.channelId, channelId));
  const spaced = (v: string) =>
    ` ${plainName(v)
      .replace(/[^\p{L}\p{N}_]+/gu, " ")
      .trim()} `;
  const words = spaced(text);
  return people.filter(({ name, handle }) =>
    [name, name.split(/\s+/)[0] ?? "", handle ?? ""].some((n) => words.includes(spaced(n))),
  );
}

/**
 * Who a question that didn't say is for: the person behind the run, or the last to write here since it started
 * (who it is replying to), when its text names them and nobody else here. A name alone proves nothing ("Ana disse
 * que sim, confirmam?" asks the room), so anyone else it names stays a question for the room.
 */
export async function impliedAddressee(
  db: Executor,
  run: { id: string; orgId: string; createdAt: Date },
  place: { channelId: string; threadId: string | null },
  text: string,
): Promise<string | null> {
  const [{ personId }, [last]] = await Promise.all([
    runAuthorityById(db, run.orgId, run.id),
    db
      .select({ userId: messages.authorUserId })
      .from(messages)
      .where(
        and(
          eq(messages.orgId, run.orgId),
          eq(messages.channelId, place.channelId),
          place.threadId ? eq(messages.threadId, place.threadId) : isNull(messages.threadId),
          eq(messages.authorType, "person"),
          gte(messages.createdAt, run.createdAt),
          isNull(messages.deletedAt),
        ),
      )
      .orderBy(desc(messages.createdAt))
      .limit(1),
  ]);
  const named = await peopleNamedIn(db, run.orgId, place.channelId, text);
  const [one] = named;
  return named.length === 1 && one && (one.userId === personId || one.userId === last?.userId) ? one.userId : null;
}

/** What the model hears back once the question is closed. */
export function questionResult(q: AgentQuestionRow | undefined): { content: string; isError?: boolean } {
  if (q?.status === "answered" && q.answer !== null) return { content: `The person answered: ${q.answer}` };
  if (q?.status === "canceled") return { content: "You withdrew this question: nobody will answer it." };
  if (q?.status === "dismissed")
    return {
      content:
        "The person skipped this question: go on without an answer, with your best judgement if it is safe, or say what you still need.",
    };
  return {
    content:
      "No one answered within 24 hours. Go on with your best judgement if it is safe, or say what you still need.",
  };
}

/** Keep the agent's reason and any earlier withdrawal marker when synchronizing a card. */
function patchCards(db: Executor, view: SQL) {
  return db.update(messages).set({
    meta: sql`jsonb_set(${messages.meta}, '{question}', coalesce(${messages.meta}->'question', '{}'::jsonb) || ${view})`,
  });
}

export async function syncQuestionMessage(db: Executor, q: AgentQuestionRow, view: AgentQuestion = questionView(q)) {
  if (q.messageId)
    await patchCards(db, sql`${JSON.stringify(view)}::jsonb`).where(
      and(eq(messages.id, q.messageId), eq(messages.orgId, q.orgId)),
    );
}

export async function syncQuestionMessages(db: Executor, rows: AgentQuestionRow[], view = questionView) {
  const [only] = rows;
  if (only && rows.length === 1) return syncQuestionMessage(db, only, view(only));
  const cards = rows.filter((q) => q.messageId).map((q) => ({ org: q.orgId, card: q.messageId, view: view(q) }));
  if (!cards.length) return;
  await patchCards(db, sql`patch.view`)
    .from(sql`jsonb_to_recordset(${JSON.stringify(cards)}::jsonb) patch(org uuid, card uuid, view jsonb)`)
    .where(sql`${messages.orgId}=patch.org and ${messages.id}=patch.card`);
}

type QuestionDeps = { db: Database; pubsub?: PubSub };
type Change =
  | { status: "answered" | "dismissed"; answer?: string; answeredByUserId: string; answeredAt: Date }
  | { status: "expired" | "canceled" }
  | { requestedForUserId: null };

/** Change only still-open rows. The card and any resume job commit with the question. */
async function changeQuestions(deps: QuestionDeps, change: Change, scope: SQL, ...conditions: (SQL | undefined)[]) {
  // Here "canceled" means the agent withdrew its own question. Stopping a run uses cancelRun instead.
  const view = "status" in change && change.status === "canceled" ? withdrawnView : questionView;
  const rows = await deps.db.transaction(async (tx) => {
    const changed = await tx
      .update(agentQuestions)
      .set(change)
      .where(and(eq(agentQuestions.status, "open"), scope, ...conditions))
      .returning();
    await syncQuestionMessages(tx, changed, view);
    if ("status" in change) await enqueueMany(tx, changed.map(resumeJob));
    return changed;
  });
  if ("status" in change && change.status === "expired") {
    for (const row of rows) await publishQuestion(deps.pubsub, row, "question.answered");
    await resolveStaleQuestionNotifications(deps).catch(() => {});
  } else await publishQuestionChanges(deps, rows, view);
  return rows;
}

const withdrawnView = (q: AgentQuestionRow) => ({ ...questionView(q), withdrawn: true as const });

const resumeJob = (q: AgentQuestionRow) => ({
  orgId: q.orgId,
  kind: "agent_run.execute",
  payload: { runId: q.runId },
  dedupeKey: `agent_run.execute:${q.runId}:question:${q.id}`,
  maxAttempts: 4,
});

export async function publishQuestion(
  pubsub: PubSub | undefined,
  q: AgentQuestionRow,
  type: "question.asked" | "question.answered",
  view: AgentQuestion = questionView(q),
) {
  await publishChannelEvent(pubsub, { type, channelId: q.channelId, threadId: q.threadId, question: view });
}

/**
 * A person answers a question from the card (`choice`) or with text; both
 * can come together. Anyone who can read the channel may answer, unless it is for
 * one person. The run resumes with the answer as the tool result.
 */
export function answerQuestion(
  deps: QuestionDeps,
  actorId: string,
  orgId: string,
  questionId: string,
  input: { choice?: string; text?: string },
): Promise<AgentQuestion> {
  return closeByPerson(deps, actorId, orgId, questionId, input);
}

/** A skip has the same addressee and deadline as a written answer. */
export function dismissQuestion(deps: QuestionDeps, actorId: string, orgId: string, questionId: string) {
  return closeByPerson(deps, actorId, orgId, questionId);
}

async function closeByPerson(
  deps: QuestionDeps,
  actorId: string,
  orgId: string,
  questionId: string,
  input?: { choice?: string; text?: string },
) {
  const current = await getQuestion(deps.db, actorId, orgId, questionId);
  if (current.requestedForUserId && current.requestedForUserId !== actorId)
    throw new ForbiddenError("This question is for someone else");
  const choice = input?.choice?.trim() || null;
  const text = input?.text?.trim() || null;
  if (input && !choice && !text) throw new ValidationError("Send a choice or a text answer");
  if (choice && !(current.choices ?? []).includes(choice)) throw new ValidationError("That is not one of the choices");
  const answer = choice && text ? `${choice} (${text})` : (choice ?? text ?? "");
  const [closed] = await changeQuestions(
    deps,
    {
      status: input ? "answered" : "dismissed",
      answer: input ? answer : undefined,
      answeredByUserId: actorId,
      answeredAt: new Date(),
    },
    eq(agentQuestions.id, current.id),
    eq(agentQuestions.orgId, orgId),
    sql`${agentQuestions.expiresAt} > now()`,
  );
  if (!closed) throw new ConflictError("This question was already answered or expired");
  return questionView(closed);
}

/** Clear old recipients before notifying any new ones when a question goes back to the room. */
export async function publishQuestionChanges(deps: QuestionDeps, rows: AgentQuestionRow[], view = questionView) {
  for (const row of rows)
    await publishQuestion(deps.pubsub, row, row.status === "open" ? "question.asked" : "question.answered", view(row));
  for (const [orgId, group] of groupBy(rows, (q) => q.orgId)) {
    const ids = group.map((q) => q.id);
    await resolveQuestionNotifications(deps, orgId, ids).catch(() => {});
  }
  for (const row of rows)
    if (row.status === "open") await notifyQuestion(deps, row, { released: true }).catch(() => {});
}

/**
 * After a person's message that answered a question in the same statement
 * (see `insertMessageWithRuns`): sync the card and tell the channel.
 */
export async function afterReplyAnswered(deps: QuestionDeps, orgId: string, questionId: string) {
  const [row] = await deps.db
    .select()
    .from(agentQuestions)
    .where(and(eq(agentQuestions.id, questionId), eq(agentQuestions.orgId, orgId)));
  if (row?.status !== "answered") return;
  await syncQuestionMessage(deps.db, row);
  await publishQuestionChanges(deps, [row]);
}

/** Withdrawing a question wakes its run. Canceling the run itself does not. */
export async function withdrawQuestion(deps: QuestionDeps, agentId: string, questionId: string) {
  const [q] = await changeQuestions(
    deps,
    { status: "canceled" },
    eq(agentQuestions.id, questionId),
    eq(agentQuestions.agentId, agentId),
  );
  return q ?? null;
}

/**
 * The person open questions wait on left (`channelId`, or the whole workspace): each goes back to the room, or
 * nobody could answer it until it expires.
 */
export function releaseQuestionsOf(
  deps: QuestionDeps,
  orgId: string,
  target: string | readonly ChannelLeaver[],
  channelId?: string,
) {
  return typeof target === "string"
    ? releaseQuestions(
        deps,
        orgId,
        eq(agentQuestions.requestedForUserId, target),
        channelId ? eq(agentQuestions.channelId, channelId) : undefined,
      )
    : releaseQuestions(deps, orgId, leftChannel(target, "questions"));
}

async function releaseQuestions(deps: QuestionDeps, orgId: string, ...conditions: (SQL | undefined)[]) {
  await changeQuestions(deps, { requestedForUserId: null }, eq(agentQuestions.orgId, orgId), ...conditions);
}

/** A demoted administrator may still belong to some rooms. Check access in the release itself. */
export function releaseQuestionsOutOfReach(deps: QuestionDeps, orgId: string, userId: string) {
  const readable = readableChannelsQuery(deps.db, orgId, userId, eq(schema.channels.id, agentQuestions.channelId));
  return releaseQuestions(deps, orgId, eq(agentQuestions.requestedForUserId, userId), sql`not exists (${readable})`);
}

/** The minute sweep covers both this batch and previous closes interrupted before notification. */
export async function expireQuestions(deps: QuestionDeps, now = new Date()) {
  const expired = await changeQuestions(deps, { status: "expired" }, lte(agentQuestions.expiresAt, now));
  return expired.length;
}

// Start at the partial inbox index and probe question IDs, including on an idle tick.
// A matching UUID suffix alone does not identify a question notification.
const staleQuestions = preparedFor((db) =>
  db
    .update(notifications)
    .set({ doneAt: sql`statement_timestamp()` })
    .from(agentQuestions)
    .where(
      and(
        sql`${notifications.kind} = 'agent_question' and ${notifications.doneAt} is null`,
        sql`${agentQuestions.status} <> 'open'`,
        eq(agentQuestions.orgId, notifications.orgId),
        eq(agentQuestions.id, uuidFromText(sql`right(${notifications.groupKey}, 36)`)),
        sql`${notifications.groupKey} = 'agent_question:' || ${agentQuestions.id}`,
      ),
    )
    .returning({
      id: notifications.id,
      orgId: notifications.orgId,
      userId: notifications.userId,
      groupKey: notifications.groupKey,
    })
    .prepare("stale_questions"),
);

/** What a crash between closing a question and clearing its notices left behind. Count only actual removals. */
export async function resolveStaleQuestionNotifications(deps: QuestionDeps) {
  const removed = await staleQuestions(deps.db).execute();
  await publishRemoved(deps, removed);
  return new Set(removed.map((n) => n.groupKey)).size;
}

export async function getQuestion(db: Database, actorId: string, orgId: string, questionId: string) {
  const [row] = await db
    .select()
    .from(agentQuestions)
    .where(and(eq(agentQuestions.id, questionId), eq(agentQuestions.orgId, orgId)));
  if (!row) throw new NotFoundError("Question not found");
  await requireChannelAccess(db, actorId, orgId, row.channelId);
  return questionView(row);
}
